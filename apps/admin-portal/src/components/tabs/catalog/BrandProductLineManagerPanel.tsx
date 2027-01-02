'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  YAME_DESIGN_LINES,
  resolveCanonicalYaMeLineSlug,
  type BrandDto,
  type BrandProductLineDto,
  type ProductLineMerchandisingReadinessDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { adminFetch, normalizeAdminMediaUrl } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import {
  BRAND_TYPE_LABELS,
  COPYRIGHT_STATUS_META,
  PRODUCT_LINE_STATUS_LABELS,
  buildCanonicalProductLineUrl,
  buildProductLineCode,
  formatVnDateOnly,
  formatVndCompact,
  slugifyVi,
} from '../hero/hero-merchandising-utils';
import { sortDesignLinesCanonically } from './catalog-styling-meta-utils';

export interface BrandProductLineManagerPanelProps {
  brands: readonly BrandDto[];
  productLines: readonly BrandProductLineDto[];
  loading: boolean;
  canWrite: boolean;
  darkMode: boolean;
  fixedSection?: 'BRANDS' | 'DESIGN_LINES';
  initialBrandFilterId?: string;
  onSwitchToDesignLinesForBrand?: (brandId: string) => void;
  onReload: () => Promise<void>;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
}

interface BrandFormState {
  id: string | null;
  name: string;
  slug: string;
  slugTouched: boolean;
  originCountry: string;
  brandType: BrandType;
  logoUrl: string;
  coverImageUrl: string;
  storyVi: string;
  sortOrder: string;
  isActive: boolean;
}

interface ProductLineFormState {
  id: string | null;
  brandId: string;
  nameVi: string;
  slug: string;
  slugTouched: boolean;
  code: string;
  codeTouched: boolean;
  taglineVi: string;
  signatureMaterial: string;
  storyVi: string;
  heroBannerUrl: string;
  lookbookMoodPreset: string;
  enable3dRack: boolean;
  status: BrandProductLineStatus;
  sortOrder: string;
  ngayHetHan: string;
  licensorName: string;
  licenseCode: string;
}

const EMPTY_BRAND_FORM: BrandFormState = {
  id: null,
  name: '',
  slug: '',
  slugTouched: false,
  originCountry: 'Việt Nam',
  brandType: BrandType.IN_HOUSE_ATELIER,
  logoUrl: '',
  coverImageUrl: '',
  storyVi: '',
  sortOrder: '0',
  isActive: true,
};

const EMPTY_LINE_FORM: ProductLineFormState = {
  id: null,
  brandId: '',
  nameVi: '',
  slug: '',
  slugTouched: false,
  code: '',
  codeTouched: false,
  taglineVi: '',
  signatureMaterial: '',
  storyVi: '',
  heroBannerUrl: '',
  lookbookMoodPreset: 'ATELIER_GOLD',
  enable3dRack: true,
  status: BrandProductLineStatus.ACTIVE,
  sortOrder: '0',
  ngayHetHan: '',
  licensorName: '',
  licenseCode: '',
};

const COPYRIGHT_BADGE_TONE_CLS: Readonly<
  Record<'emerald' | 'gold' | 'amber' | 'rose', string>
> = {
  emerald:
    'border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  gold: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
  amber:
    'border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  rose: 'border-rose-500/55 bg-rose-500/15 text-rose-700 dark:text-rose-300',
};

function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function extractProductList(data: unknown): ProductSpuDto[] {
  if (Array.isArray(data)) return data as ProductSpuDto[];
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const key of ['items', 'products', 'list']) {
      if (Array.isArray(rec[key])) return rec[key] as ProductSpuDto[];
    }
  }
  return [];
}

export function BrandProductLineManagerPanel({
  brands,
  productLines,
  loading,
  canWrite,
  darkMode,
  fixedSection,
  initialBrandFilterId,
  onSwitchToDesignLinesForBrand,
  onReload,
  onNotify,
}: BrandProductLineManagerPanelProps) {
  // Filters for Brands table
  const [brandSearch, setBrandSearch] = useState('');
  const [brandTypeFilter, setBrandTypeFilter] = useState<'ALL' | BrandType>(
    'ALL',
  );

  // Filters for Product Lines table
  const [lineSearch, setLineSearch] = useState('');
  const [lineBrandFilter, setLineBrandFilter] = useState<string>(
    initialBrandFilterId || 'ALL',
  );
  const [lineStatusFilter, setLineStatusFilter] = useState<
    'ALL' | BrandProductLineStatus
  >('ALL');

  useEffect(() => {
    if (initialBrandFilterId) {
      setLineBrandFilter(initialBrandFilterId);
    }
  }, [initialBrandFilterId]);

  // Modals
  const [brandModal, setBrandModal] = useState<BrandFormState | null>(null);
  const [brandSaving, setBrandSaving] = useState(false);

  const [lineModal, setLineModal] = useState<ProductLineFormState | null>(null);
  const [lineSaving, setLineSaving] = useState(false);

  // Bulk Assign Products Modal
  const [assigningLine, setAssigningLine] =
    useState<BrandProductLineDto | null>(null);
  const [assignCatalogProducts, setAssignCatalogProducts] = useState<
    ProductSpuDto[]
  >([]);
  const [assignLoading, setAssignLoading] = useState(false);
  const [assignSaving, setAssignSaving] = useState(false);
  const [assignSelectedIds, setAssignSelectedIds] = useState<string[]>([]);
  const [assignMode, setAssignMode] = useState<'SET' | 'ADD' | 'REMOVE'>('SET');
  const [assignSearch, setAssignSearch] = useState('');
  const [assignFilter, setAssignFilter] = useState<
    'ALL' | 'IN_LINE' | 'UNASSIGNED'
  >('ALL');

  // Escape key closes open modal
  useEffect(() => {
    if (!brandModal && !lineModal && !assigningLine) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (assigningLine) setAssigningLine(null);
      else if (lineModal) setLineModal(null);
      else if (brandModal) setBrandModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [brandModal, lineModal, assigningLine]);

  const brandById = useMemo(() => {
    const map = new Map<string, BrandDto>();
    for (const b of brands) map.set(b.id, b);
    return map;
  }, [brands]);

  const lineCountByBrandId = useMemo(() => {
    const map = new Map<string, number>();
    for (const line of productLines) {
      map.set(line.brandId, (map.get(line.brandId) ?? 0) + 1);
    }
    return map;
  }, [productLines]);

  const filteredBrands = useMemo(() => {
    const q = brandSearch.trim().toLowerCase();
    return brands.filter((b) => {
      if (brandTypeFilter !== 'ALL' && b.brandType !== brandTypeFilter) {
        return false;
      }
      if (q) {
        const hay =
          `${b.name} ${b.slug} ${b.originCountry ?? ''} ${b.storyVi ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [brands, brandSearch, brandTypeFilter]);

  const brandsPag = usePagination(filteredBrands, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [brandSearch, brandTypeFilter],
  });

  const filteredLines = useMemo(() => {
    const q = lineSearch.trim().toLowerCase();
    const matched = productLines.filter((line) => {
      if (lineBrandFilter !== 'ALL' && line.brandId !== lineBrandFilter) {
        return false;
      }
      if (lineStatusFilter !== 'ALL' && line.status !== lineStatusFilter) {
        return false;
      }
      if (q) {
        const b = brandById.get(line.brandId);
        const canonicalSlug = resolveCanonicalYaMeLineSlug(line.slug);
        const hay =
          `${line.nameVi} ${line.code} ${line.slug} ${canonicalSlug} ${line.signatureMaterial ?? ''} ${line.brandName ?? b?.name ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return sortDesignLinesCanonically(matched);
  }, [productLines, lineSearch, lineBrandFilter, lineStatusFilter, brandById]);

  const linesPag = usePagination(filteredLines, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [lineSearch, lineBrandFilter, lineStatusFilter],
  });

  // Bulk assign modal list & pagination
  const selectedIdSet = useMemo(
    () => new Set(assignSelectedIds),
    [assignSelectedIds],
  );

  const filteredAssignProducts = useMemo(() => {
    const q = assignSearch.trim().toLowerCase();
    return assignCatalogProducts.filter((prod) => {
      if (assignFilter === 'IN_LINE' && !selectedIdSet.has(prod.id)) {
        return false;
      }
      if (assignFilter === 'UNASSIGNED' && Boolean(prod.productLineId)) {
        return false;
      }
      if (q) {
        const hay =
          `${prod.name} ${prod.slug} ${prod.categorySlug} ${prod.productLineName ?? ''} ${prod.fabricComposition}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [assignCatalogProducts, assignSearch, assignFilter, selectedIdSet]);

  const assignPag = usePagination(filteredAssignProducts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [assignSearch, assignFilter, assigningLine?.id],
  });

  // --- Brand CRUD Handlers ---
  const openCreateBrand = () => {
    setBrandModal({
      ...EMPTY_BRAND_FORM,
      sortOrder: String(brands.length),
    });
  };

  const openEditBrand = (brand: BrandDto) => {
    setBrandModal({
      id: brand.id,
      name: brand.name,
      slug: brand.slug,
      slugTouched: true,
      originCountry: brand.originCountry ?? 'Việt Nam',
      brandType: brand.brandType ?? BrandType.IN_HOUSE_ATELIER,
      logoUrl: brand.logoUrl ?? '',
      coverImageUrl: brand.coverImageUrl ?? '',
      storyVi: brand.storyVi ?? '',
      sortOrder: String(brand.sortOrder ?? 0),
      isActive: brand.isActive !== false,
    });
  };

  const handleSaveBrand = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!brandModal || !canWrite) return;

    const trimmedName = brandModal.name.trim();
    const resolvedSlug = (brandModal.slug.trim() || slugifyVi(trimmedName)).trim();
    if (trimmedName.length < 2 || !resolvedSlug) {
      onNotify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN THƯƠNG HIỆU',
        message: 'Tên thương hiệu và đường dẫn slug không được bỏ trống.',
      });
      return;
    }

    const payload = {
      name: trimmedName,
      slug: resolvedSlug,
      originCountry: brandModal.originCountry.trim() || 'Việt Nam',
      brandType: brandModal.brandType,
      logoUrl: brandModal.logoUrl.trim() || null,
      coverImageUrl: brandModal.coverImageUrl.trim() || null,
      storyVi: brandModal.storyVi.trim() || null,
      sortOrder: Math.round(Number(brandModal.sortOrder || 0)),
      isActive: brandModal.isActive,
    };

    setBrandSaving(true);
    const isEdit = Boolean(brandModal.id);
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/brands/${encodeURIComponent(brandModal.id!)}`
        : '/api/v1/admin/brands',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setBrandSaving(false);

    if (res.ok) {
      setBrandModal(null);
      onNotify({
        kind: 'success',
        title: isEdit ? 'ĐÃ CẬP NHẬT THƯƠNG HIỆU' : 'ĐÃ TẠO THƯƠNG HIỆU MỚI',
        message: `Đã lưu thương hiệu "${trimmedName}" (${resolvedSlug}).`,
      });
      await onReload();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU THƯƠNG HIỆU THẤT BẠI',
        message: res.error?.message || 'Không thể lưu thương hiệu.',
      });
    }
  };

  // --- Product Line CRUD Handlers ---
  const openCreateLine = (preselectBrandId?: string) => {
    const defaultBrandId =
      preselectBrandId ||
      (lineBrandFilter !== 'ALL' ? lineBrandFilter : brands[0]?.id ?? '');
    setLineModal({
      ...EMPTY_LINE_FORM,
      brandId: defaultBrandId,
      sortOrder: String(productLines.length),
    });
  };

  const openEditLine = (line: BrandProductLineDto) => {
    setLineModal({
      id: line.id,
      brandId: line.brandId,
      nameVi: line.nameVi,
      slug: line.slug,
      slugTouched: true,
      code: line.code,
      codeTouched: true,
      taglineVi: line.taglineVi ?? '',
      signatureMaterial: line.signatureMaterial ?? '',
      storyVi: line.storyVi ?? '',
      heroBannerUrl: line.heroBannerUrl ?? '',
      lookbookMoodPreset: line.lookbookMoodPreset || 'ATELIER_GOLD',
      enable3dRack: line.enable3dRack !== false,
      status: line.status ?? BrandProductLineStatus.ACTIVE,
      sortOrder: String(line.sortOrder ?? 0),
      ngayHetHan: toDateInputValue(line.ngayHetHan ?? line.licenseExpiresAt),
      licensorName: '',
      licenseCode: '',
    });
  };

  const handleSaveLine = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!lineModal || !canWrite) return;

    const selectedBrand = brandById.get(lineModal.brandId) ?? null;
    const trimmedName = lineModal.nameVi.trim();
    const resolvedSlug = (lineModal.slug.trim() || slugifyVi(trimmedName)).trim();
    const resolvedCode = (
      lineModal.code.trim().toUpperCase() ||
      buildProductLineCode(selectedBrand?.slug, trimmedName)
    ).trim();

    if (!lineModal.brandId || trimmedName.length < 2 || !resolvedSlug) {
      onNotify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN DÒNG SẢN PHẨM',
        message:
          'Vui lòng chọn Thương hiệu, nhập tên Dòng sản phẩm và đường dẫn slug hợp lệ.',
      });
      return;
    }

    const payload: Record<string, unknown> = {
      brandId: lineModal.brandId,
      nameVi: trimmedName,
      slug: resolvedSlug,
      code: resolvedCode,
      taglineVi: lineModal.taglineVi.trim() || null,
      signatureMaterial: lineModal.signatureMaterial.trim() || null,
      storyVi: lineModal.storyVi.trim() || null,
      heroBannerUrl: lineModal.heroBannerUrl.trim() || null,
      lookbookMoodPreset: lineModal.lookbookMoodPreset.trim() || 'ATELIER_GOLD',
      enable3dRack: lineModal.enable3dRack,
      status: lineModal.status,
      sortOrder: Math.round(Number(lineModal.sortOrder || 0)),
    };

    if (lineModal.ngayHetHan.trim()) {
      const parsed = new Date(`${lineModal.ngayHetHan.trim()}T23:59:59+07:00`);
      if (!Number.isNaN(parsed.getTime())) {
        payload.ngayHetHan = parsed.toISOString();
      }
    }
    if (lineModal.licensorName.trim()) {
      payload.licensorName = lineModal.licensorName.trim();
    }
    if (lineModal.licenseCode.trim()) {
      payload.licenseCode = lineModal.licenseCode.trim().toUpperCase();
    }

    setLineSaving(true);
    const isEdit = Boolean(lineModal.id);
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/product-lines/${encodeURIComponent(lineModal.id!)}`
        : '/api/v1/admin/product-lines',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setLineSaving(false);

    if (res.ok) {
      setLineModal(null);
      onNotify({
        kind: 'success',
        title: isEdit
          ? 'ĐÃ CẬP NHẬT DÒNG SẢN PHẨM'
          : 'ĐÃ TẠO DÒNG SẢN PHẨM MỚI',
        message: `Đã lưu "${trimmedName}" (${buildCanonicalProductLineUrl(selectedBrand?.slug, resolvedSlug)}).`,
      });
      await onReload();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU DÒNG SẢN PHẨM THẤT BẠI',
        message: res.error?.message || 'Không thể lưu dòng sản phẩm.',
      });
    }
  };

  // --- Bulk Assign Products Handlers ---
  const openAssignProductsModal = useCallback(
    async (line: BrandProductLineDto) => {
      setAssigningLine(line);
      setAssignMode('SET');
      setAssignSearch('');
      setAssignFilter('ALL');
      setAssignLoading(true);

      const [prodRes, readinessRes] = await Promise.all([
        adminFetch<unknown>('/api/v1/admin/products?limit=100&page=1'),
        adminFetch<ProductLineMerchandisingReadinessDto>(
          `/api/v1/admin/product-lines/${encodeURIComponent(line.id)}/merchandising-readiness`,
        ),
      ]);

      const loadedProducts = prodRes.ok ? extractProductList(prodRes.data) : [];
      setAssignCatalogProducts(loadedProducts);

      const initialIds = new Set<string>();
      for (const p of loadedProducts) {
        if (p.productLineId === line.id) initialIds.add(p.id);
      }
      if (readinessRes.ok && readinessRes.data?.products) {
        for (const rp of readinessRes.data.products) {
          initialIds.add(rp.productId);
        }
      }
      setAssignSelectedIds(Array.from(initialIds));
      setAssignLoading(false);
    },
    [],
  );

  const handleToggleAssignProduct = (productId: string) => {
    setAssignSelectedIds((prev) =>
      prev.includes(productId)
        ? prev.filter((id) => id !== productId)
        : [...prev, productId],
    );
  };

  const handleSaveAssignedProducts = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!assigningLine || !canWrite) return;

    setAssignSaving(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/product-lines/${encodeURIComponent(assigningLine.id)}/assign-products`,
      {
        method: 'POST',
        body: JSON.stringify({
          productIds: assignSelectedIds,
          mode: assignMode,
        }),
      },
    );
    setAssignSaving(false);

    if (res.ok) {
      const targetName = assigningLine.nameVi;
      const modeLabelVi =
        assignMode === 'ADD'
          ? 'thêm vào dòng'
          : assignMode === 'REMOVE'
            ? 'gỡ khỏi dòng'
            : 'đồng bộ danh sách';
      setAssigningLine(null);
      onNotify({
        kind: 'success',
        title: 'ĐÃ GÁN SẢN PHẨM VÀO DÒNG',
        message: `Đã cập nhật ${assignSelectedIds.length} sản phẩm cho "${targetName}" (${modeLabelVi}).`,
      });
      await onReload();
    } else {
      onNotify({
        kind: 'error',
        title: 'GÁN SẢN PHẨM THẤT BẠI',
        message:
          res.error?.message ||
          'Không thể cập nhật danh sách sản phẩm thuộc dòng này.',
      });
    }
  };

  // Theme Tokens
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  const lineModalBrand = lineModal
    ? brandById.get(lineModal.brandId) ?? null
    : null;
  const lineModalNeedsCopyright =
    lineModalBrand !== null &&
    lineModalBrand.brandType !== BrandType.IN_HOUSE_ATELIER;

  return (
    <div data-testid="brand-product-line-manager" className="space-y-8">
      {/* ===================================================================== */}
      {/* SECTION 1: BRANDS TABLE                                               */}
      {/* ===================================================================== */}
      {!fixedSection || fixedSection === 'BRANDS' ? (
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">
              Danh sách Thương hiệu ({filteredBrands.length})
            </h2>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Quản lý thương hiệu nội bộ TryVibe, thương hiệu đối tác và bộ sưu tập hợp tác giới hạn trưng bày trên trang bán hàng.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onReload()}
              disabled={loading}
              className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canWrite ? (
              <button
                type="button"
                data-testid="brand-create-btn"
                onClick={openCreateBrand}
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
              >
                + Thêm thương hiệu
              </button>
            ) : null}
          </div>
        </div>

        {/* Brands Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--adm-border)] px-6 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${brands.length})`],
                [BrandType.IN_HOUSE_ATELIER, 'Thương hiệu nội bộ'],
                [BrandType.PARTNER_BRAND, 'Thương hiệu đối tác'],
                [BrandType.LIMITED_COLLAB, 'Hợp tác giới hạn'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setBrandTypeFilter(key)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  brandTypeFilter === key
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <input
            type="search"
            value={brandSearch}
            onChange={(e) => setBrandSearch(e.target.value)}
            placeholder="Tìm tên thương hiệu, đường dẫn, xuất xứ..."
            className={`w-56 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
          />
        </div>

        {/* Brands Table */}
        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
              <tr>
                <th className="px-5 py-3">Thương hiệu</th>
                <th className="whitespace-nowrap px-4 py-3">Phân loại</th>
                <th className="whitespace-nowrap px-4 py-3">Xuất xứ</th>
                <th className="whitespace-nowrap px-4 py-3">Quy mô</th>
                <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                <th className="whitespace-nowrap px-5 py-3 text-right">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {loading ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center ${mutedCls}`}>
                    Đang tải danh sách Thương hiệu...
                  </td>
                </tr>
              ) : filteredBrands.length === 0 ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center ${mutedCls}`}>
                    Chưa có thương hiệu nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                brandsPag.paginatedItems.map((brand) => {
                  const lineCount =
                    brand.productLineCount ??
                    lineCountByBrandId.get(brand.id) ??
                    0;
                  return (
                    <tr key={brand.id}>
                      <td className="px-5 py-3.5 align-top">
                        <div className="flex items-start gap-3">
                          {brand.logoUrl ? (
                            <img
                              src={
                                normalizeAdminMediaUrl(brand.logoUrl) ||
                                brand.logoUrl
                              }
                              alt={brand.name}
                              className="h-10 w-10 shrink-0 rounded-xl border border-[var(--adm-border-strong)] object-cover"
                            />
                          ) : (
                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--adm-text)] bg-[var(--adm-text)] font-editorial text-sm font-semibold text-[var(--adm-surface)]">
                              {brand.name.slice(0, 2).toUpperCase()}
                            </span>
                          )}
                          <div className="min-w-0">
                            <p
                              className="max-w-[220px] truncate font-semibold"
                              title={brand.name}
                            >
                              {brand.name}
                            </p>
                            <p
                              className={`max-w-[220px] truncate font-mono text-[10.5px] ${mutedCls}`}
                              title={`/thuong-hieu/${brand.slug}`}
                            >
                              /thuong-hieu/{brand.slug}
                            </p>
                            {brand.storyVi ? (
                              <p
                                className={`mt-0.5 max-w-[260px] truncate text-[11px] ${mutedCls}`}
                                title={brand.storyVi}
                              >
                                {brand.storyVi}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span className="inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium">
                          {BRAND_TYPE_LABELS[brand.brandType]}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        {brand.originCountry || 'Việt Nam'}
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[11px] tabular-nums">
                        <p>{lineCount} dòng thiết kế</p>
                        {typeof brand.publishedProductCount === 'number' ? (
                          <p className={`text-[10px] ${mutedCls}`}>
                            {brand.publishedProductCount} sản phẩm mở bán
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                            brand.isActive !== false
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          {brand.isActive !== false ? 'Hoạt động' : 'Đang ẩn'}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setLineBrandFilter(brand.id);
                              onSwitchToDesignLinesForBrand?.(brand.id);
                            }}
                            className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                          >
                            Xem dòng thiết kế
                          </button>
                          {canWrite ? (
                            <button
                              type="button"
                              data-testid={`brand-edit-${brand.id}`}
                              onClick={() => openEditBrand(brand)}
                              className={`whitespace-nowrap rounded-full px-3 py-1 text-[10.5px] font-medium ${
                                'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                              }`}
                            >
                              Sửa
                            </button>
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
          page={brandsPag.page}
          pageSize={brandsPag.pageSize}
          totalItems={brandsPag.totalItems}
          onPageChange={brandsPag.setPage}
          onPageSizeChange={brandsPag.setPageSize}
          pageSizeOptions={brandsPag.pageSizeOptions}
          itemLabel="thương hiệu"
          loading={loading}
        />
      </section>
      ) : null}

      {/* ===================================================================== */}
      {/* SECTION 2: PRODUCT LINES TABLE                                        */}
      {/* ===================================================================== */}
      {!fixedSection || fixedSection === 'DESIGN_LINES' ? (
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">
              Danh sách Dòng Thiết kế Nam ({filteredLines.length} / {YAME_DESIGN_LINES.length} dòng chuẩn)
            </h2>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Mỗi Dòng thiết kế có trang trưng bày riêng trên trang bán hàng (/thuong-hieu/[thuong-hieu]/[dong]), giá treo 3D và quản lý hạn bản quyền.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {fixedSection === 'DESIGN_LINES' ? (
              <button
                type="button"
                onClick={() => void onReload()}
                disabled={loading}
                className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs disabled:opacity-50"
              >
                {loading ? 'Đang tải...' : 'Làm mới'}
              </button>
            ) : null}
            {canWrite ? (
              <button
                type="button"
                data-testid="product-line-create-btn"
                disabled={brands.length === 0}
                onClick={() => openCreateLine()}
                className="shrink-0 rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-45"
              >
                + Thêm dòng thiết kế
              </button>
            ) : null}
          </div>
        </div>

        {/* Product Lines Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--adm-border)] px-6 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={lineBrandFilter}
              onChange={(e) => setLineBrandFilter(e.target.value)}
              aria-label="Lọc Dòng sản phẩm theo Thương hiệu"
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi thương hiệu</option>
              {brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>

            <select
              value={lineStatusFilter}
              onChange={(e) =>
                setLineStatusFilter(
                  e.target.value as 'ALL' | BrandProductLineStatus,
                )
              }
              aria-label="Lọc trạng thái Dòng sản phẩm"
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi trạng thái</option>
              {Object.values(BrandProductLineStatus).map((st) => (
                <option key={st} value={st}>
                  {PRODUCT_LINE_STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          </div>

          <input
            type="search"
            value={lineSearch}
            onChange={(e) => setLineSearch(e.target.value)}
            placeholder="Tìm tên dòng SP, mã code, chất liệu..."
            className={`w-60 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
          />
        </div>

        {/* Product Lines Table */}
        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
              <tr>
                <th className="px-5 py-3">Dòng sản phẩm &amp; URL</th>
                <th className="whitespace-nowrap px-4 py-3">Thương hiệu</th>
                <th className="px-4 py-3">Chất liệu đặc trưng</th>
                <th className="whitespace-nowrap px-4 py-3">Kệ hàng &amp; 3D</th>
                <th className="whitespace-nowrap px-4 py-3">Bản quyền</th>
                <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                <th className="whitespace-nowrap px-5 py-3 text-right">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {loading ? (
                <tr>
                  <td colSpan={7} className={`px-6 py-8 text-center ${mutedCls}`}>
                    Đang tải danh sách Dòng sản phẩm...
                  </td>
                </tr>
              ) : filteredLines.length === 0 ? (
                <tr>
                  <td colSpan={7} className={`px-6 py-8 text-center ${mutedCls}`}>
                    Chưa có dòng sản phẩm nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                linesPag.paginatedItems.map((line) => {
                  const brand = brandById.get(line.brandId) ?? null;
                  const canonicalUrl =
                    line.canonicalUrl ||
                    buildCanonicalProductLineUrl(
                      line.brandSlug ?? brand?.slug,
                      line.slug,
                    );
                  const copyrightStatus =
                    line.copyrightStatus ??
                    (brand?.brandType === BrandType.IN_HOUSE_ATELIER
                      ? CopyrightReadinessStatus.IN_HOUSE_EXEMPT
                      : CopyrightReadinessStatus.VALID);
                  const copyMeta = COPYRIGHT_STATUS_META[copyrightStatus];
                  const expiryIso = line.ngayHetHan ?? line.licenseExpiresAt;

                  return (
                    <tr key={line.id}>
                      <td className="px-5 py-3.5 align-top">
                        <p
                          className="max-w-[230px] truncate font-semibold"
                          title={line.nameVi}
                        >
                          {line.nameVi}
                        </p>
                        <p className={`mt-0.5 font-mono text-[10.5px] ${goldTextCls}`}>
                          {line.code} · /{resolveCanonicalYaMeLineSlug(line.slug) || line.slug}
                        </p>
                        <p
                          className={`mt-0.5 max-w-[230px] truncate font-mono text-[10px] ${mutedCls}`}
                          title={canonicalUrl}
                        >
                          {canonicalUrl}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <p className="font-medium">
                          {line.brandName ?? brand?.name ?? '—'}
                        </p>
                        {brand ? (
                          <p className={`text-[10.5px] ${mutedCls}`}>
                            {BRAND_TYPE_LABELS[brand.brandType]}
                          </p>
                        ) : null}
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <p
                          className={`max-w-[200px] truncate ${secondaryCls}`}
                          title={line.signatureMaterial ?? ''}
                        >
                          {line.signatureMaterial || '—'}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
                        <p>
                          Mở bán:{' '}
                          <strong>{line.publishedProductCount ?? 0}</strong> · Còn:{' '}
                          <strong>{line.inStockProductCount ?? 0}</strong>
                        </p>
                        <p className={`mt-0.5 ${mutedCls}`}>
                          AI: {line.tryonProductCount ?? 0} ·{' '}
                          {line.enable3dRack ? 'Kệ 3D: Bật' : 'Kệ 3D: Tắt'}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top tabular-nums">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                            COPYRIGHT_BADGE_TONE_CLS[copyMeta.tone]
                          }`}
                        >
                          {copyMeta.shortLabelVi}
                        </span>
                        {expiryIso ? (
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            Hạn: {formatVnDateOnly(expiryIso)}
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                            line.status === BrandProductLineStatus.ACTIVE
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : line.status === BrandProductLineStatus.DRAFT
                                ? 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          {PRODUCT_LINE_STATUS_LABELS[line.status]}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          {canWrite ? (
                            <>
                              <button
                                type="button"
                                data-testid={`line-assign-products-${line.id}`}
                                onClick={() => void openAssignProductsModal(line)}
                                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                              >
                                Gán sản phẩm
                              </button>
                              <button
                                type="button"
                                data-testid={`line-edit-${line.id}`}
                                onClick={() => openEditLine(line)}
                                className={`whitespace-nowrap rounded-full px-3 py-1 text-[10.5px] font-medium ${
                                  'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                                }`}
                              >
                                Sửa
                              </button>
                            </>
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
          page={linesPag.page}
          pageSize={linesPag.pageSize}
          totalItems={linesPag.totalItems}
          onPageChange={linesPag.setPage}
          onPageSizeChange={linesPag.setPageSize}
          pageSizeOptions={linesPag.pageSizeOptions}
          itemLabel="dòng sản phẩm"
          loading={loading}
        />
      </section>
      ) : null}

      {/* ===================================================================== */}
      {/* DRAWER 1: CREATE / EDIT BRAND                                         */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={Boolean(brandModal)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Quản lý Thương hiệu"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={brandModal?.id ? 'Chỉnh sửa Thương hiệu' : 'Thêm Thương hiệu mới'}
        onClose={() => setBrandModal(null)}
        onSubmit={handleSaveBrand}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu thương hiệu"
        submittingLabel="Đang lưu..."
        submitting={brandSaving}
      >
        {brandModal ? (
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Tên thương hiệu *</span>
                <input
                  type="text"
                  required
                  value={brandModal.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setBrandModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            name: nextName,
                            slug: prev.slugTouched
                              ? prev.slug
                              : slugifyVi(nextName),
                          }
                        : null,
                    );
                  }}
                  placeholder="VD: TryVibe Menswear"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Đường dẫn trang thương hiệu *</span>
                <input
                  type="text"
                  required
                  value={brandModal.slug}
                  onChange={(e) =>
                    setBrandModal({
                      ...brandModal,
                      slugTouched: true,
                      slug: e.target.value,
                    })
                  }
                  placeholder="tryvibe-menswear"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Quốc gia xuất xứ</span>
                <input
                  type="text"
                  value={brandModal.originCountry}
                  onChange={(e) =>
                    setBrandModal({
                      ...brandModal,
                      originCountry: e.target.value,
                    })
                  }
                  placeholder="Việt Nam"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Phân loại thương hiệu *</span>
                <select
                  value={brandModal.brandType}
                  onChange={(e) =>
                    setBrandModal({
                      ...brandModal,
                      brandType: e.target.value as BrandType,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  {Object.values(BrandType).map((bt) => (
                    <option key={bt} value={bt}>
                      {BRAND_TYPE_LABELS[bt]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Thứ tự hiển thị</span>
                <input
                  type="number"
                  value={brandModal.sortOrder}
                  onChange={(e) =>
                    setBrandModal({ ...brandModal, sortOrder: e.target.value })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Đường dẫn ảnh Logo thương hiệu</span>
                <input
                  type="text"
                  value={brandModal.logoUrl}
                  onChange={(e) =>
                    setBrandModal({ ...brandModal, logoUrl: e.target.value })
                  }
                  placeholder="/campaigns/brand-tryvibe-men-cover.webp"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Đường dẫn ảnh bìa thương hiệu</span>
                <input
                  type="text"
                  value={brandModal.coverImageUrl}
                  onChange={(e) =>
                    setBrandModal({
                      ...brandModal,
                      coverImageUrl: e.target.value,
                    })
                  }
                  placeholder="/campaigns/line-seventy-seven.webp"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Câu chuyện thương hiệu</span>
                <textarea
                  rows={3}
                  value={brandModal.storyVi}
                  onChange={(e) =>
                    setBrandModal({ ...brandModal, storyVi: e.target.value })
                  }
                  placeholder="Triết lý thiết kế, nguồn gốc thủ công và di sản chất liệu..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2 sm:col-span-2">
                <input
                  type="checkbox"
                  checked={brandModal.isActive}
                  onChange={(e) =>
                    setBrandModal({
                      ...brandModal,
                      isActive: e.target.checked,
                    })
                  }
                  className="accent-[var(--adm-text)]"
                />
                <span>Hiển thị công khai trên trang bán hàng</span>
              </label>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* ===================================================================== */}
      {/* DRAWER 2: CREATE / EDIT PRODUCT LINE                                  */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={Boolean(lineModal)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Quản lý Dòng sản phẩm"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={
          lineModal?.id
            ? 'Chỉnh sửa Dòng thiết kế'
            : 'Thêm Dòng thiết kế mới'
        }
        onClose={() => setLineModal(null)}
        onSubmit={handleSaveLine}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu dòng thiết kế"
        submittingLabel="Đang lưu..."
        submitting={lineSaving}
      >
        {lineModal ? (
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Thuộc thương hiệu *</span>
                <select
                  required
                  value={lineModal.brandId}
                  onChange={(e) =>
                    setLineModal({ ...lineModal, brandId: e.target.value })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  <option value="">-- Chọn thương hiệu --</option>
                  {brands.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({BRAND_TYPE_LABELS[b.brandType]})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Tên dòng thiết kế hiển thị *</span>
                <input
                  type="text"
                  required
                  value={lineModal.nameVi}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setLineModal((prev) => {
                      if (!prev) return null;
                      const b = brandById.get(prev.brandId);
                      return {
                        ...prev,
                        nameVi: nextName,
                        slug: prev.slugTouched
                          ? prev.slug
                          : slugifyVi(nextName),
                        code: prev.codeTouched
                          ? prev.code
                          : buildProductLineCode(b?.slug, nextName),
                      };
                    });
                  }}
                  placeholder="VD: Dòng Seventy Seven — Thiết Yếu Nam Mặc Hằng Ngày"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Đường dẫn dòng thiết kế *</span>
                <input
                  type="text"
                  required
                  value={lineModal.slug}
                  onChange={(e) =>
                    setLineModal({
                      ...lineModal,
                      slugTouched: true,
                      slug: e.target.value,
                    })
                  }
                  placeholder="seventy-seven"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Mã dòng thiết kế *</span>
                <input
                  type="text"
                  required
                  value={lineModal.code}
                  onChange={(e) =>
                    setLineModal({
                      ...lineModal,
                      codeTouched: true,
                      code: e.target.value.toUpperCase(),
                    })
                  }
                  placeholder="TV-SEVENTY-SEVEN"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
                />
              </label>

              <div className={`rounded-xl border px-3.5 py-2 font-mono text-[11px] sm:col-span-2 ${subCardCls}`}>
                <span className={mutedCls}>Đường dẫn trang bán hàng: </span>
                <strong className={goldTextCls}>
                  {buildCanonicalProductLineUrl(
                    lineModalBrand?.slug,
                    lineModal.slug || slugifyVi(lineModal.nameVi),
                  )}
                </strong>
              </div>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Chất liệu đặc trưng</span>
                <input
                  type="text"
                  value={lineModal.signatureMaterial}
                  onChange={(e) =>
                    setLineModal({
                      ...lineModal,
                      signatureMaterial: e.target.value,
                    })
                  }
                  placeholder="VD: 100% Cotton Compact 2C 240gsm & Pique Thoáng Khí"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block sm:col-span-2">
                <span className={`font-medium ${secondaryCls}`}>Câu chuyện dòng thiết kế</span>
                <textarea
                  rows={2}
                  value={lineModal.storyVi}
                  onChange={(e) =>
                    setLineModal({ ...lineModal, storyVi: e.target.value })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className={`font-medium ${secondaryCls}`}>Trạng thái trưng bày</span>
                <select
                  value={lineModal.status}
                  onChange={(e) =>
                    setLineModal({
                      ...lineModal,
                      status: e.target.value as BrandProductLineStatus,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
                >
                  {Object.values(BrandProductLineStatus).map((st) => (
                    <option key={st} value={st}>
                      {PRODUCT_LINE_STATUS_LABELS[st]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex cursor-pointer items-center gap-2 self-end pb-2">
                <input
                  type="checkbox"
                  checked={lineModal.enable3dRack}
                  onChange={(e) =>
                    setLineModal({
                      ...lineModal,
                      enable3dRack: e.target.checked,
                    })
                  }
                  className="accent-[var(--adm-text)]"
                />
                <span>Bật kệ treo 3D trực quan trên trang bán hàng</span>
              </label>

              {/* Copyright Licensing Box */}
              <div
                className={`space-y-2.5 rounded-2xl border p-3.5 sm:col-span-2 ${
                  lineModalNeedsCopyright
                    ? 'border-amber-500/45 bg-amber-500/12'
                    : subCardCls
                }`}
              >
                <p className="text-[11px] font-semibold">
                  Quản lý Bản quyền / Cấp phép dòng thiết kế{' '}
                  {lineModalNeedsCopyright
                    ? '(Khuyên nhập cho hàng Đối tác / Hợp tác giới hạn)'
                    : '(Tùy chọn — hàng nội bộ mặc định miễn bản quyền)'}
                </p>
                <div className="grid gap-2.5 sm:grid-cols-3">
                  <label className="block">
                    <span className={secondaryCls}>Ngày hết hạn bản quyền</span>
                    <input
                      type="date"
                      value={lineModal.ngayHetHan}
                      onChange={(e) =>
                        setLineModal({
                          ...lineModal,
                          ngayHetHan: e.target.value,
                        })
                      }
                      className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                    />
                  </label>
                  <label className="block">
                    <span className={secondaryCls}>Đơn vị cấp phép</span>
                    <input
                      type="text"
                      value={lineModal.licensorName}
                      onChange={(e) =>
                        setLineModal({
                          ...lineModal,
                          licensorName: e.target.value,
                        })
                      }
                      placeholder="Tên đối tác cấp phép"
                      className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                    />
                  </label>
                  <label className="block">
                    <span className={secondaryCls}>Mã hợp đồng bản quyền</span>
                    <input
                      type="text"
                      value={lineModal.licenseCode}
                      onChange={(e) =>
                        setLineModal({
                          ...lineModal,
                          licenseCode: e.target.value.toUpperCase(),
                        })
                      }
                      placeholder="BQ-2026-01"
                      className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                    />
                  </label>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* ===================================================================== */}
      {/* DRAWER 3: BULK ASSIGN PRODUCTS TO PRODUCT LINE                        */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={Boolean(assigningLine)}
        darkMode={darkMode}
        layout="drawer"
        testId="assign-products-line-modal"
        ariaLabel="Gán sản phẩm vào Dòng sản phẩm"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title={assigningLine ? `Gán sản phẩm vào dòng: ${assigningLine.nameVi}` : ''}
        headerExtra={
          assigningLine ? (
            <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
              Đã chọn <strong className={goldTextCls}>{assignSelectedIds.length}</strong> sản phẩm · Chọn chế độ áp dụng bên dưới.
            </p>
          ) : null
        }
        onClose={() => setAssigningLine(null)}
        onSubmit={handleSaveAssignedProducts}
        cancelLabel="Hủy bỏ"
        submitLabel={`Áp dụng (${assignSelectedIds.length} sản phẩm)`}
        submittingLabel="Đang cập nhật..."
        submitting={assignSaving}
        submitTestId="assign-products-submit-btn"
      >
        {assigningLine ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Filter & Mode Toolbar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--adm-border)] px-6 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={assignSearch}
                  onChange={(e) => setAssignSearch(e.target.value)}
                  placeholder="Tìm tên sản phẩm, đường dẫn, chất liệu..."
                  className={`w-56 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
                />
                <select
                  value={assignFilter}
                  onChange={(e) =>
                    setAssignFilter(
                      e.target.value as 'ALL' | 'IN_LINE' | 'UNASSIGNED',
                    )
                  }
                  aria-label="Lọc danh sách sản phẩm gán"
                  className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                >
                  <option value="ALL">
                    Tất cả sản phẩm ({assignCatalogProducts.length})
                  </option>
                  <option value="IN_LINE">
                    Đang được chọn ({assignSelectedIds.length})
                  </option>
                  <option value="UNASSIGNED">Chưa gắn dòng nào</option>
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={assignMode}
                  onChange={(e) =>
                    setAssignMode(e.target.value as 'SET' | 'ADD' | 'REMOVE')
                  }
                  aria-label="Chế độ gán sản phẩm"
                  className={`rounded-full border px-3 py-1.5 text-xs font-medium outline-none ${inputCls}`}
                >
                  <option value="SET">Đồng bộ đúng danh sách đã chọn</option>
                  <option value="ADD">Thêm các mẫu đã chọn vào dòng</option>
                  <option value="REMOVE">Gỡ các mẫu đã chọn khỏi dòng</option>
                </select>
                <button
                  type="button"
                  onClick={() => {
                    const pageIds = assignPag.paginatedItems.map((p) => p.id);
                    setAssignSelectedIds((prev) =>
                      Array.from(new Set([...prev, ...pageIds])),
                    );
                  }}
                  className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px]"
                >
                  Chọn trang này
                </button>
                <button
                  type="button"
                  onClick={() => setAssignSelectedIds([])}
                  className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px]"
                >
                  Bỏ chọn hết
                </button>
              </div>
            </div>

            {/* Scrollable Paginated Table */}
            <div className="adm-modal-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <div className="overflow-x-auto w-full">
                <table className="w-full text-left text-xs">
                  <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                    <tr>
                      <th className="w-10 px-4 py-2.5 text-center">Chọn</th>
                      <th className="px-4 py-2.5">Sản phẩm</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Danh mục</th>
                      <th className="px-4 py-2.5">Dòng hiện tại</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Giá bán</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Trạng thái</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {assignLoading ? (
                      <tr>
                        <td colSpan={6} className={`px-6 py-8 text-center ${mutedCls}`}>
                          Đang tải danh sách sản phẩm...
                        </td>
                      </tr>
                    ) : filteredAssignProducts.length === 0 ? (
                      <tr>
                        <td colSpan={6} className={`px-6 py-8 text-center ${mutedCls}`}>
                          Không tìm thấy sản phẩm nào phù hợp.
                        </td>
                      </tr>
                    ) : (
                      assignPag.paginatedItems.map((prod) => {
                        const checked = selectedIdSet.has(prod.id);
                        return (
                          <tr
                            key={prod.id}
                            className={
                              checked
                                ? 'bg-[var(--adm-surface-subtle)]'
                                : ''
                            }
                          >
                            <td className="px-4 py-2.5 text-center">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleAssignProduct(prod.id)}
                                aria-label={`Chọn ${prod.name}`}
                                className="h-4 w-4 accent-[var(--adm-text)]"
                              />
                            </td>
                            <td className="px-4 py-2.5">
                              <p
                                className="max-w-[240px] truncate font-semibold"
                                title={prod.name}
                              >
                                {prod.name}
                              </p>
                              <p
                                className={`max-w-[240px] truncate font-mono text-[10px] ${mutedCls}`}
                                title={prod.slug}
                              >
                                {prod.slug}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[10.5px]">
                              {prod.categorySlug}
                            </td>
                            <td className="px-4 py-2.5">
                              <p
                                className={`max-w-[180px] truncate text-[11px] ${
                                  prod.productLineId === assigningLine.id
                                    ? goldTextCls
                                    : mutedCls
                                }`}
                                title={prod.productLineName ?? 'Chưa gắn dòng'}
                              >
                                {prod.productLineName || 'Chưa gắn dòng'}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5 font-mono tabular-nums">
                              {formatVndCompact(prod.minPriceVnd)}
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5">
                              <span className="rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] font-medium">
                                {prod.status === 'PUBLISHED'
                                  ? 'Đang bán'
                                  : prod.status === 'ARCHIVED'
                                    ? 'Lưu trữ'
                                    : 'Bản nháp'}
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="shrink-0 border-t border-[var(--adm-border)]">
              <PaginationBar
                compact
                page={assignPag.page}
                pageSize={assignPag.pageSize}
                totalItems={assignPag.totalItems}
                onPageChange={assignPag.setPage}
                onPageSizeChange={assignPag.setPageSize}
                pageSizeOptions={assignPag.pageSizeOptions}
                itemLabel="sản phẩm"
                loading={assignLoading}
              />
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </div>
  );
}
