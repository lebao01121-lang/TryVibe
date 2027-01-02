'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CampaignStatus,
  CampaignType,
  FlashSaleStatus,
  Permission,
  PromoBannerPlacement,
  Role,
  formatRoleLabelVi,
  type FlashSaleEventDto,
  type FlashSaleItemDto,
  type MarketingCampaignDto,
  type ProductSpuDto,
  type PromoBannerDto,
  type CatalogSkuDirectoryItemDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  buildStorefrontLiveUrl,
  extractList,
  getAdminSession,
  hasAdminPermission,
  normalizeAdminMediaUrl,
  type AdminStoredSession,
} from '@/lib/api-client';
import {
  formatDateTimeVi as formatDateTimeViBase,
  formatVnd as FORMAT_VND,
  slugifyVi,
  toIsoOrNull,
  toLocalDtInput as toLocalDateTimeInput,
} from '@/lib/admin-format';
import { AdminModalShell } from '@/components/AdminModalShell';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { emitPortalToast } from '../PortalToastBanner';
import { CampaignMasterWorkspacePanel } from './campaigns/CampaignMasterWorkspacePanel';
import { SkuVisualCell } from './procurement/SkuVisualCell';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
  type HumanSkuDisplayMeta,
} from './procurement/procurement-utils';

export interface CampaignsFlashSaleNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface CampaignsFlashSaleTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onNotify?: (payload: CampaignsFlashSaleNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type SectionKey = 'workspace' | 'campaigns' | 'flash-sales' | 'banners';

interface SkuOption {
  skuId: string;
  skuCode: string;
  productId: string;
  productSlug: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  priceVnd: number;
}

interface CampaignFormState {
  id: string | null;
  code: string;
  slug: string;
  name: string;
  subtitle: string;
  description: string;
  type: CampaignType;
  status: CampaignStatus;
  heroBannerUrl: string;
  mobileBannerUrl: string;
  themeColorHex: string;
  targetCategorySlugsText: string;
  targetProductIds: string[];
  budgetVnd: string;
  startsAt: string;
  endsAt: string;
  seoTitle: string;
  seoDescription: string;
  ogImageUrl: string;
}

interface FlashSaleDraftItem {
  productId: string;
  productSlug?: string;
  skuId: string;
  skuCode: string;
  originalPriceVnd: string;
  flashPriceVnd: string;
  flashQuota: string;
  perUserLimit: string;
}

interface FlashSaleFormState {
  id: string | null;
  campaignId: string;
  code: string;
  name: string;
  description: string;
  bannerUrl: string;
  minMarginGuardPct: string;
  status: FlashSaleStatus;
  notifyEmailOnActive: boolean;
  startsAt: string;
  endsAt: string;
  items: FlashSaleDraftItem[];
}

interface MarketingEmailBroadcastResult {
  totalTargeted: number;
  sentCount: number;
  suppressedCount: number;
  scheduledQuietCount: number;
}

function extractSavedEntityId(raw: unknown, fallbackId: string | null): string {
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

function parseMarketingBroadcastResult(
  raw: unknown,
): MarketingEmailBroadcastResult {
  const top = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const rec =
    top?.data && typeof top.data === 'object'
      ? (top.data as Record<string, unknown>)
      : top;
  return {
    totalTargeted: Math.max(0, Math.round(Number(rec?.totalTargeted ?? 0) || 0)),
    sentCount: Math.max(0, Math.round(Number(rec?.sentCount ?? 0) || 0)),
    suppressedCount: Math.max(0, Math.round(Number(rec?.suppressedCount ?? 0) || 0)),
    scheduledQuietCount: Math.max(
      0,
      Math.round(Number(rec?.scheduledQuietCount ?? 0) || 0),
    ),
  };
}

interface BannerFormState {
  id: string | null;
  campaignId: string;
  placement: PromoBannerPlacement;
  title: string;
  message: string;
  ctaLabel: string;
  ctaUrl: string;
  badgeText: string;
  bgColorHex: string;
  textColorHex: string;
  imageUrl: string;
  priority: string;
  isActive: boolean;
  dismissible: boolean;
  startsAt: string;
  endsAt: string;
}

const formatDateTimeVi = (iso: string | null | undefined): string =>
  formatDateTimeViBase(iso, { emptyFallback: 'Không giới hạn' });

const CAMPAIGN_TYPE_LABEL: Record<CampaignType, string> = {
  [CampaignType.SEASONAL_DROP]: 'Mở bán theo mùa',
  [CampaignType.FLASH_SALE]: 'Khuyến mãi giờ vàng',
  [CampaignType.CLEARANCE]: 'Xả kho cuối mùa',
  [CampaignType.KOL_COLLAB]: 'Hợp tác KOL & Bộ phối',
  [CampaignType.VIP_PRIVATE]: 'Ưu đãi riêng khách VIP',
};

const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  [CampaignStatus.DRAFT]: 'Bản nháp',
  [CampaignStatus.SCHEDULED]: 'Đã lên lịch',
  [CampaignStatus.ACTIVE]: 'Đang chạy',
  [CampaignStatus.PAUSED]: 'Tạm dừng',
  [CampaignStatus.ENDED]: 'Đã kết thúc',
};

const FLASH_STATUS_LABEL: Record<FlashSaleStatus, string> = {
  [FlashSaleStatus.SCHEDULED]: 'Đã lên lịch',
  [FlashSaleStatus.ACTIVE]: 'Đang chạy',
  [FlashSaleStatus.ENDED]: 'Đã kết thúc',
  [FlashSaleStatus.CANCELLED]: 'Đã hủy',
};

const BANNER_PLACEMENT_LABEL: Record<PromoBannerPlacement, string> = {
  [PromoBannerPlacement.TOPBAR_ANNOUNCEMENT]: 'Thanh thông báo đầu trang',
  [PromoBannerPlacement.HERO_POPUP]: 'Hộp thoại nổi trang chủ',
  [PromoBannerPlacement.COLLECTION_RIBBON]: 'Dải nhãn bộ sưu tập',
};

const EMPTY_CAMPAIGN_FORM: CampaignFormState = {
  id: null,
  code: '',
  slug: '',
  name: '',
  subtitle: '',
  description: '',
  type: CampaignType.SEASONAL_DROP,
  status: CampaignStatus.SCHEDULED,
  heroBannerUrl: '',
  mobileBannerUrl: '',
  themeColorHex: '#111111',
  targetCategorySlugsText: '',
  targetProductIds: [],
  budgetVnd: '',
  startsAt: '',
  endsAt: '',
  seoTitle: '',
  seoDescription: '',
  ogImageUrl: '',
};

const EMPTY_FLASH_FORM: FlashSaleFormState = {
  id: null,
  campaignId: '',
  code: '',
  name: '',
  description: '',
  bannerUrl: '',
  minMarginGuardPct: '15',
  status: FlashSaleStatus.SCHEDULED,
  notifyEmailOnActive: false,
  startsAt: '',
  endsAt: '',
  items: [],
};

const EMPTY_BANNER_FORM: BannerFormState = {
  id: null,
  campaignId: '',
  placement: PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
  title: '',
  message: '',
  ctaLabel: 'Khám phá ngay',
  ctaUrl: '/khuyen-mai',
  badgeText: 'MỚI',
  bgColorHex: '#111111',
  textColorHex: '#FFFFFF',
  imageUrl: '',
  priority: '10',
  isActive: true,
  dismissible: true,
  startsAt: '',
  endsAt: '',
};

export function CampaignsFlashSaleTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  onNavigateTab,
  onNotify,
  onRefreshOverview,
}: CampaignsFlashSaleTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const canManage = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAdminPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE),
    [roles],
  );
  const isSuperAdmin = useMemo(() => roles.includes(Role.SUPER_ADMIN), [roles]);

  const notify = useCallback(
    (payload: CampaignsFlashSaleNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [section, setSection] = useState<SectionKey>('campaigns');
  const [selectedWorkspaceCampaignId, setSelectedWorkspaceCampaignId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [campaigns, setCampaigns] = useState<MarketingCampaignDto[]>([]);
  const [flashSales, setFlashSales] = useState<FlashSaleEventDto[]>([]);
  const [banners, setBanners] = useState<PromoBannerDto[]>([]);
  const [products, setProducts] = useState<ProductSpuDto[]>([]);

  // Filters
  const [campaignStatusFilter, setCampaignStatusFilter] = useState<'ALL' | CampaignStatus>('ALL');
  const [campaignTypeFilter, setCampaignTypeFilter] = useState<'ALL' | CampaignType>('ALL');
  const [campaignSearch, setCampaignSearch] = useState('');

  // Campaign Modal
  const [campaignModalOpen, setCampaignModalOpen] = useState(false);
  const [campaignForm, setCampaignForm] = useState<CampaignFormState>(EMPTY_CAMPAIGN_FORM);
  const [campaignSaving, setCampaignSaving] = useState(false);
  const [campaignSpuSearch, setCampaignSpuSearch] = useState('');

  // Flash Sale Modal
  const [flashModalOpen, setFlashModalOpen] = useState(false);
  const [flashForm, setFlashForm] = useState<FlashSaleFormState>(EMPTY_FLASH_FORM);
  const [flashSaving, setFlashSaving] = useState(false);
  const [skuPickerSearch, setSkuPickerSearch] = useState('');
  const [selectedSkuToAdd, setSelectedSkuToAdd] = useState('');
  const [flashStatusFilter, setFlashStatusFilter] = useState<
    'ALL' | FlashSaleStatus
  >('ALL');
  const [directorySkus, setDirectorySkus] = useState<SkuOption[]>([]);
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>([]);

  // Banner Modal
  const [bannerModalOpen, setBannerModalOpen] = useState(false);
  const [bannerForm, setBannerForm] = useState<BannerFormState>(EMPTY_BANNER_FORM);
  const [bannerSaving, setBannerSaving] = useState(false);
  const [confirmDeleteBannerId, setConfirmDeleteBannerId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Flash Sale Email Broadcast Confirmation Modal
  const [flashEmailTarget, setFlashEmailTarget] = useState<FlashSaleEventDto | null>(null);
  const [flashEmailPreviewCount, setFlashEmailPreviewCount] = useState<number | null>(null);
  const [flashEmailPreviewLoading, setFlashEmailPreviewLoading] = useState(false);
  const [flashEmailSending, setFlashEmailSending] = useState(false);
  const [flashEmailError, setFlashEmailError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [campRes, flashRes, bannerRes, prodRes, catalogSkuRows] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/campaigns'),
      adminFetch<unknown>('/api/v1/admin/flash-sales'),
      adminFetch<unknown>('/api/v1/admin/promo-banners'),
      adminFetch<unknown>('/api/v1/admin/products?limit=200&pageSize=200'),
      fetchAdminCatalogSkuDirectory(),
    ]);

    setCatalogSkus(catalogSkuRows);
    setDirectorySkus(
      catalogSkuRows.map((r) => ({
        skuId: r.skuId,
        skuCode: r.skuCode,
        productId: r.productId,
        productSlug: '',
        productName: r.productName,
        colorName: r.colorName,
        sizeCode: r.sizeCode,
        priceVnd: r.retailPriceVnd || 0,
      })),
    );

    const errors: string[] = [];
    if (campRes.ok) {
      const list = extractList<MarketingCampaignDto>(campRes.data, [
        'items',
        'campaigns',
        'list',
      ]);
      setCampaigns(list);
      setSelectedWorkspaceCampaignId((cur) => {
        if (cur && list.some((c) => c.id === cur)) return cur;
        return list[0]?.id ?? '';
      });
    } else {
      errors.push(campRes.error?.message || 'Chưa thể tải danh sách chiến dịch.');
    }

    if (flashRes.ok) {
      setFlashSales(
        extractList<FlashSaleEventDto>(flashRes.data, ['items', 'flashSales', 'events', 'list']),
      );
    } else {
      errors.push(flashRes.error?.message || 'Chưa thể tải danh sách Flash Sale.');
    }

    if (bannerRes.ok) {
      setBanners(
        extractList<PromoBannerDto>(bannerRes.data, ['items', 'banners', 'list']),
      );
    } else {
      errors.push(bannerRes.error?.message || 'Chưa thể tải biểu ngữ thông báo.');
    }

    if (prodRes.ok) {
      setProducts(extractList<ProductSpuDto>(prodRes.data, ['items', 'products', 'list']));
    }

    if (errors.length === 3) {
      setErrorMsg(errors[0] ?? 'Chưa thể kết nối phân hệ Marketing & Flash Sale.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const skuOptions = useMemo<SkuOption[]>(() => {
    const byId = new Map<string, SkuOption>();
    for (const d of directorySkus) {
      byId.set(d.skuId, d);
    }
    for (const prod of products) {
      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const v of variants) {
        const skus = Array.isArray(v.skus) ? v.skus : [];
        for (const sku of skus) {
          byId.set(sku.id, {
            skuId: sku.id,
            skuCode: sku.skuCode,
            productId: prod.id,
            productSlug: prod.slug,
            productName: prod.name,
            colorName: v.colorName,
            sizeCode: sku.sizeCode,
            priceVnd: sku.salePriceVnd || sku.basePriceVnd || 0,
          });
        }
      }
    }
    return Array.from(byId.values());
  }, [directorySkus, products]);

  const skuById = useMemo(() => {
    const map = new Map<string, SkuOption>();
    skuOptions.forEach((opt) => map.set(opt.skuId, opt));
    return map;
  }, [skuOptions]);

  const skuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(catalogSkus),
    [catalogSkus],
  );

  const spuThumbById = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of catalogSkus) {
      if (row.productId && row.thumbnailUrl && !map.has(row.productId)) {
        map.set(row.productId, row.thumbnailUrl);
      }
    }
    for (const prod of products) {
      if (map.has(prod.id)) continue;
      const rawProd = prod as unknown as Record<string, unknown>;
      const direct = normalizeAdminMediaUrl(
        typeof rawProd.thumbnailUrl === 'string'
          ? rawProd.thumbnailUrl
          : typeof rawProd.coverImageUrl === 'string'
            ? rawProd.coverImageUrl
            : null,
      );
      if (direct) {
        map.set(prod.id, direct);
        continue;
      }
      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const v of variants) {
        const rawV = v as unknown as Record<string, unknown>;
        const vUrl = normalizeAdminMediaUrl(
          typeof rawV.frontImageUrl === 'string'
            ? rawV.frontImageUrl
            : typeof rawV.thumbnailUrl === 'string'
              ? rawV.thumbnailUrl
              : null,
        );
        if (vUrl) {
          map.set(prod.id, vUrl);
          break;
        }
      }
    }
    return map;
  }, [catalogSkus, products]);

  const filteredSkuOptions = useMemo(() => {
    const q = skuPickerSearch.trim().toLowerCase();
    if (!q) return skuOptions;
    return skuOptions.filter((s) =>
      `${s.skuCode} ${s.productName} ${s.colorName} ${s.sizeCode}`.toLowerCase().includes(q),
    );
  }, [skuOptions, skuPickerSearch]);

  const filteredCampaigns = useMemo(() => {
    const q = campaignSearch.trim().toLowerCase();
    return campaigns.filter((c) => {
      if (campaignStatusFilter !== 'ALL' && c.status !== campaignStatusFilter) return false;
      if (campaignTypeFilter !== 'ALL' && c.type !== campaignTypeFilter) return false;
      if (q) {
        const hay = `${c.code} ${c.slug} ${c.name} ${c.subtitle ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [campaigns, campaignSearch, campaignStatusFilter, campaignTypeFilter]);

  const filteredSpus = useMemo(() => {
    const q = campaignSpuSearch.trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) =>
      `${p.name} ${p.slug} ${p.categorySlug}`.toLowerCase().includes(q),
    );
  }, [products, campaignSpuSearch]);

  const campaignsPag = usePagination(filteredCampaigns, {
    defaultPageSize: 10,
    resetDeps: [campaignStatusFilter, campaignTypeFilter, campaignSearch, section],
  });
  const filteredFlashSales = useMemo(
    () =>
      flashStatusFilter === 'ALL'
        ? flashSales
        : flashSales.filter((f) => f.status === flashStatusFilter),
    [flashSales, flashStatusFilter],
  );

  const flashSalesPag = usePagination(filteredFlashSales, {
    defaultPageSize: 10,
    resetDeps: [section, flashStatusFilter],
  });
  const bannersPag = usePagination(banners, {
    defaultPageSize: 10,
    resetDeps: [section],
  });
  const campaignSpuPag = usePagination(filteredSpus, {
    defaultPageSize: 10,
    resetDeps: [campaignSpuSearch, campaignModalOpen],
  });
  const indexedFlashDraftItems = useMemo(
    () => flashForm.items.map((item, idx) => ({ item, idx })),
    [flashForm.items],
  );
  const flashDraftItemsPag = usePagination(indexedFlashDraftItems, {
    defaultPageSize: 10,
    resetDeps: [flashModalOpen],
  });

  const kpis = useMemo(() => {
    const activeCampaigns = campaigns.filter((c) => c.status === CampaignStatus.ACTIVE).length;
    const activeFlash = flashSales.filter((f) => f.status === FlashSaleStatus.ACTIVE).length;
    const allFlashItems = flashSales.flatMap((f) => (Array.isArray(f.items) ? f.items : []));
    const totalFlashSold = allFlashItems.reduce((sum, it) => sum + (it.flashSold || 0), 0);
    const totalFlashQuota = allFlashItems.reduce((sum, it) => sum + (it.flashQuota || 0), 0);
    const activeBanners = banners.filter((b) => b.isActive).length;
    return {
      totalCampaigns: campaigns.length,
      activeCampaigns,
      activeFlash,
      totalFlashSold,
      totalFlashQuota,
      activeBanners,
    };
  }, [campaigns, flashSales, banners]);

  // --- Campaign CRUD Handlers ---
  const openCreateCampaign = () => {
    setCampaignForm(EMPTY_CAMPAIGN_FORM);
    setCampaignSpuSearch('');
    setCampaignModalOpen(true);
  };

  const openEditCampaign = (c: MarketingCampaignDto) => {
    setCampaignForm({
      id: c.id,
      code: c.code,
      slug: c.slug,
      name: c.name,
      subtitle: c.subtitle ?? '',
      description: c.description ?? '',
      type: c.type,
      status: c.status,
      heroBannerUrl: c.heroBannerUrl ?? '',
      mobileBannerUrl: c.mobileBannerUrl ?? '',
      themeColorHex: c.themeColorHex ?? '#111111',
      targetCategorySlugsText: (c.targetCategorySlugs ?? []).join(', '),
      targetProductIds: [...(c.targetProductIds ?? [])],
      budgetVnd: typeof c.budgetVnd === 'number' ? String(c.budgetVnd) : '',
      startsAt: toLocalDateTimeInput(c.startsAt),
      endsAt: toLocalDateTimeInput(c.endsAt),
      seoTitle: c.seoTitle ?? '',
      seoDescription: c.seoDescription ?? '',
      ogImageUrl: c.ogImageUrl ?? '',
    });
    setCampaignSpuSearch('');
    setCampaignModalOpen(true);
  };

  const handleSaveCampaign = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    const slug = (campaignForm.slug || slugifyVi(campaignForm.name)).trim();
    if (!campaignForm.name.trim() || !slug) {
      notify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN',
        message: 'Vui lòng nhập Tên chiến dịch và Đường dẫn trang đích.',
      });
      return;
    }

    const startsIso = toIsoOrNull(campaignForm.startsAt);
    const endsIso = toIsoOrNull(campaignForm.endsAt);
    if (startsIso && endsIso && new Date(endsIso) <= new Date(startsIso)) {
      notify({
        kind: 'error',
        title: 'THỜI GIAN KHÔNG HỢP LỆ',
        message: 'Thời điểm kết thúc phải sau thời điểm bắt đầu.',
      });
      return;
    }

    const categorySlugs = campaignForm.targetCategorySlugsText
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: Record<string, unknown> = {
      code: campaignForm.code.trim().toUpperCase() || undefined,
      slug,
      name: campaignForm.name.trim(),
      subtitle: campaignForm.subtitle.trim() || null,
      description: campaignForm.description.trim() || null,
      type: campaignForm.type,
      status: campaignForm.status,
      heroBannerUrl: campaignForm.heroBannerUrl.trim() || null,
      mobileBannerUrl: campaignForm.mobileBannerUrl.trim() || null,
      themeColorHex: campaignForm.themeColorHex.trim() || '#111111',
      targetCategorySlugs: categorySlugs,
      targetProductIds: campaignForm.targetProductIds,
      startsAt: startsIso,
      endsAt: endsIso,
      seoTitle: campaignForm.seoTitle.trim() || null,
      seoDescription: campaignForm.seoDescription.trim() || null,
      ogImageUrl: campaignForm.ogImageUrl.trim() || null,
    };

    if (isSuperAdmin && campaignForm.budgetVnd.trim()) {
      payload.budgetVnd = Math.max(0, Math.round(Number(campaignForm.budgetVnd)));
    }

    setCampaignSaving(true);
    const isEdit = Boolean(campaignForm.id);
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/campaigns/${encodeURIComponent(campaignForm.id!)}`
        : '/api/v1/admin/campaigns',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setCampaignSaving(false);

    if (res.ok) {
      setCampaignModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'ĐÃ CẬP NHẬT CHIẾN DỊCH' : 'ĐÃ TẠO CHIẾN DỊCH MỚI',
        message: `Đã lưu chiến dịch "${campaignForm.name}" (/khuyen-mai/${slug}) · Đồng bộ tức thời (< 1s) sang trang bán hàng.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU CHIẾN DỊCH THẤT BẠI',
        message: res.error?.message || 'Không thể lưu chiến dịch marketing.',
      });
    }
  };

  const handleToggleCampaignStatus = async (c: MarketingCampaignDto) => {
    if (!canManage) return;
    const nextStatus =
      c.status === CampaignStatus.ACTIVE ? CampaignStatus.PAUSED : CampaignStatus.ACTIVE;
    setBusyId(`camp-${c.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/campaigns/${encodeURIComponent(c.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      },
    );
    setBusyId(null);
    if (res.ok) {
      notify({
        kind: 'info',
        title: 'TRẠNG THÁI CHIẾN DỊCH',
        message: `Đã chuyển "${c.name}" sang ${CAMPAIGN_STATUS_LABEL[nextStatus]}.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'CẬP NHẬT THẤT BẠI',
        message: res.error?.message || 'Không thể đổi trạng thái chiến dịch.',
      });
    }
  };

  // --- Flash Sale CRUD Handlers ---
  const openCreateFlashSale = () => {
    const now = new Date();
    const inTwoHours = new Date(now.getTime() + 2 * 3600_000);
    setFlashForm({
      ...EMPTY_FLASH_FORM,
      startsAt: toLocalDateTimeInput(now.toISOString()),
      endsAt: toLocalDateTimeInput(inTwoHours.toISOString()),
    });
    setSkuPickerSearch('');
    setSelectedSkuToAdd('');
    setFlashModalOpen(true);
  };

  const openEditFlashSale = (fs: FlashSaleEventDto) => {
    const rawFs = fs as unknown as Record<string, unknown>;
    setFlashForm({
      id: fs.id,
      campaignId: fs.campaignId ?? '',
      code: fs.code ?? '',
      name: fs.name,
      description: fs.description ?? '',
      bannerUrl: fs.bannerUrl ?? '',
      minMarginGuardPct:
        typeof rawFs.minMarginGuardPct === 'number'
          ? String(rawFs.minMarginGuardPct)
          : '15',
      status: fs.status,
      notifyEmailOnActive: fs.status === FlashSaleStatus.ACTIVE,
      startsAt: toLocalDateTimeInput(fs.startsAt),
      endsAt: toLocalDateTimeInput(fs.endsAt),
      items: (fs.items ?? []).map((it) => ({
        productId: it.productId,
        productSlug: skuById.get(it.skuId)?.productSlug,
        skuId: it.skuId,
        skuCode: it.skuCode ?? skuById.get(it.skuId)?.skuCode ?? it.skuId.slice(0, 12),
        originalPriceVnd: String(it.originalPriceVnd ?? 0),
        flashPriceVnd: String(it.flashPriceVnd ?? 0),
        flashQuota: String(it.flashQuota ?? 15),
        perUserLimit: String(it.perUserLimit ?? 1),
      })),
    });
    setSkuPickerSearch('');
    setSelectedSkuToAdd('');
    setFlashModalOpen(true);
  };

  const handleAddSkuToFlash = () => {
    const opt = skuById.get(selectedSkuToAdd);
    if (!opt) return;
    if (flashForm.items.some((it) => it.skuId === opt.skuId)) {
      notify({
        kind: 'info',
        title: 'SKU ĐÃ TỒN TẠI',
        message: `SKU ${opt.skuCode} đã có trong danh sách Flash Sale này.`,
      });
      return;
    }
    const suggestedFlash = Math.max(1000, Math.round(opt.priceVnd * 0.75));
    setFlashForm((prev) => ({
      ...prev,
      items: [
        ...prev.items,
        {
          productId: opt.productId,
          productSlug: opt.productSlug,
          skuId: opt.skuId,
          skuCode: opt.skuCode,
          originalPriceVnd: String(opt.priceVnd),
          flashPriceVnd: String(suggestedFlash),
          flashQuota: '15',
          perUserLimit: '1',
        },
      ],
    }));
    setSelectedSkuToAdd('');
  };

  const handleSaveFlashSale = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    const startsIso = toIsoOrNull(flashForm.startsAt);
    const endsIso = toIsoOrNull(flashForm.endsAt);
    if (!flashForm.name.trim() || !startsIso || !endsIso) {
      notify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN',
        message: 'Vui lòng nhập Tên sự kiện Flash Sale và khung thời gian bắt đầu / kết thúc.',
      });
      return;
    }
    if (new Date(endsIso) <= new Date(startsIso)) {
      notify({
        kind: 'error',
        title: 'KHUNG GIỜ KHÔNG HỢP LỆ',
        message: 'Thời điểm kết thúc Flash Sale phải sau thời điểm bắt đầu.',
      });
      return;
    }
    if (flashForm.items.length === 0) {
      notify({
        kind: 'error',
        title: 'CHƯA CÓ SKU',
        message: 'Vui lòng thêm ít nhất 1 SKU tham gia khung giờ Flash Sale.',
      });
      return;
    }

    const invalidPriceItem = flashForm.items.find((it) => {
      const orig = Math.round(Number(it.originalPriceVnd || 0));
      const flash = Math.round(Number(it.flashPriceVnd || 0));
      return flash <= 0 || orig <= 0 || flash >= orig;
    });
    if (invalidPriceItem) {
      const orig = Math.round(Number(invalidPriceItem.originalPriceVnd || 0));
      const flash = Math.round(Number(invalidPriceItem.flashPriceVnd || 0));
      notify({
        kind: 'error',
        title: 'GIÁ FLASH SALE KHÔNG HỢP LỆ',
        message: `Giá Flash của SKU ${invalidPriceItem.skuCode} (${FORMAT_VND(flash)}) phải lớn hơn 0₫ và thấp hơn Giá gốc (${FORMAT_VND(orig)}).`,
      });
      return;
    }

    const parsedMarginGuard = flashForm.minMarginGuardPct.trim()
      ? Math.min(95, Math.max(0, Number(flashForm.minMarginGuardPct)))
      : undefined;

    const payload = {
      campaignId: flashForm.campaignId || null,
      code: flashForm.code.trim().toUpperCase() || undefined,
      name: flashForm.name.trim(),
      description: flashForm.description.trim() || null,
      bannerUrl: flashForm.bannerUrl.trim() || null,
      ...(parsedMarginGuard !== undefined && Number.isFinite(parsedMarginGuard)
        ? { minMarginGuardPct: parsedMarginGuard }
        : {}),
      status: flashForm.status,
      startsAt: startsIso,
      endsAt: endsIso,
      items: flashForm.items.map((it, idx) => ({
        productId: it.productId,
        productSlug:
          it.productSlug ||
          skuById.get(it.skuId)?.productSlug ||
          products.find((p) => p.id === it.productId)?.slug ||
          undefined,
        skuId: it.skuId,
        skuCode: it.skuCode || undefined,
        originalPriceVnd: Math.max(0, Math.round(Number(it.originalPriceVnd || 0))),
        flashPriceVnd: Math.max(0, Math.round(Number(it.flashPriceVnd || 0))),
        flashQuota: Math.max(1, Math.round(Number(it.flashQuota || 1))),
        perUserLimit: Math.max(1, Math.round(Number(it.perUserLimit || 1))),
        sortOrder: idx,
      })),
    };

    setFlashSaving(true);
    const isEdit = Boolean(flashForm.id);
    const shouldNotifyEmail =
      flashForm.status === FlashSaleStatus.ACTIVE && flashForm.notifyEmailOnActive;
    const res = await adminFetch<Record<string, unknown>>(
      isEdit
        ? `/api/v1/admin/flash-sales/${encodeURIComponent(flashForm.id!)}`
        : '/api/v1/admin/flash-sales',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );

    if (res.ok) {
      const savedId = extractSavedEntityId(res.data, flashForm.id);
      if (shouldNotifyEmail && savedId) {
        const mailRes = await adminFetch<Record<string, unknown>>(
          `/bff/v1/admin/flash-sales/${encodeURIComponent(savedId)}/notify-email`,
          {
            method: 'POST',
            body: JSON.stringify({ bypassQuietHours: true }),
            timeoutMs: 90_000,
          },
        );
        setFlashSaving(false);
        setFlashModalOpen(false);
        if (mailRes.ok) {
          const stats = parseMarketingBroadcastResult(mailRes.data);
          notify({
            kind: 'success',
            title: 'ĐÃ LƯU & GỬI EMAIL FLASH SALE',
            message: `Đã gửi email thông báo Flash Sale tới ${stats.sentCount} khách hàng`,
          });
        } else {
          notify({
            kind: 'error',
            title: 'ĐÃ LƯU NHƯNG CHƯA GỬI ĐƯỢC EMAIL',
            message:
              mailRes.error?.message ||
              'Sự kiện Flash Sale đã lưu nhưng chưa thể gửi email thông báo lúc này.',
          });
        }
      } else {
        setFlashSaving(false);
        setFlashModalOpen(false);
        notify({
          kind: 'success',
          title: isEdit ? 'ĐÃ CẬP NHẬT FLASH SALE (< 1S)' : 'ĐÃ TẠO SỰ KIỆN FLASH SALE',
          message: `Đã lưu Flash Sale "${flashForm.name}" (${flashForm.items.length} SKU) · Đồng bộ tức thời (< 1s) giá & suất sang trang bán hàng.`,
        });
      }
      await loadAll();
      onRefreshOverview?.();
    } else {
      setFlashSaving(false);
      notify({
        kind: 'error',
        title: 'LƯU FLASH SALE THẤT BẠI',
        message: res.error?.message || 'Không thể lưu sự kiện Flash Sale.',
      });
    }
  };

  const openFlashEmailModal = async (evt: FlashSaleEventDto) => {
    if (!canManage) return;
    setFlashEmailTarget(evt);
    setFlashEmailPreviewCount(null);
    setFlashEmailError(null);
    setFlashEmailPreviewLoading(true);
    const res = await adminFetch<Record<string, unknown>>(
      `/bff/v1/admin/flash-sales/${encodeURIComponent(evt.id)}/notify-email`,
      {
        method: 'POST',
        body: JSON.stringify({
          bypassQuietHours: true,
          dryRunCountOnly: true,
        }),
        timeoutMs: 15_000,
      },
    );
    setFlashEmailPreviewLoading(false);
    if (res.ok) {
      const stats = parseMarketingBroadcastResult(res.data);
      setFlashEmailPreviewCount(stats.totalTargeted);
    } else {
      setFlashEmailError(
        res.error?.message ||
          'Chưa thể kiểm tra số lượng khách hàng đăng ký nhận tin.',
      );
    }
  };

  const handleConfirmSendFlashEmail = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!canManage || !flashEmailTarget) return;
    setFlashEmailSending(true);
    setFlashEmailError(null);
    const res = await adminFetch<Record<string, unknown>>(
      `/bff/v1/admin/flash-sales/${encodeURIComponent(flashEmailTarget.id)}/notify-email`,
      {
        method: 'POST',
        body: JSON.stringify({
          bypassQuietHours: true,
          dryRunCountOnly: false,
        }),
        timeoutMs: 90_000,
      },
    );
    setFlashEmailSending(false);
    if (res.ok) {
      const stats = parseMarketingBroadcastResult(res.data);
      setFlashEmailTarget(null);
      notify({
        kind: 'success',
        title: 'ĐÃ GỬI EMAIL FLASH SALE',
        message: `Đã gửi email thông báo Flash Sale tới ${stats.sentCount} khách hàng`,
      });
    } else {
      setFlashEmailError(
        res.error?.message ||
          'Không thể gửi email thông báo sự kiện Flash Sale.',
      );
    }
  };

  const handleEndFlashSaleNow = async (fs: FlashSaleEventDto) => {
    if (!canManage) return;
    setBusyId(`end-fs-${fs.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/flash-sales/${encodeURIComponent(fs.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          status: FlashSaleStatus.ENDED,
          endsAt: new Date().toISOString(),
        }),
      },
    );
    setBusyId(null);
    if (res.ok) {
      notify({
        kind: 'info',
        title: 'ĐÃ KẾT THÚC FLASH SALE (< 1S)',
        message: `Sự kiện "${fs.name}" đã kết thúc ngay · Đồng bộ tức thời (< 1s) khôi phục giá chuẩn trên trang bán hàng.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'KẾT THÚC THẤT BẠI',
        message: res.error?.message || 'Không thể kết thúc sự kiện Flash Sale.',
      });
    }
  };

  // --- Promo Banner CRUD Handlers ---
  const openCreateBanner = () => {
    setBannerForm(EMPTY_BANNER_FORM);
    setBannerModalOpen(true);
  };

  const openEditBanner = (b: PromoBannerDto) => {
    setBannerForm({
      id: b.id,
      campaignId: b.campaignId ?? '',
      placement: b.placement,
      title: b.title,
      message: b.message,
      ctaLabel: b.ctaLabel ?? '',
      ctaUrl: b.ctaUrl ?? '',
      badgeText: b.badgeText ?? '',
      bgColorHex: b.bgColorHex ?? '#111111',
      textColorHex: b.textColorHex ?? '#FFFFFF',
      imageUrl: b.imageUrl ?? '',
      priority: String(b.priority ?? 0),
      isActive: b.isActive,
      dismissible: b.dismissible !== false,
      startsAt: toLocalDateTimeInput(b.startsAt),
      endsAt: toLocalDateTimeInput(b.endsAt),
    });
    setBannerModalOpen(true);
  };

  const handleSaveBanner = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    if (!bannerForm.title.trim() || !bannerForm.message.trim()) {
      notify({
        kind: 'error',
        title: 'THIẾU NỘI DUNG',
        message: 'Tiêu đề và nội dung biểu ngữ không được để trống.',
      });
      return;
    }

    const payload = {
      campaignId: bannerForm.campaignId || null,
      placement: bannerForm.placement,
      title: bannerForm.title.trim(),
      message: bannerForm.message.trim(),
      ctaLabel: bannerForm.ctaLabel.trim() || null,
      ctaUrl: bannerForm.ctaUrl.trim() || null,
      badgeText: bannerForm.badgeText.trim() || null,
      bgColorHex: bannerForm.bgColorHex.trim() || '#111111',
      textColorHex: bannerForm.textColorHex.trim() || '#FFFFFF',
      imageUrl: bannerForm.imageUrl.trim() || null,
      priority: Math.round(Number(bannerForm.priority || 0)),
      isActive: bannerForm.isActive,
      dismissible: bannerForm.dismissible,
      startsAt: toIsoOrNull(bannerForm.startsAt),
      endsAt: toIsoOrNull(bannerForm.endsAt),
    };

    setBannerSaving(true);
    const isEdit = Boolean(bannerForm.id);
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/promo-banners/${encodeURIComponent(bannerForm.id!)}`
        : '/api/v1/admin/promo-banners',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setBannerSaving(false);

    if (res.ok) {
      setBannerModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT BIỂU NGỮ' : 'TẠO BIỂU NGỮ MỚI',
        message: `Đã lưu biểu ngữ "${bannerForm.title}" cho vị trí ${bannerForm.placement}.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU BIỂU NGỮ THẤT BẠI',
        message: res.error?.message || 'Không thể lưu promo banner.',
      });
    }
  };

  const handleToggleBannerActive = async (b: PromoBannerDto) => {
    if (!canManage) return;
    setBusyId(`banner-${b.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promo-banners/${encodeURIComponent(b.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !b.isActive }),
      },
    );
    setBusyId(null);
    if (res.ok) {
      notify({
        kind: 'info',
        title: 'TRẠNG THÁI BIỂU NGỮ',
        message: `Đã ${!b.isActive ? 'bật hiển thị' : 'tạm ẩn'} biểu ngữ "${b.title}".`,
      });
      await loadAll();
    }
  };

  const handleDeleteBanner = async (b: PromoBannerDto) => {
    if (!canManage) return;
    setBusyId(`banner-del-${b.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promo-banners/${encodeURIComponent(b.id)}`,
      { method: 'DELETE' },
    );
    setBusyId(null);
    setConfirmDeleteBannerId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'XÓA BIỂU NGỮ',
        message: `Đã xóa biểu ngữ "${b.title}".`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'XÓA THẤT BẠI',
        message: res.error?.message || 'Không thể xóa biểu ngữ này.',
      });
    }
  };

  // Theme tokens
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  const statusBadgeCls = (status: string): string => {
    if (status === 'ACTIVE') {
      return 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    }
    if (status === 'SCHEDULED') {
      return 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300';
    }
    if (status === 'PAUSED' || status === 'DRAFT') {
      return 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300';
    }
    return 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  };

  return (
    <div data-testid="campaigns-flash-sale-tab" className="space-y-4">
      {/* Compact ~56px Top Header + Sub-tabs + Inline KPIs */}
      <section className={`rounded-2xl border px-5 py-3 ${cardCls}`}>
        <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold tracking-tight">
              Chiến dịch Mở bán, Flash Sale &amp; Biểu ngữ
            </h2>
            <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              <AnimatedTelemetryNumber value={kpis.activeCampaigns} />/{kpis.totalCampaigns} chiến dịch chạy
            </span>
            <span className="rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-300">
              <AnimatedTelemetryNumber value={kpis.activeFlash} /> Flash Sale ·{' '}
              <AnimatedTelemetryNumber value={kpis.totalFlashSold} />/{kpis.totalFlashQuota} suất
            </span>
            <span className="rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 dark:text-blue-300">
              <AnimatedTelemetryNumber value={kpis.activeBanners} /> biểu ngữ bật
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={buildStorefrontLiveUrl('/bo-suu-tap')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-view-on-storefront-link"
              className="whitespace-nowrap rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-1.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              Xem trên Storefront ↗
            </a>
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="rounded-xl border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManage ? (
              <button
                type="button"
                data-testid="campaigns-primary-create-btn"
                onClick={() => {
                  if (section === 'campaigns' || section === 'workspace') openCreateCampaign();
                  else if (section === 'flash-sales') openCreateFlashSale();
                  else openCreateBanner();
                }}
                className="rounded-xl bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
              >
                {section === 'campaigns' || section === 'workspace'
                  ? '+ Thêm chiến dịch'
                  : section === 'flash-sales'
                    ? '+ Thêm Flash Sale'
                    : '+ Thêm biểu ngữ'}
              </button>
            ) : null}
          </div>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/15 px-4 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            {errorMsg}
          </div>
        ) : null}

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--adm-border)] pt-2.5">
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['campaigns', `1. Chiến dịch mở bán (${campaigns.length})`],
                ['workspace', '2. Không gian chiến dịch & Hiệu quả thực thu'],
                ['flash-sales', `3. Flash Sale & Suất SKU (${flashSales.length})`],
                ['banners', `4. Biểu ngữ thông báo (${banners.length})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`marketing-subtab-${key}`}
                onClick={() => setSection(key)}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  section === key
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="w-44">
            <LiveStreamProgressBar
              percent={
                kpis.totalFlashQuota > 0
                  ? Math.round((kpis.totalFlashSold / kpis.totalFlashQuota) * 100)
                  : 0
              }
              tone="gold"
              height="xs"
              isDark={darkMode}
              ariaLabel="Tổng tỷ lệ tiêu thụ suất Flash Sale"
            />
          </div>
        </div>
      </section>

      {/* SECTION 0: MASTER CAMPAIGN WORKSPACE (HERO STAGE + 6 BRANCHES + TRUE NET ROAS) */}
      {section === 'workspace' ? (
        <CampaignMasterWorkspacePanel
          campaigns={campaigns}
          selectedCampaignId={selectedWorkspaceCampaignId}
          onSelectCampaignId={setSelectedWorkspaceCampaignId}
          canManage={canManage}
          isSuperAdmin={isSuperAdmin}
          darkMode={darkMode}
          onNavigateTab={onNavigateTab}
          onSwitchSubSection={(next) => setSection(next)}
          onNotify={notify}
          onReloadCampaigns={loadAll}
        />
      ) : null}

      {/* SECTION 1: MARKETING CAMPAIGNS */}
      {section === 'campaigns' ? (
        <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-6 py-4">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['ALL', 'Tất cả'],
                  [CampaignStatus.ACTIVE, 'Đang chạy'],
                  [CampaignStatus.SCHEDULED, 'Đã lên lịch'],
                  [CampaignStatus.DRAFT, 'Bản nháp'],
                  [CampaignStatus.PAUSED, 'Tạm dừng'],
                  [CampaignStatus.ENDED, 'Đã kết thúc'],
                ] as const
              ).map(([st, lbl]) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setCampaignStatusFilter(st)}
                  className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    campaignStatusFilter === st
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border)]'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={campaignTypeFilter}
                onChange={(e) => setCampaignTypeFilter(e.target.value as 'ALL' | CampaignType)}
                aria-label="Lọc loại chiến dịch"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi loại chiến dịch</option>
                {Object.values(CampaignType).map((t) => (
                  <option key={t} value={t}>
                    {CAMPAIGN_TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
              <input
                type="search"
                value={campaignSearch}
                onChange={(e) => setCampaignSearch(e.target.value)}
                placeholder="Tìm mã, tên, đường dẫn..."
                className={`w-52 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              />
            </div>
          </div>

          {loading ? (
            <p className={`p-8 text-center text-xs ${mutedCls}`}>
              Đang tải danh sách chiến dịch marketing...
            </p>
          ) : filteredCampaigns.length === 0 ? (
            <p className={`p-10 text-center text-xs ${mutedCls}`}>
              Chưa có chiến dịch nào khớp bộ lọc. Nhấn &ldquo;+ Tạo Chiến dịch&rdquo; để khởi tạo.
            </p>
          ) : (
            <>
            <div className="grid gap-4 p-6 md:grid-cols-2">
              {campaignsPag.paginatedItems.map((camp) => {
                const campBannerThumb =
                  normalizeAdminMediaUrl(camp.heroBannerUrl) ||
                  (camp.targetProductIds ?? [])
                    .map((pid) => spuThumbById.get(pid))
                    .find((u): u is string => Boolean(u)) ||
                  null;
                return (
                <article
                  key={camp.id}
                  className={`flex flex-col justify-between gap-3 rounded-2xl border p-5 ${subCardCls}`}
                >
                  <div>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        {campBannerThumb ? (
                          <img
                            src={campBannerThumb}
                            alt={camp.name}
                            loading="lazy"
                            className="h-14 w-12 shrink-0 rounded-xl border border-[var(--adm-border)] object-cover"
                          />
                        ) : null}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[var(--adm-surface)]">
                              {camp.code}
                            </span>
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${statusBadgeCls(camp.status)}`}
                            >
                              {CAMPAIGN_STATUS_LABEL[camp.status] ?? camp.status}
                            </span>
                          </div>
                          <h3 className="font-editorial mt-2 text-2xl leading-tight">{camp.name}</h3>
                          <p className={`mt-0.5 font-mono text-[10.5px] ${goldTextCls}`}>
                            /khuyen-mai/{camp.slug} · {CAMPAIGN_TYPE_LABEL[camp.type] ?? camp.type}
                          </p>
                        </div>
                      </div>
                      {camp.themeColorHex ? (
                        <span
                          title={`Màu chủ đạo ${camp.themeColorHex}`}
                          className="h-6 w-6 shrink-0 rounded-full border border-[var(--adm-border-strong)]"
                          style={{ backgroundColor: camp.themeColorHex }}
                        />
                      ) : null}
                    </div>

                    {camp.subtitle ? (
                      <p className={`mt-2 text-xs italic ${secondaryCls}`}>{camp.subtitle}</p>
                    ) : null}
                    {camp.description ? (
                      <p className={`mt-1 line-clamp-2 text-xs ${mutedCls}`}>{camp.description}</p>
                    ) : null}

                    <div className={`mt-3 grid grid-cols-2 gap-2 font-mono text-[10.5px] ${mutedCls}`}>
                      <div>Bắt đầu: {formatDateTimeVi(camp.startsAt)}</div>
                      <div>Kết thúc: {formatDateTimeVi(camp.endsAt)}</div>
                    </div>

                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {(camp.targetCategorySlugs ?? []).map((cat) => (
                        <span
                          key={cat}
                          className="rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 font-mono text-[10px]"
                        >
                          #{cat}
                        </span>
                      ))}
                      {(camp.targetProductIds?.length ?? 0) > 0 ? (
                        <span className={`rounded-full bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[10px] ${goldTextCls}`}>
                          {camp.targetProductIds.length} sản phẩm áp dụng
                        </span>
                      ) : null}
                      {isSuperAdmin && typeof camp.budgetVnd === 'number' && camp.budgetVnd > 0 ? (
                        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-500">
                          Ngân sách: {FORMAT_VND(camp.budgetVnd)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--adm-border)] pt-3">
                    {camp.status === CampaignStatus.ACTIVE ? (
                      <a
                        href={buildStorefrontLiveUrl(
                          camp.slug
                            ? `/khuyen-mai/${encodeURIComponent(camp.slug)}`
                            : '/bo-suu-tap',
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="admin-view-on-storefront-link"
                        className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                      >
                        Xem trên Storefront ↗
                      </a>
                    ) : null}
                    {canManage ? (
                      <>
                      <button
                        type="button"
                        data-testid={`open-campaign-workspace-${camp.id}`}
                        onClick={() => {
                          setSelectedWorkspaceCampaignId(camp.id);
                          setSection('workspace');
                        }}
                        className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)]"
                      >
                        Không gian chiến dịch
                      </button>
                      <button
                        type="button"
                        disabled={busyId === `camp-${camp.id}`}
                        onClick={() => void handleToggleCampaignStatus(camp)}
                        className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] disabled:opacity-50"
                      >
                        {camp.status === CampaignStatus.ACTIVE ? 'Tạm dừng' : 'Kích hoạt'}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditCampaign(camp)}
                        className="rounded-full bg-[var(--adm-text)] px-3.5 py-1 text-[11px] font-medium text-[var(--adm-surface)]"
                      >
                        Chỉnh sửa
                      </button>
                      </>
                    ) : null}
                  </div>
                </article>
                );
              })}
            </div>
            <PaginationBar
              page={campaignsPag.page}
              pageSize={campaignsPag.pageSize}
              totalItems={campaignsPag.totalItems}
              onPageChange={campaignsPag.setPage}
              onPageSizeChange={campaignsPag.setPageSize}
              pageSizeOptions={campaignsPag.pageSizeOptions}
              itemLabel="chiến dịch"
              loading={loading}
            />
            </>
          )}
        </section>
      ) : null}

      {/* SECTION 2: FLASH SALES & SKU QUOTAS */}
      {section === 'flash-sales' ? (
        <section className="space-y-4">
          <div className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-3 ${cardCls}`}>
            <span className="text-xs font-semibold">
              Lọc trạng thái Flash Sale ({filteredFlashSales.length}/{flashSales.length})
            </span>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'Tất cả'],
                  [FlashSaleStatus.ACTIVE, 'Đang diễn ra'],
                  [FlashSaleStatus.SCHEDULED, 'Sắp mở bán'],
                  [FlashSaleStatus.ENDED, 'Đã kết thúc'],
                ] as const
              ).map(([st, lbl]) => (
                <button
                  key={st}
                  type="button"
                  data-testid={`flash-sale-status-filter-${st}`}
                  onClick={() => setFlashStatusFilter(st)}
                  className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    flashStatusFilter === st
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className={`rounded-3xl border p-8 text-center text-xs ${cardCls} ${mutedCls}`}>
              Đang tải sự kiện Flash Sale...
            </div>
          ) : filteredFlashSales.length === 0 ? (
            <div className={`rounded-3xl border p-10 text-center text-xs ${cardCls} ${mutedCls}`}>
              Chưa có khung giờ Flash Sale nào. Nhấn &ldquo;+ Tạo Flash Sale&rdquo; để thiết lập suất
              giới hạn SKU.
            </div>
          ) : (
            <>
            {flashSalesPag.paginatedItems.map((fs) => {
              const items: FlashSaleItemDto[] = Array.isArray(fs.items) ? fs.items : [];
              const soldTotal = items.reduce((s, it) => s + (it.flashSold || 0), 0);
              const quotaTotal = items.reduce((s, it) => s + (it.flashQuota || 0), 0);
              const overallPct =
                quotaTotal > 0 ? Math.min(100, Math.round((soldTotal / quotaTotal) * 100)) : 0;

              return (
                <article
                  key={fs.id}
                  data-testid={`flash-sale-card-${fs.id}`}
                  className={`overflow-hidden rounded-3xl border ${cardCls}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--adm-border)] p-6">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeCls(fs.status)}`}
                        >
                          {FLASH_STATUS_LABEL[fs.status] ?? fs.status}
                        </span>
                        {fs.code ? (
                          <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] text-[var(--adm-surface)]">
                            {fs.code}
                          </span>
                        ) : null}
                      </div>
                      <h3 className="font-editorial mt-2 text-2xl">{fs.name}</h3>
                      <p className={`mt-1 font-mono text-[11px] ${mutedCls}`}>
                        Khung giờ: {formatDateTimeVi(fs.startsAt)} → {formatDateTimeVi(fs.endsAt)}
                      </p>
                      {fs.description ? (
                        <p className={`mt-1 text-xs ${secondaryCls}`}>{fs.description}</p>
                      ) : null}
                    </div>

                    <div className="flex flex-col items-end gap-2">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <a
                          href={buildStorefrontLiveUrl('/bo-suu-tap')}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-testid="admin-view-on-storefront-link"
                          className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                        >
                          Xem trên Storefront ↗
                        </a>
                        {canManage &&
                        fs.status !== FlashSaleStatus.CANCELLED &&
                        fs.status !== FlashSaleStatus.ENDED ? (
                          <button
                            type="button"
                            data-testid={`flash-sale-notify-email-btn-${fs.id}`}
                            onClick={() => void openFlashEmailModal(fs)}
                            className="whitespace-nowrap rounded-full border border-blue-500/40 bg-blue-500/12 px-3.5 py-1.5 text-xs font-semibold text-blue-700 transition-colors hover:bg-blue-500/20 dark:text-blue-300"
                          >
                            Gửi Email
                          </button>
                        ) : null}
                        {canManage && fs.status === FlashSaleStatus.ACTIVE ? (
                          <button
                            type="button"
                            data-testid={`end-flash-sale-btn-${fs.id}`}
                            disabled={busyId === `end-fs-${fs.id}`}
                            onClick={() => void handleEndFlashSaleNow(fs)}
                            className="whitespace-nowrap rounded-full border border-rose-500/40 bg-rose-500/15 px-3.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-50 dark:text-rose-200"
                          >
                            {busyId === `end-fs-${fs.id}`
                              ? 'Đang dừng...'
                              : 'Kết thúc ngay'}
                          </button>
                        ) : null}
                        {canManage ? (
                          <button
                            type="button"
                            onClick={() => openEditFlashSale(fs)}
                            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-1.5 text-xs font-medium hover:bg-[var(--adm-surface-subtle)]"
                          >
                            Sửa khung giờ &amp; SKU
                          </button>
                        ) : null}
                      </div>
                      <div className="w-52">
                        <LiveStreamProgressBar
                          percent={overallPct}
                          tone={overallPct >= 85 ? 'crimson' : overallPct >= 60 ? 'amber' : 'gold'}
                          height="sm"
                          isDark={darkMode}
                          label={`Đã bán ${soldTotal}/${quotaTotal} suất`}
                          rightText={`${overallPct}%`}
                        />
                      </div>
                    </div>
                  </div>

                  <FlashSaleItemsTable
                    items={items}
                    skuById={skuById}
                    skuLookupMap={skuLookupMap}
                    tableHeadCls={tableHeadCls}
                    mutedCls={mutedCls}
                    darkMode={darkMode}
                  />
                </article>
              );
            })}
            <div className={`overflow-hidden rounded-3xl border ${cardCls}`}>
              <PaginationBar
                page={flashSalesPag.page}
                pageSize={flashSalesPag.pageSize}
                totalItems={flashSalesPag.totalItems}
                onPageChange={flashSalesPag.setPage}
                onPageSizeChange={flashSalesPag.setPageSize}
                pageSizeOptions={flashSalesPag.pageSizeOptions}
                itemLabel="sự kiện Flash Sale"
                loading={loading}
              />
            </div>
            </>
          )}
        </section>
      ) : null}

      {/* SECTION 3: PROMO BANNERS */}
      {section === 'banners' ? (
        <section className={`rounded-3xl border p-6 ${cardCls}`}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-editorial text-2xl">
                Thanh Thông báo &amp; Biểu ngữ Khuyến mãi ({banners.length})
              </h3>
            </div>
          </div>

          {loading ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>Đang tải danh sách biểu ngữ...</p>
          ) : banners.length === 0 ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Chưa có biểu ngữ nào. Nhấn &ldquo;+ Thêm biểu ngữ&rdquo; để hiển thị thanh thông báo đầu trang trên Storefront.
            </p>
          ) : (
            <div className="space-y-4">
              {bannersPag.paginatedItems.map((b) => (
                <article
                  key={b.id}
                  className={`rounded-2xl border p-4 ${subCardCls}`}
                >
                  {/* Live Storefront Strip Preview */}
                  <div
                    className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2 text-xs"
                    style={{
                      backgroundColor: b.bgColorHex || '#111111',
                      color: b.textColorHex || '#FFFFFF',
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {b.badgeText ? (
                        <span className="rounded-full border border-current/40 px-2 py-0.5 font-mono text-[10px] font-bold uppercase">
                          {b.badgeText}
                        </span>
                      ) : null}
                      <strong className="font-medium">{b.title}:</strong>
                      <span>{b.message}</span>
                    </div>
                    {b.ctaLabel ? (
                      <span className="underline underline-offset-4">{b.ctaLabel} →</span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 font-mono text-[10px] font-semibold">
                          {BANNER_PLACEMENT_LABEL[b.placement] ?? b.placement}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                            b.isActive ? statusBadgeCls('ACTIVE') : statusBadgeCls('PAUSED')
                          }`}
                        >
                          {b.isActive ? 'ĐANG HIỂN THỊ' : 'TẠM ẨN'}
                        </span>
                        <span className={`font-mono text-[10px] ${mutedCls}`}>
                          Ưu tiên: {b.priority} · {b.dismissible ? 'Cho phép đóng' : 'Cố định'}
                        </span>
                      </div>
                      <p className={`font-mono text-[10.5px] ${mutedCls}`}>
                        Lịch hiển thị: {formatDateTimeVi(b.startsAt)} → {formatDateTimeVi(b.endsAt)}
                        {b.ctaUrl ? ` · Đích: ${b.ctaUrl}` : ''}
                      </p>
                    </div>

                    {canManage ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busyId === `banner-${b.id}`}
                          onClick={() => void handleToggleBannerActive(b)}
                          className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                        >
                          {b.isActive ? 'Tạm ẩn' : 'Bật hiển thị'}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditBanner(b)}
                          className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                        >
                          Sửa
                        </button>
                        {confirmDeleteBannerId === b.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busyId === `banner-del-${b.id}`}
                              onClick={() => void handleDeleteBanner(b)}
                              className="rounded-full bg-[#C81E1E] px-3 py-1 text-[10.5px] font-semibold text-white"
                            >
                              Xác nhận xóa
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteBannerId(null)}
                              className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                            >
                              Hủy
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteBannerId(b.id)}
                            className="rounded-full border border-[#C81E1E]/35 px-3 py-1 text-[11px] text-[#C81E1E] dark:text-rose-300"
                          >
                            Xóa
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                </article>
              ))}
              <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                <PaginationBar
                  page={bannersPag.page}
                  pageSize={bannersPag.pageSize}
                  totalItems={bannersPag.totalItems}
                  onPageChange={bannersPag.setPage}
                  onPageSizeChange={bannersPag.setPageSize}
                  pageSizeOptions={bannersPag.pageSizeOptions}
                  itemLabel="biểu ngữ"
                  loading={loading}
                />
              </div>
            </div>
          )}
        </section>
      ) : null}

      {/* DRAWER 1: CREATE / EDIT CAMPAIGN */}
      <AdminModalShell
        open={campaignModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thiết lập chiến dịch mở bán"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={campaignForm.id ? `Chỉnh sửa: ${campaignForm.name}` : 'Tạo chiến dịch mở bán mới'}
        onClose={() => setCampaignModalOpen(false)}
        onSubmit={handleSaveCampaign}
        submitLabel="Lưu chiến dịch"
        submittingLabel="Đang lưu..."
        submitting={campaignSaving}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className={`rounded-2xl border p-3 text-xs sm:col-span-2 ${subCardCls}`}>
            <p className={`text-[10.5px] font-semibold uppercase tracking-[0.12em] ${secondaryCls}`}>
              Mẫu chiến dịch bán lẻ — Chọn nhanh 1 chạm
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[
                {
                  label: 'Mới Mở Bán -20%',
                  name: 'Mới Mở Bán 7 Ngày — Giảm Ngay -20%',
                  code: 'LAUNCH20',
                  subtitle: 'Áo Thun, Polo & Quần Jeans vừa ra mắt giảm 20% trong 7 ngày đầu · Miễn phí giao hàng từ 50.000₫',
                  cats: 'ao-thun, ao-so-mi, quan-jeans',
                },
                {
                  label: 'Flash Sale Đếm Ngược',
                  name: 'Flash Sale 20H — Săn Ưu Đãi Giờ Vàng',
                  code: 'FLASH20H',
                  subtitle: 'Đếm ngược thời gian thực · Miễn phí giao hàng toàn quốc đơn từ 50.000₫',
                  cats: 'ao-thun, quan-short, giay-dep',
                },
                {
                  label: 'Xả Kho -30%..-63%',
                  name: 'Xả Kho Cuối Mùa — Ưu Đãi -30% Đến -63%',
                  code: 'OUTLET63',
                  subtitle: 'Sản phẩm ưu đãi ≥20% áp dụng đổi cỡ trong 14 ngày trên cùng mã sản phẩm',
                  cats: 'ao-khoac, quan-tay, phu-kien',
                },
                {
                  label: 'Gói Tiết Kiệm 3/5 Món',
                  name: 'Gói Tiết Kiệm — Hộp 3 Món & Hộp 5 Món',
                  code: 'COMBO35',
                  subtitle: 'Mua theo hộp tiết kiệm hơn · Miễn phí giao hàng toàn quốc từ 50.000₫',
                  cats: 'quan-lot-boxer, tat-vo',
                },
              ].map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  onClick={() =>
                    setCampaignForm((prev) => ({
                      ...prev,
                      name: preset.name,
                      slug: prev.id ? prev.slug : slugifyVi(preset.name),
                      code: preset.code,
                      subtitle: preset.subtitle,
                      targetCategorySlugsText: preset.cats,
                    }))
                  }
                  className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:border-[var(--adm-text)]"
                >
                  + {preset.label}
                </button>
              ))}
            </div>
          </div>

          <label className="text-xs">
            <span className={secondaryCls}>Tên chiến dịch *</span>
            <input
              type="text"
              required
              value={campaignForm.name}
              onChange={(e) => {
                const nextName = e.target.value;
                setCampaignForm((prev) => ({
                  ...prev,
                  name: nextName,
                  slug: prev.id ? prev.slug : slugifyVi(nextName),
                }));
              }}
              placeholder="VD: Mở bán Thu Đông — Giảm 20%"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Đường dẫn trang đích (/khuyen-mai/...) *</span>
            <input
              type="text"
              required
              value={campaignForm.slug}
              onChange={(e) => setCampaignForm({ ...campaignForm, slug: e.target.value })}
              placeholder="mo-ban-thu-dong-26"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Mã chiến dịch</span>
            <input
              type="text"
              value={campaignForm.code}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, code: e.target.value.toUpperCase() })
              }
              placeholder="VD: DROP26"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Loại chiến dịch</span>
            <select
              value={campaignForm.type}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, type: e.target.value as CampaignType })
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              {Object.values(CampaignType).map((t) => (
                <option key={t} value={t}>
                  {CAMPAIGN_TYPE_LABEL[t]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Trạng thái</span>
            <select
              value={campaignForm.status}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, status: e.target.value as CampaignStatus })
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              {Object.values(CampaignStatus).map((st) => (
                <option key={st} value={st}>
                  {CAMPAIGN_STATUS_LABEL[st]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Màu chủ đạo</span>
            <div className="mt-1 flex items-center gap-2">
              <input
                type="color"
                value={campaignForm.themeColorHex || '#111111'}
                onChange={(e) =>
                  setCampaignForm({ ...campaignForm, themeColorHex: e.target.value })
                }
                className="h-9 w-10 rounded-lg border border-[var(--adm-border-strong)]"
              />
              <input
                type="text"
                value={campaignForm.themeColorHex}
                onChange={(e) =>
                  setCampaignForm({ ...campaignForm, themeColorHex: e.target.value })
                }
                className={`flex-1 rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </div>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm bắt đầu</span>
            <input
              type="datetime-local"
              value={campaignForm.startsAt}
              onChange={(e) => setCampaignForm({ ...campaignForm, startsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm kết thúc</span>
            <input
              type="datetime-local"
              value={campaignForm.endsAt}
              onChange={(e) => setCampaignForm({ ...campaignForm, endsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Phụ đề / Khẩu hiệu mở bán</span>
            <input
              type="text"
              value={campaignForm.subtitle}
              onChange={(e) => setCampaignForm({ ...campaignForm, subtitle: e.target.value })}
              placeholder="Mới mở bán -20% · Miễn phí giao hàng toàn quốc đơn từ 50.000₫..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Mô tả chiến dịch</span>
            <textarea
              rows={2}
              value={campaignForm.description}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, description: e.target.value })
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>
              Nhóm danh mục mục tiêu · Phân tách bằng dấu phẩy
            </span>
            <input
              type="text"
              value={campaignForm.targetCategorySlugsText}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, targetCategorySlugsText: e.target.value })
              }
              placeholder="ao-thun, ao-so-mi, quan-jeans, giay-dep"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Đường dẫn ảnh bìa chiến dịch</span>
            <input
              type="text"
              value={campaignForm.heroBannerUrl}
              onChange={(e) =>
                setCampaignForm({ ...campaignForm, heroBannerUrl: e.target.value })
              }
              placeholder="/campaigns/promo-flash-sale.webp"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          {isSuperAdmin ? (
            <label className="text-xs sm:col-span-2">
              <span className={secondaryCls}>
                Ngân sách chiến dịch nội bộ (VND · dành riêng {formatRoleLabelVi(Role.SUPER_ADMIN)})
              </span>
              <input
                type="number"
                min={0}
                value={campaignForm.budgetVnd}
                onChange={(e) =>
                  setCampaignForm({ ...campaignForm, budgetVnd: e.target.value })
                }
                placeholder="VD: 50000000"
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>
          ) : null}

          {/* Target SPUs Picker with Real DB Thumbnails */}
          <div className="sm:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={`text-xs ${secondaryCls}`}>
                Sản phẩm trưng bày ({campaignForm.targetProductIds.length} đã chọn)
              </span>
              <input
                type="search"
                value={campaignSpuSearch}
                onChange={(e) => setCampaignSpuSearch(e.target.value)}
                placeholder="Tìm tên sản phẩm..."
                className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
              />
            </div>
            <div className={`mt-2 overflow-hidden rounded-2xl border ${subCardCls}`}>
              <div className="grid gap-1.5 p-2.5 sm:grid-cols-2">
                {campaignSpuPag.paginatedItems.map((prod) => {
                  const checked = campaignForm.targetProductIds.includes(prod.id);
                  const thumbUrl = spuThumbById.get(prod.id);
                  return (
                    <label
                      key={prod.id}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] ${
                        checked
                          ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border-transparent hover:border-[var(--adm-border-strong)]'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setCampaignForm((prev) => ({
                            ...prev,
                            targetProductIds: prev.targetProductIds.includes(prod.id)
                              ? prev.targetProductIds.filter((id) => id !== prod.id)
                              : [...prev.targetProductIds, prod.id],
                          }))
                        }
                        className="accent-[var(--adm-text)]"
                      />
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={prod.name}
                          loading="lazy"
                          className="h-8 w-7 shrink-0 rounded border border-[var(--adm-border)] object-cover"
                        />
                      ) : null}
                      <span className="truncate" title={prod.name}>{prod.name}</span>
                    </label>
                  );
                })}
              </div>
              <PaginationBar
                page={campaignSpuPag.page}
                pageSize={campaignSpuPag.pageSize}
                totalItems={campaignSpuPag.totalItems}
                onPageChange={campaignSpuPag.setPage}
                onPageSizeChange={campaignSpuPag.setPageSize}
                pageSizeOptions={campaignSpuPag.pageSizeOptions}
                itemLabel="sản phẩm"
                compact
              />
            </div>
          </div>
        </div>
      </AdminModalShell>

      {/* DRAWER 2: CREATE / EDIT FLASH SALE */}
      <AdminModalShell
        open={flashModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thiết lập sự kiện Flash Sale"
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        title={flashForm.id ? `Chỉnh sửa Flash Sale: ${flashForm.name}` : 'Tạo khung giờ Flash Sale mới'}
        onClose={() => setFlashModalOpen(false)}
        onSubmit={handleSaveFlashSale}
        submitLabel="Lưu sự kiện Flash Sale"
        submittingLabel="Đang lưu..."
        submitting={flashSaving}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Tên sự kiện Flash Sale *</span>
            <input
              type="text"
              required
              value={flashForm.name}
              onChange={(e) => setFlashForm({ ...flashForm, name: e.target.value })}
              placeholder="VD: Flash Sale 20H — Áo Polo, Quần Jeans & Nước hoa"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Gắn với chiến dịch</span>
            <select
              value={flashForm.campaignId}
              onChange={(e) => setFlashForm({ ...flashForm, campaignId: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">— Độc lập —</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} · {c.name}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Trạng thái</span>
            <select
              value={flashForm.status}
              onChange={(e) => {
                const nextStatus = e.target.value as FlashSaleStatus;
                setFlashForm({
                  ...flashForm,
                  status: nextStatus,
                  notifyEmailOnActive: nextStatus === FlashSaleStatus.ACTIVE,
                });
              }}
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              {Object.values(FlashSaleStatus).map((st) => (
                <option key={st} value={st}>
                  {FLASH_STATUS_LABEL[st]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm bắt đầu *</span>
            <input
              type="datetime-local"
              required
              value={flashForm.startsAt}
              onChange={(e) => setFlashForm({ ...flashForm, startsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm kết thúc *</span>
            <input
              type="datetime-local"
              required
              value={flashForm.endsAt}
              onChange={(e) => setFlashForm({ ...flashForm, endsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>
              Chốt chặn biên lợi nhuận tối thiểu (%)
            </span>
            <input
              type="number"
              min={0}
              max={95}
              step="0.5"
              data-testid="flash-sale-margin-guard-input"
              value={flashForm.minMarginGuardPct}
              onChange={(e) =>
                setFlashForm({
                  ...flashForm,
                  minMarginGuardPct: e.target.value,
                })
              }
              placeholder="VD: 15"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <div
            data-testid="flash-sale-notify-email-box"
            className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${
              flashForm.status === FlashSaleStatus.ACTIVE &&
              flashForm.notifyEmailOnActive
                ? 'border-emerald-500/45 bg-emerald-500/10'
                : subCardCls
            }`}
          >
            <label
              className={`flex items-start gap-2.5 ${
                flashForm.status === FlashSaleStatus.ACTIVE
                  ? 'cursor-pointer'
                  : 'cursor-not-allowed opacity-85'
              }`}
            >
              <input
                type="checkbox"
                data-testid="flash-sale-notify-email-checkbox"
                checked={
                  flashForm.status === FlashSaleStatus.ACTIVE &&
                  flashForm.notifyEmailOnActive
                }
                disabled={flashForm.status !== FlashSaleStatus.ACTIVE}
                onChange={(e) =>
                  setFlashForm({
                    ...flashForm,
                    notifyEmailOnActive: e.target.checked,
                  })
                }
                className="mt-0.5 accent-[var(--adm-text)] disabled:opacity-50"
              />
              <div className="space-y-1">
                <span className="block font-semibold text-[var(--adm-text)]">
                  Gửi email thông báo sự kiện Flash Sale tới khách hàng đăng ký nhận tin ngay khi mở bán
                </span>
                <span className={`block text-[11px] leading-relaxed ${mutedCls}`}>
                  {flashForm.status === FlashSaleStatus.ACTIVE
                    ? 'Tự động bật khi chọn trạng thái Đang chạy — ngay sau khi lưu thành công, hệ thống sẽ gửi thư thông báo khung giờ vàng và danh sách sản phẩm giảm giá tới khách hàng đăng ký nhận tin.'
                    : 'Tự động tắt khi ở trạng thái Đã lên lịch hoặc Đã kết thúc để tránh gửi nhầm sớm. Bạn có thể chuyển sang Đang chạy hoặc bấm nút "Gửi Email" trên thẻ sự kiện khi mở bán.'}
                </span>
              </div>
            </label>
          </div>

          {/* SKU Item Picker with Real DB Photos */}
          <div className={`rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
            <p className={`text-xs font-semibold ${goldTextCls}`}>
              Danh sách biến thể SKU tham gia Flash Sale ({flashForm.items.length})
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={skuPickerSearch}
                onChange={(e) => setSkuPickerSearch(e.target.value)}
                placeholder="Lọc mã SKU / tên sản phẩm..."
                className={`w-48 rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
              />
              <select
                value={selectedSkuToAdd}
                onChange={(e) => setSelectedSkuToAdd(e.target.value)}
                aria-label="Chọn SKU thêm vào Flash Sale"
                className={`min-w-[220px] flex-1 rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="">— Chọn biến thể SKU để thêm —</option>
                {filteredSkuOptions.map((opt) => (
                  <option key={opt.skuId} value={opt.skuId}>
                    {opt.skuCode} · {opt.productName} · {opt.colorName} · Cỡ {opt.sizeCode} —{' '}
                    {FORMAT_VND(opt.priceVnd)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleAddSkuToFlash}
                disabled={!selectedSkuToAdd}
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-45"
              >
                + Thêm SKU
              </button>
            </div>

            <div className="mt-3 space-y-2">
              {flashDraftItemsPag.paginatedItems.map(({ item: it, idx }) => (
                <div
                  key={`${it.skuId}-${idx}`}
                  className="grid grid-cols-1 items-center gap-2 rounded-xl border border-[var(--adm-border)] p-2.5 sm:grid-cols-[1.5fr_1fr_1fr_0.8fr_0.7fr_auto]"
                >
                  <SkuVisualCell
                    skuId={it.skuId}
                    skuCode={it.skuCode}
                    skuLookupMap={skuLookupMap}
                    compact
                  />
                  <label className="text-[10px]">
                    <span className={mutedCls}>Giá gốc (₫)</span>
                    <input
                      type="number"
                      min={0}
                      value={it.originalPriceVnd}
                      onChange={(e) =>
                        setFlashForm((prev) => ({
                          ...prev,
                          items: prev.items.map((row, i) =>
                            i === idx ? { ...row, originalPriceVnd: e.target.value } : row,
                          ),
                        }))
                      }
                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                    />
                  </label>
                  <label className="text-[10px]">
                    <span className={mutedCls}>Giá Flash (₫) *</span>
                    <input
                      type="number"
                      min={0}
                      required
                      value={it.flashPriceVnd}
                      onChange={(e) =>
                        setFlashForm((prev) => ({
                          ...prev,
                          items: prev.items.map((row, i) =>
                            i === idx ? { ...row, flashPriceVnd: e.target.value } : row,
                          ),
                        }))
                      }
                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                    />
                  </label>
                  <label className="text-[10px]">
                    <span className={mutedCls}>Số suất *</span>
                    <input
                      type="number"
                      min={1}
                      required
                      value={it.flashQuota}
                      onChange={(e) =>
                        setFlashForm((prev) => ({
                          ...prev,
                          items: prev.items.map((row, i) =>
                            i === idx ? { ...row, flashQuota: e.target.value } : row,
                          ),
                        }))
                      }
                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                    />
                  </label>
                  <label className="text-[10px]">
                    <span className={mutedCls}>Tối đa / khách</span>
                    <input
                      type="number"
                      min={1}
                      required
                      value={it.perUserLimit}
                      onChange={(e) =>
                        setFlashForm((prev) => ({
                          ...prev,
                          items: prev.items.map((row, i) =>
                            i === idx ? { ...row, perUserLimit: e.target.value } : row,
                          ),
                        }))
                      }
                      className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setFlashForm((prev) => ({
                        ...prev,
                        items: prev.items.filter((_, i) => i !== idx),
                      }))
                    }
                    className="rounded-full border border-rose-500/35 px-2.5 py-1 text-[10px] text-rose-700 dark:text-rose-300"
                  >
                    Xóa
                  </button>
                </div>
              ))}
              {flashForm.items.length === 0 ? (
                <p className={`py-3 text-center text-[11px] ${mutedCls}`}>
                  Chưa chọn SKU nào. Chọn từ danh sách phía trên để gắn hạn mức Flash Sale.
                </p>
              ) : (
                <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
                  <PaginationBar
                    page={flashDraftItemsPag.page}
                    pageSize={flashDraftItemsPag.pageSize}
                    totalItems={flashDraftItemsPag.totalItems}
                    onPageChange={flashDraftItemsPag.setPage}
                    onPageSizeChange={flashDraftItemsPag.setPageSize}
                    pageSizeOptions={flashDraftItemsPag.pageSizeOptions}
                    itemLabel="SKU"
                    compact
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </AdminModalShell>

      {/* DRAWER 3: CREATE / EDIT PROMO BANNER */}
      <AdminModalShell
        open={bannerModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thiết lập biểu ngữ thông báo"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={bannerForm.id ? 'Chỉnh sửa biểu ngữ thông báo' : 'Tạo biểu ngữ thông báo mới'}
        onClose={() => setBannerModalOpen(false)}
        onSubmit={handleSaveBanner}
        submitLabel="Lưu biểu ngữ"
        submittingLabel="Đang lưu..."
        submitting={bannerSaving}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-xs">
            <span className={secondaryCls}>Vị trí hiển thị *</span>
            <select
              value={bannerForm.placement}
              onChange={(e) =>
                setBannerForm({
                  ...bannerForm,
                  placement: e.target.value as PromoBannerPlacement,
                })
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              {Object.values(PromoBannerPlacement).map((p) => (
                <option key={p} value={p}>
                  {BANNER_PLACEMENT_LABEL[p]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Nhãn nổi bật</span>
            <input
              type="text"
              value={bannerForm.badgeText}
              onChange={(e) => setBannerForm({ ...bannerForm, badgeText: e.target.value })}
              placeholder="VD: GIỜ VÀNG 20H"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Tiêu đề biểu ngữ *</span>
            <input
              type="text"
              required
              value={bannerForm.title}
              onChange={(e) => setBannerForm({ ...bannerForm, title: e.target.value })}
              placeholder="VD: Ưu đãi Mở bán Thu Đông 2026"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={secondaryCls}>Thông điệp hiển thị *</span>
            <input
              type="text"
              required
              value={bannerForm.message}
              onChange={(e) => setBannerForm({ ...bannerForm, message: e.target.value })}
              placeholder="Mở bán giảm 20% + Miễn phí vận chuyển toàn quốc cho đơn từ 50.000₫"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Nhãn nút bấm</span>
            <input
              type="text"
              value={bannerForm.ctaLabel}
              onChange={(e) => setBannerForm({ ...bannerForm, ctaLabel: e.target.value })}
              placeholder="Khám phá ngay"
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Đường dẫn khi nhấn</span>
            <input
              type="text"
              value={bannerForm.ctaUrl}
              onChange={(e) => setBannerForm({ ...bannerForm, ctaUrl: e.target.value })}
              placeholder="/khuyen-mai"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Màu nền</span>
            <div className="mt-1 flex items-center gap-2">
              <input
                type="color"
                value={bannerForm.bgColorHex || '#111111'}
                onChange={(e) => setBannerForm({ ...bannerForm, bgColorHex: e.target.value })}
                className="h-9 w-10 rounded-lg border border-[var(--adm-border-strong)]"
              />
              <input
                type="text"
                value={bannerForm.bgColorHex}
                onChange={(e) => setBannerForm({ ...bannerForm, bgColorHex: e.target.value })}
                className={`flex-1 rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </div>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Màu chữ</span>
            <div className="mt-1 flex items-center gap-2">
              <input
                type="color"
                value={bannerForm.textColorHex || '#FFFFFF'}
                onChange={(e) => setBannerForm({ ...bannerForm, textColorHex: e.target.value })}
                className="h-9 w-10 rounded-lg border border-[var(--adm-border-strong)]"
              />
              <input
                type="text"
                value={bannerForm.textColorHex}
                onChange={(e) => setBannerForm({ ...bannerForm, textColorHex: e.target.value })}
                className={`flex-1 rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </div>
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm bắt đầu</span>
            <input
              type="datetime-local"
              value={bannerForm.startsAt}
              onChange={(e) => setBannerForm({ ...bannerForm, startsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thời điểm kết thúc</span>
            <input
              type="datetime-local"
              value={bannerForm.endsAt}
              onChange={(e) => setBannerForm({ ...bannerForm, endsAt: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={secondaryCls}>Thứ tự ưu tiên hiển thị</span>
            <input
              type="number"
              value={bannerForm.priority}
              onChange={(e) => setBannerForm({ ...bannerForm, priority: e.target.value })}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <div className="flex items-end gap-4 pb-2 text-xs">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={bannerForm.isActive}
                onChange={(e) => setBannerForm({ ...bannerForm, isActive: e.target.checked })}
                className="accent-[var(--adm-text)]"
              />
              <span>Bật hiển thị</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={bannerForm.dismissible}
                onChange={(e) =>
                  setBannerForm({ ...bannerForm, dismissible: e.target.checked })
                }
                className="accent-[var(--adm-text)]"
              />
              <span>Cho phép khách đóng</span>
            </label>
          </div>
        </div>
      </AdminModalShell>

      {/* MODAL 4: CONFIRM FLASH SALE EMAIL BROADCAST */}
      <AdminModalShell
        open={Boolean(flashEmailTarget)}
        darkMode={darkMode}
        layout="modal"
        testId="flash-sale-notify-email-modal"
        ariaLabel="Xác nhận gửi email thông báo sự kiện Flash Sale"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Xác nhận gửi Email sự kiện Flash Sale"
        error={flashEmailError}
        onClose={() => {
          if (!flashEmailSending) setFlashEmailTarget(null);
        }}
        onSubmit={handleConfirmSendFlashEmail}
        cancelLabel="Đóng"
        submitLabel="Xác nhận gửi Email ngay"
        submittingLabel="Đang gửi Email..."
        submitting={flashEmailSending}
        submitDisabled={
          flashEmailPreviewLoading ||
          Boolean(flashEmailError) ||
          flashEmailPreviewCount === 0
        }
        submitTestId="confirm-send-flash-sale-email-btn"
      >
        {flashEmailTarget ? (
          <div className="mt-4 space-y-3 text-xs">
            <div className={`space-y-2 rounded-2xl border p-3.5 ${subCardCls}`}>
              <div className="flex items-start justify-between gap-2">
                <span className={mutedCls}>Sự kiện Flash Sale</span>
                <span className="text-right font-semibold text-[var(--adm-text)]">
                  {flashEmailTarget.name}
                  {flashEmailTarget.code ? ` (${flashEmailTarget.code})` : ''}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className={mutedCls}>Trạng thái hiện tại</span>
                <span className="font-medium text-[var(--adm-text)]">
                  {FLASH_STATUS_LABEL[flashEmailTarget.status] ??
                    flashEmailTarget.status}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className={mutedCls}>Sản phẩm giảm giá</span>
                <span className="font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                  {(flashEmailTarget.items ?? []).length} biến thể SKU
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className={mutedCls}>Khung giờ ưu đãi</span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                  {formatDateTimeVi(flashEmailTarget.startsAt)} →{' '}
                  {formatDateTimeVi(flashEmailTarget.endsAt)}
                </span>
              </div>
            </div>

            <div
              data-testid="flash-sale-email-recipient-preview"
              className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-3.5"
            >
              <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                {flashEmailPreviewLoading
                  ? 'Đang kiểm tra số lượng khách hàng đăng ký nhận tin...'
                  : `Dự kiến gửi tới ${flashEmailPreviewCount ?? 0} khách hàng đăng ký nhận tin`}
              </p>
              <p className={`mt-1 text-[11px] leading-relaxed ${mutedCls}`}>
                Thư thông báo được gửi từ <strong>TryVibe Fashion Store</strong>{' '}
                tới các tài khoản khách hàng đang hoạt động có bật nhận email ưu
                đãi, kèm cơ chế tự động chống gửi trùng lặp cho cùng sự kiện.
              </p>
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </div>
  );
}

interface FlashSaleItemsTableProps {
  items: readonly FlashSaleItemDto[];
  skuById: Map<string, SkuOption>;
  skuLookupMap: ReadonlyMap<string, HumanSkuDisplayMeta>;
  tableHeadCls: string;
  mutedCls: string;
  darkMode: boolean;
}

function FlashSaleItemsTable({
  items,
  skuById,
  skuLookupMap,
  tableHeadCls,
  mutedCls,
  darkMode,
}: FlashSaleItemsTableProps) {
  const pag = usePagination(items, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [items.length],
  });

  return (
    <>
      <div className="overflow-x-auto w-full">
        <table className="w-full text-left text-xs">
          <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
            <tr>
              <th className="px-5 py-3">Sản phẩm &amp; Biến thể SKU</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Giá niêm yết</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Giá Flash Sale</th>
              <th className="whitespace-nowrap px-4 py-3 text-center">Giới hạn / Khách</th>
              <th className="whitespace-nowrap px-5 py-3">Tiến độ tiêu thụ suất</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)]">
            {pag.paginatedItems.map((it) => {
              const pct =
                it.flashQuota > 0
                  ? Math.min(100, Math.round((it.flashSold / it.flashQuota) * 100))
                  : 0;
              const discountPct =
                it.originalPriceVnd > 0
                  ? Math.round(
                      ((it.originalPriceVnd - it.flashPriceVnd) /
                        it.originalPriceVnd) *
                        100,
                    )
                  : it.discountPct ?? 0;
              const matchedSku = skuById.get(it.skuId);
              return (
                <tr key={it.id || it.skuId}>
                  <td className="px-5 py-3">
                    <SkuVisualCell
                      skuId={it.skuId}
                      skuCode={it.skuCode || matchedSku?.skuCode}
                      skuLookupMap={skuLookupMap}
                      compact
                    />
                  </td>
                  <td className={`adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono line-through tabular-nums ${mutedCls}`}>
                    {FORMAT_VND(it.originalPriceVnd)}
                  </td>
                  <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                    <span className="font-bold text-rose-500">
                      {FORMAT_VND(it.flashPriceVnd)}
                    </span>
                    {discountPct > 0 ? (
                      <span className="ml-1.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-500">
                        -{discountPct}%
                      </span>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-center font-mono tabular-nums">
                    {it.perUserLimit} / khách
                  </td>
                  <td className="px-5 py-3">
                    <div className="min-w-[180px]">
                      <LiveStreamProgressBar
                        percent={pct}
                        tone={pct >= 90 ? 'crimson' : pct >= 65 ? 'amber' : 'emerald'}
                        height="sm"
                        isDark={darkMode}
                        label={`${it.flashSold} / ${it.flashQuota} suất`}
                        rightText={
                          it.flashSold >= it.flashQuota
                            ? 'HẾT SUẤT'
                            : `Còn ${Math.max(0, it.flashQuota - it.flashSold)}`
                        }
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
            {items.length === 0 ? (
              <tr>
                <td colSpan={5} className={`px-6 py-6 text-center text-xs ${mutedCls}`}>
                  Sự kiện chưa có dòng SKU nào.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <PaginationBar
        page={pag.page}
        pageSize={pag.pageSize}
        totalItems={pag.totalItems}
        onPageChange={pag.setPage}
        onPageSizeChange={pag.setPageSize}
        pageSizeOptions={pag.pageSizeOptions}
        itemLabel="dòng SKU"
        compact
      />
    </>
  );
}
