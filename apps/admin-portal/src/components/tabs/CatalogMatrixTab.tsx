'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  ExchangePolicy,
  FitType,
  GARMENT_MODEL_3D_MAX_SIZE_BYTES,
  Gender,
  MediaAssetType,
  OutfitSlot,
  Permission,
  ProductStatus,
  Role,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  WarrantyPolicy,
  YAME_CANONICAL_FIT_CODES,
  YAME_FIT_LABELS_VI,
  canReadCostPrice,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  normalizeYaMeFitType,
  resolveYaMeItemPolicy,
  sortByNaturalSizeOrder,
  type BrandDto,
  type BrandProductLineDto,
  type CategoryDto,
  type MediaAssetDto,
  type SizeMeasurementRow,
  type SkuDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import { canAccessAdminTab } from '@/lib/admin-navigation';
import {
  adminFetch,
  buildStorefrontLiveUrl,
  extractList,
  getAdminSession,
  hasAdminPermission,
  normalizeAdminMediaUrl,
  type AdminStoredSession,
} from '@/lib/api-client';
import { formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../AdminModalShell';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import { BrandProductLineManagerPanel } from './catalog/BrandProductLineManagerPanel';
import {
  CatalogProductEditAndVariantDrawers,
  isPerfumeCategorySlug,
  type ProductEditFormState,
  type SizeChartSummaryOption,
  type VariantCreateFormState,
} from './catalog/CatalogProductEditAndVariantDrawers';
import { ChannelListingsModalPanel } from './catalog/ChannelListingsModalPanel';
import {
  buildOrderedCategoryHierarchy,
  formatStylingMetaErrorVi,
  getGenderAffinityBadgeVi,
  getOutfitSlotBadgeVi,
  getProductMissingStylingReasonsVi,
  isProductMissingStylingOrFabric,
  sortDesignLinesCanonically,
  suggestProductStylingMeta,
  type AdminCategoryWithCount,
  type CatalogProductWithStylingMeta,
} from './catalog/catalog-styling-meta-utils';
import { GlbMiniOrbitPreview } from './catalog/GlbMiniOrbitPreview';
import {
  ModelStylingFabricSection,
  type StylingDrawerState,
  type StylingMetaDraftState,
} from './catalog/ModelStylingFabricSection';
import {
  ProductSizeMeasurementsSection,
  parseSizeChartOptionRows,
  serializeSizeMeasurementsOverridePayload,
} from './catalog/ProductSizeMeasurementsSection';
import {
  ProductExpandedSkuMatrixTable,
  SpuPrimaryMediaFields,
  SpuYaMePolicyFields,
} from './catalog/ProductSkuMatrixAndReviewsPanels';
import { CategorySizeChartTab } from './CategorySizeChartTab';

export type CatalogWorkspaceSubTab =
  | 'PRODUCTS'
  | 'BRAND_LINES'
  | 'CHANNEL_LISTINGS'
  | 'CATEGORIES';

export type CatalogFocusedPage = 'PRODUCTS' | 'TAXONOMY' | 'CHANNEL_LISTINGS';

export interface CatalogMatrixNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface CatalogMatrixTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  initialSubTab?: CatalogWorkspaceSubTab;
  focusedPage?: CatalogFocusedPage;
  onNotify?: (payload: CatalogMatrixNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

interface PaginationState {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

const QUICK_CREATE_SIZE_CHOICES: readonly SizeCode[] = [
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
  SizeCode.XXL,
  SizeCode.W28,
  SizeCode.W29,
  SizeCode.W30,
  SizeCode.W31,
  SizeCode.W32,
  SizeCode.W34,
  SizeCode.W36,
  SizeCode.EU39,
  SizeCode.EU40,
  SizeCode.EU41,
  SizeCode.EU42,
  SizeCode.EU43,
  SizeCode.EU44,
  SizeCode.FREESIZE,
];

function cleanDisplayColorName(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+YaMe$/i, '').trim() || 'Mặc định';
}

function summarizeSizeRange(sizeCodes: readonly string[]): string {
  const unique = sortByNaturalSizeOrder(
    Array.from(new Set(sizeCodes.map((s) => s.trim()).filter(Boolean))),
    (code) => code,
  );
  if (unique.length === 0) return 'Chưa gắn cỡ';
  if (unique.length === 1) return unique[0]!;
  return `${unique[0]}–${unique[unique.length - 1]}`;
}

function computeYaMeMsrpPricing(rawVnd: number) {
  const base =
    Number.isFinite(rawVnd) && rawVnd > 0 ? Math.round(rawVnd) : 197_000;
  const msrp7k = Math.max(17_000, Math.floor(base / 10_000) * 10_000 + 7_000);
  return {
    is7kEnding: base % 10_000 === 7_000,
    msrp7k,
    baseline5Pct: Math.round((msrp7k * 0.95) / 1000) * 1000,
    launch20Pct: Math.round((msrp7k * 0.8) / 1000) * 1000,
  };
}

interface SpuGlbModelUploadCardProps {
  testIdPrefix: 'create-spu' | 'edit-spu';
  model3dUrl: string | null;
  uploading: boolean;
  disabled: boolean;
  className?: string;
  subCardCls: string;
  goldTextCls: string;
  onUploadFile: (file: File) => void;
  onClear: () => void;
}

function SpuGlbModelUploadCard({
  testIdPrefix,
  model3dUrl,
  uploading,
  disabled,
  className = '',
  subCardCls,
  goldTextCls,
  onUploadFile,
  onClear,
}: SpuGlbModelUploadCardProps) {
  return (
    <div
      data-testid={`${testIdPrefix}-glb-section`}
      className={`space-y-3 rounded-2xl border p-3.5 text-xs ${subCardCls} ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={`font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}
          >
            ✦ Mô Hình 3D Trang Phục (.glb ≤ 15MB · Gương 3D 60 FPS)
          </span>
          <span
            data-testid={`${testIdPrefix}-glb-status-pill`}
            title={model3dUrl ?? undefined}
            className={`max-w-[260px] truncate rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${
              model3dUrl
                ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
            }`}
          >
            {model3dUrl ?? 'Chưa gắn tệp .glb (dùng lưới 3D tự động)'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <label className="cursor-pointer rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:opacity-85">
            {uploading
              ? 'Đang tải .glb...'
              : model3dUrl
                ? 'Đổi tệp .glb'
                : 'Tải lên .glb (≤ 15MB)'}
            <input
              type="file"
              data-testid={`${testIdPrefix}-glb-file-input`}
              accept=".glb,model/gltf-binary"
              disabled={disabled}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) onUploadFile(f);
              }}
              className="hidden"
            />
          </label>
          {model3dUrl ? (
            <button
              type="button"
              data-testid={`${testIdPrefix}-glb-clear-btn`}
              onClick={onClear}
              className="rounded-full border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-700 dark:text-rose-300"
            >
              Gỡ .glb
            </button>
          ) : null}
        </div>
      </div>
      {model3dUrl ? (
        <div className="max-w-xs">
          <GlbMiniOrbitPreview url={model3dUrl} />
        </div>
      ) : null}
    </div>
  );
}

export function CatalogMatrixTab({
  roles: rolesProp,
  session: sessionProp,
  mfaVerified,
  darkMode = false,
  initialSubTab,
  focusedPage,
  onNotify,
  onRefreshOverview,
}: CatalogMatrixTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const showCostPrice = canReadCostPrice(roles);
  const canWriteCatalog = hasAdminPermission(
    roles,
    Permission.CATALOG_PRODUCT_WRITE,
  );
  const canSeeCategoriesSubTab = useMemo(
    () => canAccessAdminTab(roles, 'categories'),
    [roles],
  );

  const notify = useCallback(
    (payload: CatalogMatrixNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [catalogSubTab, setCatalogSubTab] = useState<CatalogWorkspaceSubTab>(
    initialSubTab === 'CATEGORIES' && !canSeeCategoriesSubTab
      ? 'PRODUCTS'
      : (initialSubTab ?? 'PRODUCTS'),
  );
  const [taxonomySection, setTaxonomySection] = useState<
    'CATEGORIES' | 'BRANDS' | 'DESIGN_LINES' | 'SIZE_CHARTS'
  >(
    initialSubTab === 'BRAND_LINES' || !canSeeCategoriesSubTab
      ? 'BRANDS'
      : 'CATEGORIES',
  );
  const [taxonomyBrandFilterId, setTaxonomyBrandFilterId] = useState<
    string | undefined
  >(undefined);

  useEffect(() => {
    if (initialSubTab) {
      setCatalogSubTab(
        initialSubTab === 'CATEGORIES' && !canSeeCategoriesSubTab
          ? 'PRODUCTS'
          : initialSubTab,
      );
      if (initialSubTab === 'BRAND_LINES') {
        setTaxonomySection('BRANDS');
      } else if (initialSubTab === 'CATEGORIES') {
        setTaxonomySection(canSeeCategoriesSubTab ? 'CATEGORIES' : 'BRANDS');
      }
    }
  }, [initialSubTab, canSeeCategoriesSubTab]);

  const effectiveTaxonomySection:
    | 'CATEGORIES'
    | 'BRANDS'
    | 'DESIGN_LINES'
    | 'SIZE_CHARTS' = useMemo(() => {
    if (
      !canSeeCategoriesSubTab &&
      (taxonomySection === 'CATEGORIES' || taxonomySection === 'SIZE_CHARTS')
    ) {
      return 'BRANDS';
    }
    return taxonomySection;
  }, [canSeeCategoriesSubTab, taxonomySection]);

  const activeViewMode: CatalogWorkspaceSubTab = useMemo(() => {
    if (focusedPage === 'PRODUCTS') return 'PRODUCTS';
    if (focusedPage === 'CHANNEL_LISTINGS') return 'CHANNEL_LISTINGS';
    if (focusedPage === 'TAXONOMY') {
      return effectiveTaxonomySection === 'BRANDS' ||
        effectiveTaxonomySection === 'DESIGN_LINES'
        ? 'BRAND_LINES'
        : 'CATEGORIES';
    }
    return catalogSubTab;
  }, [focusedPage, effectiveTaxonomySection, catalogSubTab]);

  const [brands, setBrands] = useState<BrandDto[]>([]);
  const [productLines, setProductLines] = useState<BrandProductLineDto[]>([]);
  const [brandsLinesLoading, setBrandsLinesLoading] = useState(false);

  const [products, setProducts] = useState<CatalogProductWithStylingMeta[]>([]);
  const [pagination, setPagination] = useState<PaginationState>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [categories, setCategories] = useState<AdminCategoryWithCount[]>([]);
  const [sizeCharts, setSizeCharts] = useState<SizeChartSummaryOption[]>([]);

  // Search & Pagination filters
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [productLineFilter, setProductLineFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ProductStatus>(
    'ALL',
  );
  const [includeArchived, setIncludeArchived] = useState(false);
  const [missingStylingOnly, setMissingStylingOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const missingFilteredProducts = useMemo(
    () =>
      missingStylingOnly
        ? products.filter((p) => isProductMissingStylingOrFabric(p))
        : products,
    [missingStylingOnly, products],
  );

  const missingProductsPag = usePagination(missingFilteredProducts, {
    defaultPageSize: 20,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [
      missingStylingOnly,
      searchQuery,
      categoryFilter,
      productLineFilter,
      statusFilter,
      includeArchived,
    ],
  });

  const displayedProducts = missingStylingOnly
    ? missingProductsPag.paginatedItems
    : products;

  const [expandedProductId, setExpandedProductId] = useState<string | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Create Product Slide-Over Drawer state
  const [createDrawerOpen, setCreateDrawerOpen] = useState(false);
  const [creatingProduct, setCreatingProduct] = useState(false);
  const [newName, setNewName] = useState('');
  const [newSubtitle, setNewSubtitle] = useState('');
  const [newDescription, setNewDescription] = useState(
    'Thiết kế thời trang nam TryVibe chuẩn phom hiện đại, thoáng khí và giữ phom bền bỉ.',
  );
  const [newCategorySlug, setNewCategorySlug] = useState('ao-thun-co-tron');
  const [newProductLineId, setNewProductLineId] = useState('');
  const [newSizeChartId, setNewSizeChartId] = useState('');
  const [newBasePrice, setNewBasePrice] = useState('197000');
  const [newSalePrice, setNewSalePrice] = useState('187000');
  const [newCostPrice, setNewCostPrice] = useState('85000');
  const [newShelfStatus, setNewShelfStatus] = useState<ProductStatus>(
    ProductStatus.PUBLISHED,
  );
  const [newColorName, setNewColorName] = useState('Đen Tuyền');
  const [newColorHex, setNewColorHex] = useState('#111111');
  const [newSelectedSizes, setNewSelectedSizes] = useState<SizeCode[]>([
    SizeCode.S,
    SizeCode.M,
    SizeCode.L,
    SizeCode.XL,
  ]);
  const [newLookbookMainUrl, setNewLookbookMainUrl] = useState('');
  const [newRackFrontUrl, setNewRackFrontUrl] = useState('');
  const [newRackBackUrl, setNewRackBackUrl] = useState('');
  const [newTryonFlatAssetUrl, setNewTryonFlatAssetUrl] = useState('');
  const [newFabric, setNewFabric] = useState('100% Cotton Compact 2C 240gsm');
  const [newFabricWeight, setNewFabricWeight] = useState('240gsm');
  const [newStretchLevel, setNewStretchLevel] = useState<StretchLevel>(
    StretchLevel.LIGHT,
  );
  const [newFitType, setNewFitType] = useState<FitType>(FitType.F3_REGULAR);
  const [newPackQty, setNewPackQty] = useState('1');
  const [newVolumeMl, setNewVolumeMl] = useState('');
  const [newWarrantyDays, setNewWarrantyDays] = useState('365');
  const [newWarrantyPolicy, setNewWarrantyPolicy] = useState<WarrantyPolicy>(
    WarrantyPolicy.WARRANTY_365D,
  );
  const [newExchangePolicy, setNewExchangePolicy] = useState<ExchangePolicy>(
    ExchangePolicy.EXCHANGE_14D_FULL,
  );
  const [newSizeMeasurementsOverride, setNewSizeMeasurementsOverride] =
    useState<SizeMeasurementRow[] | null>(null);
  const [newModel3dUrl, setNewModel3dUrl] = useState<string | null>(null);
  const [uploadingGlbTarget, setUploadingGlbTarget] = useState<
    'create' | 'edit' | null
  >(null);

  // Create Product — Model Styling & Fabric Macro state
  const [newStylingDraft, setNewStylingDraft] = useState<StylingMetaDraftState>(
    () => {
      const initial = suggestProductStylingMeta({
        categorySlug: 'ao-thun',
        productName: '',
      });
      return {
        outfitSlot: initial.outfitSlot,
        genderAffinity: initial.genderAffinity,
        fabricCloseupUrl: null,
        fabricCompositionVi: '',
        accessoryCutoutUrl: null,
        physicalWidthCm: initial.suggestedPhysicalWidthCm
          ? String(initial.suggestedPhysicalWidthCm)
          : '',
        isTryonEnabled: false,
      };
    },
  );
  const [newSlotOverridden, setNewSlotOverridden] = useState(false);
  const [newGenderOverridden, setNewGenderOverridden] = useState(false);
  const [newWidthOverridden, setNewWidthOverridden] = useState(false);
  const [newStylingError, setNewStylingError] = useState<string | null>(null);

  // Quick Drawer for Model Styling & Fabric Macro on existing product
  const [stylingDrawer, setStylingDrawer] =
    useState<StylingDrawerState | null>(null);
  const [stylingDrawerError, setStylingDrawerError] = useState<string | null>(
    null,
  );
  const [savingStylingDrawer, setSavingStylingDrawer] = useState(false);

  // SKU price edit draft map
  const [skuPriceDrafts, setSkuPriceDrafts] = useState<
    Record<string, { salePriceVnd: string; costPriceVnd: string }>
  >({});

  // Full Product Edit Drawer
  const [editingProduct, setEditingProduct] =
    useState<ProductEditFormState | null>(null);
  const [savingProductEdit, setSavingProductEdit] = useState(false);

  // Add Color / Size Variant Drawer
  const [variantForm, setVariantForm] = useState<VariantCreateFormState | null>(
    null,
  );
  const [savingVariant, setSavingVariant] = useState(false);

  // Archive & Publish Confirmation
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [publishingId, setPublishingId] = useState<string | null>(null);

  const orderedProductLines = useMemo(
    () => sortDesignLinesCanonically(productLines),
    [productLines],
  );

  const categoryHierarchy = useMemo(
    () => buildOrderedCategoryHierarchy(categories),
    [categories],
  );

  const productLineById = useMemo(() => {
    const map = new Map<string, BrandProductLineDto>();
    for (const line of orderedProductLines) map.set(line.id, line);
    return map;
  }, [orderedProductLines]);

  const loadBrandsAndLines = useCallback(async () => {
    setBrandsLinesLoading(true);
    const [brandsRes, linesRes] = await Promise.all([
      adminFetch<BrandDto[] | { items?: BrandDto[]; brands?: BrandDto[] }>(
        '/api/v1/admin/brands',
      ),
      adminFetch<
        | BrandProductLineDto[]
        | {
            items?: BrandProductLineDto[];
            productLines?: BrandProductLineDto[];
            lines?: BrandProductLineDto[];
          }
      >('/api/v1/admin/product-lines'),
    ]);

    if (brandsRes.ok && brandsRes.data) {
      const bList = Array.isArray(brandsRes.data)
        ? brandsRes.data
        : (brandsRes.data.items ?? brandsRes.data.brands ?? []);
      setBrands(bList);
    }
    if (linesRes.ok && linesRes.data) {
      const lList = Array.isArray(linesRes.data)
        ? linesRes.data
        : (linesRes.data.items ??
            linesRes.data.productLines ??
            linesRes.data.lines ??
            []);
      setProductLines(lList);
    }
    setBrandsLinesLoading(false);
  }, []);

  const newCategoryMeta = useMemo(
    () => categories.find((c) => c.slug === newCategorySlug) ?? null,
    [categories, newCategorySlug],
  );

  const newStylingSuggestion = useMemo(
    () =>
      suggestProductStylingMeta({
        categoryId: newCategoryMeta?.id,
        categorySlug: newCategorySlug,
        categoryName: newCategoryMeta?.name,
        productName: newName,
      }),
    [newCategoryMeta, newCategorySlug, newName],
  );

  useEffect(() => {
    if (!isPerfumeCategorySlug(newCategorySlug) && newVolumeMl !== '') {
      setNewVolumeMl('');
    }
  }, [newCategorySlug, newVolumeMl]);

  useEffect(() => {
    setNewStylingDraft((prev) => {
      const nextSlot = newSlotOverridden
        ? prev.outfitSlot
        : newStylingSuggestion.outfitSlot;
      const nextGender = newGenderOverridden
        ? prev.genderAffinity
        : newStylingSuggestion.genderAffinity;
      const nextWidth =
        nextSlot === OutfitSlot.ACCESSORY &&
        !newWidthOverridden &&
        newStylingSuggestion.suggestedPhysicalWidthCm
          ? String(newStylingSuggestion.suggestedPhysicalWidthCm)
          : prev.physicalWidthCm;
      if (
        prev.outfitSlot === nextSlot &&
        prev.genderAffinity === nextGender &&
        prev.physicalWidthCm === nextWidth
      ) {
        return prev;
      }
      return {
        ...prev,
        outfitSlot: nextSlot,
        genderAffinity: nextGender,
        physicalWidthCm: nextWidth,
      };
    });
  }, [
    newStylingSuggestion,
    newSlotOverridden,
    newGenderOverridden,
    newWidthOverridden,
  ]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    const effectivePage = missingStylingOnly ? 1 : page;
    const effectiveLimit = missingStylingOnly ? 100 : pageSize;
    params.set('page', String(effectivePage));
    params.set('limit', String(effectiveLimit));
    params.set('pageSize', String(effectiveLimit));
    if (searchQuery.trim()) params.set('q', searchQuery.trim());
    if (categoryFilter !== 'ALL') params.set('categorySlug', categoryFilter);
    if (productLineFilter !== 'ALL') {
      params.set('productLineId', productLineFilter);
    }
    if (statusFilter !== 'ALL') params.set('status', statusFilter);
    if (includeArchived || statusFilter === ProductStatus.ARCHIVED) {
      params.set('includeArchived', 'true');
    }

    const [prodRes, catRes, chartsRes] = await Promise.all([
      adminFetch<
        | CatalogProductWithStylingMeta[]
        | {
            items?: CatalogProductWithStylingMeta[];
            total?: number;
            page?: number;
            pageSize?: number;
            pagination?: Partial<PaginationState>;
          }
      >(`/api/v1/admin/products?${params.toString()}`),
      adminFetch<CategoryDto[] | { items: CategoryDto[] }>(
        '/api/v1/admin/categories',
      ),
      adminFetch<unknown>('/api/v1/admin/size-charts'),
    ]);

    if (chartsRes.ok && chartsRes.data) {
      const parsedCharts = extractList<Record<string, unknown>>(
        chartsRes.data,
        ['items', 'sizeCharts', 'charts', 'list'],
      )
        .map((c) => ({
          id: typeof c.id === 'string' ? c.id : '',
          code: typeof c.code === 'string' ? c.code : null,
          name:
            typeof c.name === 'string'
              ? c.name
              : typeof c.title === 'string'
                ? c.title
                : '',
          categoryId: typeof c.categoryId === 'string' ? c.categoryId : null,
          categorySlug:
            typeof c.categorySlug === 'string' ? c.categorySlug : null,
          garmentCategory:
            typeof c.garmentCategory === 'string'
              ? c.garmentCategory
              : typeof c.garmentType === 'string'
                ? c.garmentType
                : null,
          rows: parseSizeChartOptionRows(c),
        }))
        .filter((c) => c.id && c.name);
      setSizeCharts(parsedCharts);
    }

    if (prodRes.ok && prodRes.data) {
      const dataObj = prodRes.data;
      const list = Array.isArray(dataObj) ? dataObj : (dataObj.items ?? []);

      if (missingStylingOnly) {
        setProducts(list);
        const total = list.length;
        setPagination({
          page: 1,
          limit: effectiveLimit,
          total,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        });
      } else if (Array.isArray(dataObj)) {
        const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * pageSize;
        setProducts(list.slice(start, start + pageSize));
        setPagination({
          page: safePage,
          limit: pageSize,
          total: list.length,
          totalPages,
        });
      } else {
        setProducts(list);
        const pag = dataObj.pagination;
        const total =
          typeof pag?.total === 'number'
            ? pag.total
            : typeof dataObj.total === 'number'
              ? dataObj.total
              : list.length;
        const lim =
          typeof pag?.limit === 'number'
            ? pag.limit
            : typeof dataObj.pageSize === 'number'
              ? dataObj.pageSize
              : pageSize;
        const curPage =
          typeof pag?.page === 'number'
            ? pag.page
            : typeof dataObj.page === 'number'
              ? dataObj.page
              : page;
        const totalPages =
          typeof pag?.totalPages === 'number'
            ? pag.totalPages
            : Math.max(1, Math.ceil(total / Math.max(1, lim)));
        setPagination({ page: curPage, limit: lim, total, totalPages });
      }
    }

    if (catRes.ok && catRes.data) {
      const list = Array.isArray(catRes.data)
        ? catRes.data
        : (catRes.data.items ?? []);
      setCategories(list as AdminCategoryWithCount[]);
      if (list.length > 0 && !list.some((c) => c.slug === newCategorySlug)) {
        const preferredLeaf =
          list.find((c) => Boolean(c.parentId || c.parentSlug)) ?? list[0]!;
        setNewCategorySlug(preferredLeaf.slug);
      }
    }
    setLoading(false);
  }, [
    page,
    pageSize,
    searchQuery,
    categoryFilter,
    productLineFilter,
    statusFilter,
    includeArchived,
    missingStylingOnly,
    newCategorySlug,
  ]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadBrandsAndLines();
  }, [loadBrandsAndLines]);

  useEffect(() => {
    const inferred = resolveYaMeItemPolicy(`${newCategorySlug} ${newName}`, 5);
    setNewWarrantyPolicy(inferred.warrantyPolicy);
    setNewWarrantyDays(String(inferred.warrantyDays));
    setNewExchangePolicy(inferred.exchangePolicy);
  }, [newCategorySlug, newName]);

  const toggleCreateSize = (sz: SizeCode) => {
    setNewSelectedSizes((prev) =>
      sortByNaturalSizeOrder(
        prev.includes(sz)
          ? prev.length > 1
            ? prev.filter((item) => item !== sz)
            : prev
          : [...prev, sz],
        (code) => code,
      ),
    );
  };

  const handleCreateProduct = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canWriteCatalog || creatingProduct) return;
    setFeedback(null);
    setNewStylingError(null);

    const selectedNewLine = newProductLineId
      ? (productLineById.get(newProductLineId) ?? null)
      : null;

    const isTier3Cutout =
      newStylingDraft.outfitSlot === OutfitSlot.ACCESSORY ||
      newStylingDraft.outfitSlot === OutfitSlot.FOOTWEAR;
    const rawPhysicalWidth = newStylingDraft.physicalWidthCm.trim();
    const parsedPhysicalWidth =
      rawPhysicalWidth && Number(rawPhysicalWidth) > 0
        ? Number(rawPhysicalWidth)
        : null;
    const parsedPackQty = Math.round(Number(newPackQty));
    const parsedVolumeMl =
      newVolumeMl.trim() && Number(newVolumeMl) > 0
        ? Math.round(Number(newVolumeMl))
        : null;
    const parsedWarrantyDays =
      newWarrantyDays.trim() !== '' && Number.isFinite(Number(newWarrantyDays))
        ? Math.max(0, Math.min(3650, Math.round(Number(newWarrantyDays))))
        : newWarrantyPolicy === WarrantyPolicy.WARRANTY_365D
          ? 365
          : 0;

    const baseNum = Math.max(0, Math.round(Number(newBasePrice) || 197_000));
    const saleNum = Math.max(0, Math.round(Number(newSalePrice) || baseNum));
    const costNum =
      showCostPrice && newCostPrice.trim()
        ? Math.max(0, Math.round(Number(newCostPrice)))
        : undefined;
    const sizesToCreate = sortByNaturalSizeOrder(
      newSelectedSizes.length > 0
        ? newSelectedSizes
        : [SizeCode.S, SizeCode.M, SizeCode.L],
      (code) => code,
    );
    const hasFlatTryon = Boolean(newTryonFlatAssetUrl.trim());
    const effectiveTryonEnabled = Boolean(
      newStylingDraft.isTryonEnabled && hasFlatTryon,
    );

    const payload: Record<string, unknown> = {
      name: newName.trim(),
      subtitle: newSubtitle.trim() || null,
      description:
        newDescription.trim() ||
        'Thiết kế thời trang nam TryVibe chuẩn phom hiện đại.',
      categorySlug: newCategorySlug,
      gender: Gender.MEN,
      fitType: newFitType,
      stretchLevel: newStretchLevel,
      fabricComposition: newFabric.trim(),
      fabricWeight: newFabricWeight.trim() || '240gsm',
      basePriceVnd: baseNum,
      salePriceVnd: saleNum,
      packQty:
        Number.isFinite(parsedPackQty) && parsedPackQty >= 1
          ? Math.min(24, parsedPackQty)
          : 1,
      volumeMl:
        parsedVolumeMl !== null && Number.isFinite(parsedVolumeMl)
          ? Math.min(5000, parsedVolumeMl)
          : null,
      warrantyPolicy: newWarrantyPolicy,
      warrantyDays: parsedWarrantyDays,
      exchangePolicy: newExchangePolicy,
      sizeMeasurementsOverride: serializeSizeMeasurementsOverridePayload(
        newSizeMeasurementsOverride,
      ),
      isTryonEnabled: effectiveTryonEnabled,
      model3dUrl: newModel3dUrl,
      outfitSlot: newStylingDraft.outfitSlot,
      genderAffinity: newStylingDraft.genderAffinity,
      fabricCloseupUrl: newStylingDraft.fabricCloseupUrl,
      fabricCompositionVi:
        newStylingDraft.fabricCompositionVi.trim() || newFabric.trim(),
      accessoryCutoutUrl: isTier3Cutout
        ? newStylingDraft.accessoryCutoutUrl
        : null,
      physicalWidthCm:
        parsedPhysicalWidth !== null &&
        Number.isFinite(parsedPhysicalWidth) &&
        parsedPhysicalWidth <= 500
          ? parsedPhysicalWidth
          : null,
      lookbookMainUrl: newLookbookMainUrl.trim() || null,
      rackFrontUrl: newRackFrontUrl.trim() || null,
      rackBackUrl: newRackBackUrl.trim() || null,
      tryonFlatAssetUrl: newTryonFlatAssetUrl.trim() || null,
      variants: [
        {
          colorName: newColorName.trim() || 'Đen Tuyền',
          colorHex: newColorHex.trim() || '#111111',
          lookbookMainUrl: newLookbookMainUrl.trim() || null,
          rackFrontUrl: newRackFrontUrl.trim() || null,
          rackBackUrl: newRackBackUrl.trim() || null,
          tryonFlatPreviewUrl: newTryonFlatAssetUrl.trim() || null,
          skus: sizesToCreate.map((sz) => ({
            sizeCode: sz,
            basePriceVnd: baseNum,
            salePriceVnd: saleNum,
            ...(costNum !== undefined ? { costPriceVnd: costNum } : {}),
          })),
        },
      ],
    };

    if (selectedNewLine) {
      payload.productLineId = selectedNewLine.id;
      payload.brandId = selectedNewLine.brandId;
    }
    if (newSizeChartId) {
      payload.sizeChartId = newSizeChartId;
    }
    if (costNum !== undefined) {
      payload.costPriceVnd = costNum;
    }

    setCreatingProduct(true);
    const res = await adminFetch<CatalogProductWithStylingMeta>(
      '/api/v1/admin/products',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );

    if (res.ok) {
      const createdId = res.data?.id;
      let stylingSyncError: string | null = null;
      let publishedOk = false;

      if (createdId) {
        const metaRes = await adminFetch<unknown>(
          `/api/v1/admin/model-styling/products/${encodeURIComponent(createdId)}/styling-meta`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              outfitSlot: newStylingDraft.outfitSlot,
              genderAffinity: newStylingDraft.genderAffinity,
              isTryonEnabled: effectiveTryonEnabled,
              fabricCloseupUrl: newStylingDraft.fabricCloseupUrl,
              fabricCompositionVi:
                newStylingDraft.fabricCompositionVi.trim() || newFabric.trim(),
              accessoryCutoutUrl: isTier3Cutout
                ? newStylingDraft.accessoryCutoutUrl
                : null,
              physicalWidthCm:
                isTier3Cutout &&
                parsedPhysicalWidth !== null &&
                Number.isFinite(parsedPhysicalWidth) &&
                parsedPhysicalWidth <= 200
                  ? parsedPhysicalWidth
                  : null,
            }),
          },
        );
        if (!metaRes.ok) {
          stylingSyncError = formatStylingMetaErrorVi(
            metaRes.status,
            metaRes.error,
          );
        }

        if (newShelfStatus === ProductStatus.PUBLISHED) {
          const pubRes = await adminFetch<unknown>(
            `/api/v1/admin/products/${encodeURIComponent(createdId)}/publish`,
            { method: 'POST', body: JSON.stringify({}) },
          );
          publishedOk = pubRes.ok;
        }
      }
      setCreatingProduct(false);

      setNewName('');
      setNewSubtitle('');
      setNewLookbookMainUrl('');
      setNewRackFrontUrl('');
      setNewRackBackUrl('');
      setNewTryonFlatAssetUrl('');
      setNewModel3dUrl(null);
      setNewSizeMeasurementsOverride(null);
      setNewSlotOverridden(false);
      setNewGenderOverridden(false);
      setNewWidthOverridden(false);
      setNewStylingDraft((prev) => ({
        ...prev,
        isTryonEnabled: false,
        fabricCloseupUrl: null,
        fabricCompositionVi: '',
        accessoryCutoutUrl: null,
        physicalWidthCm: '',
      }));
      setCreateDrawerOpen(false);

      if (stylingSyncError) {
        setNewStylingError(stylingSyncError);
        const msg = `Đã tạo sản phẩm mới nhưng cấu hình phối đồ cần kiểm tra lại: ${stylingSyncError}`;
        setFeedback(msg);
        notify({
          kind: 'error',
          title: 'CẢNH BÁO CẤU HÌNH PHỐI ĐỒ',
          message: msg,
        });
      } else {
        const msg =
          newShelfStatus === ProductStatus.PUBLISHED && publishedOk
            ? 'Đã thêm & mở bán sản phẩm mới trên trang bán hàng · Đồng bộ tức thời (< 1s).'
            : 'Đã lưu sản phẩm mới ở trạng thái Bản nháp ẩn — bấm Xuất bản để đưa lên kệ bán hàng.';
        setFeedback(msg);
        notify({
          kind: 'success',
          title:
            newShelfStatus === ProductStatus.PUBLISHED && publishedOk
              ? 'ĐÃ MỞ BÁN SẢN PHẨM'
              : 'ĐÃ LƯU BẢN NHÁP SẢN PHẨM',
          message: msg,
        });
      }
      await loadAll();
      onRefreshOverview?.();
    } else {
      setCreatingProduct(false);
      const msg = formatStylingMetaErrorVi(res.status, res.error);
      setNewStylingError(msg);
      setFeedback(msg);
      notify({ kind: 'error', title: 'KHÔNG THỂ TẠO SẢN PHẨM', message: msg });
    }
  };

  const openStylingMetaDrawer = (product: CatalogProductWithStylingMeta) => {
    const suggestion = suggestProductStylingMeta({
      categoryId: product.categoryId,
      categorySlug: product.categorySlug,
      categoryName: product.categoryName,
      productName: product.name,
      existingGender: product.gender,
    });
    const resolvedSlot = product.outfitSlot ?? suggestion.outfitSlot;
    const resolvedGender = product.genderAffinity ?? suggestion.genderAffinity;
    const resolvedWidth =
      typeof product.physicalWidthCm === 'number' &&
      Number.isFinite(product.physicalWidthCm) &&
      product.physicalWidthCm > 0
        ? String(product.physicalWidthCm)
        : resolvedSlot === OutfitSlot.ACCESSORY &&
            suggestion.suggestedPhysicalWidthCm
          ? String(suggestion.suggestedPhysicalWidthCm)
          : '';

    setStylingDrawerError(null);
    setStylingDrawer({
      productId: product.id,
      productName: product.name,
      categorySlug: product.categorySlug,
      categoryName: product.categoryName,
      gender: product.gender === Gender.UNISEX ? Gender.UNISEX : Gender.MEN,
      outfitSlot: resolvedSlot,
      genderAffinity: resolvedGender,
      fabricCloseupUrl: product.fabricCloseupUrl ?? null,
      fabricCompositionVi:
        product.fabricCompositionVi ?? product.fabricComposition ?? '',
      accessoryCutoutUrl: product.accessoryCutoutUrl ?? null,
      physicalWidthCm: resolvedWidth,
      isTryonEnabled: Boolean(product.isTryonEnabled),
    });
  };

  const handleSaveStylingDrawer = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!stylingDrawer || !canWriteCatalog) return;
    setStylingDrawerError(null);

    const isAccessory =
      stylingDrawer.outfitSlot === OutfitSlot.ACCESSORY ||
      stylingDrawer.outfitSlot === OutfitSlot.FOOTWEAR;
    const rawWidth = stylingDrawer.physicalWidthCm.trim();
    const parsedWidth = rawWidth ? Number(rawWidth) : null;
    if (
      isAccessory &&
      parsedWidth !== null &&
      (!Number.isFinite(parsedWidth) || parsedWidth <= 0 || parsedWidth > 200)
    ) {
      setStylingDrawerError(
        'Chiều rộng thực tế (cm) của phụ kiện phải lớn hơn 0 và không vượt quá 200 cm.',
      );
      return;
    }

    setSavingStylingDrawer(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/model-styling/products/${encodeURIComponent(stylingDrawer.productId)}/styling-meta`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          outfitSlot: stylingDrawer.outfitSlot,
          genderAffinity: stylingDrawer.genderAffinity,
          isTryonEnabled: stylingDrawer.isTryonEnabled,
          fabricCloseupUrl: stylingDrawer.fabricCloseupUrl,
          fabricCompositionVi: stylingDrawer.fabricCompositionVi.trim() || null,
          accessoryCutoutUrl: isAccessory
            ? stylingDrawer.accessoryCutoutUrl
            : null,
          physicalWidthCm: isAccessory ? parsedWidth : null,
        }),
      },
    );
    setSavingStylingDrawer(false);

    if (res.ok) {
      const msg = `Đã lưu cấu hình Phối đồ & Soi vải cho "${stylingDrawer.productName}" · Đồng bộ tức thời (< 1s) sang trang bán hàng.`;
      setStylingDrawer(null);
      setFeedback(msg);
      notify({
        kind: 'success',
        title: 'ĐÃ ĐỒNG BỘ PHỐI ĐỒ',
        message: msg,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      const errMsg = formatStylingMetaErrorVi(res.status, res.error);
      setStylingDrawerError(errMsg);
      notify({
        kind: 'error',
        title: 'CẬP NHẬT PHỐI ĐỒ THẤT BẠI',
        message: errMsg,
      });
    }
  };

  const handleUploadGlbModel = useCallback(
    async (file: File, target: 'create' | 'edit') => {
      if (!canWriteCatalog) return;
      const lower = file.name.toLowerCase();
      if (!lower.endsWith('.glb') && file.type !== 'model/gltf-binary') {
        notify({
          kind: 'error',
          title: 'ĐỊNH DẠNG 3D KHÔNG HỢP LỆ',
          message: 'Chỉ hỗ trợ tệp mô hình 3D nhị phân glTF 2.0 (.glb).',
        });
        return;
      }
      if (file.size > GARMENT_MODEL_3D_MAX_SIZE_BYTES) {
        notify({
          kind: 'error',
          title: 'TỆP .GLB QUÁ 15 MB',
          message: `Dung lượng mô hình 3D (${(file.size / (1024 * 1024)).toFixed(2)} MB) vượt quá giới hạn 15 MB.`,
        });
        return;
      }
      setUploadingGlbTarget(target);
      try {
        const formData = new FormData();
        formData.append('file', file, file.name);
        formData.append('assetType', MediaAssetType.GARMENT_MODEL_3D_GLB);
        formData.append('fileName', file.name);
        formData.append('mimeType', 'model/gltf-binary');
        const res = await adminFetch<
          MediaAssetDto & { url?: string; originalUrl?: string }
        >('/api/v1/admin/media/upload', {
          method: 'POST',
          body: formData,
          timeoutMs: 60_000,
        });
        const m3dVariant =
          res.data?.variants?.model3d ?? res.data?.variants?.preview_url;
        const resolvedUrl =
          res.data?.publicUrl ||
          res.data?.originalUrl ||
          res.data?.url ||
          (typeof m3dVariant === 'string'
            ? m3dVariant
            : m3dVariant && typeof m3dVariant === 'object' && 'url' in m3dVariant
              ? m3dVariant.url
              : null);
        if (res.ok && resolvedUrl) {
          if (target === 'create') {
            setNewModel3dUrl(resolvedUrl);
          } else {
            setEditingProduct((prev) =>
              prev ? { ...prev, model3dUrl: resolvedUrl } : prev,
            );
          }
          notify({
            kind: 'success',
            title: 'TẢI MÔ HÌNH 3D .GLB THÀNH CÔNG',
            message: `Đã kiểm định & lưu mô hình 3D (${file.name}) vào kho lưu trữ cho Gương 3D 60 FPS.`,
          });
        } else {
          notify({
            kind: 'error',
            title: 'LỖI TẢI MÔ HÌNH 3D .GLB',
            message:
              res.error?.message ||
              'Tệp .glb không vượt qua kiểm định định dạng glTF 2.0 nhị phân.',
          });
        }
      } catch (err) {
        notify({
          kind: 'error',
          title: 'LỖI TẢI MÔ HÌNH 3D .GLB',
          message:
            err instanceof Error
              ? err.message
              : 'Lỗi kết nối hệ thống tải tệp 3D.',
        });
      } finally {
        setUploadingGlbTarget(null);
      }
    },
    [canWriteCatalog, notify],
  );

  const openEditProductModal = (product: CatalogProductWithStylingMeta) => {
    const matchedLine = product.productLineId
      ? (productLineById.get(product.productLineId) ?? null)
      : null;
    const defaultPolicy = resolveYaMeItemPolicy(
      `${product.categorySlug} ${product.name}`,
      5,
    );
    const rawProd = product as unknown as Record<string, unknown>;
    const firstVar = (product.variants?.[0] ?? null) as unknown as Record<
      string,
      unknown
    > | null;
    const allSkus = (product.variants ?? []).flatMap((v) => v.skus ?? []);
    const baseMsrp = allSkus.reduce(
      (m, s) => Math.max(m, s.basePriceVnd ?? 0),
      product.minPriceVnd ?? 197_000,
    );
    const firstCost = allSkus.find(
      (s) => typeof s.costPriceVnd === 'number' && s.costPriceVnd > 0,
    )?.costPriceVnd;
    const normalizedFit = normalizeYaMeFitType(
      product.fitType ?? FitType.F3_REGULAR,
    );
    const resolvedSizeChartId =
      typeof rawProd.sizeChartId === 'string' ? rawProd.sizeChartId : '';
    const resolvedWarrantyPolicy =
      product.warrantyPolicy ?? defaultPolicy.warrantyPolicy;
    const resolvedWarrantyDays =
      typeof product.warrantyDays === 'number' &&
      Number.isFinite(product.warrantyDays)
        ? String(product.warrantyDays)
        : resolvedWarrantyPolicy === WarrantyPolicy.WARRANTY_365D
          ? '365'
          : '0';
    const existingOverrideRows =
      Array.isArray(product.sizeMeasurementsOverride) &&
      product.sizeMeasurementsOverride.length > 0
        ? sortByNaturalSizeOrder(
            product.sizeMeasurementsOverride,
            (r) => r.sizeCode,
          )
        : product.sizeChart?.isProductOverride &&
            Array.isArray(product.sizeChart.rows) &&
            product.sizeChart.rows.length > 0
          ? sortByNaturalSizeOrder(product.sizeChart.rows, (r) => r.sizeCode)
          : null;
    const activeSizeCodes = sortByNaturalSizeOrder(
      Array.from(
        new Set(
          allSkus
            .map((sku) => String(sku.sizeCode ?? '').trim())
            .filter(Boolean),
        ),
      ),
      (code) => code,
    );

    setEditingProduct({
      id: product.id,
      name: product.name,
      subtitle: product.subtitle ?? '',
      categorySlug: product.categorySlug,
      brandId: product.brandId ?? matchedLine?.brandId ?? '',
      productLineId: product.productLineId ?? '',
      sizeChartId: resolvedSizeChartId,
      basePriceVnd: String(baseMsrp || 197_000),
      salePriceVnd: String(product.minPriceVnd || baseMsrp || 187_000),
      costPriceVnd: typeof firstCost === 'number' ? String(firstCost) : '',
      lookbookMainUrl:
        (typeof rawProd.lookbookMainUrl === 'string' &&
          rawProd.lookbookMainUrl) ||
        (typeof firstVar?.lookbookMainUrl === 'string' &&
          firstVar.lookbookMainUrl) ||
        (typeof rawProd.thumbnailUrl === 'string' ? rawProd.thumbnailUrl : ''),
      rackFrontUrl:
        (typeof rawProd.rackFrontUrl === 'string' && rawProd.rackFrontUrl) ||
        (typeof firstVar?.rackFrontUrl === 'string'
          ? firstVar.rackFrontUrl
          : ''),
      rackBackUrl:
        (typeof rawProd.rackBackUrl === 'string' && rawProd.rackBackUrl) ||
        (typeof firstVar?.rackBackUrl === 'string'
          ? firstVar.rackBackUrl
          : ''),
      tryonFlatAssetUrl:
        (typeof rawProd.tryonFlatAssetUrl === 'string' &&
          rawProd.tryonFlatAssetUrl) ||
        (typeof firstVar?.tryonFlatPreviewUrl === 'string'
          ? firstVar.tryonFlatPreviewUrl
          : ''),
      description: product.description ?? '',
      fabricComposition: product.fabricComposition ?? '',
      fabricWeight: String(product.fabricWeight ?? '240gsm'),
      fitCode: product.fitCode ?? null,
      fitType: normalizedFit,
      stretchLevel: product.stretchLevel ?? StretchLevel.LIGHT,
      gender: product.gender === Gender.UNISEX ? Gender.UNISEX : Gender.MEN,
      packQty: product.packQty ? String(product.packQty) : '1',
      volumeMl:
        typeof product.volumeMl === 'number' && product.volumeMl > 0
          ? String(product.volumeMl)
          : '',
      physicalWidthCm:
        typeof product.physicalWidthCm === 'number' &&
        Number.isFinite(product.physicalWidthCm) &&
        product.physicalWidthCm > 0
          ? String(product.physicalWidthCm)
          : '',
      warrantyDays: resolvedWarrantyDays,
      warrantyPolicy: resolvedWarrantyPolicy,
      exchangePolicy: product.exchangePolicy ?? defaultPolicy.exchangePolicy,
      isTryonEnabled: Boolean(product.isTryonEnabled),
      tryonGarmentCategory:
        product.tryonGarmentCategory ?? TryOnGarmentCategory.UPPER,
      model3dUrl: product.model3dUrl ?? null,
      fitCalibrationNote: product.fitCalibrationNote ?? '',
      status: product.status ?? ProductStatus.PUBLISHED,
      activeSizeCodes,
      initialSizeChartId: resolvedSizeChartId,
      initialFitType: normalizedFit,
      initialCategorySlug: product.categorySlug,
      productSizeChartRows: Array.isArray(product.sizeChart?.rows)
        ? sortByNaturalSizeOrder(product.sizeChart.rows, (r) => r.sizeCode)
        : [],
      sizeMeasurementsOverride: existingOverrideRows,
    });
  };

  const handleSaveProductEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingProduct || !canWriteCatalog) return;

    const matchedLine = editingProduct.productLineId
      ? (productLineById.get(editingProduct.productLineId) ?? null)
      : null;
    const parsedBase = Number(editingProduct.basePriceVnd);
    const parsedSale = Number(editingProduct.salePriceVnd);
    const parsedPackQty = Math.round(Number(editingProduct.packQty));
    const parsedVolumeMl =
      editingProduct.volumeMl.trim() && Number(editingProduct.volumeMl) > 0
        ? Math.round(Number(editingProduct.volumeMl))
        : null;
    const parsedPhysicalWidth =
      editingProduct.physicalWidthCm.trim() &&
      Number(editingProduct.physicalWidthCm) > 0
        ? Number(editingProduct.physicalWidthCm)
        : null;
    const parsedWarrantyDays =
      editingProduct.warrantyDays.trim() !== '' &&
      Number.isFinite(Number(editingProduct.warrantyDays))
        ? Math.max(
            0,
            Math.min(3650, Math.round(Number(editingProduct.warrantyDays))),
          )
        : editingProduct.warrantyPolicy === WarrantyPolicy.WARRANTY_365D
          ? 365
          : 0;

    const patchBody: Record<string, unknown> = {
      name: editingProduct.name.trim(),
      subtitle: editingProduct.subtitle.trim() || null,
      categorySlug: editingProduct.categorySlug,
      brandId: editingProduct.brandId || matchedLine?.brandId || null,
      productLineId: editingProduct.productLineId || null,
      sizeChartId: editingProduct.sizeChartId || null,
      lookbookMainUrl: editingProduct.lookbookMainUrl.trim() || null,
      rackFrontUrl: editingProduct.rackFrontUrl.trim() || null,
      rackBackUrl: editingProduct.rackBackUrl.trim() || null,
      tryonFlatAssetUrl: editingProduct.tryonFlatAssetUrl.trim() || null,
      description: editingProduct.description.trim(),
      fabricComposition: editingProduct.fabricComposition.trim(),
      fabricWeight: editingProduct.fabricWeight.trim() || '240gsm',
      fitType: editingProduct.fitType,
      stretchLevel: editingProduct.stretchLevel,
      gender: editingProduct.gender,
      packQty:
        Number.isFinite(parsedPackQty) && parsedPackQty >= 1
          ? Math.min(24, parsedPackQty)
          : 1,
      volumeMl:
        parsedVolumeMl !== null && Number.isFinite(parsedVolumeMl)
          ? Math.min(5000, parsedVolumeMl)
          : null,
      physicalWidthCm:
        parsedPhysicalWidth !== null &&
        Number.isFinite(parsedPhysicalWidth) &&
        parsedPhysicalWidth <= 500
          ? parsedPhysicalWidth
          : null,
      warrantyPolicy: editingProduct.warrantyPolicy,
      warrantyDays: parsedWarrantyDays,
      exchangePolicy: editingProduct.exchangePolicy,
      sizeMeasurementsOverride: serializeSizeMeasurementsOverridePayload(
        editingProduct.sizeMeasurementsOverride,
      ),
      isTryonEnabled: editingProduct.isTryonEnabled,
      tryonGarmentCategory: editingProduct.tryonGarmentCategory,
      model3dUrl: editingProduct.model3dUrl?.trim() || null,
      fitCalibrationNote: editingProduct.fitCalibrationNote.trim() || null,
      status: editingProduct.status,
    };

    if (Number.isFinite(parsedBase) && parsedBase >= 0) {
      patchBody.basePriceVnd = Math.round(parsedBase);
    }
    if (Number.isFinite(parsedSale) && parsedSale >= 0) {
      patchBody.salePriceVnd = Math.round(parsedSale);
    }
    if (showCostPrice && editingProduct.costPriceVnd.trim()) {
      const parsedCost = Number(editingProduct.costPriceVnd);
      if (Number.isFinite(parsedCost) && parsedCost >= 0) {
        patchBody.costPriceVnd = Math.round(parsedCost);
      }
    }

    setSavingProductEdit(true);
    const res = await adminFetch<CatalogProductWithStylingMeta>(
      `/api/v1/admin/products/${encodeURIComponent(editingProduct.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patchBody),
      },
    );
    setSavingProductEdit(false);

    if (res.ok) {
      const msg = `Đã cập nhật sản phẩm "${editingProduct.name}" · Đồng bộ tức thời (< 1s) lên kệ bán hàng.`;
      setEditingProduct(null);
      setFeedback(msg);
      notify({
        kind: 'success',
        title: 'ĐÃ CẬP NHẬT SẢN PHẨM',
        message: msg,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'CẬP NHẬT SẢN PHẨM THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật thông tin sản phẩm.',
      });
    }
  };

  const openAddVariantModal = (product: CatalogProductWithStylingMeta) => {
    const slugPrefix = product.slug
      .replace(/[^a-z0-9]/gi, '')
      .toUpperCase()
      .slice(0, 6);
    const firstVar = product.variants?.[0];
    setVariantForm({
      productId: product.id,
      productName: product.name,
      colorName: 'Trắng Kem',
      colorHex: '#F4F4F5',
      sizeCode: SizeCode.M,
      skuCode: `TV-${slugPrefix}-KEM-M`,
      priceVnd: String(product.minPriceVnd || 197_000),
      costPriceVnd: '',
      barcode: '',
      weightGrams: '350',
      lookbookMainUrl: firstVar?.lookbookMainUrl ?? '',
      rackFrontUrl: firstVar?.rackFrontUrl ?? '',
      rackBackUrl: firstVar?.rackBackUrl ?? '',
      isActive: true,
    });
  };

  const handleSaveNewVariant = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!variantForm || !canWriteCatalog) return;

    const priceNum = Math.max(0, Math.round(Number(variantForm.priceVnd || 0)));
    const payload: Record<string, unknown> = {
      sku: variantForm.skuCode.trim().toUpperCase(),
      skuCode: variantForm.skuCode.trim().toUpperCase(),
      size: variantForm.sizeCode,
      sizeCode: variantForm.sizeCode,
      colorName: variantForm.colorName.trim(),
      colorHex: variantForm.colorHex.trim() || '#111111',
      priceVnd: priceNum,
      basePriceVnd: priceNum,
      salePriceVnd: priceNum,
      barcode: variantForm.barcode.trim() || null,
      weightGrams: Math.max(
        0,
        Math.round(Number(variantForm.weightGrams || 350)),
      ),
      lookbookMainUrl: variantForm.lookbookMainUrl.trim() || null,
      rackFrontUrl: variantForm.rackFrontUrl.trim() || null,
      rackBackUrl: variantForm.rackBackUrl.trim() || null,
      isActive: variantForm.isActive,
      isReturnable: true,
    };

    if (showCostPrice && variantForm.costPriceVnd.trim()) {
      payload.costPriceVnd = Math.max(
        0,
        Math.round(Number(variantForm.costPriceVnd)),
      );
    }

    setSavingVariant(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/products/${encodeURIComponent(variantForm.productId)}/variants`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    setSavingVariant(false);

    if (res.ok) {
      const msg = `Đã thêm màu "${variantForm.colorName}" (cỡ ${variantForm.sizeCode} · ${String(payload.skuCode)}) vào "${variantForm.productName}".`;
      setExpandedProductId(variantForm.productId);
      setVariantForm(null);
      setFeedback(msg);
      notify({
        kind: 'success',
        title: 'ĐÃ THÊM MÀU & KÍCH CỠ MỚI',
        message: msg,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'THÊM MÀU / SIZE THẤT BẠI',
        message: res.error?.message || 'Không thể thêm biến thể màu/cỡ mới.',
      });
    }
  };

  const handlePublishProduct = async (
    product: CatalogProductWithStylingMeta,
  ) => {
    if (!canWriteCatalog) return;
    setPublishingId(product.id);
    let res = await adminFetch<unknown>(
      `/api/v1/admin/products/${encodeURIComponent(product.id)}/publish`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (!res.ok && (res.status === 404 || res.status === 405)) {
      res = await adminFetch<unknown>(
        `/api/v1/admin/products/${encodeURIComponent(product.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: ProductStatus.PUBLISHED }),
        },
      );
    }
    setPublishingId(null);

    if (res.ok) {
      const msg = `Đã mở bán sản phẩm "${product.name}" · Đồng bộ tức thời (< 1s) lên kệ bán hàng.`;
      setFeedback(msg);
      notify({
        kind: 'success',
        title: 'ĐÃ MỞ BÁN SẢN PHẨM',
        message: msg,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'XUẤT BẢN THẤT BẠI',
        message: res.error?.message || 'Không thể xuất bản sản phẩm lên kệ.',
      });
    }
  };

  const handleArchiveProduct = async (
    product: CatalogProductWithStylingMeta,
  ) => {
    if (!canWriteCatalog) return;
    setArchivingId(product.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/products/${encodeURIComponent(product.id)}`,
      { method: 'DELETE' },
    );
    setArchivingId(null);
    setConfirmArchiveId(null);

    if (res.ok) {
      const msg = `Đã chuyển sản phẩm "${product.name}" vào kho lưu trữ và gỡ khỏi kệ bán hàng.`;
      setFeedback(msg);
      notify({ kind: 'success', title: 'ĐÃ LƯU TRỮ SẢN PHẨM', message: msg });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU TRỮ THẤT BẠI',
        message: res.error?.message || 'Không thể lưu trữ sản phẩm.',
      });
    }
  };

  const handleUpdateSku = async (sku: SkuDto) => {
    if (!canWriteCatalog) return;
    const draft = skuPriceDrafts[sku.id];
    const salePriceVnd = Number(draft?.salePriceVnd ?? sku.salePriceVnd);
    const body: Record<string, unknown> = {
      salePriceVnd,
      basePriceVnd: salePriceVnd,
    };
    if (showCostPrice && draft?.costPriceVnd && draft.costPriceVnd.trim()) {
      body.costPriceVnd = Number(draft.costPriceVnd);
    }

    setFeedback(null);
    const res = await adminFetch<SkuDto>(
      `/api/v1/admin/skus/${encodeURIComponent(sku.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    );

    if (res.ok) {
      const msg = `Đã cập nhật giá SKU ${sku.skuCode} (${FORMAT_VND(salePriceVnd)}) · Đồng bộ tức thời (< 1s) lên kệ bán hàng.`;
      setFeedback(msg);
      notify({
        kind: 'success',
        title: 'ĐÃ CẬP NHẬT GIÁ SKU',
        message: msg,
      });
      await loadAll();
    } else {
      const msg = res.error?.message || 'Cập nhật SKU thất bại.';
      setFeedback(msg);
      notify({ kind: 'error', title: 'LỖI CẬP NHẬT SKU', message: msg });
    }
  };

  // Theme tokens
  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  const costVisibilityBadge = (
    <span
      title={
        showCostPrice
          ? `${getRoleDescriptionVi(Role.SUPER_ADMIN)} / ${getRoleDescriptionVi(Role.WAREHOUSE_MANAGER)}`
          : `${getRoleDescriptionVi(Role.CATALOG_AI_OPERATOR)} / ${getRoleDescriptionVi(Role.ORDER_STAFF)}`
      }
      className={`rounded-full px-3 py-1 text-[11px] font-medium ${
        showCostPrice
          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
          : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
      }`}
    >
      {showCostPrice
        ? `Hiển thị giá vốn (${formatRoleLabelVi(Role.SUPER_ADMIN)} / ${formatRoleLabelVi(Role.WAREHOUSE_MANAGER)})`
        : `Ẩn giá vốn (${formatRoleLabelVi(Role.CATALOG_AI_OPERATOR)} / ${formatRoleLabelVi(Role.ORDER_STAFF)})`}
    </span>
  );

  return (
    <div data-testid="catalog-matrix-tab" className="space-y-4">
      {/* Legacy 4-pill switcher ONLY when focusedPage is not passed */}
      {!focusedPage ? (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-3 ${cardCls}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="catalog-subtab-products"
              onClick={() => setCatalogSubTab('PRODUCTS')}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                catalogSubTab === 'PRODUCTS'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              1. Danh sách Sản phẩm &amp; Giá bán ({pagination.total})
            </button>
            <button
              type="button"
              data-testid="catalog-subtab-brand-lines"
              onClick={() => setCatalogSubTab('BRAND_LINES')}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                catalogSubTab === 'BRAND_LINES'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              2. Thương hiệu &amp; Dòng thiết kế ({brands.length} ·{' '}
              {productLines.length})
            </button>
            <button
              type="button"
              data-testid="catalog-subtab-channel-listings"
              onClick={() => setCatalogSubTab('CHANNEL_LISTINGS')}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                catalogSubTab === 'CHANNEL_LISTINGS'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              3. Liên kết Đa kênh &amp; Shortlink
            </button>
            {canSeeCategoriesSubTab ? (
              <button
                type="button"
                data-testid="catalog-subtab-categories-size-charts"
                onClick={() => setCatalogSubTab('CATEGORIES')}
                className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                  catalogSubTab === 'CATEGORIES'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                4. Cây Danh mục &amp; Bảng Size ({categories.length})
              </button>
            ) : null}
          </div>
          {costVisibilityBadge}
        </div>
      ) : null}

      {/* Focused Page 5.2: TAXONOMY (Flat 4-Pill Bar — Strictly 1 Table On Screen) */}
      {focusedPage === 'TAXONOMY' ? (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-3 ${cardCls}`}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight">
              Danh mục, Thương hiệu &amp; Bảng Size
            </h2>
            <div
              role="tablist"
              aria-label="Phân loại danh mục sản phẩm"
              className="flex flex-wrap items-center gap-1.5"
            >
              {canSeeCategoriesSubTab ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveTaxonomySection === 'CATEGORIES'}
                  data-testid="catalog-subtab-categories-size-charts"
                  onClick={() => setTaxonomySection('CATEGORIES')}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                    effectiveTaxonomySection === 'CATEGORIES'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  1. Cây danh mục sản phẩm ({categories.length})
                </button>
              ) : null}
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTaxonomySection === 'BRANDS'}
                data-testid="catalog-subtab-brand-lines"
                onClick={() => setTaxonomySection('BRANDS')}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  effectiveTaxonomySection === 'BRANDS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                2. Thương hiệu ({brands.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTaxonomySection === 'DESIGN_LINES'}
                data-testid="catalog-subtab-design-lines"
                onClick={() => setTaxonomySection('DESIGN_LINES')}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  effectiveTaxonomySection === 'DESIGN_LINES'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                3. Dòng thiết kế ({productLines.length})
              </button>
              {canSeeCategoriesSubTab ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveTaxonomySection === 'SIZE_CHARTS'}
                  data-testid="catalog-subtab-size-charts"
                  onClick={() => setTaxonomySection('SIZE_CHARTS')}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                    effectiveTaxonomySection === 'SIZE_CHARTS'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  4. Bảng thông số Size ({sizeCharts.length})
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {feedback ? (
        <div
          role="status"
          className="rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-5 py-3 text-xs text-[var(--adm-text)]"
        >
          {feedback}
        </div>
      ) : null}

      {activeViewMode === 'BRAND_LINES' ? (
        <BrandProductLineManagerPanel
          brands={brands}
          productLines={productLines}
          loading={brandsLinesLoading}
          canWrite={canWriteCatalog}
          darkMode={darkMode}
          fixedSection={
            focusedPage === 'TAXONOMY'
              ? effectiveTaxonomySection === 'DESIGN_LINES'
                ? 'DESIGN_LINES'
                : 'BRANDS'
              : undefined
          }
          initialBrandFilterId={taxonomyBrandFilterId}
          onSwitchToDesignLinesForBrand={(brandId) => {
            setTaxonomyBrandFilterId(brandId);
            setTaxonomySection('DESIGN_LINES');
          }}
          onReload={async () => {
            await Promise.all([loadBrandsAndLines(), loadAll()]);
            onRefreshOverview?.();
          }}
          onNotify={notify}
        />
      ) : null}

      {activeViewMode === 'CHANNEL_LISTINGS' ? (
        <div data-testid="catalog-subtab-channel-listings">
          <ChannelListingsModalPanel
            products={products}
            canWrite={canWriteCatalog}
            darkMode={darkMode}
            onNotify={notify}
          />
        </div>
      ) : null}

      {activeViewMode === 'CATEGORIES' && canSeeCategoriesSubTab ? (
        <CategorySizeChartTab
          roles={roles}
          session={effectiveSession}
          mfaVerified={mfaVerified}
          darkMode={darkMode}
          embeddedInTaxonomy={focusedPage === 'TAXONOMY'}
          fixedView={
            focusedPage === 'TAXONOMY'
              ? effectiveTaxonomySection === 'SIZE_CHARTS'
                ? 'SIZE_CHARTS'
                : 'CATEGORIES'
              : undefined
          }
          onNotify={notify}
          onRefreshOverview={() => {
            void loadAll();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {/* ===================================================================== */}
      {/* FOCUSED PAGE 5.1: PRODUCTS SHOWCASE TABLE                             */}
      {/* ===================================================================== */}
      {activeViewMode === 'PRODUCTS' ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          {/* Compact ~56px 1-line Header + Top-Right Primary CTA */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-lg font-semibold tracking-tight">
                Danh sách Sản phẩm &amp; Giá bán — Kệ trưng bày cửa hàng
              </h2>
              <span className="rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums">
                <AnimatedTelemetryNumber value={pagination.total} /> sản phẩm
              </span>
              {focusedPage === 'PRODUCTS' ? costVisibilityBadge : null}
              <div className="hidden w-40 xl:block">
                <LiveStackedHealthBar
                  isDark={darkMode}
                  heightClass="h-1.5"
                  segments={[
                    {
                      id: 'published',
                      label: 'Đang mở bán',
                      value: products.filter(
                        (p) => p.status === ProductStatus.PUBLISHED,
                      ).length,
                      tone: 'emerald',
                    },
                    {
                      id: 'draft',
                      label: 'Bản nháp ẩn',
                      value: products.filter(
                        (p) => p.status === ProductStatus.DRAFT,
                      ).length,
                      tone: 'amber',
                    },
                    {
                      id: 'archived',
                      label: 'Đã lưu trữ',
                      value: products.filter(
                        (p) => p.status === ProductStatus.ARCHIVED,
                      ).length,
                      tone: 'slate',
                    },
                  ]}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void loadAll()}
                className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--adm-surface-subtle)]"
              >
                Làm mới
              </button>
              {canWriteCatalog ? (
                <button
                  type="button"
                  data-testid="catalog-open-create-drawer-btn"
                  onClick={() => {
                    setNewStylingError(null);
                    setCreateDrawerOpen(true);
                  }}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] shadow-xs transition-opacity hover:opacity-90"
                >
                  + Thêm sản phẩm mới
                </button>
              ) : null}
            </div>
          </div>

          {/* Search, Category, Design Line & Status Filter Bar */}
          <div className="flex flex-wrap items-center gap-2 border-b border-[var(--adm-border)] px-5 py-3">
            <input
              type="search"
              data-testid="catalog-search-input"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Tìm tên sản phẩm, đường dẫn, chất liệu..."
              className={`min-w-[210px] flex-1 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
            <select
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Lọc theo danh mục"
              className={`max-w-[230px] rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">
                Mọi danh mục ({categoryHierarchy.rootCount} nhóm ·{' '}
                {categoryHierarchy.childCount} nhánh)
              </option>
              {categoryHierarchy.rows.map((row) => (
                <option key={row.category.id} value={row.category.slug}>
                  {row.selectLabel}
                </option>
              ))}
            </select>
            <select
              value={productLineFilter}
              onChange={(e) => {
                setProductLineFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Lọc theo Dòng thiết kế"
              className={`max-w-[220px] rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">
                Mọi dòng thiết kế ({orderedProductLines.length})
              </option>
              {orderedProductLines.map((line) => (
                <option key={line.id} value={line.id}>
                  {line.nameVi}
                  {typeof line.publishedProductCount === 'number'
                    ? ` (${line.publishedProductCount})`
                    : ''}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as 'ALL' | ProductStatus);
                setPage(1);
              }}
              aria-label="Lọc trạng thái kệ hàng"
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi trạng thái kệ</option>
              <option value={ProductStatus.PUBLISHED}>Đang mở bán</option>
              <option value={ProductStatus.DRAFT}>Bản nháp ẩn</option>
              <option value={ProductStatus.ARCHIVED}>Đã lưu trữ</option>
            </select>
            <label
              className={`flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-[11px] ${secondaryCls}`}
            >
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => {
                  setIncludeArchived(e.target.checked);
                  setPage(1);
                }}
                className="accent-[var(--adm-text)]"
              />
              <span>Hiện lưu trữ</span>
            </label>
            <button
              type="button"
              data-testid="catalog-filter-missing-styling"
              aria-pressed={missingStylingOnly}
              onClick={() => {
                setMissingStylingOnly((prev) => !prev);
                setPage(1);
              }}
              className={`whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                missingStylingOnly
                  ? 'border-amber-600 bg-amber-600 text-white'
                  : 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
              }`}
            >
              ◎ Thiếu ảnh Soi vải / Phối đồ
              {missingStylingOnly ? ` (${missingFilteredProducts.length})` : ''}
            </button>
          </div>

          {/* Visual Product Table (100% flush inside 1440x900) */}
          {loading ? (
            <p className={`p-8 text-center text-xs ${mutedCls}`}>
              Đang tải danh sách sản phẩm trưng bày...
            </p>
          ) : displayedProducts.length === 0 ? (
            <p className={`p-8 text-center text-xs ${mutedCls}`}>
              {missingStylingOnly
                ? 'Tất cả sản phẩm hiện có đều đã đủ ảnh Soi vải & cấu hình phối đồ người mẫu.'
                : 'Không tìm thấy sản phẩm nào khớp điều kiện lọc.'}
            </p>
          ) : (
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead
                  className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}
                >
                  <tr>
                    <th className="whitespace-nowrap px-4 py-2.5">
                      Sản phẩm &amp; Ảnh trưng bày
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">
                      Danh mục &amp; Phom dáng
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">
                      Giá bán niêm yết
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">
                      Màu sắc · Dải cỡ · Tồn
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5">
                      Trạng thái kệ
                    </th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {displayedProducts.map((product) => {
                    const expanded = expandedProductId === product.id;
                    const variantsList = Array.isArray(product.variants)
                      ? product.variants
                      : [];
                    const firstVariant = variantsList[0];
                    const rawProd = product as unknown as Record<
                      string,
                      unknown
                    >;
                    const rawThumb =
                      firstVariant?.lookbookMainUrl ||
                      firstVariant?.rackFrontUrl ||
                      (typeof rawProd.lookbookMainUrl === 'string'
                        ? rawProd.lookbookMainUrl
                        : '') ||
                      product.ogImageUrl ||
                      '';
                    const thumbUrl = rawThumb.trim()
                      ? normalizeAdminMediaUrl(rawThumb.trim()) ||
                        rawThumb.trim()
                      : '';
                    const hasHoverBack = Boolean(
                      firstVariant?.rackBackUrl?.trim(),
                    );
                    const allSkus = variantsList.flatMap((v) =>
                      (Array.isArray(v.skus) ? v.skus : []).map((s) => ({
                        ...s,
                        colorName: cleanDisplayColorName(v.colorName),
                        variantId: v.id,
                      })),
                    );
                    const salePrice = product.minPriceVnd ?? 0;
                    const baseMsrp = allSkus.reduce(
                      (m, s) => Math.max(m, s.basePriceVnd ?? 0),
                      salePrice,
                    );
                    const sizeRangeLabel = summarizeSizeRange(
                      allSkus.map((s) => String(s.sizeCode ?? '')),
                    );
                    const inStockSkuCount = allSkus.filter(
                      (s) => s.inStock,
                    ).length;
                    const stockSummary =
                      product.stockStatusSummary ??
                      (inStockSkuCount === 0
                        ? StockStatusSummary.OUT_OF_STOCK
                        : inStockSkuCount <= 2
                          ? StockStatusSummary.LOW_STOCK
                          : StockStatusSummary.IN_STOCK);

                    const isArchived =
                      product.status === ProductStatus.ARCHIVED;
                    const slotBadge = getOutfitSlotBadgeVi(product.outfitSlot);
                    const genderBadge = getGenderAffinityBadgeVi(
                      product.genderAffinity,
                    );
                    const hasFabricCloseup = Boolean(
                      product.fabricCloseupUrl?.trim(),
                    );
                    const missingReasons =
                      getProductMissingStylingReasonsVi(product);

                    const catRow = product.categorySlug
                      ? categoryHierarchy.bySlug.get(product.categorySlug)
                      : undefined;
                    const catDisplay = catRow?.parentName
                      ? `${catRow.parentName} → ${product.categoryName || catRow.category.name}`
                      : product.categoryName ||
                        catRow?.category.name ||
                        product.categorySlug;

                    const matchedLine = product.productLineId
                      ? productLineById.get(product.productLineId)
                      : null;
                    const lineLabel =
                      product.productLineName || matchedLine?.nameVi || null;
                    const fitCode = normalizeYaMeFitType(
                      product.fitType ?? FitType.F3_REGULAR,
                    );
                    const fitLabelVi = YAME_FIT_LABELS_VI[fitCode] ?? fitCode;
                    const colorSummary = variantsList
                      .map((v) => cleanDisplayColorName(v.colorName))
                      .join(', ');

                    return (
                      <Fragment key={product.id}>
                        <tr className="align-top hover:bg-[var(--adm-surface-subtle)]">
                          {/* Col 1: Real DB Photo Thumbnail + Name + Readiness Pills */}
                          <td className="px-4 py-3">
                            <div className="flex items-start gap-3">
                              {thumbUrl ? (
                                <img
                                  src={thumbUrl}
                                  alt={product.name}
                                  className="h-[58px] w-[44px] shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                                />
                              ) : (
                                <span className="flex h-[58px] w-[44px] shrink-0 items-center justify-center rounded-lg border border-dashed border-[var(--adm-border-strong)] px-1 text-center text-[9px] leading-tight text-[var(--adm-text-muted)]">
                                  Chưa tải ảnh
                                </span>
                              )}

                              <div className="min-w-0">
                                <p
                                  title={product.name}
                                  className="max-w-[230px] truncate font-semibold text-[var(--adm-text)]"
                                >
                                  {product.name}
                                </p>
                                <p
                                  title={
                                    product.fabricCompositionVi ||
                                    product.fabricComposition
                                  }
                                  className={`mt-0.5 max-w-[230px] truncate text-[11px] ${mutedCls}`}
                                >
                                  {product.fabricCompositionVi ||
                                    product.fabricComposition}
                                </p>

                                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                  {thumbUrl ? (
                                    <span
                                      className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${
                                        hasHoverBack
                                          ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                          : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                                      }`}
                                    >
                                      {hasHoverBack
                                        ? '✓ Ảnh mẫu + Hover'
                                        : '✓ Ảnh mẫu'}
                                    </span>
                                  ) : null}

                                  <button
                                    type="button"
                                    data-testid={`product-fabric-status-${product.id}`}
                                    onClick={() =>
                                      openStylingMetaDrawer(product)
                                    }
                                    title={
                                      hasFabricCloseup
                                        ? 'Đã có ảnh Soi vải cận cảnh — bấm để xem hoặc đổi ảnh'
                                        : 'Chưa có ảnh Soi vải cận cảnh — bấm để tải ảnh lên'
                                    }
                                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-medium transition-opacity hover:opacity-85 ${
                                      hasFabricCloseup
                                        ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                        : 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                    }`}
                                  >
                                    {hasFabricCloseup
                                      ? '◎ Soi vải'
                                      : '◎ Chưa Soi vải'}
                                  </button>

                                  <span
                                    data-testid={`product-slot-badge-${product.id}`}
                                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${slotBadge.toneCls}`}
                                  >
                                    {slotBadge.labelVi}
                                  </span>
                                  <span
                                    data-testid={`product-gender-badge-${product.id}`}
                                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${genderBadge.toneCls}`}
                                  >
                                    {genderBadge.labelVi}
                                  </span>
                                  {product.isTryonEnabled ? (
                                    <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2 py-0.5 text-[9.5px] font-medium text-[var(--adm-surface)]">
                                      Thử đồ AI
                                    </span>
                                  ) : null}
                                  {product.model3dUrl ? (
                                    <span
                                      title={product.model3dUrl}
                                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[9.5px] font-semibold"
                                    >
                                      3D
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          </td>

                          {/* Col 2: :3000 Menu Category, Design Line & Vietnamese Fit */}
                          <td className="px-3 py-3">
                            <p
                              title={catDisplay}
                              className="max-w-[180px] truncate font-medium"
                            >
                              {catDisplay}
                            </p>
                            {lineLabel ? (
                              <p
                                title={lineLabel}
                                className={`mt-0.5 max-w-[180px] truncate text-[11px] ${goldTextCls}`}
                              >
                                {lineLabel}
                              </p>
                            ) : null}
                            <span
                              title={fitLabelVi}
                              className={`mt-1 inline-block max-w-[180px] truncate rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] ${mutedCls}`}
                            >
                              {fitLabelVi}
                            </span>
                          </td>

                          {/* Col 3: :3000 Sale Price & Crossed-Out Base MSRP */}
                          <td className="whitespace-nowrap px-3 py-3 font-mono tabular-nums">
                            <p className="text-xs font-semibold text-[var(--adm-text)]">
                              {FORMAT_VND(salePrice)}
                            </p>
                            {baseMsrp > salePrice ? (
                              <p
                                className={`mt-0.5 text-[10.5px] line-through ${mutedCls}`}
                              >
                                {FORMAT_VND(baseMsrp)}
                              </p>
                            ) : null}
                          </td>

                          {/* Col 4: Real Color Swatches, Size Range & :3000 Stock Status */}
                          <td className="px-3 py-3">
                            <div className="flex items-center gap-1.5">
                              <div className="flex shrink-0 items-center -space-x-1">
                                {variantsList.slice(0, 4).map((v) => (
                                  <span
                                    key={v.id}
                                    title={cleanDisplayColorName(v.colorName)}
                                    style={{
                                      backgroundColor:
                                        v.colorHex || '#111111',
                                    }}
                                    className="inline-block h-3.5 w-3.5 rounded-full border border-white shadow-2xs dark:border-zinc-800"
                                  />
                                ))}
                              </div>
                              <span
                                title={colorSummary}
                                className="max-w-[140px] truncate text-[11px] font-medium"
                              >
                                {colorSummary || 'Chưa gắn màu'}
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 whitespace-nowrap tabular-nums">
                              <span
                                className={`font-mono text-[10.5px] ${mutedCls}`}
                              >
                                {sizeRangeLabel} · {allSkus.length} SKU
                              </span>
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${
                                  stockSummary === StockStatusSummary.IN_STOCK
                                    ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                    : stockSummary ===
                                        StockStatusSummary.LOW_STOCK
                                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                      : 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {stockSummary === StockStatusSummary.IN_STOCK
                                  ? 'Còn hàng'
                                  : stockSummary ===
                                      StockStatusSummary.LOW_STOCK
                                    ? 'Sắp hết'
                                    : 'Tạm hết'}
                              </span>
                            </div>
                          </td>

                          {/* Col 5: Vietnamese Shelf Status */}
                          <td className="whitespace-nowrap px-3 py-3 tabular-nums">
                            <span
                              className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                                isArchived
                                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                  : product.status === ProductStatus.DRAFT
                                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                    : 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              {isArchived
                                ? '● Lưu trữ'
                                : product.status === ProductStatus.DRAFT
                                  ? '● Bản nháp ẩn'
                                  : '● Đang mở bán'}
                            </span>
                          </td>

                          {/* Col 6: Flush Action Buttons */}
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {product.status === ProductStatus.PUBLISHED &&
                              product.slug ? (
                                <a
                                  href={buildStorefrontLiveUrl(
                                    `/san-pham/${encodeURIComponent(product.slug)}`,
                                  )}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  data-testid="admin-view-on-storefront-link"
                                  title={`Mở /san-pham/${product.slug} trực tiếp trên trang bán hàng`}
                                  className="whitespace-nowrap rounded-full border border-emerald-500/45 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 transition-opacity hover:opacity-85 dark:text-emerald-300"
                                >
                                  Xem trên trang bán hàng ↗
                                </a>
                              ) : null}

                              {canWriteCatalog &&
                              product.status === ProductStatus.DRAFT ? (
                                <button
                                  type="button"
                                  data-testid={`catalog-publish-spu-${product.id}`}
                                  disabled={publishingId === product.id}
                                  onClick={() =>
                                    void handlePublishProduct(product)
                                  }
                                  className="whitespace-nowrap rounded-full bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                >
                                  {publishingId === product.id
                                    ? 'Đang mở...'
                                    : 'Xuất bản'}
                                </button>
                              ) : null}

                              {canWriteCatalog ? (
                                <>
                                  <button
                                    type="button"
                                    data-testid={`catalog-edit-spu-${product.id}`}
                                    onClick={() =>
                                      openEditProductModal(product)
                                    }
                                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                                  >
                                    Sửa
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`catalog-add-variant-${product.id}`}
                                    onClick={() =>
                                      openAddVariantModal(product)
                                    }
                                    className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-surface)]"
                                  >
                                    + Màu/Size
                                  </button>
                                </>
                              ) : null}

                              <button
                                type="button"
                                data-testid={`catalog-styling-meta-btn-${product.id}`}
                                onClick={() => openStylingMetaDrawer(product)}
                                className={`whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                  missingReasons.length > 0
                                    ? 'border-amber-500/55 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                    : 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                }`}
                              >
                                Phối đồ &amp; Soi vải
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedProductId(
                                    expanded ? null : product.id,
                                  )
                                }
                                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] hover:bg-[var(--adm-surface-subtle)]"
                              >
                                {expanded ? 'Đóng SKU' : 'Mở SKU'}
                              </button>

                              {canWriteCatalog && !isArchived ? (
                                confirmArchiveId === product.id ? (
                                  <span className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      disabled={archivingId === product.id}
                                      onClick={() =>
                                        void handleArchiveProduct(product)
                                      }
                                      className="rounded-full bg-rose-700 px-2.5 py-1 text-[10.5px] font-semibold text-white"
                                    >
                                      {archivingId === product.id
                                        ? '...'
                                        : 'Xác nhận'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmArchiveId(null)}
                                      className="rounded-full border border-[var(--adm-border-strong)] px-2 py-1 text-[10.5px]"
                                    >
                                      Hủy
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    data-testid={`catalog-archive-spu-${product.id}`}
                                    onClick={() =>
                                      setConfirmArchiveId(product.id)
                                    }
                                    className="whitespace-nowrap rounded-full border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-700 dark:text-rose-300"
                                  >
                                    Lưu trữ
                                  </button>
                                )
                              ) : null}
                            </div>
                          </td>
                        </tr>

                        {expanded ? (
                          <tr>
                            <td
                              colSpan={6}
                              className="bg-[var(--adm-surface-subtle)] px-5 pb-4 pt-1"
                            >
                              <ProductExpandedSkuMatrixTable
                                productId={product.id}
                                allSkus={allSkus}
                                skuPriceDrafts={skuPriceDrafts}
                                setSkuPriceDrafts={setSkuPriceDrafts}
                                showCostPrice={showCostPrice}
                                canWriteCatalog={canWriteCatalog}
                                tableHeadCls={tableHeadCls}
                                inputCls={inputCls}
                                onUpdateSku={handleUpdateSku}
                              />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination Controls */}
          {missingStylingOnly ? (
            <PaginationBar
              page={missingProductsPag.page}
              pageSize={missingProductsPag.pageSize}
              totalItems={missingProductsPag.totalItems}
              onPageChange={missingProductsPag.setPage}
              onPageSizeChange={missingProductsPag.setPageSize}
              pageSizeOptions={missingProductsPag.pageSizeOptions}
              loading={loading}
              itemLabel="sản phẩm thiếu cấu hình"
            />
          ) : (
            <PaginationBar
              page={pagination.page}
              pageSize={pageSize}
              totalItems={pagination.total}
              onPageChange={(nextPage) => setPage(nextPage)}
              onPageSizeChange={(nextSize) => {
                setPageSize(nextSize);
                setPage(1);
              }}
              pageSizeOptions={[10, 20, 50, 100]}
              loading={loading}
              itemLabel="sản phẩm"
            />
          )}
        </section>
      ) : null}

      {/* ===================================================================== */}
      {/* DRAWER 1: CREATE PRODUCT                                              */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={createDrawerOpen && canWriteCatalog}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thêm sản phẩm mới"
        testId="catalog-create-product-drawer"
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        title="Thêm sản phẩm mới"
        headerExtra={
          <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
            Đầy đủ ảnh mẫu mặc, ảnh mặt trước, ảnh mặt sau khi rê chuột, màu
            sắc, dải kích cỡ và giá bán thực tế trên trang bán hàng.
          </p>
        }
        onClose={() => setCreateDrawerOpen(false)}
        onSubmit={handleCreateProduct}
        cancelLabel="Hủy bỏ"
        submitLabel={
          newShelfStatus === ProductStatus.PUBLISHED
            ? 'Lưu & Mở bán ngay'
            : 'Lưu bản nháp'
        }
        submittingLabel="Đang lưu sản phẩm..."
        submitting={creatingProduct}
        submitTestId="catalog-create-product-submit-btn"
      >
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {/* 1) Core Product Info */}
          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="block sm:col-span-2">
              <span className={`font-medium ${secondaryCls}`}>
                Tên sản phẩm hiển thị *
              </span>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="VD: Áo Thun Cổ Tròn Nam Cotton Compact 240gsm"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>

            <label className="block sm:col-span-2">
              <span className={`font-medium ${secondaryCls}`}>
                Điểm nhấn ngắn dưới tên sản phẩm
              </span>
              <input
                type="text"
                value={newSubtitle}
                onChange={(e) => setNewSubtitle(e.target.value)}
                placeholder="VD: Thoáng mát cả ngày · Bo cổ chống bai dão · Giữ phom sau 50 lần giặt"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Danh mục sản phẩm *
              </span>
              <select
                value={newCategorySlug}
                onChange={(e) => {
                  const nextSlug = e.target.value;
                  setNewCategorySlug(nextSlug);
                  if (!isPerfumeCategorySlug(nextSlug)) {
                    setNewVolumeMl('');
                  }
                }}
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                {categoryHierarchy.rows.length > 0 ? (
                  categoryHierarchy.rows.map((row) => (
                    <option key={row.category.slug} value={row.category.slug}>
                      {row.selectLabel}
                    </option>
                  ))
                ) : (
                  <option value={newCategorySlug}>{newCategorySlug}</option>
                )}
              </select>
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Thương hiệu &amp; Dòng thiết kế
              </span>
              <select
                value={newProductLineId}
                onChange={(e) => setNewProductLineId(e.target.value)}
                aria-label="Chọn Dòng thiết kế"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                <option value="">-- Mặc định thương hiệu TryVibe --</option>
                {orderedProductLines.map((line) => (
                  <option key={line.id} value={line.id}>
                    {line.nameVi} (/{line.slug})
                  </option>
                ))}
              </select>
            </label>

            <label className="block sm:col-span-2">
              <span className={`font-medium ${secondaryCls}`}>
                Mô tả chi tiết thiết kế &amp; công năng
              </span>
              <textarea
                rows={2}
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                placeholder="Mô tả chi tiết phom dáng, cảm giác mặc, hoàn cảnh sử dụng và hướng dẫn bảo quản..."
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>
          </div>

          {/* 2) :3000 Pricing */}
          {(() => {
            const msrpInfo = computeYaMeMsrpPricing(Number(newBasePrice));
            return (
              <div className={`space-y-3 rounded-2xl border p-3.5 ${subCardCls}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    Giá niêm yết &amp; Giá bán thực tế
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
                    <span
                      className={`rounded-full border px-2.5 py-0.5 font-semibold ${
                        msrpInfo.is7kEnding
                          ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      {msrpInfo.is7kEnding
                        ? '✓ Chuẩn giá đuôi ...7.000₫'
                        : `Gợi ý đuôi ...7.000₫: ${FORMAT_VND(msrpInfo.msrp7k)}`}
                    </span>
                    {!msrpInfo.is7kEnding ? (
                      <button
                        type="button"
                        onClick={() => {
                          setNewBasePrice(String(msrpInfo.msrp7k));
                          setNewSalePrice(String(msrpInfo.baseline5Pct));
                        }}
                        className="rounded-full border border-[var(--adm-text)] px-2.5 py-0.5 font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                      >
                        Áp {FORMAT_VND(msrpInfo.msrp7k)}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div
                  className={`grid gap-3 ${
                    showCostPrice ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
                  }`}
                >
                  <label className="block">
                    <span className={`font-medium ${secondaryCls}`}>
                      Giá niêm yết gốc (VND) *
                    </span>
                    <input
                      type="number"
                      required
                      min={0}
                      value={newBasePrice}
                      onChange={(e) => setNewBasePrice(e.target.value)}
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                    />
                  </label>

                  <label className="block">
                    <span className={`font-medium ${secondaryCls}`}>
                      Giá bán thực tế (VND) *
                    </span>
                    <input
                      type="number"
                      required
                      min={0}
                      value={newSalePrice}
                      onChange={(e) => setNewSalePrice(e.target.value)}
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                    />
                  </label>

                  {showCostPrice ? (
                    <label className="block">
                      <span className={`font-medium ${secondaryCls}`}>
                        Giá vốn nhập dự kiến (VND)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={newCostPrice}
                        onChange={(e) => setNewCostPrice(e.target.value)}
                        className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono tabular-nums outline-none ${inputCls}`}
                      />
                    </label>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className={mutedCls}>Áp nhanh ưu đãi mở bán:</span>
                  <button
                    type="button"
                    onClick={() =>
                      setNewSalePrice(String(msrpInfo.baseline5Pct))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 font-mono text-[10.5px]"
                  >
                    Giá thường -5% ({FORMAT_VND(msrpInfo.baseline5Pct)})
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setNewSalePrice(String(msrpInfo.launch20Pct))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 font-mono text-[10.5px]"
                  >
                    Ra mắt 7 ngày -20% ({FORMAT_VND(msrpInfo.launch20Pct)})
                  </button>
                </div>
              </div>
            );
          })()}

          {/* 3) 4 Real DB Photo Slots for :3000 Card, Hover Flip & AI Try-On */}
          <div className="space-y-1.5">
            <p className="font-semibold">
              Bộ ảnh trưng bày sản phẩm &amp; Phòng thử đồ AI
            </p>
            <SpuPrimaryMediaFields
              idPrefix="create-spu"
              lookbookMainUrl={newLookbookMainUrl}
              rackFrontUrl={newRackFrontUrl}
              rackBackUrl={newRackBackUrl}
              tryonFlatAssetUrl={newTryonFlatAssetUrl}
              inputCls={inputCls}
              subCardCls={subCardCls}
              secondaryCls={secondaryCls}
              canWrite={canWriteCatalog}
              onNotify={notify}
              onChange={(patch) => {
                if (patch.lookbookMainUrl !== undefined) {
                  setNewLookbookMainUrl(patch.lookbookMainUrl);
                }
                if (patch.rackFrontUrl !== undefined) {
                  setNewRackFrontUrl(patch.rackFrontUrl);
                }
                if (patch.rackBackUrl !== undefined) {
                  setNewRackBackUrl(patch.rackBackUrl);
                }
                if (patch.tryonFlatAssetUrl !== undefined) {
                  setNewTryonFlatAssetUrl(patch.tryonFlatAssetUrl);
                  if (patch.tryonFlatAssetUrl.trim()) {
                    setNewStylingDraft((prev) => ({
                      ...prev,
                      isTryonEnabled: true,
                    }));
                  }
                }
              }}
            />
          </div>

          {/* 4) Initial Color Swatch, Quick Size Ladder & :3000 Shelf Status */}
          <div className={`space-y-3 rounded-2xl border p-3.5 ${subCardCls}`}>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>
                  Tên màu sắc khởi tạo *
                </span>
                <input
                  type="text"
                  required
                  value={newColorName}
                  onChange={(e) => setNewColorName(e.target.value)}
                  placeholder="VD: Đen Tuyền"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>
                  Mã chấm màu hiển thị
                </span>
                <div className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    aria-label="Chọn bảng màu"
                    value={
                      /^#[0-9a-fA-F]{6}$/.test(newColorHex)
                        ? newColorHex
                        : '#111111'
                    }
                    onChange={(e) => setNewColorHex(e.target.value)}
                    className="h-9 w-10 shrink-0 rounded-lg border border-[var(--adm-border-strong)]"
                  />
                  <input
                    type="text"
                    value={newColorHex}
                    onChange={(e) => setNewColorHex(e.target.value)}
                    className={`min-w-0 flex-1 rounded-xl border px-2.5 py-2 font-mono outline-none ${inputCls}`}
                  />
                </div>
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>
                  Trạng thái mở bán *
                </span>
                <select
                  value={newShelfStatus}
                  onChange={(e) =>
                    setNewShelfStatus(e.target.value as ProductStatus)
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-medium outline-none ${inputCls}`}
                >
                  <option value={ProductStatus.PUBLISHED}>
                    Mở bán ngay trên cửa hàng
                  </option>
                  <option value={ProductStatus.DRAFT}>
                    Lưu bản nháp ẩn
                  </option>
                </select>
              </label>
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Chọn nhanh dải kích cỡ mở bán ({newSelectedSizes.length} cỡ) *
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setNewSelectedSizes([
                        SizeCode.S,
                        SizeCode.M,
                        SizeCode.L,
                        SizeCode.XL,
                        SizeCode.XXL,
                      ])
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Áo S–XXL
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setNewSelectedSizes([
                        SizeCode.W29,
                        SizeCode.W30,
                        SizeCode.W31,
                        SizeCode.W32,
                        SizeCode.W34,
                      ])
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Quần 29–34
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setNewSelectedSizes([
                        SizeCode.EU39,
                        SizeCode.EU40,
                        SizeCode.EU41,
                        SizeCode.EU42,
                        SizeCode.EU43,
                      ])
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Giày 39–43
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewSelectedSizes([SizeCode.FREESIZE])}
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Freesize
                  </button>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {QUICK_CREATE_SIZE_CHOICES.map((sz) => {
                  const active = newSelectedSizes.includes(sz);
                  return (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => toggleCreateSize(sz)}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                        active
                          ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                      }`}
                    >
                      {sz}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 5) Fabric, GSM Weight, Stretch, Fit System & Size Chart */}
          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="block sm:col-span-2">
              <span className={`font-medium ${secondaryCls}`}>
                Thành phần chất liệu vải *
              </span>
              <input
                type="text"
                required
                value={newFabric}
                onChange={(e) => setNewFabric(e.target.value)}
                placeholder="VD: 100% Cotton Compact 2C 240gsm"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Định lượng vải (vd: 240gsm)
              </span>
              <input
                type="text"
                value={newFabricWeight}
                onChange={(e) => setNewFabricWeight(e.target.value)}
                placeholder="240gsm"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Độ co giãn vải
              </span>
              <select
                value={newStretchLevel}
                onChange={(e) =>
                  setNewStretchLevel(e.target.value as StretchLevel)
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                <option value={StretchLevel.NONE}>Không co giãn</option>
                <option value={StretchLevel.LIGHT}>Co giãn nhẹ</option>
                <option value={StretchLevel.HIGH}>Co giãn cao</option>
              </select>
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Hệ phom dáng (F1–F5)
              </span>
              <select
                value={newFitType}
                onChange={(e) => setNewFitType(e.target.value as FitType)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                {YAME_CANONICAL_FIT_CODES.map((code) => (
                  <option key={code} value={code}>
                    {YAME_FIT_LABELS_VI[code]}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>
                Bảng thông số kích cỡ
              </span>
              <select
                value={newSizeChartId}
                onChange={(e) => setNewSizeChartId(e.target.value)}
                aria-label="Chọn Bảng thông số Size"
                data-testid="create-spu-size-chart-select"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                <option value="">-- Tự khớp theo danh mục --</option>
                {sizeCharts.map((chart) => (
                  <option key={chart.id} value={chart.id}>
                    {chart.name}
                  </option>
                ))}
              </select>
            </label>

            {isPerfumeCategorySlug(newCategorySlug) ? (
              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>
                  Dung tích chai nước hoa (ml)
                </span>
                <select
                  value={newVolumeMl}
                  onChange={(e) => setNewVolumeMl(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value="">— Chọn dung tích —</option>
                  <option value="8">8 ml (Chai bỏ túi)</option>
                  <option value="50">50 ml (Chai tiêu chuẩn)</option>
                </select>
              </label>
            ) : null}
          </div>

          {/* 5B) Collapsible Per-Size Measurements Table (Collapsed by default on Quick Create) */}
          <ProductSizeMeasurementsSection
            defaultOpen={false}
            canWrite={canWriteCatalog}
            overrideRows={newSizeMeasurementsOverride}
            onChangeOverride={setNewSizeMeasurementsOverride}
            selectedSizeChartId={newSizeChartId}
            sizeCharts={sizeCharts}
            fitType={newFitType}
            categorySlug={newCategorySlug}
            categoryId={newCategoryMeta?.id}
            categoryName={newCategoryMeta?.name}
            productName={newName}
            activeSizeCodes={newSelectedSizes}
            volumeMl={newVolumeMl.trim() ? Number(newVolumeMl) : null}
            physicalWidthCm={
              newStylingDraft.physicalWidthCm.trim()
                ? Number(newStylingDraft.physicalWidthCm)
                : null
            }
            inputCls={inputCls}
            subCardCls={subCardCls}
            mutedCls={mutedCls}
          />

          {/* 6A) Collapsible Packaging, Physical Specs, Warranty & Exchange Policy Accordion */}
          <details className={`rounded-2xl border p-3.5 ${subCardCls}`}>
            <summary className="cursor-pointer font-semibold select-none">
              Quy cách đóng gói, Kích thước vật lý, Bảo hành &amp; Đổi cỡ 14
              ngày
            </summary>
            <div
              data-testid="yame-mens-spu-config-bar"
              className="mt-3 grid gap-3 sm:grid-cols-2"
            >
              <SpuYaMePolicyFields
                fitType={newFitType}
                packQty={newPackQty}
                volumeMl={newVolumeMl}
                physicalWidthCm={newStylingDraft.physicalWidthCm}
                warrantyDays={newWarrantyDays}
                warrantyPolicy={newWarrantyPolicy}
                exchangePolicy={newExchangePolicy}
                hideFitSelect
                showVolumeMl
                compact
                inputCls={inputCls}
                secondaryCls={secondaryCls}
                onChange={(patch) => {
                  if (patch.fitType !== undefined) setNewFitType(patch.fitType);
                  if (patch.packQty !== undefined) setNewPackQty(patch.packQty);
                  if (patch.volumeMl !== undefined)
                    setNewVolumeMl(patch.volumeMl);
                  if (patch.physicalWidthCm !== undefined) {
                    setNewWidthOverridden(true);
                    setNewStylingDraft((prev) => ({
                      ...prev,
                      physicalWidthCm: patch.physicalWidthCm ?? '',
                    }));
                  }
                  if (patch.warrantyDays !== undefined)
                    setNewWarrantyDays(patch.warrantyDays);
                  if (patch.warrantyPolicy !== undefined)
                    setNewWarrantyPolicy(patch.warrantyPolicy);
                  if (patch.exchangePolicy !== undefined)
                    setNewExchangePolicy(patch.exchangePolicy);
                }}
              />
            </div>
          </details>

          {/* 6B) Collapsible AI Model Styling, Fabric Loupe & 3D .glb Accordion */}
          <details className={`rounded-2xl border p-3.5 ${subCardCls}`}>
            <summary className="cursor-pointer font-semibold select-none">
              Phối đồ người mẫu AI, Soi thớ vải &amp; Mô hình 3D (.glb)
            </summary>
            <div className="mt-3 space-y-3">
              <ModelStylingFabricSection
                idPrefix="create-spu"
                draft={newStylingDraft}
                onChange={(patch, manualField) => {
                  if (manualField === 'outfitSlot') setNewSlotOverridden(true);
                  if (manualField === 'genderAffinity')
                    setNewGenderOverridden(true);
                  if (manualField === 'physicalWidthCm')
                    setNewWidthOverridden(true);
                  setNewStylingDraft((prev) => ({ ...prev, ...patch }));
                }}
                suggestedMeta={newStylingSuggestion}
                isSlotOverridden={newSlotOverridden}
                isGenderOverridden={newGenderOverridden}
                onResetAutoSuggestion={() => {
                  setNewSlotOverridden(false);
                  setNewGenderOverridden(false);
                  setNewWidthOverridden(false);
                  setNewStylingDraft((prev) => ({
                    ...prev,
                    outfitSlot: newStylingSuggestion.outfitSlot,
                    genderAffinity: newStylingSuggestion.genderAffinity,
                    physicalWidthCm:
                      newStylingSuggestion.suggestedPhysicalWidthCm
                        ? String(newStylingSuggestion.suggestedPhysicalWidthCm)
                        : prev.physicalWidthCm,
                  }));
                }}
                errorMessage={newStylingError}
                onErrorMessage={setNewStylingError}
                canWrite={canWriteCatalog}
                darkMode={darkMode}
                inputCls={inputCls}
                subCardCls={subCardCls}
                mutedCls={mutedCls}
                secondaryCls={secondaryCls}
                goldTextCls={goldTextCls}
                onNotify={notify}
              />

              <SpuGlbModelUploadCard
                testIdPrefix="create-spu"
                model3dUrl={newModel3dUrl}
                uploading={uploadingGlbTarget === 'create'}
                disabled={Boolean(uploadingGlbTarget)}
                subCardCls={subCardCls}
                goldTextCls={goldTextCls}
                onUploadFile={(f) => void handleUploadGlbModel(f, 'create')}
                onClear={() => setNewModel3dUrl(null)}
              />
            </div>
          </details>
        </div>
      </AdminModalShell>

      {/* ===================================================================== */}
      {/* DRAWER 2: QUICK MODEL STYLING & FABRIC LOUPE                          */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={Boolean(stylingDrawer)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Cấu hình Phối đồ Người mẫu và Soi vải"
        testId="catalog-styling-meta-drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={
          stylingDrawer ? (
            <span title={stylingDrawer.productName} className="block truncate">
              Phối đồ &amp; Soi vải — {stylingDrawer.productName}
            </span>
          ) : (
            ''
          )
        }
        headerExtra={
          stylingDrawer ? (
            <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
              Danh mục: {stylingDrawer.categoryName} (/{stylingDrawer.categorySlug})
            </p>
          ) : null
        }
        onClose={() => setStylingDrawer(null)}
        onSubmit={handleSaveStylingDrawer}
        cancelLabel="Hủy bỏ"
        submitLabel={canWriteCatalog ? 'Lưu Phối đồ & Soi vải' : undefined}
        submittingLabel="Đang lưu cấu hình..."
        submitting={savingStylingDrawer}
        submitTestId="catalog-styling-meta-save-btn"
      >
        {stylingDrawer ? (
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {(() => {
              const drawerSuggestion = suggestProductStylingMeta({
                categorySlug: stylingDrawer.categorySlug,
                categoryName: stylingDrawer.categoryName,
                productName: stylingDrawer.productName,
                existingGender: stylingDrawer.gender,
              });
              return (
                <ModelStylingFabricSection
                  idPrefix="drawer-spu"
                  draft={stylingDrawer}
                  onChange={(patch) =>
                    setStylingDrawer((prev) =>
                      prev ? { ...prev, ...patch } : prev,
                    )
                  }
                  suggestedMeta={drawerSuggestion}
                  isSlotOverridden={
                    stylingDrawer.outfitSlot !== drawerSuggestion.outfitSlot
                  }
                  isGenderOverridden={
                    stylingDrawer.genderAffinity !==
                    drawerSuggestion.genderAffinity
                  }
                  onResetAutoSuggestion={() =>
                    setStylingDrawer((prev) =>
                      prev
                        ? {
                            ...prev,
                            outfitSlot: drawerSuggestion.outfitSlot,
                            genderAffinity: drawerSuggestion.genderAffinity,
                            physicalWidthCm:
                              drawerSuggestion.suggestedPhysicalWidthCm
                                ? String(
                                    drawerSuggestion.suggestedPhysicalWidthCm,
                                  )
                                : prev.physicalWidthCm,
                          }
                        : prev,
                    )
                  }
                  errorMessage={stylingDrawerError}
                  onErrorMessage={setStylingDrawerError}
                  canWrite={canWriteCatalog}
                  darkMode={darkMode}
                  inputCls={inputCls}
                  subCardCls={subCardCls}
                  mutedCls={mutedCls}
                  secondaryCls={secondaryCls}
                  goldTextCls={goldTextCls}
                  onNotify={notify}
                />
              );
            })()}

            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                disabled={!canWriteCatalog}
                checked={stylingDrawer.isTryonEnabled}
                onChange={(e) =>
                  setStylingDrawer((prev) =>
                    prev
                      ? { ...prev, isTryonEnabled: e.target.checked }
                      : prev,
                  )
                }
                className="accent-[var(--adm-text)]"
              />
              <span>
                Cho phép phối đồ trên Người mẫu &amp; Phòng thử đồ ảo AI
              </span>
            </label>
          </div>
        ) : null}
      </AdminModalShell>

      {/* ===================================================================== */}
      {/* DRAWERS 3 & 4: EDIT PRODUCT & ADD COLOR/SIZE VARIANT (:3000 SYNC)     */}
      {/* ===================================================================== */}
      <CatalogProductEditAndVariantDrawers
        darkMode={darkMode}
        canWriteCatalog={canWriteCatalog}
        showCostPrice={showCostPrice}
        editingProduct={editingProduct}
        setEditingProduct={setEditingProduct}
        savingProductEdit={savingProductEdit}
        onSaveProductEdit={handleSaveProductEdit}
        variantForm={variantForm}
        setVariantForm={setVariantForm}
        savingVariant={savingVariant}
        onSaveNewVariant={handleSaveNewVariant}
        categoryRows={categoryHierarchy.rows}
        brands={brands}
        productLines={productLines}
        productLineById={productLineById}
        sizeCharts={sizeCharts}
        inputCls={inputCls}
        subCardCls={subCardCls}
        secondaryCls={secondaryCls}
        mutedCls={mutedCls}
        onNotify={notify}
        editGlbSlot={
          editingProduct ? (
            <SpuGlbModelUploadCard
              testIdPrefix="edit-spu"
              model3dUrl={editingProduct.model3dUrl}
              uploading={uploadingGlbTarget === 'edit'}
              disabled={Boolean(uploadingGlbTarget)}
              className="sm:col-span-2"
              subCardCls={subCardCls}
              goldTextCls={goldTextCls}
              onUploadFile={(f) => void handleUploadGlbModel(f, 'edit')}
              onClear={() =>
                setEditingProduct({ ...editingProduct, model3dUrl: null })
              }
            />
          ) : null
        }
      />
    </div>
  );
}
