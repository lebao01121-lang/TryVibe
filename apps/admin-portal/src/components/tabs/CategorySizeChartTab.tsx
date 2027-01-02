'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  COMBO_PACK_LADDER,
  DUAL_SANDAL_SIZE_LADDER,
  EU_SHOE_SIZE_LADDER,
  Gender,
  MENS_ALPHA_SIZE_LADDER,
  MENS_WAIST_SIZE_LADDER,
  PERFUME_VOLUME_LADDER,
  Permission,
  Role,
  SizeCode,
  type CategoryDto,
  type SizeChartDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  extractList,
  getAdminSession,
  hasAdminPermission,
  type AdminStoredSession,
} from '@/lib/api-client';
import { slugifyVi } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../AdminModalShell';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import {
  buildOrderedCategoryHierarchy,
  type AdminCategoryWithCount,
} from './catalog/catalog-styling-meta-utils';

export interface CategorySizeChartNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface CategorySizeChartTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  embeddedInTaxonomy?: boolean;
  fixedView?: ManagerSubTab;
  onNotify?: (payload: CategorySizeChartNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type ManagerSubTab = 'CATEGORIES' | 'SIZE_CHARTS';
type StretchOption = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';

interface SizeChartRowDraft {
  sizeCode: SizeCode;
  heightMinCm: string;
  heightMaxCm: string;
  weightMinKg: string;
  weightMaxKg: string;
  chestMinCm: string;
  chestMaxCm: string;
  waistMinCm: string;
  waistMaxCm: string;
  hipMinCm: string;
  hipMaxCm: string;
  shoulderCm: string;
  lengthCm: string;
  footLengthCm?: string;
}

interface NormalizedSizeChart {
  id: string;
  code: string;
  name: string;
  categoryId: string | null;
  garmentCategory: string;
  gender: Gender;
  stretchLevel: StretchOption;
  fitNote: string;
  rows: SizeChartRowDraft[];
}

interface CategoryFormState {
  id: string | null;
  name: string;
  slug: string;
  parentId: string;
  description: string;
  sortOrder: string;
  isActive: boolean;
}

interface SizeChartFormState {
  id: string | null;
  code: string;
  name: string;
  categoryId: string;
  garmentCategory: string;
  gender: Gender;
  stretchLevel: StretchOption;
  fitNote: string;
  rows: SizeChartRowDraft[];
}

const SIZE_CODE_OPTIONS: readonly SizeCode[] = Array.from(
  new Set<SizeCode>([
    ...MENS_ALPHA_SIZE_LADDER,
    ...MENS_WAIST_SIZE_LADDER,
    ...EU_SHOE_SIZE_LADDER,
    ...DUAL_SANDAL_SIZE_LADDER,
    ...PERFUME_VOLUME_LADDER,
    ...COMBO_PACK_LADDER,
    SizeCode.FREESIZE,
  ]),
);

const STRETCH_META: Record<
  StretchOption,
  { label: string; shortLabel: string; badgeCls: string }
> = {
  NONE: {
    label: 'Không co giãn (Oxford / Denim nguyên bản / Khaki)',
    shortLabel: 'Không co giãn',
    badgeCls: 'border-stone-400/40 bg-stone-500/10 text-stone-700 dark:text-stone-300',
  },
  LOW: {
    label: 'Co giãn nhẹ (2–5%)',
    shortLabel: 'Co giãn nhẹ',
    badgeCls: 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  MEDIUM: {
    label: 'Co giãn vừa (Cotton pha)',
    shortLabel: 'Co giãn vừa',
    badgeCls: 'border-sky-500/40 bg-sky-500/15 text-sky-800 dark:text-sky-300',
  },
  HIGH: {
    label: 'Co giãn cao (Dệt kim / Thun)',
    shortLabel: 'Co giãn cao',
    badgeCls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300',
  },
};

function normalizeStretchLevel(raw: unknown): StretchOption {
  const s = String(raw ?? 'NONE').toUpperCase();
  if (s === 'HIGH') return 'HIGH';
  if (s === 'MEDIUM') return 'MEDIUM';
  if (s === 'LOW' || s === 'LIGHT') return 'LOW';
  return 'NONE';
}

function numToStr(val: unknown): string {
  return typeof val === 'number' && Number.isFinite(val) ? String(val) : '';
}

function strToOptNum(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function createDefaultSizeRows(): SizeChartRowDraft[] {
  return [
    {
      sizeCode: SizeCode.S,
      heightMinCm: '162',
      heightMaxCm: '169',
      weightMinKg: '53',
      weightMaxKg: '61',
      chestMinCm: '88',
      chestMaxCm: '93',
      waistMinCm: '72',
      waistMaxCm: '77',
      hipMinCm: '89',
      hipMaxCm: '94',
      shoulderCm: '43',
      lengthCm: '67',
      footLengthCm: '',
    },
    {
      sizeCode: SizeCode.M,
      heightMinCm: '168',
      heightMaxCm: '175',
      weightMinKg: '61',
      weightMaxKg: '69',
      chestMinCm: '93',
      chestMaxCm: '98',
      waistMinCm: '77',
      waistMaxCm: '82',
      hipMinCm: '94',
      hipMaxCm: '99',
      shoulderCm: '44.5',
      lengthCm: '69',
      footLengthCm: '',
    },
    {
      sizeCode: SizeCode.L,
      heightMinCm: '173',
      heightMaxCm: '180',
      weightMinKg: '69',
      weightMaxKg: '78',
      chestMinCm: '98',
      chestMaxCm: '104',
      waistMinCm: '82',
      waistMaxCm: '88',
      hipMinCm: '99',
      hipMaxCm: '105',
      shoulderCm: '46',
      lengthCm: '71',
      footLengthCm: '',
    },
    {
      sizeCode: SizeCode.XL,
      heightMinCm: '177',
      heightMaxCm: '186',
      weightMinKg: '78',
      weightMaxKg: '88',
      chestMinCm: '104',
      chestMaxCm: '110',
      waistMinCm: '88',
      waistMaxCm: '95',
      hipMinCm: '105',
      hipMaxCm: '111',
      shoulderCm: '47.5',
      lengthCm: '73',
      footLengthCm: '',
    },
  ];
}

function createMensWaistTemplateRows(): SizeChartRowDraft[] {
  return (['29', '30', '31', '32', '34', '36'] as const).map((code, i) => ({
    sizeCode: code as SizeCode,
    heightMinCm: String(164 + i * 2),
    heightMaxCm: String(174 + i * 2),
    weightMinKg: String(56 + i * 5),
    weightMaxKg: String(63 + i * 5),
    chestMinCm: '',
    chestMaxCm: '',
    waistMinCm: String(74 + i * 3),
    waistMaxCm: String(77 + i * 3),
    hipMinCm: String(92 + i * 3),
    hipMaxCm: String(96 + i * 3),
    shoulderCm: '',
    lengthCm: String(98 + i),
    footLengthCm: '',
  }));
}

function createMensShoeTemplateRows(): SizeChartRowDraft[] {
  return (
    [
      ['39', '24.5'],
      ['40', '25.2'],
      ['41', '25.8'],
      ['42', '26.5'],
      ['43', '27.2'],
      ['44', '27.8'],
      ['45', '28.5'],
    ] as const
  ).map(([code, footCm]) => ({
    sizeCode: code as SizeCode,
    heightMinCm: '162',
    heightMaxCm: '188',
    weightMinKg: '52',
    weightMaxKg: '95',
    chestMinCm: '',
    chestMaxCm: '',
    waistMinCm: '',
    waistMaxCm: '',
    hipMinCm: '',
    hipMaxCm: '',
    shoulderCm: '',
    lengthCm: footCm,
    footLengthCm: footCm,
  }));
}

function normalizeSizeChart(raw: Record<string, unknown>): NormalizedSizeChart {
  const rawRows = Array.isArray(raw.rows)
    ? (raw.rows as Array<Record<string, unknown>>)
    : [];

  const mappedRows: SizeChartRowDraft[] =
    rawRows.length > 0
      ? rawRows.map((r) => {
          const bust = typeof r.bustCm === 'number' ? r.bustCm : null;
          const waist = typeof r.waistCm === 'number' ? r.waistCm : null;
          const hip = typeof r.hipCm === 'number' ? r.hipCm : null;
          return {
            sizeCode: (SIZE_CODE_OPTIONS.includes(r.sizeCode as SizeCode)
              ? r.sizeCode
              : SizeCode.M) as SizeCode,
            heightMinCm: numToStr(r.heightMinCm),
            heightMaxCm: numToStr(r.heightMaxCm),
            weightMinKg: numToStr(r.weightMinKg),
            weightMaxKg: numToStr(r.weightMaxKg),
            chestMinCm: numToStr(r.chestMinCm ?? r.chestMin ?? bust),
            chestMaxCm: numToStr(r.chestMaxCm ?? r.chestMax ?? bust),
            waistMinCm: numToStr(r.waistMinCm ?? r.waistMin ?? waist),
            waistMaxCm: numToStr(r.waistMaxCm ?? r.waistMax ?? waist),
            hipMinCm: numToStr(r.hipMinCm ?? r.hipMin ?? hip),
            hipMaxCm: numToStr(r.hipMaxCm ?? r.hipMax ?? hip),
            shoulderCm: numToStr(r.shoulderCm),
            lengthCm: numToStr(r.lengthCm),
            footLengthCm: numToStr(r.footLengthCm),
          };
        })
      : raw.sizeCode
        ? [
            {
              sizeCode: (SIZE_CODE_OPTIONS.includes(raw.sizeCode as SizeCode)
                ? raw.sizeCode
                : SizeCode.M) as SizeCode,
              heightMinCm: numToStr(raw.heightMinCm),
              heightMaxCm: numToStr(raw.heightMaxCm),
              weightMinKg: numToStr(raw.weightMinKg),
              weightMaxKg: numToStr(raw.weightMaxKg),
              chestMinCm: numToStr(raw.chestMin ?? raw.chestMinCm),
              chestMaxCm: numToStr(raw.chestMax ?? raw.chestMaxCm),
              waistMinCm: numToStr(raw.waistMin ?? raw.waistMinCm),
              waistMaxCm: numToStr(raw.waistMax ?? raw.waistMaxCm),
              hipMinCm: numToStr(raw.hipMin ?? raw.hipMinCm),
              hipMaxCm: numToStr(raw.hipMax ?? raw.hipMaxCm),
              shoulderCm: numToStr(raw.shoulderCm),
              lengthCm: numToStr(raw.lengthCm),
              footLengthCm: numToStr(raw.footLengthCm),
            },
          ]
        : [];

  const rawGender = String(raw.gender ?? 'MEN').toUpperCase();
  const gender: Gender =
    rawGender === 'UNISEX' ? Gender.UNISEX : Gender.MEN;

  return {
    id: String(raw.id ?? ''),
    code: String(raw.code ?? ''),
    name: String(raw.name ?? 'Bảng thông số rập'),
    categoryId: typeof raw.categoryId === 'string' ? raw.categoryId : null,
    garmentCategory: String(
      raw.garmentCategory ?? raw.garmentType ?? 'UPPER',
    ),
    gender,
    stretchLevel: normalizeStretchLevel(raw.stretchLevel),
    fitNote: String(raw.fitNote ?? raw.fitNotes ?? ''),
    rows: mappedRows,
  };
}

const EMPTY_CATEGORY_FORM: CategoryFormState = {
  id: null,
  name: '',
  slug: '',
  parentId: '',
  description: '',
  sortOrder: '0',
  isActive: true,
};

const EMPTY_SIZE_CHART_FORM: SizeChartFormState = {
  id: null,
  code: '',
  name: '',
  categoryId: '',
  garmentCategory: 'ao-thun',
  gender: Gender.MEN,
  stretchLevel: 'MEDIUM',
  fitNote: '',
  rows: createDefaultSizeRows(),
};

export function CategorySizeChartTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  embeddedInTaxonomy = false,
  fixedView,
  onNotify,
  onRefreshOverview,
}: CategorySizeChartTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const canWrite =
    roles.includes(Role.SUPER_ADMIN) ||
    hasAdminPermission(roles, Permission.CATALOG_PRODUCT_WRITE);

  const notify = useCallback(
    (payload: CategorySizeChartNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [internalSubTab, setSubTab] = useState<ManagerSubTab>(
    fixedView ?? 'CATEGORIES',
  );
  const subTab: ManagerSubTab = fixedView ?? internalSubTab;

  // Data
  const [categories, setCategories] = useState<AdminCategoryWithCount[]>([]);
  const [sizeCharts, setSizeCharts] = useState<NormalizedSizeChart[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [parentFilterSlug, setParentFilterSlug] = useState<string>('ALL');
  const [categorySearch, setCategorySearch] = useState<string>('');

  // Category Modal
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [catForm, setCatForm] =
    useState<CategoryFormState>(EMPTY_CATEGORY_FORM);
  const [catSaving, setCatSaving] = useState(false);
  const [confirmDeleteCatId, setConfirmDeleteCatId] = useState<string | null>(
    null,
  );

  // Size Chart Modal
  const [chartModalOpen, setChartModalOpen] = useState(false);
  const [chartForm, setChartForm] = useState<SizeChartFormState>(
    EMPTY_SIZE_CHART_FORM,
  );
  const [chartSaving, setChartSaving] = useState(false);
  const [confirmDeleteChartId, setConfirmDeleteChartId] = useState<
    string | null
  >(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [catRes, chartRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/categories'),
      adminFetch<unknown>('/api/v1/admin/size-charts'),
    ]);

    if (catRes.ok) {
      const list = extractList<AdminCategoryWithCount>(catRes.data, [
        'items',
        'categories',
        'list',
      ]);
      setCategories([...list].sort((a, b) => a.sortOrder - b.sortOrder));
    } else {
      setErrorMsg(
        catRes.error?.message || 'Chưa thể tải cây danh mục sản phẩm.',
      );
    }

    if (chartRes.ok) {
      const list = extractList<Record<string, unknown>>(chartRes.data, [
        'items',
        'sizeCharts',
        'charts',
        'list',
      ]);
      setSizeCharts(list.map(normalizeSizeChart));
    } else if (catRes.ok) {
      setErrorMsg(
        chartRes.error?.message || 'Chưa thể tải bảng thông số rập & size.',
      );
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const categoryHierarchy = useMemo(
    () => buildOrderedCategoryHierarchy(categories),
    [categories],
  );

  const filteredCategoryRows = useMemo(() => {
    const q = categorySearch.trim().toLowerCase();
    return categoryHierarchy.rows.filter((row) => {
      if (parentFilterSlug !== 'ALL') {
        const matchesParentBranch =
          row.category.slug === parentFilterSlug ||
          row.parentSlug === parentFilterSlug;
        if (!matchesParentBranch) return false;
      }
      if (q) {
        const hay =
          `${row.category.name} ${row.category.slug} ${row.parentSlug ?? ''} ${row.parentName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [categoryHierarchy.rows, parentFilterSlug, categorySearch]);

  const categoriesPag = usePagination(filteredCategoryRows, {
    defaultPageSize: 20,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [subTab, parentFilterSlug, categorySearch],
  });

  const sizeChartsPag = usePagination(sizeCharts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [subTab],
  });

  // Category CRUD Handlers
  const openCreateCategory = () => {
    setCatForm({
      ...EMPTY_CATEGORY_FORM,
      sortOrder: String(categories.length + 1),
    });
    setCatModalOpen(true);
  };

  const openEditCategory = (cat: CategoryDto) => {
    setCatForm({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      parentId: cat.parentId ?? '',
      description: cat.description ?? '',
      sortOrder: String(cat.sortOrder),
      isActive: cat.isActive,
    });
    setCatModalOpen(true);
  };

  const handleSaveCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canWrite) return;

    const name = catForm.name.trim();
    const slug = (catForm.slug.trim() || slugifyVi(name)).trim();
    if (name.length < 2 || slug.length < 2) {
      notify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN',
        message: 'Tên danh mục và slug phải có ít nhất 2 ký tự.',
      });
      return;
    }

    const payload = {
      name,
      slug,
      parentId: catForm.parentId.trim() || null,
      description: catForm.description.trim() || null,
      sortOrder: Number(catForm.sortOrder) || 0,
      isActive: catForm.isActive,
    };

    setCatSaving(true);
    const isEdit = Boolean(catForm.id);
    const res = await adminFetch<CategoryDto>(
      isEdit
        ? `/api/v1/admin/categories/${encodeURIComponent(catForm.id!)}`
        : '/api/v1/admin/categories',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setCatSaving(false);

    if (res.ok) {
      setCatModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT DANH MỤC' : 'TẠO DANH MỤC MỚI',
        message: `Đã lưu danh mục "${name}" (/${slug}).`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message: res.error?.message || 'Không thể lưu danh mục sản phẩm.',
      });
    }
  };

  const handleToggleCategoryActive = async (cat: CategoryDto) => {
    if (!canWrite) return;
    const res = await adminFetch<CategoryDto>(
      `/api/v1/admin/categories/${encodeURIComponent(cat.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !cat.isActive }),
      },
    );
    if (res.ok) {
      notify({
        kind: 'info',
        title: 'TRẠNG THÁI DANH MỤC',
        message: `Đã ${!cat.isActive ? 'kích hoạt' : 'ẩn'} danh mục "${cat.name}".`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'CẬP NHẬT THẤT BẠI',
        message: res.error?.message || 'Không thể đổi trạng thái danh mục.',
      });
    }
  };

  const handleDeleteCategory = async (cat: CategoryDto) => {
    if (!canWrite) return;
    const res = await adminFetch<unknown>(
      `/api/v1/admin/categories/${encodeURIComponent(cat.id)}`,
      { method: 'DELETE' },
    );
    setConfirmDeleteCatId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'XÓA / LƯU TRỮ DANH MỤC',
        message: `Đã xử lý danh mục "${cat.name}".`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'KHÔNG THỂ XÓA',
        message: res.error?.message || 'Không thể xóa danh mục này.',
      });
    }
  };

  // Size Chart CRUD Handlers
  const openCreateChart = () => {
    setChartForm({
      ...EMPTY_SIZE_CHART_FORM,
      categoryId: categories[0]?.id ?? '',
      garmentCategory: categories[0]?.slug ?? 'ao-blazer',
      rows: createDefaultSizeRows(),
    });
    setChartModalOpen(true);
  };

  const openEditChart = (chart: NormalizedSizeChart) => {
    setChartForm({
      id: chart.id,
      code: chart.code,
      name: chart.name,
      categoryId: chart.categoryId ?? '',
      garmentCategory: chart.garmentCategory,
      gender: chart.gender,
      stretchLevel: chart.stretchLevel,
      fitNote: chart.fitNote,
      rows:
        chart.rows.length > 0
          ? chart.rows.map((r) => ({ ...r }))
          : createDefaultSizeRows(),
    });
    setChartModalOpen(true);
  };

  const updateChartRow = (
    idx: number,
    patch: Partial<SizeChartRowDraft>,
  ) => {
    setChartForm((prev) => ({
      ...prev,
      rows: prev.rows.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    }));
  };

  const handleSaveSizeChart = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canWrite) return;

    const name = chartForm.name.trim();
    if (name.length < 2) {
      notify({
        kind: 'error',
        title: 'THIẾU TÊN BẢNG SIZE',
        message: 'Tên bảng thông số rập phải có ít nhất 2 ký tự.',
      });
      return;
    }

    const mappedRows = chartForm.rows.map((r) => {
      const chestMinCm = strToOptNum(r.chestMinCm);
      const chestMaxCm = strToOptNum(r.chestMaxCm);
      const waistMinCm = strToOptNum(r.waistMinCm);
      const waistMaxCm = strToOptNum(r.waistMaxCm);
      const hipMinCm = strToOptNum(r.hipMinCm);
      const hipMaxCm = strToOptNum(r.hipMaxCm);
      const avg = (a: number | null, b: number | null) =>
        a !== null && b !== null
          ? Math.round(((a + b) / 2) * 10) / 10
          : a ?? b;

      return {
        sizeCode: r.sizeCode,
        heightMinCm: strToOptNum(r.heightMinCm) ?? 150,
        heightMaxCm: strToOptNum(r.heightMaxCm) ?? 175,
        weightMinKg: strToOptNum(r.weightMinKg) ?? 42,
        weightMaxKg: strToOptNum(r.weightMaxKg) ?? 72,
        chestMinCm,
        chestMaxCm,
        bustCm: avg(chestMinCm, chestMaxCm),
        waistMinCm,
        waistMaxCm,
        waistCm: avg(waistMinCm, waistMaxCm),
        hipMinCm,
        hipMaxCm,
        hipCm: avg(hipMinCm, hipMaxCm),
        shoulderCm: strToOptNum(r.shoulderCm),
        lengthCm: strToOptNum(r.lengthCm),
        footLengthCm: strToOptNum(r.footLengthCm ?? ''),
      };
    });

    const firstRow = mappedRows[0];
    const code =
      chartForm.code.trim().toUpperCase() ||
      `SC-${slugifyVi(name).toUpperCase().slice(0, 18)}`;

    const payload = {
      code,
      name,
      categoryId: chartForm.categoryId.trim() || null,
      garmentCategory: chartForm.garmentCategory.trim() || 'UPPER',
      garmentType: chartForm.garmentCategory.trim() || 'UPPER',
      gender: chartForm.gender,
      stretchLevel: chartForm.stretchLevel,
      fitNote: chartForm.fitNote.trim() || null,
      fitNotes: chartForm.fitNote.trim() || null,
      ...(firstRow
        ? {
            sizeCode: firstRow.sizeCode,
            chestMin: firstRow.chestMinCm,
            chestMax: firstRow.chestMaxCm,
            waistMin: firstRow.waistMinCm,
            waistMax: firstRow.waistMaxCm,
            hipMin: firstRow.hipMinCm,
            hipMax: firstRow.hipMaxCm,
            shoulderCm: firstRow.shoulderCm,
            weightMinKg: firstRow.weightMinKg,
            weightMaxKg: firstRow.weightMaxKg,
            heightMinCm: firstRow.heightMinCm,
            heightMaxCm: firstRow.heightMaxCm,
          }
        : {}),
      rows: mappedRows,
    };

    setChartSaving(true);
    const isEdit = Boolean(chartForm.id);
    const res = await adminFetch<SizeChartDto>(
      isEdit
        ? `/api/v1/admin/size-charts/${encodeURIComponent(chartForm.id!)}`
        : '/api/v1/admin/size-charts',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setChartSaving(false);

    if (res.ok) {
      setChartModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT BẢNG SIZE' : 'TẠO BẢNG SIZE MỚI',
        message: `Đã lưu bảng thông số rập "${name}" (${mappedRows.length} cỡ size, độ co giãn ${chartForm.stretchLevel}).`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message: res.error?.message || 'Không thể lưu bảng thông số size.',
      });
    }
  };

  const handleDeleteSizeChart = async (chart: NormalizedSizeChart) => {
    if (!canWrite) return;
    const res = await adminFetch<unknown>(
      `/api/v1/admin/size-charts/${encodeURIComponent(chart.id)}`,
      { method: 'DELETE' },
    );
    setConfirmDeleteChartId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'XÓA BẢNG SIZE',
        message: `Đã xóa bảng thông số "${chart.name}".`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'XÓA THẤT BẠI',
        message: res.error?.message || 'Không thể xóa bảng thông số size.',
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
  const rowHoverCls = 'hover:bg-[var(--adm-surface-subtle)]';

  return (
    <div data-testid="category-size-chart-tab" className="space-y-4">
      {/* Compact Header & Sub-Tab Switcher (hidden when parent locks fixedView) */}
      {!fixedView ? (
        <section className={`rounded-2xl border px-5 py-3.5 ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {!embeddedInTaxonomy ? (
                <h2 className="mr-2 text-base font-semibold tracking-tight">
                  Cây Danh mục &amp; Bảng Thông số Size
                </h2>
              ) : null}
              <button
                type="button"
                data-testid="cat-size-subtab-categories"
                onClick={() => setSubTab('CATEGORIES')}
                className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
                  subTab === 'CATEGORIES'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Cây Danh mục Sản phẩm (
                <AnimatedTelemetryNumber value={categories.length} />)
              </button>
              <button
                type="button"
                data-testid="cat-size-subtab-sizecharts"
                onClick={() => setSubTab('SIZE_CHARTS')}
                className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
                  subTab === 'SIZE_CHARTS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Bảng Thông số Kích cỡ (
                <AnimatedTelemetryNumber value={sizeCharts.length} />)
              </button>
            </div>

            <div className="flex items-center gap-3">
              <div className="hidden w-52 sm:block">
                <LiveStreamProgressBar
                  percent={
                    categories.length > 0
                      ? Math.round(
                          (categories.filter((c) => c.isActive).length /
                            categories.length) *
                            100,
                        )
                      : 0
                  }
                  tone="gold"
                  height="xs"
                  isDark={darkMode}
                  label={`Đang hiển thị ${categories.filter((c) => c.isActive).length}/${categories.length} danh mục`}
                  rightText={`${
                    categories.length > 0
                      ? Math.round(
                          (categories.filter((c) => c.isActive).length /
                            categories.length) *
                            100,
                        )
                      : 0
                  }%`}
                />
              </div>
              <button
                type="button"
                onClick={() => void loadAll()}
                disabled={loading}
                className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs disabled:opacity-50"
              >
                {loading ? 'Đang tải...' : 'Làm mới'}
              </button>
            </div>
          </div>

          {errorMsg ? (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/12 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
            >
              {errorMsg}
            </div>
          ) : null}
        </section>
      ) : errorMsg ? (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
        >
          {errorMsg}
        </div>
      ) : null}

      {/* SECTION A: Categories Tree CRUD */}
      {subTab === 'CATEGORIES' ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
            <div>
              <h3 className="text-base font-semibold">
                Cây Danh mục Sản phẩm ({categoryHierarchy.rootCount} nhóm cha ·{' '}
                {categoryHierarchy.childCount} nhánh con ·{' '}
                {categoryHierarchy.totalProductCount} sản phẩm)
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Lọc theo danh mục cha"
                value={parentFilterSlug}
                onChange={(e) => setParentFilterSlug(e.target.value)}
                className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">
                  Tất cả nhóm cha ({categoryHierarchy.rootCount})
                </option>
                {categoryHierarchy.roots.map((r) => (
                  <option key={r.category.id} value={r.category.slug}>
                    {r.category.name} (/{r.category.slug}) · {r.productCount} SP
                  </option>
                ))}
              </select>
              <input
                type="search"
                value={categorySearch}
                onChange={(e) => setCategorySearch(e.target.value)}
                placeholder="Tìm tên danh mục, đường dẫn..."
                className={`w-56 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              />
              {fixedView ? (
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  disabled={loading}
                  className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs disabled:opacity-50"
                >
                  {loading ? 'Đang tải...' : 'Làm mới'}
                </button>
              ) : null}
              {canWrite ? (
                <button
                  type="button"
                  data-testid="category-create-btn"
                  onClick={openCreateCategory}
                  className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  + Thêm danh mục
                </button>
              ) : null}
            </div>
          </div>

          {loading ? (
            <p className={`p-8 text-center text-xs ${mutedCls}`}>
              Đang tải cây danh mục...
            </p>
          ) : filteredCategoryRows.length === 0 ? (
            <p className={`p-8 text-center text-xs ${mutedCls}`}>
              Không tìm thấy danh mục nào khớp điều kiện lọc.
            </p>
          ) : (
            <>
              <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                  <tr>
                    <th className="whitespace-nowrap px-5 py-3">Tên Danh mục (Phân cấp)</th>
                    <th className="whitespace-nowrap px-4 py-3">Đường dẫn trang bán</th>
                    <th className="whitespace-nowrap px-4 py-3">Danh mục cha</th>
                    <th className="whitespace-nowrap px-4 py-3 text-center">Số sản phẩm</th>
                    <th className="whitespace-nowrap px-4 py-3 text-center">Thứ tự</th>
                    <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {categoriesPag.paginatedItems.map((row) => {
                    const { category, depth, parentName, parentSlug, productCount, childCount } = row;
                    return (
                      <tr key={category.id} className={rowHoverCls}>
                        <td className="px-5 py-3.5">
                          <div
                            className="flex items-center gap-2"
                            style={{ paddingLeft: `${depth * 22}px` }}
                          >
                            {depth > 0 ? (
                              <span className={`font-mono text-xs ${goldTextCls}`}>
                                ↳
                              </span>
                            ) : null}
                            <div className="min-w-0">
                              <p
                                className="max-w-[260px] truncate font-medium"
                                title={category.name}
                              >
                                {category.name}
                                {depth === 0 && childCount > 0 ? (
                                  <span className={`ml-1.5 font-mono text-[10px] ${mutedCls}`}>
                                    ({childCount} con)
                                  </span>
                                ) : null}
                              </p>
                              {category.description ? (
                                <p
                                  className={`mt-0.5 max-w-[280px] truncate text-[11px] ${mutedCls}`}
                                  title={category.description}
                                >
                                  {category.description}
                                </p>
                              ) : null}
                            </div>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[11px]">
                          /{category.slug}
                        </td>
                        <td className={`whitespace-nowrap px-4 py-3.5 text-[11px] ${secondaryCls}`}>
                          {parentSlug ? (
                            <span title={`${parentName ?? ''} (/${parentSlug})`}>
                              {parentName ? `${parentName} ` : ''}
                              <code className="font-mono text-[10.5px]">
                                (/{parentSlug})
                              </code>
                            </span>
                          ) : (
                            <span className="rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 font-mono text-[10px]">
                              Danh mục cha (Gốc)
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 text-center font-mono tabular-nums">
                          <span className="inline-flex rounded-full bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10.5px] font-semibold">
                            {productCount} sản phẩm
                          </span>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-center font-mono">
                          {category.sortOrder}
                        </td>
                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={!canWrite}
                            onClick={() =>
                              void handleToggleCategoryActive(category)
                            }
                            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-opacity disabled:opacity-60 ${
                              category.isActive
                                ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                            }`}
                          >
                            {category.isActive ? '● Đang hiển thị' : '● Đang ẩn'}
                          </button>
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          {canWrite ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => openEditCategory(category)}
                                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                              >
                                Sửa
                              </button>
                              {confirmDeleteCatId === category.id ? (
                                <div className="flex gap-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleDeleteCategory(category)
                                    }
                                    className="rounded-full bg-[#C81E1E] px-2.5 py-1 text-[10.5px] font-semibold text-white"
                                  >
                                    Xác nhận
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteCatId(null)}
                                    className="rounded-full border border-[var(--adm-border-strong)] px-2 py-1 text-[10.5px]"
                                  >
                                    Hủy
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmDeleteCatId(category.id)
                                  }
                                  className="rounded-full border border-[#C81E1E]/35 px-3 py-1 text-[11px] text-[#C81E1E] dark:text-rose-300"
                                >
                                  Xóa
                                </button>
                              )}
                            </div>
                          ) : (
                            <span className={`font-mono text-[10px] ${mutedCls}`}>
                              Chỉ đọc
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={categoriesPag.page}
              pageSize={categoriesPag.pageSize}
              totalItems={categoriesPag.totalItems}
              onPageChange={categoriesPag.setPage}
              onPageSizeChange={categoriesPag.setPageSize}
              pageSizeOptions={categoriesPag.pageSizeOptions}
              itemLabel="danh mục"
            />
            </>
          )}
        </section>
      ) : null}

      {/* SECTION B: Size Charts CRUD */}
      {subTab === 'SIZE_CHARTS' ? (
        <section className={`rounded-2xl border p-5 ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-3.5">
            <div>
              <h3 className="text-base font-semibold">
                Bảng Thông số Kích cỡ &amp; Tư vấn Size ({sizeCharts.length})
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {fixedView ? (
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  disabled={loading}
                  className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs disabled:opacity-50"
                >
                  {loading ? 'Đang tải...' : 'Làm mới'}
                </button>
              ) : null}
              {canWrite ? (
                <button
                  type="button"
                  data-testid="sizechart-create-btn"
                  onClick={openCreateChart}
                  className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  + Thêm bảng size
                </button>
              ) : null}
            </div>
          </div>

          {loading ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Đang tải bảng thông số size...
            </p>
          ) : sizeCharts.length === 0 ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Chưa có bảng thông số size nào.
            </p>
          ) : (
            <>
              <div className="mt-5 space-y-5">
              {sizeChartsPag.paginatedItems.map((chart) => {
                const stretchMeta = STRETCH_META[chart.stretchLevel];
                return (
                  <article
                    key={chart.id}
                    className={`overflow-hidden rounded-2xl border ${subCardCls}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--adm-border)] p-4">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-base font-semibold">
                            {chart.name}
                          </h4>
                          <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--adm-surface)]">
                            {chart.code || chart.garmentCategory}
                          </span>
                          <span className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px] font-medium">
                            {chart.gender === Gender.UNISEX ? 'Phi giới tính' : 'Nam'}
                          </span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${stretchMeta.badgeCls}`}
                          >
                            {stretchMeta.shortLabel}
                          </span>
                        </div>
                        {chart.fitNote ? (
                          <p className={`mt-1 text-xs ${secondaryCls}`}>
                            {chart.fitNote}
                          </p>
                        ) : null}
                      </div>

                      {canWrite ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openEditChart(chart)}
                            className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1 text-[11px]"
                          >
                            Sửa thông số
                          </button>
                          {confirmDeleteChartId === chart.id ? (
                            <div className="flex gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDeleteSizeChart(chart)
                                }
                                className="rounded-full bg-[#C81E1E] px-2.5 py-1 text-[10.5px] font-semibold text-white"
                              >
                                Xác nhận
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteChartId(null)}
                                className="rounded-full border border-[var(--adm-border-strong)] px-2 py-1 text-[10.5px]"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteChartId(chart.id)}
                              className="rounded-full border border-[#C81E1E]/35 px-3 py-1 text-[11px] text-[#C81E1E] dark:text-rose-300"
                            >
                              Xóa
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>

                    <div className="overflow-x-auto w-full">
                      <table className="w-full text-left font-mono text-[11px]">
                        <thead className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}>
                          <tr>
                            <th className="px-4 py-2">Size</th>
                            <th className="px-3 py-2">Chiều cao (cm)</th>
                            <th className="px-3 py-2">Cân nặng (kg)</th>
                            <th className="px-3 py-2">Ngực (cm)</th>
                            <th className="px-3 py-2">Eo (cm)</th>
                            <th className="px-3 py-2">Mông (cm)</th>
                            <th className="px-3 py-2">Vai (cm)</th>
                            <th className="px-3 py-2">Dài (cm)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--adm-border)]">
                          {chart.rows.map((r, rIdx) => (
                            <tr key={`${chart.id}-${r.sizeCode}-${rIdx}`}>
                              <td className="px-4 py-2 font-bold">
                                {r.sizeCode}
                              </td>
                              <td className="px-3 py-2">
                                {r.heightMinCm || '—'} – {r.heightMaxCm || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.weightMinKg || '—'} – {r.weightMaxKg || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.chestMinCm && r.chestMaxCm && r.chestMinCm !== r.chestMaxCm
                                  ? `${r.chestMinCm}–${r.chestMaxCm}`
                                  : r.chestMinCm || r.chestMaxCm || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.waistMinCm && r.waistMaxCm && r.waistMinCm !== r.waistMaxCm
                                  ? `${r.waistMinCm}–${r.waistMaxCm}`
                                  : r.waistMinCm || r.waistMaxCm || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.hipMinCm && r.hipMaxCm && r.hipMinCm !== r.hipMaxCm
                                  ? `${r.hipMinCm}–${r.hipMaxCm}`
                                  : r.hipMinCm || r.hipMaxCm || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.shoulderCm || '—'}
                              </td>
                              <td className="px-3 py-2">
                                {r.lengthCm || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </article>
                );
              })}
            </div>
            <PaginationBar
              page={sizeChartsPag.page}
              pageSize={sizeChartsPag.pageSize}
              totalItems={sizeChartsPag.totalItems}
              onPageChange={sizeChartsPag.setPage}
              onPageSizeChange={sizeChartsPag.setPageSize}
              pageSizeOptions={sizeChartsPag.pageSizeOptions}
              itemLabel="bảng size"
              className="mt-4 rounded-2xl"
            />
            </>
          )}
        </section>
      ) : null}

      {/* Category Create / Edit Slide-Over Drawer */}
      <AdminModalShell
        open={catModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chỉnh sửa Danh mục"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title={
          catForm.id ? `Sửa danh mục: ${catForm.name}` : 'Thêm danh mục sản phẩm mới'
        }
        onClose={() => setCatModalOpen(false)}
        onSubmit={handleSaveCategory}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu danh mục"
        submittingLabel="Đang lưu..."
        submitting={catSaving}
      >
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>Tên danh mục hiển thị trên cửa hàng *</span>
            <input
              type="text"
              required
              value={catForm.name}
              onChange={(e) => {
                const nextName = e.target.value;
                setCatForm((prev) => ({
                  ...prev,
                  name: nextName,
                  slug: prev.id ? prev.slug : slugifyVi(nextName),
                }));
              }}
              placeholder="VD: Áo Khoác Bomber Nam"
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>Đường dẫn trang bộ sưu tập *</span>
            <input
              type="text"
              required
              value={catForm.slug}
              onChange={(e) =>
                setCatForm({ ...catForm, slug: e.target.value })
              }
              placeholder="ao-khoac-bomber-nam"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>Thuộc nhóm danh mục cha</span>
            <select
              value={catForm.parentId}
              onChange={(e) =>
                setCatForm({ ...catForm, parentId: e.target.value })
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
            >
              <option value="">— Nhóm danh mục cha cấp 1 —</option>
              {categoryHierarchy.roots
                .filter((r) => r.category.id !== catForm.id)
                .map((r) => (
                  <option key={r.category.id} value={r.category.id}>
                    {r.category.name} (/{r.category.slug}) · {r.productCount} SP
                  </option>
                ))}
            </select>
          </label>

          <label className="block">
            <span className={`font-medium ${secondaryCls}`}>Mô tả ngắn danh mục</span>
            <textarea
              rows={3}
              value={catForm.description}
              onChange={(e) =>
                setCatForm({ ...catForm, description: e.target.value })
              }
              placeholder="Mô tả phong cách và nhóm sản phẩm thuộc danh mục này..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className={`font-medium ${secondaryCls}`}>Thứ tự sắp xếp trên Menu</span>
              <input
                type="number"
                value={catForm.sortOrder}
                onChange={(e) =>
                  setCatForm({ ...catForm, sortOrder: e.target.value })
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
              />
            </label>

            <label className="flex cursor-pointer items-end gap-2 pb-2">
              <input
                type="checkbox"
                checked={catForm.isActive}
                onChange={(e) =>
                  setCatForm({ ...catForm, isActive: e.target.checked })
                }
                className="accent-[var(--adm-text)]"
              />
              <span>Hiển thị trên thanh danh mục cửa hàng</span>
            </label>
          </div>
        </div>
      </AdminModalShell>

      {/* Size Chart Create / Edit Slide-Over Drawer */}
      <AdminModalShell
        open={chartModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chỉnh sửa Bảng Thông số Size"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title={
          chartForm.id
            ? `Sửa bảng size: ${chartForm.name}`
            : 'Thêm bảng thông số kích cỡ mới'
        }
        onClose={() => setChartModalOpen(false)}
        onSubmit={handleSaveSizeChart}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu bảng thông số size"
        submittingLabel="Đang lưu..."
        submitting={chartSaving}
      >
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="sm:col-span-2">
              <span className={`font-medium ${secondaryCls}`}>Tên bảng thông số kích cỡ *</span>
              <input
                type="text"
                required
                value={chartForm.name}
                onChange={(e) =>
                  setChartForm({ ...chartForm, name: e.target.value })
                }
                placeholder="VD: Bảng Size Áo Thun & Polo Nam F1–F5"
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>

            <label>
              <span className={`font-medium ${secondaryCls}`}>Mã bảng size</span>
              <input
                type="text"
                value={chartForm.code}
                onChange={(e) =>
                  setChartForm({
                    ...chartForm,
                    code: e.target.value.toUpperCase(),
                  })
                }
                placeholder="VD: SC-TEE-MEN"
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${inputCls}`}
              />
            </label>

            <label>
              <span className={`font-medium ${secondaryCls}`}>Danh mục áp dụng</span>
              <select
                value={chartForm.categoryId}
                onChange={(e) => {
                  const cid = e.target.value;
                  const found = categories.find((c) => c.id === cid);
                  setChartForm({
                    ...chartForm,
                    categoryId: cid,
                    garmentCategory: found?.slug ?? chartForm.garmentCategory,
                  });
                }}
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                <option value="">— Chọn danh mục —</option>
                {categoryHierarchy.rows.map((r) => (
                  <option key={r.category.id} value={r.category.id}>
                    {r.selectLabel}
                  </option>
                ))}
              </select>
            </label>

            <label>
              <span className={`font-medium ${secondaryCls}`}>Giới tính áp dụng</span>
              <select
                value={chartForm.gender}
                onChange={(e) =>
                  setChartForm({
                    ...chartForm,
                    gender: e.target.value as Gender,
                  })
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                <option value={Gender.MEN}>Nam</option>
                <option value={Gender.UNISEX}>Phi giới tính (Unisex)</option>
              </select>
            </label>

            <label>
              <span className={`font-medium ${secondaryCls}`}>
                Độ co giãn vải *
              </span>
              <select
                value={chartForm.stretchLevel}
                onChange={(e) =>
                  setChartForm({
                    ...chartForm,
                    stretchLevel: e.target.value as StretchOption,
                  })
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              >
                {(
                  ['NONE', 'LOW', 'MEDIUM', 'HIGH'] as const
                ).map((st) => (
                  <option key={st} value={st}>
                    {STRETCH_META[st].label}
                  </option>
                ))}
              </select>
            </label>

            <label className="sm:col-span-3">
              <span className={`font-medium ${secondaryCls}`}>Ghi chú phom dáng &amp; tư vấn chọn cỡ</span>
              <input
                type="text"
                value={chartForm.fitNote}
                onChange={(e) =>
                  setChartForm({ ...chartForm, fitNote: e.target.value })
                }
                placeholder="VD: Phom ôm vai nhẹ, khách vai rộng nên chọn nhích 1 size..."
                className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${inputCls}`}
              />
            </label>
          </div>

          {/* Measurement Matrix Rows */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={`text-xs font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                  Ma trận Thông số theo Cỡ Size ({chartForm.rows.length} dòng)
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setChartForm((prev) => ({
                        ...prev,
                        name: prev.name || 'Bảng Size Áo Nam S–XXL (F1–F5)',
                        code: prev.code || 'SC-MEN-TOPS',
                        rows: createDefaultSizeRows(),
                      }))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                  >
                    Mẫu Áo Nam S–XXL
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setChartForm((prev) => ({
                        ...prev,
                        name: prev.name || 'Bảng Size Quần Jeans & Quần Tây Nam (29–36)',
                        code: prev.code || 'SC-MEN-WAIST',
                        rows: createMensWaistTemplateRows(),
                      }))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                  >
                    Mẫu Quần 29–36
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setChartForm((prev) => ({
                        ...prev,
                        name: prev.name || 'Bảng Size Giày & Dép Nam (EU 39–45)',
                        code: prev.code || 'SC-MEN-SHOES',
                        rows: createMensShoeTemplateRows(),
                      }))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                  >
                    Mẫu Giày 39–45
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setChartForm((prev) => ({
                        ...prev,
                        rows: [
                          ...prev.rows,
                          {
                            sizeCode:
                              SIZE_CODE_OPTIONS[
                                prev.rows.length % SIZE_CODE_OPTIONS.length
                              ] ?? SizeCode.XL,
                            heightMinCm: '170',
                            heightMaxCm: '180',
                            weightMinKg: '65',
                            weightMaxKg: '75',
                            chestMinCm: '96',
                            chestMaxCm: '102',
                            waistMinCm: '80',
                            waistMaxCm: '86',
                            hipMinCm: '98',
                            hipMaxCm: '104',
                            shoulderCm: '45',
                            lengthCm: '70',
                            footLengthCm: '',
                          },
                        ],
                      }))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                  >
                    + Thêm dòng Size
                  </button>
                </div>
              </div>

              <div className="mt-2.5 overflow-x-auto w-full rounded-2xl border border-[var(--adm-border)]">
                <table className="w-full text-left font-mono text-[11px]">
                  <thead className={`text-[10px] uppercase ${tableHeadCls}`}>
                    <tr>
                      <th className="px-2.5 py-2">Size</th>
                      <th className="px-2 py-2">Cao (Min–Max cm)</th>
                      <th className="px-2 py-2">Nặng (Min–Max kg)</th>
                      <th className="px-2 py-2">Ngực (Min–Max)</th>
                      <th className="px-2 py-2">Eo/Lưng (Min–Max)</th>
                      <th className="px-2 py-2">Mông (Min–Max)</th>
                      <th className="px-2 py-2">Vai</th>
                      <th className="px-2 py-2">Dài</th>
                      <th className="px-2 py-2">Dài chân (cm)</th>
                      <th className="px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {chartForm.rows.map((row, idx) => (
                      <tr key={`row-edit-${idx}`}>
                        <td className="px-2 py-2">
                          <select
                            value={row.sizeCode}
                            onChange={(e) =>
                              updateChartRow(idx, {
                                sizeCode: e.target.value as SizeCode,
                              })
                            }
                            className={`rounded-lg border px-1.5 py-1 text-xs ${inputCls}`}
                          >
                            {SIZE_CODE_OPTIONS.map((sc) => (
                              <option key={sc} value={sc}>
                                {sc}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-1.5 py-2">
                          <div className="flex gap-1">
                            <input
                              type="number"
                              value={row.heightMinCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  heightMinCm: e.target.value,
                                })
                              }
                              placeholder="152"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                            <input
                              type="number"
                              value={row.heightMaxCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  heightMaxCm: e.target.value,
                                })
                              }
                              placeholder="160"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                          </div>
                        </td>
                        <td className="px-1.5 py-2">
                          <div className="flex gap-1">
                            <input
                              type="number"
                              value={row.weightMinKg}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  weightMinKg: e.target.value,
                                })
                              }
                              placeholder="44"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                            <input
                              type="number"
                              value={row.weightMaxKg}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  weightMaxKg: e.target.value,
                                })
                              }
                              placeholder="50"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                          </div>
                        </td>
                        <td className="px-1.5 py-2">
                          <div className="flex gap-1">
                            <input
                              type="number"
                              step="0.5"
                              value={row.chestMinCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  chestMinCm: e.target.value,
                                })
                              }
                              placeholder="80"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                            <input
                              type="number"
                              step="0.5"
                              value={row.chestMaxCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  chestMaxCm: e.target.value,
                                })
                              }
                              placeholder="84"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                          </div>
                        </td>
                        <td className="px-1.5 py-2">
                          <div className="flex gap-1">
                            <input
                              type="number"
                              step="0.5"
                              value={row.waistMinCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  waistMinCm: e.target.value,
                                })
                              }
                              placeholder="62"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                            <input
                              type="number"
                              step="0.5"
                              value={row.waistMaxCm}
                              onChange={(e) =>
                                updateChartRow(idx, {
                                  waistMaxCm: e.target.value,
                                })
                              }
                              placeholder="66"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                          </div>
                        </td>
                        <td className="px-1.5 py-2">
                          <div className="flex gap-1">
                            <input
                              type="number"
                              step="0.5"
                              value={row.hipMinCm}
                              onChange={(e) =>
                                updateChartRow(idx, { hipMinCm: e.target.value })
                              }
                              placeholder="86"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                            <input
                              type="number"
                              step="0.5"
                              value={row.hipMaxCm}
                              onChange={(e) =>
                                updateChartRow(idx, { hipMaxCm: e.target.value })
                              }
                              placeholder="90"
                              className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                            />
                          </div>
                        </td>
                        <td className="px-1.5 py-2">
                          <input
                            type="number"
                            step="0.5"
                            value={row.shoulderCm}
                            onChange={(e) =>
                              updateChartRow(idx, { shoulderCm: e.target.value })
                            }
                            placeholder="37"
                            className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                          />
                        </td>
                        <td className="px-1.5 py-2">
                          <input
                            type="number"
                            step="0.5"
                            value={row.lengthCm}
                            onChange={(e) =>
                              updateChartRow(idx, { lengthCm: e.target.value })
                            }
                            placeholder="69"
                            className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                          />
                        </td>
                        <td className="px-1.5 py-2">
                          <input
                            type="number"
                            step="0.1"
                            value={row.footLengthCm ?? ''}
                            onChange={(e) =>
                              updateChartRow(idx, {
                                footLengthCm: e.target.value,
                              })
                            }
                            placeholder="26.0"
                            className={`w-14 rounded-lg border px-1.5 py-1 ${inputCls}`}
                          />
                        </td>
                        <td className="px-1.5 py-2 text-right">
                          {chartForm.rows.length > 1 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setChartForm((prev) => ({
                                  ...prev,
                                  rows: prev.rows.filter((_, i) => i !== idx),
                                }))
                              }
                              className="text-[10px] text-[#C81E1E] hover:underline dark:text-rose-300"
                            >
                              Xóa
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </AdminModalShell>
    </div>
  );
}
