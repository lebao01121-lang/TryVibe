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
  hasPermission,
  type FlashSaleEventDto,
  type FlashSaleItemDto,
  type MarketingCampaignDto,
  type ProductSpuDto,
  type PromoBannerDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  extractList,
  getAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { emitPortalToast } from '../PortalToastBanner';
import { CampaignMasterWorkspacePanel } from './campaigns/CampaignMasterWorkspacePanel';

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
  status: FlashSaleStatus;
  startsAt: string;
  endsAt: string;
  items: FlashSaleDraftItem[];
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

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

function slugifyVi(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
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

const CAMPAIGN_TYPE_LABEL: Record<CampaignType, string> = {
  [CampaignType.SEASONAL_DROP]: 'Mở bán Theo Mùa (Seasonal Drop)',
  [CampaignType.FLASH_SALE]: 'Flash Sale Giờ Vàng',
  [CampaignType.CLEARANCE]: 'Xả kho Cuối Mùa (Clearance)',
  [CampaignType.KOL_COLLAB]: 'Hợp tác KOL / Lookbook',
  [CampaignType.VIP_PRIVATE]: 'Ưu đãi Riêng VIP',
};

const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  [CampaignStatus.DRAFT]: 'Bản nháp',
  [CampaignStatus.SCHEDULED]: 'Đã lên lịch',
  [CampaignStatus.ACTIVE]: 'Đang diễn ra',
  [CampaignStatus.PAUSED]: 'Tạm dừng',
  [CampaignStatus.ENDED]: 'Đã kết thúc',
};

const FLASH_STATUS_LABEL: Record<FlashSaleStatus, string> = {
  [FlashSaleStatus.SCHEDULED]: 'Sắp diễn ra',
  [FlashSaleStatus.ACTIVE]: 'Đang mở bán (LIVE)',
  [FlashSaleStatus.ENDED]: 'Đã kết thúc',
  [FlashSaleStatus.CANCELLED]: 'Đã hủy',
};

const BANNER_PLACEMENT_LABEL: Record<PromoBannerPlacement, string> = {
  [PromoBannerPlacement.TOPBAR_ANNOUNCEMENT]: 'Thanh Thông báo Đỉnh trang (Topbar)',
  [PromoBannerPlacement.HERO_POPUP]: 'Popup Mở bán (Hero Popup)',
  [PromoBannerPlacement.COLLECTION_RIBBON]: 'Dải ruy-băng Bộ sưu tập (Ribbon)',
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
  themeColorHex: '#B08A4A',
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
  status: FlashSaleStatus.SCHEDULED,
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
  bgColorHex: '#1C1410',
  textColorHex: '#EBCF8F',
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
      hasPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE),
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

  // Banner Modal
  const [bannerModalOpen, setBannerModalOpen] = useState(false);
  const [bannerForm, setBannerForm] = useState<BannerFormState>(EMPTY_BANNER_FORM);
  const [bannerSaving, setBannerSaving] = useState(false);
  const [confirmDeleteBannerId, setConfirmDeleteBannerId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [campRes, flashRes, bannerRes, prodRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/campaigns'),
      adminFetch<unknown>('/api/v1/admin/flash-sales'),
      adminFetch<unknown>('/api/v1/admin/promo-banners'),
      adminFetch<unknown>('/api/v1/admin/products?limit=100'),
    ]);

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
    const out: SkuOption[] = [];
    for (const prod of products) {
      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const v of variants) {
        const skus = Array.isArray(v.skus) ? v.skus : [];
        for (const sku of skus) {
          out.push({
            skuId: sku.id,
            skuCode: sku.skuCode,
            productId: prod.id,
            productName: prod.name,
            colorName: v.colorName,
            sizeCode: sku.sizeCode,
            priceVnd: sku.salePriceVnd || sku.basePriceVnd || 0,
          });
        }
      }
    }
    return out;
  }, [products]);

  const skuById = useMemo(() => {
    const map = new Map<string, SkuOption>();
    skuOptions.forEach((opt) => map.set(opt.skuId, opt));
    return map;
  }, [skuOptions]);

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
  const flashSalesPag = usePagination(flashSales, {
    defaultPageSize: 10,
    resetDeps: [section],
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
      themeColorHex: c.themeColorHex ?? '#B08A4A',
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
        message: 'Vui lòng nhập Tên chiến dịch và Đường dẫn slug.',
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
      themeColorHex: campaignForm.themeColorHex.trim() || '#B08A4A',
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
        title: isEdit ? 'CẬP NHẬT CHIẾN DỊCH' : 'TẠO CHIẾN DỊCH MỚI',
        message: `Đã lưu chiến dịch "${campaignForm.name}" (/khuyen-mai/${slug}).`,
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
    setFlashForm({
      id: fs.id,
      campaignId: fs.campaignId ?? '',
      code: fs.code ?? '',
      name: fs.name,
      description: fs.description ?? '',
      bannerUrl: fs.bannerUrl ?? '',
      status: fs.status,
      startsAt: toLocalDateTimeInput(fs.startsAt),
      endsAt: toLocalDateTimeInput(fs.endsAt),
      items: (fs.items ?? []).map((it) => ({
        productId: it.productId,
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

    const payload = {
      campaignId: flashForm.campaignId || null,
      code: flashForm.code.trim().toUpperCase() || undefined,
      name: flashForm.name.trim(),
      description: flashForm.description.trim() || null,
      bannerUrl: flashForm.bannerUrl.trim() || null,
      status: flashForm.status,
      startsAt: startsIso,
      endsAt: endsIso,
      items: flashForm.items.map((it, idx) => ({
        productId: it.productId,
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
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/flash-sales/${encodeURIComponent(flashForm.id!)}`
        : '/api/v1/admin/flash-sales',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setFlashSaving(false);

    if (res.ok) {
      setFlashModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT FLASH SALE' : 'TẠO SỰ KIỆN FLASH SALE',
        message: `Đã lưu Flash Sale "${flashForm.name}" với ${flashForm.items.length} SKU giới hạn suất.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU FLASH SALE THẤT BẠI',
        message: res.error?.message || 'Không thể lưu sự kiện Flash Sale.',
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
      bgColorHex: b.bgColorHex ?? '#1C1410',
      textColorHex: b.textColorHex ?? '#EBCF8F',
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
      bgColorHex: bannerForm.bgColorHex.trim() || '#1C1410',
      textColorHex: bannerForm.textColorHex.trim() || '#EBCF8F',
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

  const statusBadgeCls = (status: string): string => {
    if (status === 'ACTIVE') {
      return darkMode
        ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
        : 'border-[#2E6B47]/35 bg-[#EBF9F1] text-[#1E4B32]';
    }
    if (status === 'SCHEDULED') {
      return darkMode
        ? 'border-sky-400/45 bg-sky-950/55 text-sky-300'
        : 'border-sky-600/35 bg-sky-50 text-sky-900';
    }
    if (status === 'PAUSED' || status === 'DRAFT') {
      return darkMode
        ? 'border-amber-500/40 bg-amber-950/50 text-amber-300'
        : 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]';
    }
    return darkMode
      ? 'border-[#7A6A5B]/40 bg-[#261E19] text-[#B4A391]'
      : 'border-[#7A6A5B]/35 bg-[#F4EBDA]/65 text-[#5C4B41]';
  };

  return (
    <div data-testid="campaigns-flash-sale-tab" className="space-y-6">
      {/* Header & KPI Strip */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Marketing &amp; Growth Engine · Atomic Flash Sale &amp; Merchandising
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Chiến dịch Mở bán, Flash Sale &amp; Biểu ngữ Storefront
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Điều phối lịch chiến dịch theo mùa, khung giờ Flash Sale khóa suất nguyên tử (chống
              bán vượt tồn kho 0% oversell) và thanh thông báo đỉnh trang đồng bộ Storefront.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs transition-colors hover:bg-[#B08A4A]/10 disabled:opacity-50"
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
                className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.14em] transition-opacity hover:opacity-90 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {section === 'campaigns' || section === 'workspace'
                  ? '+ Tạo Chiến dịch'
                  : section === 'flash-sales'
                    ? '+ Tạo Flash Sale'
                    : '+ Tạo Biểu ngữ'}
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
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Chiến dịch đang chạy
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-3xl font-semibold">
              <AnimatedTelemetryNumber value={kpis.activeCampaigns} />
              <span className={`ml-1.5 text-sm font-normal ${mutedCls}`}>
                / {kpis.totalCampaigns}
              </span>
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Trang đích /khuyen-mai/[slug]
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Flash Sale LIVE
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-3xl font-semibold text-rose-500">
              <AnimatedTelemetryNumber value={kpis.activeFlash} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Tổng {flashSales.length} sự kiện Flash Sale
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Suất Flash Sale đã bán
            </p>
            <p className={`adm-tabular mt-1.5 font-mono text-3xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber value={kpis.totalFlashSold} />
              <span className={`ml-1 text-sm font-normal ${mutedCls}`}>
                / {kpis.totalFlashQuota}
              </span>
            </p>
            <div className="mt-2">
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

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Biểu ngữ đang bật
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-3xl font-semibold text-emerald-500">
              <AnimatedTelemetryNumber value={kpis.activeBanners} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Topbar · Hero Popup · Ribbon
            </p>
          </div>
        </div>

        {/* Sub-tab Switcher */}
        <div className="mt-5 flex flex-wrap gap-2">
          {(
            [
              ['campaigns', `1. Chiến dịch Mở bán (${campaigns.length})`],
              ['workspace', '2. Master Workspace · Hero Stage & True Net ROAS'],
              ['flash-sales', `3. Flash Sale & Suất SKU (${flashSales.length})`],
              ['banners', `4. Biểu ngữ & Topbar (${banners.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`marketing-subtab-${key}`}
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
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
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
                      ? darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/30'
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
                placeholder="Tìm mã, tên, slug..."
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
              {campaignsPag.paginatedItems.map((camp) => (
                <article
                  key={camp.id}
                  className={`flex flex-col justify-between gap-3 rounded-2xl border p-5 ${subCardCls}`}
                >
                  <div>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[#EBCF8F]">
                            {camp.code}
                          </span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeCls(camp.status)}`}
                          >
                            {CAMPAIGN_STATUS_LABEL[camp.status] ?? camp.status}
                          </span>
                        </div>
                        <h3 className="font-editorial mt-2 text-2xl leading-tight">{camp.name}</h3>
                        <p className={`mt-0.5 font-mono text-[10.5px] ${goldTextCls}`}>
                          /khuyen-mai/{camp.slug} · {CAMPAIGN_TYPE_LABEL[camp.type] ?? camp.type}
                        </p>
                      </div>
                      {camp.themeColorHex ? (
                        <span
                          title={`Theme ${camp.themeColorHex}`}
                          className="h-6 w-6 shrink-0 rounded-full border border-[#B08A4A]/45"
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
                          className="rounded-full border border-[#B08A4A]/35 px-2 py-0.5 font-mono text-[10px]"
                        >
                          #{cat}
                        </span>
                      ))}
                      {(camp.targetProductIds?.length ?? 0) > 0 ? (
                        <span className={`rounded-full bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[10px] ${goldTextCls}`}>
                          {camp.targetProductIds.length} SPU đích
                        </span>
                      ) : null}
                      {isSuperAdmin && typeof camp.budgetVnd === 'number' && camp.budgetVnd > 0 ? (
                        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-500">
                          Ngân sách: {FORMAT_VND(camp.budgetVnd)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {canManage ? (
                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#B08A4A]/20 pt-3">
                      <button
                        type="button"
                        data-testid={`open-campaign-workspace-${camp.id}`}
                        onClick={() => {
                          setSelectedWorkspaceCampaignId(camp.id);
                          setSection('workspace');
                        }}
                        className="rounded-full border border-[#B08A4A] bg-[#B08A4A]/15 px-3 py-1 text-[11px] font-semibold text-[#8A672C] hover:bg-[#B08A4A]/25 dark:text-[#EBCF8F]"
                      >
                        Hero Stage &amp; Workspace ROAS
                      </button>
                      <button
                        type="button"
                        disabled={busyId === `camp-${camp.id}`}
                        onClick={() => void handleToggleCampaignStatus(camp)}
                        className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px] disabled:opacity-50"
                      >
                        {camp.status === CampaignStatus.ACTIVE ? 'Tạm dừng' : 'Kích hoạt'}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditCampaign(camp)}
                        className={`rounded-full px-3.5 py-1 text-[11px] font-medium ${
                          darkMode
                            ? 'bg-[#EBCF8F] text-[#1C1410]'
                            : 'bg-[#1C1410] text-[#EBCF8F]'
                        }`}
                      >
                        Chỉnh sửa
                      </button>
                    </div>
                  ) : null}
                </article>
              ))}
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
          {loading ? (
            <div className={`rounded-3xl border p-8 text-center text-xs ${cardCls} ${mutedCls}`}>
              Đang tải sự kiện Flash Sale...
            </div>
          ) : flashSales.length === 0 ? (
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
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 p-6">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeCls(fs.status)}`}
                        >
                          {FLASH_STATUS_LABEL[fs.status] ?? fs.status}
                        </span>
                        {fs.code ? (
                          <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] text-[#EBCF8F]">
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
                      {canManage ? (
                        <button
                          type="button"
                          onClick={() => openEditFlashSale(fs)}
                          className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-xs font-medium hover:bg-[#B08A4A]/10"
                        >
                          Sửa khung giờ &amp; SKU
                        </button>
                      ) : null}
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
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Storefront Promo Banners · /api/v1/admin/promo-banners
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Thanh Thông báo &amp; Biểu ngữ Khuyến mãi ({banners.length})
              </h3>
            </div>
          </div>

          {loading ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>Đang tải danh sách biểu ngữ...</p>
          ) : banners.length === 0 ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Chưa có biểu ngữ nào. Nhấn &ldquo;+ Tạo Biểu ngữ&rdquo; để hiển thị Announcement Bar trên
              Storefront.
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
                      backgroundColor: b.bgColorHex || '#1C1410',
                      color: b.textColorHex || '#EBCF8F',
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
                        <span className="rounded-full border border-[#B08A4A]/40 px-2.5 py-0.5 font-mono text-[10px] font-semibold">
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
                          className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px]"
                        >
                          {b.isActive ? 'Tạm ẩn' : 'Bật hiển thị'}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditBanner(b)}
                          className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px]"
                        >
                          Sửa
                        </button>
                        {confirmDeleteBannerId === b.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busyId === `banner-del-${b.id}`}
                              onClick={() => void handleDeleteBanner(b)}
                              className="rounded-full bg-[#8B2E2E] px-3 py-1 text-[10.5px] font-semibold text-white"
                            >
                              Xác nhận xóa
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteBannerId(null)}
                              className="rounded-full border border-[#B08A4A]/40 px-2.5 py-1 text-[10.5px]"
                            >
                              Hủy
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteBannerId(b.id)}
                            className="rounded-full border border-[#8B2E2E]/45 px-3 py-1 text-[11px] text-[#8B2E2E] dark:text-rose-300"
                          >
                            Xóa
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                </article>
              ))}
              <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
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

      {/* MODAL 1: CREATE / EDIT CAMPAIGN */}
      {campaignModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thiết lập Chiến dịch Marketing"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveCampaign}
            className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>Marketing Campaign Scheduler</p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {campaignForm.id ? `Chỉnh sửa: ${campaignForm.name}` : 'Tạo Chiến dịch Mở bán Mới'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setCampaignModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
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
                  placeholder="VD: Bộ Sưu Tập Thu Đông Drop 26"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Slug URL (/khuyen-mai/...) *</span>
                <input
                  type="text"
                  required
                  value={campaignForm.slug}
                  onChange={(e) => setCampaignForm({ ...campaignForm, slug: e.target.value })}
                  placeholder="drop-thu-dong-26"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Mã chiến dịch (Code)</span>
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
                <span className={secondaryCls}>Màu chủ đạo (Theme Hex)</span>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    value={campaignForm.themeColorHex || '#B08A4A'}
                    onChange={(e) =>
                      setCampaignForm({ ...campaignForm, themeColorHex: e.target.value })
                    }
                    className="h-9 w-10 rounded-lg border border-[#B08A4A]/40"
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
                <span className={secondaryCls}>Bắt đầu (startsAt)</span>
                <input
                  type="datetime-local"
                  value={campaignForm.startsAt}
                  onChange={(e) => setCampaignForm({ ...campaignForm, startsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kết thúc (endsAt)</span>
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
                  placeholder="Lụa tơ tằm Bảo Lộc & kỹ thuật may đo thủ công..."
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
                  Nhóm danh mục mục tiêu (phân tách bằng dấu phẩy — đồng bộ tín hiệu nhu cầu cho
                  Partner Portal)
                </span>
                <input
                  type="text"
                  value={campaignForm.targetCategorySlugsText}
                  onChange={(e) =>
                    setCampaignForm({ ...campaignForm, targetCategorySlugsText: e.target.value })
                  }
                  placeholder="ao-so-mi-lua, dam-da-tiec, blazer-may-do"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Ảnh Hero Banner URL</span>
                <input
                  type="text"
                  value={campaignForm.heroBannerUrl}
                  onChange={(e) =>
                    setCampaignForm({ ...campaignForm, heroBannerUrl: e.target.value })
                  }
                  placeholder="https://..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {isSuperAdmin ? (
                <label className="text-xs sm:col-span-2">
                  <span className={secondaryCls}>
                    Ngân sách Marketing nội bộ (VND · chỉ {formatRoleLabelVi(Role.SUPER_ADMIN)} xem/sửa)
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

              {/* Target SPUs Picker */}
              <div className="sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`text-xs ${secondaryCls}`}>
                    Sản phẩm SPU trưng bày ({campaignForm.targetProductIds.length} đã chọn)
                  </span>
                  <input
                    type="search"
                    value={campaignSpuSearch}
                    onChange={(e) => setCampaignSpuSearch(e.target.value)}
                    placeholder="Tìm SPU..."
                    className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
                  />
                </div>
                <div className={`mt-2 overflow-hidden rounded-2xl border ${subCardCls}`}>
                  <div className="grid gap-1.5 p-2.5 sm:grid-cols-2">
                    {campaignSpuPag.paginatedItems.map((prod) => {
                      const checked = campaignForm.targetProductIds.includes(prod.id);
                      return (
                        <label
                          key={prod.id}
                          className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] ${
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
                            onChange={() =>
                              setCampaignForm((prev) => ({
                                ...prev,
                                targetProductIds: prev.targetProductIds.includes(prod.id)
                                  ? prev.targetProductIds.filter((id) => id !== prod.id)
                                  : [...prev.targetProductIds, prod.id],
                              }))
                            }
                            className="accent-[#B08A4A]"
                          />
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
                    itemLabel="sản phẩm SPU"
                    compact
                  />
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2.5 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setCampaignModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={campaignSaving}
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {campaignSaving ? 'Đang lưu...' : 'Lưu Chiến dịch'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL 2: CREATE / EDIT FLASH SALE */}
      {flashModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thiết lập Sự kiện Flash Sale"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveFlashSale}
            className={`max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>Atomic Flash Sale Event Builder</p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {flashForm.id ? `Chỉnh sửa Flash Sale: ${flashForm.name}` : 'Tạo Khung Giờ Flash Sale'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setFlashModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Tên sự kiện Flash Sale *</span>
                <input
                  type="text"
                  required
                  value={flashForm.name}
                  onChange={(e) => setFlashForm({ ...flashForm, name: e.target.value })}
                  placeholder="VD: Flash Sale 20H — Áo Dài & Lụa Cao Cấp"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Gắn với Chiến dịch (tùy chọn)</span>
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
                  onChange={(e) =>
                    setFlashForm({ ...flashForm, status: e.target.value as FlashSaleStatus })
                  }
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
                <span className={secondaryCls}>Bắt đầu (startsAt) *</span>
                <input
                  type="datetime-local"
                  required
                  value={flashForm.startsAt}
                  onChange={(e) => setFlashForm({ ...flashForm, startsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kết thúc (endsAt) *</span>
                <input
                  type="datetime-local"
                  required
                  value={flashForm.endsAt}
                  onChange={(e) => setFlashForm({ ...flashForm, endsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* SKU Item Picker */}
              <div className={`rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
                <p className={`text-xs font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                  Danh sách SKU tham gia Flash Sale ({flashForm.items.length})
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
                        {opt.skuCode} · {opt.productName} ({opt.colorName}/{opt.sizeCode}) —{' '}
                        {FORMAT_VND(opt.priceVnd)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleAddSkuToFlash}
                    disabled={!selectedSkuToAdd}
                    className="rounded-full bg-[#B08A4A] px-4 py-1.5 text-xs font-semibold text-[#16100C] disabled:opacity-45"
                  >
                    + Thêm SKU
                  </button>
                </div>

                <div className="mt-3 space-y-2">
                  {flashDraftItemsPag.paginatedItems.map(({ item: it, idx }) => (
                    <div
                      key={`${it.skuId}-${idx}`}
                      className="grid grid-cols-1 items-center gap-2 rounded-xl border border-[#B08A4A]/25 p-2.5 sm:grid-cols-[1.3fr_1fr_1fr_0.8fr_0.7fr_auto]"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs font-bold" title={it.skuCode}>{it.skuCode}</p>
                        <p
                          className={`truncate text-[10px] ${mutedCls}`}
                          title={skuById.get(it.skuId)?.productName || it.productId}
                        >
                          {skuById.get(it.skuId)?.productName || it.productId}
                        </p>
                      </div>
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
                        <span className={mutedCls}>Suất (Quota) *</span>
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
                        <span className={mutedCls}>Max/Khách</span>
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
                        className="rounded-full border border-[#8B2E2E]/45 px-2.5 py-1 text-[10px] text-[#8B2E2E] dark:text-rose-300"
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
                    <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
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

            <div className="mt-6 flex justify-end gap-2.5 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setFlashModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={flashSaving}
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {flashSaving ? 'Đang lưu...' : 'Lưu Sự kiện Flash Sale'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL 3: CREATE / EDIT PROMO BANNER */}
      {bannerModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thiết lập Biểu ngữ Storefront"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveBanner}
            className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>Storefront Promo Banner</p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {bannerForm.id ? 'Chỉnh sửa Biểu ngữ' : 'Tạo Biểu ngữ / Announcement Bar'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setBannerModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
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
                <span className={secondaryCls}>Nhãn ngắn (Badge)</span>
                <input
                  type="text"
                  value={bannerForm.badgeText}
                  onChange={(e) => setBannerForm({ ...bannerForm, badgeText: e.target.value })}
                  placeholder="VD: FLASH SALE 20H"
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
                  placeholder="Giảm thêm 15% + Miễn phí vận chuyển cho đơn từ 2.000.000₫"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Nhãn nút CTA</span>
                <input
                  type="text"
                  value={bannerForm.ctaLabel}
                  onChange={(e) => setBannerForm({ ...bannerForm, ctaLabel: e.target.value })}
                  placeholder="Khám phá ngay"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đường dẫn đích CTA</span>
                <input
                  type="text"
                  value={bannerForm.ctaUrl}
                  onChange={(e) => setBannerForm({ ...bannerForm, ctaUrl: e.target.value })}
                  placeholder="/khuyen-mai"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Màu nền (bgColorHex)</span>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    value={bannerForm.bgColorHex || '#1C1410'}
                    onChange={(e) => setBannerForm({ ...bannerForm, bgColorHex: e.target.value })}
                    className="h-9 w-10 rounded-lg border border-[#B08A4A]/40"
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
                <span className={secondaryCls}>Màu chữ (textColorHex)</span>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    value={bannerForm.textColorHex || '#EBCF8F'}
                    onChange={(e) => setBannerForm({ ...bannerForm, textColorHex: e.target.value })}
                    className="h-9 w-10 rounded-lg border border-[#B08A4A]/40"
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
                <span className={secondaryCls}>Bắt đầu (startsAt)</span>
                <input
                  type="datetime-local"
                  value={bannerForm.startsAt}
                  onChange={(e) => setBannerForm({ ...bannerForm, startsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kết thúc (endsAt)</span>
                <input
                  type="datetime-local"
                  value={bannerForm.endsAt}
                  onChange={(e) => setBannerForm({ ...bannerForm, endsAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Độ ưu tiên (số lớn hơn đứng trước)</span>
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
                    className="accent-[#B08A4A]"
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
                    className="accent-[#B08A4A]"
                  />
                  <span>Cho phép khách đóng</span>
                </label>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2.5 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setBannerModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={bannerSaving}
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {bannerSaving ? 'Đang lưu...' : 'Lưu Biểu ngữ'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}

interface FlashSaleItemsTableProps {
  items: readonly FlashSaleItemDto[];
  skuById: Map<string, SkuOption>;
  tableHeadCls: string;
  mutedCls: string;
  darkMode: boolean;
}

function FlashSaleItemsTable({
  items,
  skuById,
  tableHeadCls,
  mutedCls,
  darkMode,
}: FlashSaleItemsTableProps) {
  const pag = usePagination(items, { defaultPageSize: 10 });

  return (
    <>
      <div className="overflow-x-auto w-full">
        <table className="w-full text-left text-xs">
          <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
            <tr>
              <th className="px-5 py-3">SKU &amp; Sản phẩm</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Giá niêm yết</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Giá Flash Sale</th>
              <th className="whitespace-nowrap px-4 py-3 text-center">Giới hạn / Khách</th>
              <th className="whitespace-nowrap px-5 py-3">Tiến độ Suất (flash_sold / flash_quota)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#B08A4A]/15">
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
              const prodDesc = `${it.productName || matchedSku?.productName || it.productId}${
                it.sizeCode || matchedSku?.sizeCode
                  ? ` · Size ${it.sizeCode || matchedSku?.sizeCode}`
                  : ''
              }${
                it.colorName || matchedSku?.colorName
                  ? ` · ${it.colorName || matchedSku?.colorName}`
                  : ''
              }`;
              return (
                <tr key={it.id || it.skuId}>
                  <td className="px-5 py-3">
                    <span className="whitespace-nowrap font-mono text-[11px] font-bold">
                      {it.skuCode || matchedSku?.skuCode || it.skuId.slice(0, 12)}
                    </span>
                    <p className={`max-w-[260px] truncate text-[11px] ${mutedCls}`} title={prodDesc}>
                      {prodDesc}
                    </p>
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
