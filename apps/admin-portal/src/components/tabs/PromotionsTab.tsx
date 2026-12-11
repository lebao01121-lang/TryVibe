'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  LoyaltyTier,
  Permission,
  PromotionStackingGroup,
  Role,
  canApprovePromotionHitl,
  formatRoleLabelVi,
  hasAnyPermission,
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
  getAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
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

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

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
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function formatDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return 'Không giới hạn';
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

function extractList<T>(data: unknown, keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
  }
  return [];
}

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
  const upper = String(raw ?? '').toUpperCase();
  if (
    upper === LoyaltyTier.BRONZE ||
    upper === LoyaltyTier.SILVER ||
    upper === LoyaltyTier.GOLD ||
    upper === LoyaltyTier.DIAMOND
  ) {
    return upper;
  }
  return null;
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
  OUTFIT_COMBO: 'Combo Mix & Match',
  FLASH_SALE: 'Flash Sale',
};

const PROMO_STATUS_LABEL: Record<string, string> = {
  PENDING_HITL_APPROVAL: 'PENDING_HITL_APPROVAL · Chờ duyệt HITL',
  NHAP_AI: 'NHAP_AI · Chờ duyệt HITL',
  ACTIVE: 'Đang hoạt động',
  INACTIVE: 'Tạm ngưng',
  PAUSED: 'Tạm dừng',
  EXPIRED: 'Hết hạn',
  ARCHIVED: 'Đã lưu trữ',
};

const STACKING_GROUP_LABEL: Record<PromotionStackingGroup, string> = {
  [PromotionStackingGroup.PRODUCT]: 'PRODUCT (Ghép Freeship)',
  [PromotionStackingGroup.SHIPPING]: 'SHIPPING (Freeship)',
  [PromotionStackingGroup.EXCLUSIVE]: 'EXCLUSIVE (Độc quyền)',
};

const EMPTY_FORM: PromoFormState = {
  id: null,
  code: '',
  name: '',
  description: '',
  discountType: 'PERCENTAGE',
  discountValue: '15',
  maxDiscountVnd: '300000',
  minOrderVnd: '1000000',
  usageLimit: '100',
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
    { minSubtotalVnd: '2000000', discountVnd: '200000', discountPct: '', maxDiscountVnd: '' },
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
      hasAnyPermission(roles, [
        Permission.MARKETING_CAMPAIGN_MANAGE,
        Permission.CATALOG_PRODUCT_WRITE,
      ]),
    [roles],
  );
  const canApproveDrafts = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAnyPermission(roles, [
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

  // Single-Use Voucher Pool Modal
  const [poolPromo, setPoolPromo] = useState<AdminPromotionItem | null>(null);
  const [poolCodes, setPoolCodes] = useState<VoucherCodePoolDto[]>([]);
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolGenerating, setPoolGenerating] = useState(false);
  const [poolCount, setPoolCount] = useState('25');
  const [poolPrefix, setPoolPrefix] = useState('');
  const [poolLength, setPoolLength] = useState('10');
  const [poolExpiresAt, setPoolExpiresAt] = useState('');

  const loadPromotions = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [promoRes, prodRes, campRes, affRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/promotions?limit=200'),
      adminFetch<unknown>('/api/v1/admin/products?limit=100'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
      adminFetch<unknown>('/api/v1/admin/affiliates?limit=200'),
    ]);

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
          'Chưa thể tải danh sách khuyến mãi & voucher từ BFF.',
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
  });
  const pendingHitlPag = usePagination(pendingHitlPromos, {
    defaultPageSize: 10,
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

    setSaving(false);
    if (res.ok) {
      const savedData = res.data;
      const savedStatus = String(savedData?.status ?? form.status).toUpperCase();
      const mg =
        savedData?.marginGuard && typeof savedData.marginGuard === 'object'
          ? (savedData.marginGuard as MarginGuardResult)
          : null;
      setModalOpen(false);
      if (savedStatus === 'PENDING_HITL_APPROVAL' || mg?.code === 'MARGIN_GUARD_HITL_REQUIRED') {
        notify({
          kind: 'info',
          title: 'CHẠM CHỐT CHẶN BIÊN LÃI · PENDING_HITL_APPROVAL',
          message:
            mg?.message ||
            `Mã ${code} đã được chuyển sang trạng thái PENDING_HITL_APPROVAL. Yêu cầu SUPER_ADMIN + 2FA phê duyệt HITL trước khi kích hoạt.`,
        });
      } else {
        notify({
          kind: 'success',
          title: isEdit ? 'CẬP NHẬT KHUYẾN MÃI' : 'TẠO VOUCHER MỚI',
          message: isEdit
            ? `Đã cập nhật chiến dịch ${code} (nhóm ${form.stackingGroup}) và đồng bộ Storefront.`
            : `Đã tạo mã ưu đãi ${code} (${form.status} · ${form.stackingGroup}) thành công.`,
        });
      }
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      const errCode = String(res.error?.code ?? '').toUpperCase();
      const errMsg = res.error?.message ?? '';
      if (
        errCode === 'MARGIN_GUARD_BLOCKED' ||
        errCode === 'MARGIN_GUARD_HITL_REQUIRED' ||
        errMsg.toUpperCase().includes('MARGIN_GUARD')
      ) {
        setMarginGuardWarning(
          errMsg ||
            'MARGIN_GUARD_HITL_REQUIRED: Mức chiết khấu chạm chốt chặn bảo vệ biên lợi nhuận. Vui lòng điều chỉnh hoặc trình SUPER_ADMIN + 2FA phê duyệt HITL.',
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
        title: 'YÊU CẦU SUPER_ADMIN + 2FA',
        message: `Chỉ ${formatRoleLabelVi(Role.SUPER_ADMIN)} đã xác thực 2FA mới được phê duyệt HITL biên lãi thấp.`,
      });
      return;
    }
    setApprovingHitlId(item.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(item.id)}/approve-hitl`,
      {
        method: 'POST',
        body: JSON.stringify({
          note: `Phê duyệt HITL Margin Guard cho mã ${item.code}`,
        }),
      },
    );
    setApprovingHitlId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ PHÊ DUYỆT HITL (SUPER_ADMIN + 2FA)',
        message: `Đã phê duyệt HITL và kích hoạt mã ${item.code} (ghi audit_logs PROMOTION_HITL_APPROVED & xóa cache Storefront).`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'PHÊ DUYỆT HITL THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể phê duyệt HITL cho mã ${item.code} (kiểm tra quyền SUPER_ADMIN + 2FA).`,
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
        title: 'HITL PHÊ DUYỆT CHIẾN DỊCH AI',
        message: `Đã kích hoạt chiến dịch ${item.code} (NHAP_AI → ACTIVE) và xóa cache Redis Storefront.`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      const isMarginBlocked =
        String(res.error?.code ?? '').toUpperCase() === 'MARGIN_GUARD_BLOCKED' ||
        String(res.error?.message ?? '').toUpperCase().includes('MARGIN_GUARD_BLOCKED');
      notify({
        kind: 'error',
        title: isMarginBlocked ? 'MARGIN_GUARD_BLOCKED' : 'PHÊ DUYỆT THẤT BẠI',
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
        title: 'TRẠNG THÁI VOUCHER',
        message: `Đã chuyển ${item.code} sang trạng thái ${nextStatus}.`,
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
          expiresAt: toIsoOrNull(poolExpiresAt),
        }),
      },
    );
    setPoolGenerating(false);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'SINH KHO MÃ ĐƠN (SINGLE-USE POOL)',
        message: `Đã sinh thêm ${count} mã dùng 1 lần cho chiến dịch ${poolPromo.code}.`,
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
    : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';
  const rowHoverCls = darkMode ? 'hover:bg-[#251B14]' : 'hover:bg-[#FBF7EF]/85';

  const getStatusBadgeCls = (status: string): string => {
    if (status === 'PENDING_HITL_APPROVAL') {
      return darkMode
        ? 'border-amber-400/70 bg-amber-950/70 text-amber-200'
        : 'border-amber-600 bg-amber-50 text-amber-800';
    }
    if (status === 'NHAP_AI') {
      return darkMode
        ? 'border-[#EBCF8F]/60 bg-[#3B2A14] text-[#EBCF8F]'
        : 'border-[#B08A4A] bg-[#FEF4E1] text-[#7A5216]';
    }
    if (status === 'ACTIVE') {
      return darkMode
        ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
        : 'border-[#2E6B47]/35 bg-[#EBF9F1] text-[#1E4B32]';
    }
    if (status === 'PAUSED' || status === 'INACTIVE') {
      return darkMode
        ? 'border-amber-500/40 bg-amber-950/50 text-amber-300'
        : 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]';
    }
    return darkMode
      ? 'border-[#7A6A5B]/40 bg-[#261E19] text-[#B4A391]'
      : 'border-[#7A6A5B]/35 bg-[#F4EBDA]/65 text-[#5C4B41]';
  };

  return (
    <div data-testid="promotions-tab" className="space-y-6">
      {/* Header & KPI Strip */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Voucher Rule Builder v2 · Margin Guard · HITL AI Clearance Governance
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Quản trị Khuyến mãi, Voucher v2 &amp; Duyệt Chiến dịch AI
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Bộ quy tắc ưu đãi đa tầng (BXGY, mốc chi tiêu, combo động, ghép tối đa 1 PRODUCT + 1
              SHIPPING), bảo vệ biên lợi nhuận Layer-5 (<code>min_margin_guard_pct</code>), sinh kho
              mã dùng 1 lần &amp; phê duyệt <code>NHAP_AI</code> HITL.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => void loadPromotions()}
              disabled={loading}
              className={`rounded-full border px-4 py-2 text-xs transition-colors disabled:opacity-50 ${
                darkMode
                  ? 'border-[#B08A4A]/45 text-[#EBCF8F] hover:bg-[#2A1E17]'
                  : 'border-[#B08A4A]/45 text-[#8A672C] hover:bg-[#FBF7EF]'
              }`}
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManagePromos ? (
              <button
                type="button"
                data-testid="promo-create-open-btn"
                onClick={openCreateModal}
                className={`rounded-full px-5 py-2 text-xs font-medium uppercase tracking-[0.14em] transition-opacity hover:opacity-90 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                + Tạo Voucher v2
              </button>
            ) : null}
          </div>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              darkMode
                ? 'border-rose-500/45 bg-rose-950/40 text-rose-200'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {errorMsg}
          </div>
        ) : null}

        <div className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng chiến dịch &amp; mã
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-3xl font-semibold">
              <AnimatedTelemetryNumber value={kpis.total} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Sổ cái payment-promo (:4007)
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Đang kích hoạt (ACTIVE)
            </p>
            <p
              className={`adm-tabular mt-1.5 font-mono text-3xl font-semibold ${
                darkMode ? 'text-emerald-300' : 'text-[#1E4B32]'
              }`}
            >
              <AnimatedTelemetryNumber value={kpis.active} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Khả dụng ngay trên Storefront
            </p>
          </div>

          <div
            className={`telemetry-spotlight-card rounded-2xl border p-4 ${
              kpis.drafts > 0
                ? darkMode
                  ? 'border-[#EBCF8F]/60 bg-[#2E2012] text-[#FBF7EF]'
                  : 'border-[#B08A4A] bg-[#FEF6E4] text-[#1C1410]'
                : subCardCls
            }`}
          >
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
              Nháp AI chờ phê duyệt (NHAP_AI)
            </p>
            <p className={`adm-tabular mt-1.5 font-mono text-3xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber value={kpis.drafts} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Khóa HITL — chưa hiển thị công khai
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng lượt áp dụng
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-3xl font-semibold">
              <AnimatedTelemetryNumber value={kpis.totalUsed} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Lượt khóa &amp; thanh toán thành công
            </p>
          </div>
        </div>
      </section>

      {/* Highlighted HITL Margin Guard Queue (PENDING_HITL_APPROVAL — SUPER_ADMIN + 2FA) */}
      {pendingHitlPromos.length > 0 ? (
        <section
          data-testid="promo-pending-hitl-banner"
          className={`rounded-3xl border-2 p-6 ${
            darkMode
              ? 'border-amber-400/60 bg-amber-950/35 text-[#FBF7EF]'
              : 'border-amber-500/70 bg-amber-50/90 text-[#1C1410]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-amber-600 dark:text-amber-300">
                HITL Margin Guard · Bảo vệ Biên lợi nhuận Layer-5 (0 lộ WAC / COGS)
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                {pendingHitlPromos.length} mã khuyến mãi <code>PENDING_HITL_APPROVAL</code> chờ duyệt
              </h3>
            </div>
            <span className="rounded-full border border-amber-500/60 bg-[#1C1410] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-amber-300">
              🔒 SUPER_ADMIN + 2FA ONLY
            </span>
          </div>

          <div className="mt-4 grid gap-3 lg:grid-cols-2">
            {pendingHitlPag.paginatedItems.map((promo) => (
              <article
                key={promo.id}
                data-testid={`promo-hitl-card-${promo.code}`}
                className={`flex flex-col justify-between gap-3 rounded-2xl border p-4 ${
                  darkMode
                    ? 'border-amber-500/35 bg-[#16100C]'
                    : 'border-amber-500/40 bg-white'
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg bg-[#1C1410] px-2.5 py-1 font-mono text-xs font-bold text-[#EBCF8F]">
                        {promo.code}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${getStatusBadgeCls(promo.status)}`}
                      >
                        PENDING_HITL_APPROVAL
                      </span>
                    </div>
                    <span className="font-mono text-[10.5px] font-semibold">
                      {formatDiscountSummary(promo)}
                    </span>
                  </div>
                  <h4 className="font-editorial mt-2 text-xl">{promo.name}</h4>
                  <p className="mt-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                    {promo.marginGuard?.message ||
                      'Khuyến mãi chạm chốt chặn biên lợi nhuận tối thiểu — cần SUPER_ADMIN xác thực 2FA để phê duyệt HITL (giá vốn WAC/COGS được bảo vệ tuyệt đối Layer-5).'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/20 pt-3">
                  {!canExecuteHitlApprove ? (
                    <span className="font-mono text-[10px] text-amber-700 dark:text-amber-300">
                      🔒 Yêu cầu {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA để duyệt
                    </span>
                  ) : (
                    <span className="font-mono text-[10px] text-emerald-600 dark:text-emerald-300">
                      ✓ Đủ điều kiện SUPER_ADMIN + 2FA
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid={`promo-approve-hitl-${promo.id}`}
                    disabled={!canExecuteHitlApprove || approvingHitlId === promo.id}
                    title={
                      canExecuteHitlApprove
                        ? 'Phê duyệt HITL Margin Guard và kích hoạt khuyến mãi'
                        : 'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phê duyệt HITL'
                    }
                    onClick={() => void handleApproveHitlMarginGuard(promo)}
                    className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#FBF7EF] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {approvingHitlId === promo.id
                      ? 'Đang duyệt HITL...'
                      : '✓ Duyệt HITL (SUPER_ADMIN + 2FA)'}
                  </button>
                </div>
              </article>
            ))}
          </div>
          <div className="mt-4 overflow-hidden rounded-2xl border border-amber-500/30">
            <PaginationBar
              page={pendingHitlPag.page}
              pageSize={pendingHitlPag.pageSize}
              totalItems={pendingHitlPag.totalItems}
              onPageChange={pendingHitlPag.setPage}
              onPageSizeChange={pendingHitlPag.setPageSize}
              pageSizeOptions={pendingHitlPag.pageSizeOptions}
              itemLabel="mã chờ duyệt HITL"
              compact
            />
          </div>
        </section>
      ) : null}

      {/* Highlighted HITL AI Draft Approval Queue (Preserved 100%) */}
      {aiDrafts.length > 0 ? (
        <section
          data-testid="promo-ai-drafts-banner"
          className={`rounded-3xl border-2 p-6 ${
            darkMode
              ? 'border-[#EBCF8F]/55 bg-[#231910] text-[#FBF7EF]'
              : 'border-[#B08A4A]/70 bg-[#FDF5E4] text-[#1C1410]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Human-in-the-Loop · Chiến dịch Xả kho Lẻ size từ AI Copilot
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                {aiDrafts.length} bản nháp <code>NHAP_AI</code> đang chờ phê duyệt kích hoạt
              </h3>
            </div>
            <span className="rounded-full border border-[#B08A4A]/50 bg-[#1C1410] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#EBCF8F]">
              STRICT NHAP_AI LOCK
            </span>
          </div>

          <div className="mt-4 grid gap-3 lg:grid-cols-2">
            {aiDraftsPag.paginatedItems.map((draft) => (
              <article
                key={draft.id}
                data-testid={`promo-ai-draft-card-${draft.code}`}
                className={`flex flex-col justify-between gap-3 rounded-2xl border p-4 ${
                  darkMode
                    ? 'border-[#B08A4A]/35 bg-[#16100C]'
                    : 'border-[#B08A4A]/40 bg-white'
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg bg-[#1C1410] px-2.5 py-1 font-mono text-xs font-bold tracking-wider text-[#EBCF8F]">
                        {draft.code}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${getStatusBadgeCls(draft.status)}`}
                      >
                        {draft.status}
                      </span>
                    </div>
                    <span className={`font-mono text-[10px] ${goldTextCls}`}>
                      {PROMO_TYPE_LABEL[draft.type] ?? draft.type}
                    </span>
                  </div>

                  <h4 className="font-editorial mt-2 text-xl font-medium">
                    {draft.name}
                  </h4>
                  {draft.description ? (
                    <p className={`mt-1 text-xs leading-relaxed ${secondaryCls}`}>
                      {draft.description}
                    </p>
                  ) : null}

                  <div className={`mt-2.5 flex flex-wrap gap-2 font-mono text-[11px] ${mutedCls}`}>
                    <span className="rounded-md bg-[#B08A4A]/15 px-2 py-0.5 text-[#8A672C] dark:text-[#EBCF8F]">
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
                          className={`rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                            darkMode
                              ? 'border-[#B08A4A]/30 bg-[#231912] text-[#EBCF8F]'
                              : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#5C4B41]'
                          }`}
                        >
                          {sku}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#B08A4A]/20 pt-3">
                  {canApproveDrafts ? (
                    <>
                      {canManagePromos ? (
                        <button
                          type="button"
                          onClick={() => openEditModal(draft)}
                          className={`rounded-full border px-3.5 py-1.5 text-[11px] ${
                            darkMode
                              ? 'border-[#B08A4A]/40 text-[#EBCF8F] hover:bg-[#2A1E17]'
                              : 'border-[#B08A4A]/45 text-[#5C4B41] hover:bg-[#FBF7EF]'
                          }`}
                        >
                          Điều chỉnh thông số
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`promo-approve-draft-${draft.id}`}
                        disabled={approvingId === draft.id}
                        onClick={() => void handleApproveDraft(draft)}
                        className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FBF7EF] shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {approvingId === draft.id
                          ? 'Đang phê duyệt...'
                          : '✓ Phê duyệt & Kích hoạt (HITL)'}
                      </button>
                    </>
                  ) : (
                    <span className={`font-mono text-[10px] ${mutedCls}`}>
                      Cần quyền quản trị khuyến mãi để phê duyệt
                    </span>
                  )}
                </div>
              </article>
            ))}
          </div>
          <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/25">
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
      <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${promotions.length})`],
                ['PENDING_HITL_APPROVAL', `HITL Chờ duyệt (${pendingHitlPromos.length})`],
                ['NHAP_AI', `NHAP_AI (${aiDrafts.length})`],
                ['ACTIVE', 'Đang chạy'],
                ['PAUSED', 'Tạm dừng'],
                ['INACTIVE', 'Tạm ngưng'],
                ['EXPIRED', 'Hết hạn'],
                ['ARCHIVED', 'Lưu trữ'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  statusFilter === key
                    ? darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                    : darkMode
                      ? 'border border-[#B08A4A]/30 bg-[#231912] text-[#DFD2C2] hover:border-[#EBCF8F]'
                      : 'border border-[#B08A4A]/30 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#1C1410]'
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
              className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi loại ưu đãi</option>
              <option value="PERCENTAGE">Phần trăm (%)</option>
              <option value="FIXED_AMOUNT">Số tiền cố định (₫)</option>
              <option value="FREESHIP">Miễn phí vận chuyển</option>
              <option value="CLEARANCE_ODD_SIZE">Xả kho lẻ size (AI)</option>
              <option value="OUTFIT_COMBO">Combo Mix &amp; Match</option>
              <option value="FLASH_SALE">Flash Sale</option>
            </select>

            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm mã voucher, tên, SKU..."
              className={`w-56 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {loading ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Đang tải sổ cái khuyến mãi &amp; voucher từ payment-promo (:4007)...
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
                  <th className="px-5 py-3">Mã &amp; Quy tắc v2</th>
                  <th className="whitespace-nowrap px-4 py-3">Loại &amp; Mức giảm</th>
                  <th className="whitespace-nowrap px-4 py-3">Ngân sách &amp; Lượt dùng</th>
                  <th className="whitespace-nowrap px-4 py-3">Hiệu lực</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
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
                          ? darkMode
                            ? 'bg-[#2C2012]/70 hover:bg-[#342615]'
                            : 'bg-[#FEF8EC] hover:bg-[#FDF1D6]'
                          : rowHoverCls
                      }`}
                    >
                      <td className="px-5 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[11px] font-bold tracking-wider text-[#EBCF8F]">
                            {item.code}
                          </span>
                          <span className="whitespace-nowrap rounded-full border border-[#B08A4A]/40 px-2 py-0.5 font-mono text-[9.5px]">
                            {item.stackingGroup}
                          </span>
                          {item.autoApply ? (
                            <span className="whitespace-nowrap rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-500">
                              AUTO
                            </span>
                          ) : null}
                          {item.createdByActorType === 'AI_COPILOT' || isAiDraft ? (
                            <span className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                              AI COPILOT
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
                        <div className="mt-1.5 flex flex-wrap gap-1 font-mono text-[9.5px]">
                          {item.firstOrderOnly ? (
                            <span className="whitespace-nowrap rounded bg-[#B08A4A]/15 px-1.5 py-0.5 text-[#8A672C] dark:text-[#EBCF8F]">
                              Đơn đầu tiên
                            </span>
                          ) : null}
                          {item.minLoyaltyTier ? (
                            <span className="whitespace-nowrap rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-600 dark:text-sky-300">
                              ≥ {item.minLoyaltyTier}
                            </span>
                          ) : null}
                          {item.minMarginGuardPct !== null ? (
                            <span className="whitespace-nowrap rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
                              Margin Guard ≥ {item.minMarginGuardPct}%
                            </span>
                          ) : null}
                          {item.campaignId ? (
                            <span
                              className="max-w-[160px] truncate rounded bg-[#B08A4A]/20 px-1.5 py-0.5 text-[#8A672C] dark:text-[#EBCF8F]"
                              title={campaignNameById.get(item.campaignId) || item.campaignId}
                            >
                              Chiến dịch: {campaignNameById.get(item.campaignId) || item.campaignId.slice(0, 8)}
                            </span>
                          ) : null}
                          {item.affiliateCode || item.linkedAffiliateId ? (
                            <span className="whitespace-nowrap rounded bg-purple-500/15 px-1.5 py-0.5 text-purple-700 dark:text-purple-300">
                              KOL: {item.affiliateCode || affiliateById.get(item.linkedAffiliateId ?? '')?.code || 'Linked'}
                            </span>
                          ) : null}
                          {item.ruleJsonb?.bxgy ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                              BXGY {item.ruleJsonb.bxgy.buyQty}+{item.ruleJsonb.bxgy.getQty}
                            </span>
                          ) : null}
                          {item.ruleJsonb?.spendTiers?.length ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                              {item.ruleJsonb.spendTiers.length} bậc chi tiêu
                            </span>
                          ) : null}
                          {item.ruleJsonb?.dynamicCombo ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                              Dynamic Combo
                            </span>
                          ) : null}
                        </div>
                        {item.applicableSkus.length > 0 || item.applicableSpuIds.length > 0 ? (
                          <p className={`mt-1 whitespace-nowrap font-mono text-[10px] tabular-nums ${goldTextCls}`}>
                            Phạm vi: {item.applicableSkus.length} SKU · {item.applicableSpuIds.length} SPU
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top tabular-nums">
                        <span className={`block font-mono text-[10px] uppercase ${mutedCls}`}>
                          {PROMO_TYPE_LABEL[item.type] ?? item.type}
                        </span>
                        <p className="adm-tabular mt-0.5 font-semibold">
                          {formatDiscountSummary(item)}
                        </p>
                        <p className={`mt-1 font-mono text-[10px] ${mutedCls}`}>
                          Đơn tối thiểu: {FORMAT_VND(item.minOrderVnd)}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top tabular-nums">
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
                          <p className={`mt-1 font-mono text-[10px] ${mutedCls}`}>
                            Trần quỹ: Không giới hạn
                          </p>
                        )}
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
                        <p className={secondaryCls}>Từ: {formatDateTimeVi(item.startsAt)}</p>
                        <p className={`mt-0.5 ${mutedCls}`}>
                          Đến: {formatDateTimeVi(item.endsAt)}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${getStatusBadgeCls(item.status)}`}
                        >
                          {PROMO_STATUS_LABEL[item.status] ?? item.status}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                        {canManagePromos ? (
                          <div className="flex shrink-0 items-center justify-end gap-1.5">
                            {item.status === 'PENDING_HITL_APPROVAL' ? (
                              <button
                                type="button"
                                data-testid={`promo-row-approve-hitl-${item.id}`}
                                disabled={!canExecuteHitlApprove || approvingHitlId === item.id}
                                title={
                                  canExecuteHitlApprove
                                    ? 'Duyệt HITL Margin Guard (SUPER_ADMIN + 2FA)'
                                    : 'Chỉ SUPER_ADMIN + 2FA được phê duyệt HITL'
                                }
                                onClick={() => void handleApproveHitlMarginGuard(item)}
                                className="whitespace-nowrap rounded-full bg-amber-600 px-3 py-1 text-[10.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {approvingHitlId === item.id
                                  ? 'Đang duyệt...'
                                  : 'Duyệt HITL (2FA)'}
                              </button>
                            ) : isAiDraft ? (
                              <button
                                type="button"
                                disabled={approvingId === item.id}
                                onClick={() => void handleApproveDraft(item)}
                                className="whitespace-nowrap rounded-full bg-[#1E4B32] px-3 py-1 text-[10.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                              >
                                {approvingId === item.id
                                  ? 'Đang duyệt...'
                                  : 'Phê duyệt (HITL)'}
                              </button>
                            ) : item.status !== 'ARCHIVED' ? (
                              <button
                                type="button"
                                disabled={togglingId === item.id}
                                onClick={() => void handleToggleActive(item)}
                                className={`whitespace-nowrap rounded-full border px-3 py-1 text-[10.5px] transition-colors disabled:opacity-50 ${
                                  darkMode
                                    ? 'border-[#B08A4A]/40 text-[#EBCF8F] hover:bg-[#2A1E17]'
                                    : 'border-[#B08A4A]/45 text-[#5C4B41] hover:bg-[#F4EBDA]'
                                }`}
                              >
                                {item.status === 'ACTIVE' ? 'Tạm dừng' : 'Kích hoạt'}
                              </button>
                            ) : null}

                            <button
                              type="button"
                              data-testid={`promo-pool-btn-${item.id}`}
                              onClick={() => openPoolModal(item)}
                              className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[10.5px] text-[#8A672C] hover:bg-[#B08A4A]/15 dark:text-[#EBCF8F]"
                            >
                              Kho mã đơn
                            </button>

                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              className={`whitespace-nowrap rounded-full border px-3 py-1 text-[10.5px] ${
                                darkMode
                                  ? 'border-[#B08A4A]/35 text-[#DFD2C2] hover:border-[#EBCF8F]'
                                  : 'border-[#B08A4A]/35 text-[#1C1410] hover:border-[#1C1410]'
                              }`}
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
                                    className="whitespace-nowrap rounded-full bg-[#8B2E2E] px-2.5 py-1 text-[10px] font-semibold text-white"
                                  >
                                    {archivingId === item.id ? '...' : 'Xác nhận'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmArchiveId(null)}
                                    className="whitespace-nowrap rounded-full border border-[#B08A4A]/35 px-2 py-1 text-[10px]"
                                  >
                                    Hủy
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmArchiveId(item.id)}
                                  className="whitespace-nowrap rounded-full border border-[#8B2E2E]/45 px-3 py-1 text-[10.5px] text-[#8B2E2E] hover:bg-[#8B2E2E]/10 dark:text-rose-300"
                                >
                                  Lưu trữ
                                </button>
                              )
                            ) : null}
                          </div>
                        ) : (
                          <span className={`font-mono text-[10px] ${mutedCls}`}>Chỉ đọc</span>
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

      {/* Create / Edit Promotion v2 Rule Builder Modal */}
      {modalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={form.id ? 'Chỉnh sửa mã khuyến mãi' : 'Tạo mã khuyến mãi mới'}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSavePromotion}
            className={`max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  {form.id ? 'Voucher Rule Builder v2 · Chỉnh sửa' : 'Voucher Rule Builder v2 · Khởi tạo'}
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {form.id ? `Chỉnh sửa ${form.code}` : 'Thiết lập Mã ưu đãi & Quy tắc Nâng cao'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            {marginGuardWarning ? (
              <div
                role="alert"
                data-testid="promo-margin-guard-alert"
                className="mt-4 rounded-2xl border-2 border-amber-500/60 bg-amber-500/15 px-4 py-3 text-xs text-amber-800 dark:text-amber-200"
              >
                <p className="font-mono text-[11px] font-bold uppercase tracking-wider">
                  ⚠ MARGIN_GUARD_BLOCKED · Cảnh báo Bảo vệ Biên lợi nhuận
                </p>
                <p className="mt-1 leading-relaxed">{marginGuardWarning}</p>
              </div>
            ) : null}

            {formError ? (
              <div
                role="alert"
                className="mt-4 rounded-2xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-4 py-2.5 text-xs text-[#8B2E2E]"
              >
                {formError}
              </div>
            ) : null}

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Mã Voucher (code) *</span>
                <input
                  type="text"
                  required
                  value={form.code}
                  onChange={(e) =>
                    setForm({ ...form, code: e.target.value.toUpperCase() })
                  }
                  placeholder="VD: ATELIER20"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Trạng thái khởi tạo</span>
                <select
                  value={form.status}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      status: e.target.value as PromoFormState['status'],
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="ACTIVE">ACTIVE (Kích hoạt ngay)</option>
                  <option value="INACTIVE">INACTIVE (Chưa kích hoạt)</option>
                  <option value="PAUSED">PAUSED (Tạm dừng)</option>
                  <option value="NHAP_AI">NHAP_AI (Bản nháp chờ duyệt HITL)</option>
                </select>
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Tên chiến dịch *</span>
                <input
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="VD: Ưu đãi Bộ sưu tập Lụa Thu Đông 2026"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Mô tả hiển thị / Ghi chú nội bộ</span>
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Điều kiện áp dụng hoặc lý do chiến dịch..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Loại ưu đãi *</span>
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
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="PERCENTAGE">PERCENTAGE · Giảm theo phần trăm (%)</option>
                  <option value="FIXED_AMOUNT">FIXED_AMOUNT · Giảm tiền cố định (₫)</option>
                  <option value="FREESHIP">FREESHIP · Miễn phí vận chuyển</option>
                  <option value="CLEARANCE_ODD_SIZE">CLEARANCE_ODD_SIZE · Xả kho lẻ size (%)</option>
                  <option value="OUTFIT_COMBO">OUTFIT_COMBO · Combo Mix &amp; Match (%)</option>
                  <option value="FLASH_SALE">FLASH_SALE · Flash Sale</option>
                </select>
              </label>

              {form.discountType !== 'FREESHIP' ? (
                <label className="text-xs">
                  <span className={secondaryCls}>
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
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>
              ) : (
                <div className={`flex items-end pb-2 text-[11px] ${mutedCls}`}>
                  Tự động miễn phí vận chuyển (nhập mức hỗ trợ tối đa ở ô bên dưới).
                </div>
              )}

              {/* Stage 8: Campaign & KOL Affiliate Binding */}
              <label className="text-xs">
                <span className={secondaryCls}>Chiến dịch Master gắn kết (campaignId)</span>
                <select
                  value={form.campaignId}
                  onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="">— Không gắn chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.status})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Gắn Đối tác KOL (linkedAffiliateId / Voucher KOL)</span>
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
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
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
                <span className={secondaryCls}>Nhóm ghép tầng (stackingGroup)</span>
                <select
                  value={form.stackingGroup}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      stackingGroup: e.target.value as PromotionStackingGroup,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  {Object.values(PromotionStackingGroup).map((sg) => (
                    <option key={sg} value={sg}>
                      {STACKING_GROUP_LABEL[sg]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Hạng VIP tối thiểu (minLoyaltyTier)</span>
                <select
                  value={form.minLoyaltyTier}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      minLoyaltyTier: e.target.value as '' | LoyaltyTier,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="">Tất cả khách hàng</option>
                  <option value={LoyaltyTier.BRONZE}>BRONZE trở lên</option>
                  <option value={LoyaltyTier.SILVER}>SILVER trở lên</option>
                  <option value={LoyaltyTier.GOLD}>GOLD trở lên</option>
                  <option value={LoyaltyTier.DIAMOND}>DIAMOND (VIP cao nhất)</option>
                </select>
              </label>

              <div className="flex flex-wrap items-center gap-4 text-xs sm:col-span-2">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.firstOrderOnly}
                    onChange={(e) => setForm({ ...form, firstOrderOnly: e.target.checked })}
                    className="accent-[#B08A4A]"
                  />
                  <span>Chỉ đơn đầu tiên (firstOrderOnly)</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.autoApply}
                    onChange={(e) => setForm({ ...form, autoApply: e.target.checked })}
                    className="accent-[#B08A4A]"
                  />
                  <span>Tự động áp dụng (autoApply)</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.isPrivate}
                    onChange={(e) => setForm({ ...form, isPrivate: e.target.checked })}
                    className="accent-[#B08A4A]"
                  />
                  <span>Mã riêng tư (isPrivate)</span>
                </label>
              </div>

              <label className="text-xs">
                <span className={secondaryCls}>Giảm tối đa (maxDiscountVnd)</span>
                <input
                  type="number"
                  min={0}
                  value={form.maxDiscountVnd}
                  onChange={(e) => setForm({ ...form, maxDiscountVnd: e.target.value })}
                  placeholder="VD: 300000"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đơn hàng tối thiểu (minOrderVnd)</span>
                <input
                  type="number"
                  min={0}
                  value={form.minOrderVnd}
                  onChange={(e) => setForm({ ...form, minOrderVnd: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* Budget Cap & Layer-5 Safe Margin Guard */}
              <label className="text-xs">
                <span className={secondaryCls}>Trần ngân sách trợ giá (budgetCapVnd)</span>
                <input
                  type="number"
                  min={0}
                  value={form.budgetCapVnd}
                  onChange={(e) => setForm({ ...form, budgetCapVnd: e.target.value })}
                  placeholder="VD: 20000000 (trống = không trần)"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>
                  Ngưỡng bảo vệ biên lợi nhuận % (minMarginGuardPct)
                </span>
                <input
                  type="number"
                  min={0}
                  max={95}
                  step="0.5"
                  value={form.minMarginGuardPct}
                  onChange={(e) => setForm({ ...form, minMarginGuardPct: e.target.value })}
                  placeholder="VD: 15 (tự chặn MARGIN_GUARD_BLOCKED)"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tổng lượt dùng (usageLimit)</span>
                <input
                  type="number"
                  min={1}
                  value={form.usageLimit}
                  onChange={(e) => setForm({ ...form, usageLimit: e.target.value })}
                  placeholder="Để trống = không giới hạn"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Lượt tối đa / Khách hàng</span>
                <input
                  type="number"
                  min={1}
                  value={form.perUserLimit}
                  onChange={(e) => setForm({ ...form, perUserLimit: e.target.value })}
                  placeholder="VD: 1"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Bắt đầu hiệu lực (startsAt)</span>
                <input
                  type="datetime-local"
                  value={form.startsAt}
                  onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kết thúc hiệu lực (endsAt)</span>
                <input
                  type="datetime-local"
                  value={form.endsAt}
                  onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* Structured Rule Builder v2 (ruleJsonb) */}
              <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
                <p className={`text-xs font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                  Bộ Quy tắc Nâng cao (Rule Builder v2 · rule_jsonb)
                </p>

                {/* 1. BXGY */}
                <div className="rounded-xl border border-[#B08A4A]/25 p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={form.enableBxgy}
                      onChange={(e) => setForm({ ...form, enableBxgy: e.target.checked })}
                      className="accent-[#B08A4A]"
                    />
                    <span>Quy tắc Mua X Tặng Y (BXGY)</span>
                  </label>
                  {form.enableBxgy ? (
                    <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="text-[11px]">
                        <span className={mutedCls}>Mua SL (buyQty)</span>
                        <input
                          type="number"
                          min={1}
                          value={form.bxgyBuyQty}
                          onChange={(e) => setForm({ ...form, bxgyBuyQty: e.target.value })}
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Tặng SL (getQty)</span>
                        <input
                          type="number"
                          min={1}
                          value={form.bxgyGetQty}
                          onChange={(e) => setForm({ ...form, bxgyGetQty: e.target.value })}
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Giảm món tặng (%)</span>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={form.bxgyGetDiscountPct}
                          onChange={(e) =>
                            setForm({ ...form, bxgyGetDiscountPct: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Phạm vi</span>
                        <select
                          value={form.bxgyTargetScope}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              bxgyTargetScope: e.target
                                .value as PromoFormState['bxgyTargetScope'],
                            })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 text-xs ${inputCls}`}
                        >
                          <option value="ALL">Toàn bộ giỏ hàng</option>
                          <option value="SAME_PRODUCT">Cùng sản phẩm SPU</option>
                          <option value="CATEGORY">Theo danh mục</option>
                          <option value="SKU_LIST">Theo danh sách SKU</option>
                        </select>
                      </label>
                    </div>
                  ) : null}
                </div>

                {/* 2. Spend Tiers */}
                <div className="rounded-xl border border-[#B08A4A]/25 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                      <input
                        type="checkbox"
                        checked={form.enableSpendTiers}
                        onChange={(e) =>
                          setForm({ ...form, enableSpendTiers: e.target.checked })
                        }
                        className="accent-[#B08A4A]"
                      />
                      <span>Mốc Chi tiêu Bậc thang (Spend Tiers)</span>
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
                        className="rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 text-[10.5px]"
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
                            className="rounded-full border border-[#8B2E2E]/40 px-2.5 py-1 text-[10px] text-[#8B2E2E] dark:text-rose-300"
                          >
                            Xóa
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* 3. Dynamic Combo */}
                <div className="rounded-xl border border-[#B08A4A]/25 p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={form.enableDynamicCombo}
                      onChange={(e) =>
                        setForm({ ...form, enableDynamicCombo: e.target.checked })
                      }
                      className="accent-[#B08A4A]"
                    />
                    <span>Combo Động (Dynamic Combo theo số món / nhóm phối đồ)</span>
                  </label>
                  {form.enableDynamicCombo ? (
                    <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="text-[11px]">
                        <span className={mutedCls}>Tối thiểu SP khác nhau</span>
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
                        <span className={mutedCls}>Tối thiểu Slot phối</span>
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
                        <span className={mutedCls}>Giảm Combo (%)</span>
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

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>
                  Slug Danh mục áp dụng (phân tách dấu phẩy — bỏ trống = mọi danh mục)
                </span>
                <input
                  type="text"
                  value={form.targetCategorySlugsText}
                  onChange={(e) =>
                    setForm({ ...form, targetCategorySlugsText: e.target.value })
                  }
                  placeholder="ao-so-mi, dam-lua, blazer"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>
                  Mã SKU áp dụng (ngăn cách bằng dấu phẩy — bỏ trống để áp dụng toàn bộ)
                </span>
                <input
                  type="text"
                  value={form.applicableSkusText}
                  onChange={(e) => setForm({ ...form, applicableSkusText: e.target.value })}
                  placeholder="VD: TX-BLZ-KEM-XS, TX-BLZ-KEM-XL"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* Multi-SPU Picker */}
              <div className="sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`text-xs ${secondaryCls}`}>
                    Phạm vi SPU áp dụng ({form.applicableSpuIds.length} đã chọn)
                  </span>
                  <input
                    type="search"
                    value={spuSearch}
                    onChange={(e) => setSpuSearch(e.target.value)}
                    placeholder="Lọc sản phẩm SPU..."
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
                              ? darkMode
                                ? 'border-[#EBCF8F]/60 bg-[#2D2116] text-[#EBCF8F]'
                                : 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                              : 'border-transparent hover:border-[#B08A4A]/35'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleSpu(prod.id)}
                            className="accent-[#B08A4A]"
                          />
                          <span className="truncate" title={prod.name}>{prod.name}</span>
                        </label>
                      );
                    })}
                    {filteredSpus.length === 0 ? (
                      <p className={`col-span-2 py-2 text-center text-[11px] ${mutedCls}`}>
                        Không tìm thấy sản phẩm SPU phù hợp.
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
                    itemLabel="sản phẩm SPU"
                    compact
                  />
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2.5 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                data-testid="promo-save-submit-btn"
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {saving
                  ? 'Đang lưu...'
                  : form.id
                    ? 'Lưu thay đổi'
                    : 'Tạo khuyến mãi'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Single-Use Voucher Pool Generator & UTF-8 BOM CSV Export Modal */}
      {poolPromo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Kho mã Voucher dùng một lần"
          data-testid="promo-pool-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <div
            className={`max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Single-Use Voucher Pool · POST /api/v1/admin/promotions/:id/generate-codes
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Kho Mã Đơn: {poolPromo.code} ({poolCodes.length} mã)
                </h3>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={poolCodes.length === 0}
                  onClick={handleExportPoolCsv}
                  className="rounded-full border border-[#B08A4A]/50 px-3.5 py-1.5 text-xs font-medium disabled:opacity-40"
                >
                  Xuất CSV (UTF-8 BOM)
                </button>
                <button
                  type="button"
                  onClick={() => setPoolPromo(null)}
                  className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
                >
                  Đóng
                </button>
              </div>
            </div>

            {canManagePromos ? (
              <form
                onSubmit={handleGeneratePoolCodes}
                className={`mt-4 grid gap-3 rounded-2xl border p-4 sm:grid-cols-4 ${subCardCls}`}
              >
                <label className="text-xs">
                  <span className={mutedCls}>Số lượng mã (1–10.000)</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    required
                    value={poolCount}
                    onChange={(e) => setPoolCount(e.target.value)}
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={mutedCls}>Tiền tố (Prefix)</span>
                  <input
                    type="text"
                    maxLength={24}
                    value={poolPrefix}
                    onChange={(e) => setPoolPrefix(e.target.value.toUpperCase())}
                    placeholder="TVVIP"
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs uppercase ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={mutedCls}>Độ dài (6–32)</span>
                  <input
                    type="number"
                    min={6}
                    max={32}
                    value={poolLength}
                    onChange={(e) => setPoolLength(e.target.value)}
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <div className="flex items-end">
                  <button
                    type="submit"
                    disabled={poolGenerating}
                    className={`w-full rounded-full py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    {poolGenerating ? 'Đang sinh...' : '+ Sinh mã đơn'}
                  </button>
                </div>
              </form>
            ) : null}

            <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
              {poolLoading ? (
                <p className={`p-6 text-center text-xs ${mutedCls}`}>
                  Đang tải danh sách mã trong kho...
                </p>
              ) : poolCodes.length === 0 ? (
                <p className={`p-6 text-center text-xs ${mutedCls}`}>
                  Chưa có mã dùng 1 lần nào được sinh cho chiến dịch này.
                </p>
              ) : (
                <>
                  <div className="overflow-x-auto w-full">
                    <table className="w-full text-left text-xs">
                      <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                        <tr>
                          <th className="whitespace-nowrap px-4 py-2.5">Mã Voucher Đơn</th>
                          <th className="whitespace-nowrap px-4 py-2.5">Trạng thái</th>
                          <th className="whitespace-nowrap px-4 py-2.5">Đơn sử dụng</th>
                          <th className="whitespace-nowrap px-4 py-2.5">Ngày tạo</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#B08A4A]/15">
                        {poolCodesPag.paginatedItems.map((pc) => (
                          <tr key={pc.id}>
                            <td className="whitespace-nowrap px-4 py-2 font-mono font-bold tabular-nums">{pc.code}</td>
                            <td className="whitespace-nowrap px-4 py-2 font-mono text-[10.5px]">{pc.status}</td>
                            <td className={`whitespace-nowrap px-4 py-2 font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                              {pc.redeemedOrderId || '—'}
                            </td>
                            <td className={`whitespace-nowrap px-4 py-2 font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                              {formatDateTimeVi(pc.createdAt)}
                            </td>
                          </tr>
                        ))}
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
          </div>
        </div>
      ) : null}
    </div>
  );
}
