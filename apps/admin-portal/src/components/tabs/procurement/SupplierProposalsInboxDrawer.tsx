'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { MediaAssetType } from '@atelier/contracts';
import {
  adminFetch,
  extractList,
  normalizeAdminMediaUrl,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../../AdminModalShell';
import {
  CheckCircleIcon,
  DownloadIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from '../../AdminIcons';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  buildAdminSupplierProposalCsvTemplate,
  formatDateTime,
  parseAdminSupplierProposalsCsv,
  uploadProcurementPhotoToMinio,
  type ExtendedSupplier,
  type SupplierProposalDraftInput,
} from './procurement-utils';

export type SupplierProposalStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export interface SupplierProposalColorItem {
  name: string;
  hex?: string | null;
}

export interface SupplierProposalTierItem {
  minQty: number;
  maxQty?: number | null;
  unitCostVnd: number;
}

export interface SupplierProposalItemDto {
  id: string;
  proposalCode: string;
  supplierId: string;
  supplierCode?: string | null;
  supplierName?: string | null;
  productName: string;
  categoryId?: string | null;
  categorySlug: string;
  fabricComposition?: string | null;
  supplierSkuCode?: string | null;
  proposedUnitCostVnd?: number | null;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  priceTiers?: SupplierProposalTierItem[];
  priceTiersJsonb?: SupplierProposalTierItem[];
  colors?: SupplierProposalColorItem[];
  colorsJsonb?: SupplierProposalColorItem[];
  sizes?: string[];
  sizesJsonb?: string[];
  primaryImageUrl?: string | null;
  supplierNote?: string | null;
  status: SupplierProposalStatus;
  approvedProductId?: string | null;
  reviewNote?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
}

export interface OpenRfqSummaryDto {
  id: string;
  rfqNumber: string;
  title: string;
  dueDate?: string | null;
  notes?: string | null;
  items?: Array<{
    skuCode?: string | null;
    productName?: string | null;
    targetQty?: number | null;
  }>;
  createdAt?: string | null;
}

export interface CategoryOptionDto {
  id: string;
  name: string;
  slug: string;
}

export interface SupplierProposalsInboxDrawerProps {
  open: boolean;
  darkMode?: boolean;
  suppliers: readonly ExtendedSupplier[];
  showCostData: boolean;
  onClose: () => void;
  onPendingCountChange?: (pendingCount: number) => void;
  onJumpToSupplierDirectory?: () => void;
  onApprovedAndOrderNow?: (payload: {
    supplierId: string;
    productId: string;
    productName: string;
  }) => void;
  onRefreshParent: () => Promise<void>;
}

type InboxSubView = 'PROPOSALS' | 'OPEN_RFQS' | 'CREATE_OR_CSV';

const QUICK_COLOR_PRESETS = [
  { name: 'Đen Chuẩn', hex: '#18181B' },
  { name: 'Trắng Kem', hex: '#F5F5F4' },
  { name: 'Xanh Navy', hex: '#1E3A5F' },
  { name: 'Be Cát', hex: '#D6C7B2' },
  { name: 'Xám Đậm', hex: '#4B5563' },
  { name: 'Nâu Đất', hex: '#6B4F3B' },
] as const;

const QUICK_SIZE_PRESETS = [
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  'FREESIZE',
  '29',
  '30',
  '31',
  '32',
  '34',
] as const;

function normalizeProposalRow(raw: Record<string, unknown>): SupplierProposalItemDto {
  const colorsRaw = Array.isArray(raw.colors)
    ? raw.colors
    : Array.isArray(raw.colorsJsonb)
      ? raw.colorsJsonb
      : Array.isArray(raw.colors_jsonb)
        ? raw.colors_jsonb
        : [];
  const sizesRaw = Array.isArray(raw.sizes)
    ? raw.sizes
    : Array.isArray(raw.sizesJsonb)
      ? raw.sizesJsonb
      : Array.isArray(raw.sizes_jsonb)
        ? raw.sizes_jsonb
        : [];
  const tiersRaw = Array.isArray(raw.priceTiers)
    ? raw.priceTiers
    : Array.isArray(raw.priceTiersJsonb)
      ? raw.priceTiersJsonb
      : Array.isArray(raw.price_tiers_jsonb)
        ? raw.price_tiers_jsonb
        : [];

  return {
    id: String(raw.id ?? ''),
    proposalCode: String(raw.proposalCode ?? raw.proposal_code ?? ''),
    supplierId: String(raw.supplierId ?? raw.supplier_id ?? ''),
    supplierCode:
      typeof raw.supplierCode === 'string'
        ? raw.supplierCode
        : typeof raw.supplier_code === 'string'
          ? raw.supplier_code
          : null,
    supplierName:
      typeof raw.supplierName === 'string'
        ? raw.supplierName
        : typeof raw.supplier_name === 'string'
          ? raw.supplier_name
          : null,
    productName: String(raw.productName ?? raw.product_name ?? ''),
    categoryId:
      typeof raw.categoryId === 'string'
        ? raw.categoryId
        : typeof raw.category_id === 'string'
          ? raw.category_id
          : null,
    categorySlug: String(raw.categorySlug ?? raw.category_slug ?? 'ao-thun'),
    fabricComposition:
      typeof raw.fabricComposition === 'string'
        ? raw.fabricComposition
        : typeof raw.fabric_composition === 'string'
          ? raw.fabric_composition
          : null,
    supplierSkuCode:
      typeof raw.supplierSkuCode === 'string'
        ? raw.supplierSkuCode
        : typeof raw.supplier_sku_code === 'string'
          ? raw.supplier_sku_code
          : null,
    proposedUnitCostVnd:
      typeof raw.proposedUnitCostVnd === 'number'
        ? raw.proposedUnitCostVnd
        : typeof raw.proposed_unit_cost_vnd === 'number'
          ? raw.proposed_unit_cost_vnd
          : null,
    moq: Math.max(1, Number(raw.moq ?? 10) || 10),
    readyStockQty: Math.max(
      0,
      Number(raw.readyStockQty ?? raw.ready_stock_qty ?? 0) || 0,
    ),
    leadTimeDays: Math.max(
      1,
      Number(raw.leadTimeDays ?? raw.lead_time_days ?? 7) || 7,
    ),
    priceTiers: tiersRaw as SupplierProposalTierItem[],
    colors: colorsRaw.map((c) =>
      typeof c === 'string'
        ? { name: c }
        : {
            name: String((c as Record<string, unknown>)?.name ?? 'Mặc định'),
            hex:
              typeof (c as Record<string, unknown>)?.hex === 'string'
                ? String((c as Record<string, unknown>).hex)
                : null,
          },
    ),
    sizes: sizesRaw.map((s) => String(s)),
    primaryImageUrl:
      typeof raw.primaryImageUrl === 'string'
        ? raw.primaryImageUrl
        : typeof raw.primary_image_url === 'string'
          ? raw.primary_image_url
          : null,
    supplierNote:
      typeof raw.supplierNote === 'string'
        ? raw.supplierNote
        : typeof raw.supplier_note === 'string'
          ? raw.supplier_note
          : null,
    status: (String(raw.status ?? 'PENDING_REVIEW').toUpperCase() as SupplierProposalStatus),
    approvedProductId:
      typeof raw.approvedProductId === 'string'
        ? raw.approvedProductId
        : typeof raw.approved_product_id === 'string'
          ? raw.approved_product_id
          : null,
    reviewNote:
      typeof raw.reviewNote === 'string'
        ? raw.reviewNote
        : typeof raw.review_note === 'string'
          ? raw.review_note
          : null,
    reviewedBy:
      typeof raw.reviewedBy === 'string'
        ? raw.reviewedBy
        : typeof raw.reviewed_by === 'string'
          ? raw.reviewed_by
          : null,
    reviewedAt:
      typeof raw.reviewedAt === 'string'
        ? raw.reviewedAt
        : typeof raw.reviewed_at === 'string'
          ? raw.reviewed_at
          : null,
    createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
  };
}

function formatProposalStatusBadgeVi(status: SupplierProposalStatus): {
  label: string;
  cls: string;
} {
  if (status === 'APPROVED') {
    return {
      label: 'Đã duyệt',
      cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    };
  }
  if (status === 'REJECTED') {
    return {
      label: 'Từ chối',
      cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
    };
  }
  return {
    label: 'Chờ duyệt',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  };
}

export function SupplierProposalsInboxDrawer({
  open,
  darkMode,
  suppliers,
  showCostData,
  onClose,
  onPendingCountChange,
  onJumpToSupplierDirectory,
  onApprovedAndOrderNow,
  onRefreshParent,
}: SupplierProposalsInboxDrawerProps) {
  const [subView, setSubView] = useState<InboxSubView>('PROPOSALS');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | SupplierProposalStatus
  >('PENDING_REVIEW');
  const [supplierFilter, setSupplierFilter] = useState<string>('');
  const [proposals, setProposals] = useState<SupplierProposalItemDto[]>([]);
  const [openRfqs, setOpenRfqs] = useState<OpenRfqSummaryDto[]>([]);
  const [categories, setCategories] = useState<CategoryOptionDto[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Per-proposal approval form state
  const [retailPriceById, setRetailPriceById] = useState<Record<string, string>>(
    {},
  );
  const [categoryOverrideById, setCategoryOverrideById] = useState<
    Record<string, string>
  >({});
  const [reviewNoteById, setReviewNoteById] = useState<Record<string, string>>(
    {},
  );

  // Sub-view 3: Manual / CSV Recording state
  const [formSupplierId, setFormSupplierId] = useState<string>(
    suppliers[0]?.id ?? '',
  );
  const [formProductName, setFormProductName] = useState<string>('');
  const [formCategorySlug, setFormCategorySlug] = useState<string>('ao-thun');
  const [formSupplierSkuCode, setFormSupplierSkuCode] = useState<string>('');
  const [formFabric, setFormFabric] = useState<string>('');
  const [formUnitCost, setFormUnitCost] = useState<string>('');
  const [formTier30Cost, setFormTier30Cost] = useState<string>('');
  const [formTier100Cost, setFormTier100Cost] = useState<string>('');
  const [formMoq, setFormMoq] = useState<number>(20);
  const [formReadyStock, setFormReadyStock] = useState<number>(0);
  const [formLeadDays, setFormLeadDays] = useState<number>(7);
  const [formImageUrl, setFormImageUrl] = useState<string>('');
  const [uploadingPhoto, setUploadingPhoto] = useState<boolean>(false);
  const [formColors, setFormColors] = useState<string[]>(['Đen Chuẩn']);
  const [formSizes, setFormSizes] = useState<string[]>(['M', 'L', 'XL']);
  const [formNote, setFormNote] = useState<string>('');
  const [csvDraftItems, setCsvDraftItems] = useState<
    SupplierProposalDraftInput[]
  >([]);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);

  useEffect(() => {
    if (!formSupplierId && suppliers.length > 0) {
      setFormSupplierId(suppliers[0]!.id);
    }
  }, [suppliers, formSupplierId]);

  const loadInbox = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [propRes, catRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/proposals'),
      adminFetch<unknown>('/api/v1/admin/categories'),
    ]);

    if (propRes.ok && propRes.data) {
      const root = propRes.data as Record<string, unknown>;
      const rawItems = extractList<Record<string, unknown>>(propRes.data, [
        'items',
        'proposals',
        'list',
      ]);
      const normalized = rawItems
        .map(normalizeProposalRow)
        .filter((r) => Boolean(r.id));
      setProposals(normalized);

      const pendingCnt =
        typeof root.pendingCount === 'number'
          ? root.pendingCount
          : normalized.filter((p) => p.status === 'PENDING_REVIEW').length;
      onPendingCountChange?.(pendingCnt);

      if (Array.isArray(root.openRfqs)) {
        setOpenRfqs(root.openRfqs as OpenRfqSummaryDto[]);
      }
    } else if (!propRes.ok) {
      setProposals([]);
    }

    if (catRes.ok && catRes.data) {
      const rawCats = extractList<Record<string, unknown>>(catRes.data, [
        'items',
        'categories',
        'list',
      ]);
      const parsedCats = rawCats
        .map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name ?? ''),
          slug: String(c.slug ?? ''),
        }))
        .filter((c) => Boolean(c.id && c.name && c.slug));
      if (parsedCats.length > 0) {
        setCategories(parsedCats);
        setFormCategorySlug((prev) => prev || parsedCats[0]!.slug);
      }
    }
    setLoading(false);
  }, [onPendingCountChange]);

  useEffect(() => {
    if (open) {
      void loadInbox();
    }
  }, [open, loadInbox]);

  const pendingCount = useMemo(
    () => proposals.filter((p) => p.status === 'PENDING_REVIEW').length,
    [proposals],
  );

  const filteredProposals = useMemo(
    () =>
      proposals.filter((p) => {
        if (statusFilter !== 'ALL' && p.status !== statusFilter) return false;
        if (supplierFilter && p.supplierId !== supplierFilter) return false;
        return true;
      }),
    [proposals, statusFilter, supplierFilter],
  );

  const proposalsPag = usePagination(filteredProposals, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
    resetDeps: [statusFilter, supplierFilter, proposals.length],
  });

  const rfqPag = usePagination(openRfqs, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
    resetDeps: [openRfqs.length],
  });

  const csvPag = usePagination(csvDraftItems, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
    resetDeps: [csvDraftItems.length],
  });

  const getSuggestedRetailPrice = (item: SupplierProposalItemDto): string => {
    const existing = retailPriceById[item.id];
    if (existing !== undefined) return existing;
    const cost = item.proposedUnitCostVnd ?? 0;
    if (cost <= 0) return '';
    const suggested = Math.ceil((cost * 2.1) / 10_000) * 10_000 - 3_000;
    return String(Math.max(cost + 50_000, suggested));
  };

  const handleApproveProposal = async (
    item: SupplierProposalItemDto,
    orderImmediately: boolean,
  ) => {
    const rawPrice = getSuggestedRetailPrice(item).replace(/[^\d]/g, '');
    const retailPriceVnd = rawPrice ? Number.parseInt(rawPrice, 10) : 0;
    if (!Number.isFinite(retailPriceVnd) || retailPriceVnd <= 0) {
      setErrorMsg(
        `Vui lòng nhập Giá bán lẻ dự kiến (VND) hợp lệ cho mẫu "${item.productName}".`,
      );
      return;
    }

    const chosenCatSlug = categoryOverrideById[item.id] || item.categorySlug;
    const matchedCat = categories.find((c) => c.slug === chosenCatSlug);

    setBusyId(`approve-${item.id}`);
    setErrorMsg(null);
    const res = await adminFetch<{
      productId?: string;
      createdSkusCount?: number;
    }>(
      `/api/v1/admin/procurement/proposals/${encodeURIComponent(item.id)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({
          retailPriceVnd,
          categoryId: matchedCat?.id ?? item.categoryId ?? null,
          categorySlug: chosenCatSlug,
          reviewNote: reviewNoteById[item.id]?.trim() || null,
        }),
      },
    );
    setBusyId(null);

    if (!res.ok) {
      setErrorMsg(
        res.error?.message ||
          `Không thể duyệt đề xuất mẫu "${item.productName}".`,
      );
      return;
    }

    const createdProductId = res.data?.productId || '';
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ DUYỆT MẪU XƯỞNG CHÀO',
      message: `Đã tạo sản phẩm nháp "${item.productName}" (${res.data?.createdSkusCount ?? 1} SKU) và đồng bộ vào bảng giá sỉ của xưởng.`,
    });

    await onRefreshParent();
    await loadInbox();

    if (orderImmediately && createdProductId && onApprovedAndOrderNow) {
      onApprovedAndOrderNow({
        supplierId: item.supplierId,
        productId: createdProductId,
        productName: item.productName,
      });
      onClose();
    }
  };

  const handleRejectProposal = async (item: SupplierProposalItemDto) => {
    setBusyId(`reject-${item.id}`);
    setErrorMsg(null);
    const res = await adminFetch(
      `/api/v1/admin/procurement/proposals/${encodeURIComponent(item.id)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({
          reviewNote:
            reviewNoteById[item.id]?.trim() ||
            'Chưa phù hợp kế hoạch nhập hàng đợt này',
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(
        res.error?.message || `Không thể từ chối đề xuất "${item.productName}".`,
      );
      return;
    }
    emitPortalToast({
      kind: 'info',
      title: 'ĐÃ TỪ CHỐI ĐỀ XUẤT MẪU',
      message: `Đã cập nhật trạng thái từ chối cho mẫu "${item.productName}".`,
    });
    await loadInbox();
  };

  const handleDeleteProposal = async (item: SupplierProposalItemDto) => {
    setBusyId(`delete-${item.id}`);
    setErrorMsg(null);
    const res = await adminFetch(
      `/api/v1/admin/procurement/proposals/${encodeURIComponent(item.id)}`,
      { method: 'DELETE' },
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(
        res.error?.message || `Không thể xóa đề xuất "${item.proposalCode}".`,
      );
      return;
    }
    emitPortalToast({
      kind: 'info',
      message: `Đã xóa đề xuất mẫu ${item.proposalCode}.`,
    });
    await loadInbox();
  };

  const handlePhotoUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadingPhoto(true);
    setErrorMsg(null);
    const uploaded = await uploadProcurementPhotoToMinio(
      file,
      MediaAssetType.LOOKBOOK_PHOTO,
    );
    setUploadingPhoto(false);
    if (!uploaded.ok) {
      setErrorMsg(uploaded.error);
      return;
    }
    setFormImageUrl(uploaded.url);
    emitPortalToast({
      kind: 'success',
      message: `Đã tải ảnh mẫu "${file.name}".`,
    });
  };

  const handleSubmitManualProposal = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    const cost = Number.parseInt(formUnitCost.replace(/[^\d]/g, ''), 10) || 0;
    if (!formSupplierId || formProductName.trim().length < 2 || cost <= 0) {
      setErrorMsg(
        'Vui lòng chọn xưởng, nhập tên mẫu sản phẩm và đơn giá sỉ lớn hơn 0₫.',
      );
      return;
    }
    if (formColors.length === 0 || formSizes.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất 1 màu sắc và 1 kích cỡ.');
      return;
    }

    const tier30 =
      Number.parseInt(formTier30Cost.replace(/[^\d]/g, ''), 10) || 0;
    const tier100 =
      Number.parseInt(formTier100Cost.replace(/[^\d]/g, ''), 10) || 0;
    const priceTiers: SupplierProposalTierItem[] = [];
    if (tier30 > 0) {
      priceTiers.push({
        minQty: 30,
        maxQty: tier100 > 0 ? 99 : null,
        unitCostVnd: tier30,
      });
    }
    if (tier100 > 0) {
      priceTiers.push({ minQty: 100, maxQty: null, unitCostVnd: tier100 });
    }
    const matchedCat = categories.find((c) => c.slug === formCategorySlug);

    setBusyId('create-manual-proposal');
    setErrorMsg(null);
    const res = await adminFetch('/api/v1/admin/procurement/proposals', {
      method: 'POST',
      body: JSON.stringify({
        supplierId: formSupplierId,
        productName: formProductName.trim(),
        categoryId: matchedCat?.id || undefined,
        categorySlug: formCategorySlug || 'ao-thun',
        supplierSkuCode: formSupplierSkuCode.trim() || undefined,
        fabricComposition: formFabric.trim() || undefined,
        proposedUnitCostVnd: cost,
        moq: Math.max(1, formMoq),
        readyStockQty: Math.max(0, formReadyStock),
        leadTimeDays: Math.max(1, formLeadDays),
        colors: formColors.map((name) => {
          const preset = QUICK_COLOR_PRESETS.find((p) => p.name === name);
          return { name, hex: preset?.hex ?? '#18181B' };
        }),
        sizes: formSizes,
        priceTiers,
        primaryImageUrl: formImageUrl.trim() || undefined,
        supplierNote: formNote.trim() || undefined,
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(
        res.error?.message || 'Không thể lưu đề xuất mẫu mới cho xưởng.',
      );
      return;
    }

    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ GHI NHẬN MẪU MỚI',
      message: `Đã lưu đề xuất "${formProductName.trim()}" vào danh sách chờ duyệt.`,
    });
    setFormProductName('');
    setFormSupplierSkuCode('');
    setFormFabric('');
    setFormUnitCost('');
    setFormTier30Cost('');
    setFormTier100Cost('');
    setFormImageUrl('');
    setFormNote('');
    setStatusFilter('PENDING_REVIEW');
    setSubView('PROPOSALS');
    await loadInbox();
  };

  const handleDownloadCsvTemplate = () => {
    const csvText = buildAdminSupplierProposalCsvTemplate();
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    triggerBlobDownload(blob, 'mau-chao-hang-xuong-tryvibe.csv');
  };

  const handleCsvFileSelected = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const rawText = await file.text();
    const parsed = parseAdminSupplierProposalsCsv(rawText);
    setCsvDraftItems(parsed.items);
    setCsvErrors(parsed.errors);
  };

  const handleSubmitCsvBatch = async () => {
    if (!formSupplierId || csvDraftItems.length === 0) return;
    setBusyId('submit-csv-batch');
    setErrorMsg(null);
    const res = await adminFetch('/api/v1/admin/procurement/proposals', {
      method: 'POST',
      body: JSON.stringify({
        supplierId: formSupplierId,
        items: csvDraftItems,
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(
        res.error?.message || 'Không thể nhập danh sách mẫu từ tệp CSV.',
      );
      return;
    }
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ NHẬP BẢNG GIÁ MẪU CSV',
      message: `Đã ghi nhận ${csvDraftItems.length} mẫu chào hàng mới vào hộp thư chờ duyệt.`,
    });
    setCsvDraftItems([]);
    setCsvErrors([]);
    setStatusFilter('PENDING_REVIEW');
    setSubView('PROPOSALS');
    await loadInbox();
  };

  const toggleColor = (name: string) => {
    setFormColors((prev) =>
      prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name],
    );
  };

  const toggleSize = (sz: string) => {
    setFormSizes((prev) =>
      prev.includes(sz) ? prev.filter((s) => s !== sz) : [...prev, sz],
    );
  };

  return (
    <AdminModalShell
      open={open}
      darkMode={darkMode}
      layout="drawer"
      ariaLabel="Hộp thư Hàng mới Xưởng chào & Phiếu hỏi hàng"
      testId="supplier-proposals-inbox-drawer"
      maxWidthClassName="max-w-3xl"
      eyebrow=""
      title={`Hàng mới Xưởng chào (${pendingCount} chờ duyệt)`}
      error={errorMsg}
      onClose={onClose}
      headerActions={
        <button
          type="button"
          aria-label="Làm mới danh sách mẫu xưởng chào"
          disabled={loading}
          onClick={() => void loadInbox()}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:opacity-45"
        >
          <RefreshIcon size={13} />
          Làm mới
        </button>
      }
    >
      <div className="space-y-4 text-xs">
        {/* 3 Clean Sub-View Tabs */}
        <div
          role="tablist"
          aria-label="Chế độ hộp thư chào mẫu xưởng"
          className="flex flex-wrap gap-1.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1"
        >
          {(
            [
              ['PROPOSALS', `Đề xuất mẫu mới (${proposals.length})`],
              ['OPEN_RFQS', `Phiếu hỏi hàng đang mở (${openRfqs.length})`],
              ['CREATE_OR_CSV', '+ Ghi nhận mẫu mới / Nhập CSV'],
            ] as const
          ).map(([tabKey, label]) => (
            <button
              key={tabKey}
              type="button"
              role="tab"
              aria-selected={subView === tabKey}
              data-testid={`proposals-subtab-${tabKey.toLowerCase()}`}
              onClick={() => setSubView(tabKey)}
              className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                subView === tabKey
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* SUB-VIEW 1: ĐỀ XUẤT MẪU MỚI & DUYỆT 1 CHẠM */}
        {subView === 'PROPOSALS' ? (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ['PENDING_REVIEW', `Chờ duyệt (${pendingCount})`],
                    [
                      'APPROVED',
                      `Đã duyệt (${proposals.filter((p) => p.status === 'APPROVED').length})`,
                    ],
                    [
                      'REJECTED',
                      `Từ chối (${proposals.filter((p) => p.status === 'REJECTED').length})`,
                    ],
                    ['ALL', `Tất cả (${proposals.length})`],
                  ] as const
                ).map(([stKey, label]) => (
                  <button
                    key={stKey}
                    type="button"
                    data-testid={`proposal-filter-${stKey.toLowerCase()}`}
                    onClick={() => setStatusFilter(stKey)}
                    className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      statusFilter === stKey
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <select
                aria-label="Lọc đề xuất theo xưởng"
                value={supplierFilter}
                onChange={(e) => setSupplierFilter(e.target.value)}
                className="max-w-[220px] truncate rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-xs text-[var(--adm-text)]"
              >
                <option value="">Tất cả xưởng đối tác</option>
                {suppliers.map((sup) => (
                  <option key={sup.id} value={sup.id}>
                    {sup.name} ({sup.code})
                  </option>
                ))}
              </select>
            </div>

            {proposalsPag.paginatedItems.length === 0 ? (
              <div className="space-y-3 rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 text-center">
                <p className="text-sm font-semibold text-[var(--adm-text)]">
                  {loading
                    ? 'Đang tải hộp thư mẫu xưởng chào...'
                    : 'Hiện chưa có đề xuất mẫu mới nào trong mục này'}
                </p>
                <p className="mx-auto max-w-md text-xs text-[var(--adm-text-muted)]">
                  Bạn có thể sao chép liên kết chào mẫu bảo mật gửi qua Zalo cho
                  chủ xưởng tự điền ảnh &amp; báo giá, hoặc tự ghi nhận mẫu mới /
                  tải lên bảng CSV ngay tại đây.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  {onJumpToSupplierDirectory ? (
                    <button
                      type="button"
                      onClick={() => {
                        onJumpToSupplierDirectory();
                        onClose();
                      }}
                      className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                    >
                      Mở Danh bạ Xưởng để cấp link Zalo
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setSubView('CREATE_OR_CSV')}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                  >
                    <PlusIcon size={13} />
                    Ghi nhận mẫu mới / Nhập CSV
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {proposalsPag.paginatedItems.map((item) => {
                  const statusMeta = formatProposalStatusBadgeVi(item.status);
                  const thumbUrl = item.primaryImageUrl
                    ? normalizeAdminMediaUrl(item.primaryImageUrl)
                    : '';
                  const supObj = suppliers.find((s) => s.id === item.supplierId);
                  const supTitle =
                    item.supplierName || supObj?.name || 'Xưởng đối tác';
                  const supCode = item.supplierCode || supObj?.code || '';
                  const colors = item.colors ?? [];
                  const sizes = item.sizes ?? [];
                  const tiers = item.priceTiers ?? [];

                  return (
                    <article
                      key={item.id}
                      data-testid={`proposal-card-${item.id}`}
                      className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <div className="flex h-20 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={item.productName}
                                loading="lazy"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <span className="px-1 text-center text-[10px] text-[var(--adm-text-muted)]">
                                Chưa tải ảnh
                              </span>
                            )}
                          </div>

                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[11px] font-bold tabular-nums text-[var(--adm-text)]">
                                {item.proposalCode}
                              </span>
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${statusMeta.cls}`}
                              >
                                {statusMeta.label}
                              </span>
                              <span className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                                {formatDateTime(item.createdAt)}
                              </span>
                            </div>
                            <h4 className="mt-1 text-sm font-bold text-[var(--adm-text)]">
                              {item.productName}
                            </h4>
                            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                              Xưởng: <strong>{supTitle}</strong>
                              {supCode ? ` (${supCode})` : ''}
                              {item.supplierSkuCode
                                ? ` · Mã xưởng: ${item.supplierSkuCode}`
                                : ''}
                            </p>
                            {item.fabricComposition ? (
                              <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                                Chất liệu: {item.fabricComposition}
                              </p>
                            ) : null}
                          </div>
                        </div>

                        <button
                          type="button"
                          aria-label={`Xóa đề xuất ${item.proposalCode}`}
                          title="Xóa đề xuất này"
                          data-testid={`btn-delete-proposal-${item.id}`}
                          disabled={busyId === `delete-${item.id}`}
                          onClick={() => void handleDeleteProposal(item)}
                          className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-1.5 text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-45 dark:text-rose-300"
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>

                      {/* Colors, Sizes, MOQ & Wholesale Cost Strip */}
                      <div className="mt-3 grid gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-[10.5px] font-medium text-[var(--adm-text-muted)]">
                              Màu sắc:
                            </span>
                            {colors.map((c) => (
                              <span
                                key={c.name}
                                className="inline-flex items-center gap-1 rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2 py-0.5 text-[10.5px] font-medium"
                              >
                                {c.hex ? (
                                  <span
                                    aria-hidden="true"
                                    className="h-2 w-2 rounded-full border border-black/15"
                                    style={{ backgroundColor: c.hex }}
                                  />
                                ) : null}
                                {c.name}
                              </span>
                            ))}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-[10.5px] font-medium text-[var(--adm-text-muted)]">
                              Kích cỡ:
                            </span>
                            {sizes.map((sz) => (
                              <span
                                key={sz}
                                className="rounded-md border border-[var(--adm-border)] bg-[var(--adm-surface)] px-1.5 py-0 font-mono text-[10.5px] font-semibold"
                              >
                                {sz}
                              </span>
                            ))}
                          </div>
                        </div>

                        <div className="space-y-1 text-[11px] tabular-nums">
                          {showCostData &&
                          typeof item.proposedUnitCostVnd === 'number' ? (
                            <p>
                              Giá sỉ xưởng chào:{' '}
                              <strong className="font-mono text-emerald-700 dark:text-emerald-300">
                                {FORMAT_VND(item.proposedUnitCostVnd)}
                              </strong>
                            </p>
                          ) : null}
                          {showCostData && tiers.length > 0 ? (
                            <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                              Ưu đãi SL:{' '}
                              {tiers
                                .map(
                                  (t) =>
                                    `≥${t.minQty}c: ${FORMAT_VND(t.unitCostVnd)}`,
                                )
                                .join(' · ')}
                            </p>
                          ) : null}
                          <p className="text-[var(--adm-text-muted)]">
                            MOQ: <strong>{item.moq} chiếc</strong> · Tồn sẵn tại
                            xưởng: <strong>{item.readyStockQty} chiếc</strong> ·
                            Giao: <strong>~{item.leadTimeDays} ngày</strong>
                          </p>
                        </div>
                      </div>

                      {item.supplierNote ? (
                        <p className="mt-2 rounded-lg bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-[11px] text-[var(--adm-text-muted)]">
                          Ghi chú từ xưởng: {item.supplierNote}
                        </p>
                      ) : null}

                      {item.status === 'PENDING_REVIEW' ? (
                        <div className="mt-3 space-y-3 border-t border-[var(--adm-border)] pt-3">
                          <div className="grid gap-2.5 sm:grid-cols-3">
                            <label className="block">
                              <span className="block font-semibold text-[var(--adm-text)]">
                                Giá bán lẻ dự kiến (VND) *
                              </span>
                              <input
                                type="number"
                                min={1000}
                                step={1000}
                                data-testid={`proposal-retail-price-${item.id}`}
                                value={getSuggestedRetailPrice(item)}
                                onChange={(e) =>
                                  setRetailPriceById((prev) => ({
                                    ...prev,
                                    [item.id]: e.target.value,
                                  }))
                                }
                                placeholder="VD: 597000"
                                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                              />
                            </label>

                            <label className="block">
                              <span className="block font-semibold text-[var(--adm-text)]">
                                Nhóm danh mục sản phẩm
                              </span>
                              <select
                                value={
                                  categoryOverrideById[item.id] ??
                                  item.categorySlug
                                }
                                onChange={(e) =>
                                  setCategoryOverrideById((prev) => ({
                                    ...prev,
                                    [item.id]: e.target.value,
                                  }))
                                }
                                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-xs"
                              >
                                <option value={item.categorySlug}>
                                  {categories.find(
                                    (c) => c.slug === item.categorySlug,
                                  )?.name || item.categorySlug}
                                </option>
                                {categories
                                  .filter((c) => c.slug !== item.categorySlug)
                                  .map((c) => (
                                    <option key={c.id} value={c.slug}>
                                      {c.name}
                                    </option>
                                  ))}
                              </select>
                            </label>

                            <label className="block">
                              <span className="block font-semibold text-[var(--adm-text)]">
                                Ghi chú phản hồi xưởng
                              </span>
                              <input
                                type="text"
                                value={reviewNoteById[item.id] ?? ''}
                                onChange={(e) =>
                                  setReviewNoteById((prev) => ({
                                    ...prev,
                                    [item.id]: e.target.value,
                                  }))
                                }
                                placeholder="VD: Duyệt mẫu đợt 1, lên đơn thử 30 chiếc"
                                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs"
                              />
                            </label>
                          </div>

                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              data-testid={`btn-reject-proposal-${item.id}`}
                              disabled={busyId !== null}
                              onClick={() => void handleRejectProposal(item)}
                              className="rounded-full border border-rose-500/35 bg-rose-500/10 px-3.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-45 dark:text-rose-300"
                            >
                              Từ chối
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-approve-draft-proposal-${item.id}`}
                              disabled={busyId !== null}
                              onClick={() =>
                                void handleApproveProposal(item, false)
                              }
                              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface)] disabled:opacity-45"
                            >
                              {busyId === `approve-${item.id}`
                                ? 'Đang tạo mẫu...'
                                : 'Duyệt lưu bản nháp'}
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-approve-order-now-proposal-${item.id}`}
                              disabled={busyId !== null}
                              onClick={() =>
                                void handleApproveProposal(item, true)
                              }
                              className="inline-flex items-center gap-1.5 rounded-full bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-45"
                            >
                              <CheckCircleIcon size={13} />
                              Duyệt mẫu &amp; Mở đặt nhập ngay
                            </button>
                          </div>
                        </div>
                      ) : item.reviewNote ? (
                        <p className="mt-2 text-[11px] text-[var(--adm-text-muted)]">
                          Phản hồi thu mua: {item.reviewNote}
                        </p>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}

            <PaginationBar
              compact
              page={proposalsPag.page}
              pageSize={proposalsPag.pageSize}
              totalItems={proposalsPag.totalItems}
              onPageChange={proposalsPag.setPage}
              onPageSizeChange={proposalsPag.setPageSize}
              pageSizeOptions={proposalsPag.pageSizeOptions}
              itemLabel="đề xuất mẫu"
            />
          </div>
        ) : null}

        {/* SUB-VIEW 2: PHIẾU HỎI HÀNG ĐANG MỞ (REAL SQL RFQ_REQUESTS) */}
        {subView === 'OPEN_RFQS' ? (
          <div className="space-y-3">
            {rfqPag.paginatedItems.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 text-center text-xs text-[var(--adm-text-muted)]">
                Hiện không có phiếu hỏi hàng nào đang mở.
              </div>
            ) : (
              rfqPag.paginatedItems.map((rfq) => (
                <article
                  key={rfq.id}
                  data-testid={`open-rfq-card-${rfq.rfqNumber}`}
                  className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs font-bold text-[var(--adm-text)]">
                      {rfq.rfqNumber}
                    </span>
                    <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                      Đang mở nhận chào mẫu
                    </span>
                  </div>
                  <h4 className="mt-1 text-sm font-bold text-[var(--adm-text)]">
                    {rfq.title}
                  </h4>
                  {rfq.dueDate ? (
                    <p className="mt-0.5 font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                      Hạn nhận báo giá: {formatDateTime(rfq.dueDate)}
                    </p>
                  ) : null}
                  {rfq.notes ? (
                    <p className="mt-1.5 text-xs text-[var(--adm-text-muted)]">
                      {rfq.notes}
                    </p>
                  ) : null}
                </article>
              ))
            )}
            <PaginationBar
              compact
              page={rfqPag.page}
              pageSize={rfqPag.pageSize}
              totalItems={rfqPag.totalItems}
              onPageChange={rfqPag.setPage}
              onPageSizeChange={rfqPag.setPageSize}
              pageSizeOptions={rfqPag.pageSizeOptions}
              itemLabel="phiếu hỏi hàng"
            />
          </div>
        ) : null}

        {/* SUB-VIEW 3: GHI NHẬN MẪU MỚI / NHẬP TỆP CSV */}
        {subView === 'CREATE_OR_CSV' ? (
          <div className="space-y-4">
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-[var(--adm-text)]">
                    Nhập hàng loạt bảng giá mẫu mới từ tệp CSV
                  </p>
                  <p className="text-[11px] text-[var(--adm-text-muted)]">
                    Tải tệp CSV mẫu tiếng Việt, điền danh sách mẫu xưởng gửi qua
                    Zalo và tải lên để duyệt một lượt.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadCsvTemplate}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)]"
                  >
                    <DownloadIcon size={13} />
                    Tải tệp CSV mẫu
                  </button>
                  <label className="cursor-pointer rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]">
                    Chọn tệp CSV tải lên
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      data-testid="admin-proposals-csv-input"
                      onChange={(e) => void handleCsvFileSelected(e)}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              {csvErrors.length > 0 ? (
                <div className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/12 p-3 text-[11px] text-rose-700 dark:text-rose-300">
                  {csvErrors.map((err, i) => (
                    <p key={i}>• {err}</p>
                  ))}
                </div>
              ) : null}

              {csvDraftItems.length > 0 ? (
                <div className="mt-3 space-y-2.5">
                  <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase text-[var(--adm-text-muted)]">
                        <tr>
                          <th className="px-3 py-2">Tên mẫu</th>
                          <th className="whitespace-nowrap px-3 py-2">
                            Màu / Cỡ
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            Giá sỉ
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            MOQ
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--adm-border)]">
                        {csvPag.paginatedItems.map((row, i) => (
                          <tr key={`${row.productName}-${i}`}>
                            <td className="max-w-[220px] truncate px-3 py-2 font-medium">
                              {row.productName}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-[11px]">
                              {row.colors.map((c) => c.name).join(', ')} ·{' '}
                              {row.sizes.join('/')}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                              {FORMAT_VND(row.proposedUnitCostVnd)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                              {row.moq}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <PaginationBar
                    compact
                    page={csvPag.page}
                    pageSize={csvPag.pageSize}
                    totalItems={csvPag.totalItems}
                    onPageChange={csvPag.setPage}
                    onPageSizeChange={csvPag.setPageSize}
                    pageSizeOptions={csvPag.pageSizeOptions}
                    itemLabel="dòng CSV"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busyId === 'submit-csv-batch'}
                      onClick={() => void handleSubmitCsvBatch()}
                      className="rounded-full bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-45"
                    >
                      {busyId === 'submit-csv-batch'
                        ? 'Đang nhập CSV...'
                        : `Lưu ${csvDraftItems.length} mẫu từ CSV vào hộp thư`}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <form
              onSubmit={(e) => void handleSubmitManualProposal(e)}
              data-testid="admin-manual-proposal-form"
              className="space-y-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
            >
              <p className="font-semibold text-[var(--adm-text)]">
                Hoặc ghi nhận lẻ 1 mẫu mới xưởng gửi qua Zalo
              </p>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="block font-semibold">Xưởng cung cấp *</span>
                  <select
                    value={formSupplierId}
                    onChange={(e) => setFormSupplierId(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                  >
                    {suppliers.map((sup) => (
                      <option key={sup.id} value={sup.id}>
                        {sup.name} ({sup.code})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="block font-semibold">Nhóm danh mục *</span>
                  <select
                    value={formCategorySlug}
                    onChange={(e) => setFormCategorySlug(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                  >
                    {categories.length > 0 ? (
                      categories.map((c) => (
                        <option key={c.id} value={c.slug}>
                          {c.name}
                        </option>
                      ))
                    ) : (
                      <option value="ao-thun">Áo Thun &amp; Trang Phục</option>
                    )}
                  </select>
                </label>

                <label className="block sm:col-span-2">
                  <span className="block font-semibold">
                    Tên mẫu sản phẩm *
                  </span>
                  <input
                    type="text"
                    required
                    value={formProductName}
                    onChange={(e) => setFormProductName(e.target.value)}
                    placeholder="VD: Áo Sơ Mi Linen Cổ Tàu Dài Tay"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="block font-semibold">
                    Mã mẫu tại xưởng (tùy chọn)
                  </span>
                  <input
                    type="text"
                    value={formSupplierSkuCode}
                    onChange={(e) => setFormSupplierSkuCode(e.target.value)}
                    placeholder="VD: XM-LN-204"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="block font-semibold">
                    Thành phần chất liệu vải
                  </span>
                  <input
                    type="text"
                    value={formFabric}
                    onChange={(e) => setFormFabric(e.target.value)}
                    placeholder="VD: 100% Linen tự nhiên 185gsm"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                  />
                </label>
              </div>

              <div>
                <span className="block font-semibold">
                  Bảng màu xưởng nhận sản xuất *
                </span>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {QUICK_COLOR_PRESETS.map((c) => {
                    const active = formColors.includes(c.name);
                    return (
                      <button
                        key={c.name}
                        type="button"
                        onClick={() => toggleColor(c.name)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                          active
                            ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                            : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 rounded-full border border-black/20"
                          style={{ backgroundColor: c.hex }}
                        />
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <span className="block font-semibold">
                  Dải kích cỡ cung cấp *
                </span>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {QUICK_SIZE_PRESETS.map((sz) => {
                    const active = formSizes.includes(sz);
                    return (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => toggleSize(sz)}
                        className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                          active
                            ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                            : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                        }`}
                      >
                        {sz}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block">
                  <span className="block font-semibold">
                    Đơn giá sỉ cơ bản (VND) *
                  </span>
                  <input
                    type="number"
                    min={1000}
                    step={1000}
                    required
                    value={formUnitCost}
                    onChange={(e) => setFormUnitCost(e.target.value)}
                    placeholder="VD: 285000"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
                <label className="block">
                  <span className="block font-semibold">
                    Giá ưu đãi ≥ 30 chiếc (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    value={formTier30Cost}
                    onChange={(e) => setFormTier30Cost(e.target.value)}
                    placeholder="Tùy chọn"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
                <label className="block">
                  <span className="block font-semibold">
                    Giá ưu đãi ≥ 100 chiếc (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    value={formTier100Cost}
                    onChange={(e) => setFormTier100Cost(e.target.value)}
                    placeholder="Tùy chọn"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block">
                  <span className="block font-semibold">
                    Đặt tối thiểu MOQ (chiếc) *
                  </span>
                  <input
                    type="number"
                    min={1}
                    value={formMoq}
                    onChange={(e) =>
                      setFormMoq(Math.max(1, Number(e.target.value) || 1))
                    }
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
                <label className="block">
                  <span className="block font-semibold">
                    Tồn sẵn tại xưởng (chiếc)
                  </span>
                  <input
                    type="number"
                    min={0}
                    value={formReadyStock}
                    onChange={(e) =>
                      setFormReadyStock(
                        Math.max(0, Number(e.target.value) || 0),
                      )
                    }
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
                <label className="block">
                  <span className="block font-semibold">
                    Thời gian giao (ngày) *
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={180}
                    value={formLeadDays}
                    onChange={(e) =>
                      setFormLeadDays(Math.max(1, Number(e.target.value) || 1))
                    }
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3">
                <span className="font-medium text-[var(--adm-text)]">
                  Ảnh chụp mẫu thực tế từ xưởng
                </span>
                <div className="flex items-center gap-2">
                  <label className="cursor-pointer rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)]">
                    {uploadingPhoto
                      ? 'Đang tải ảnh...'
                      : formImageUrl
                        ? 'Đổi ảnh mẫu khác'
                        : 'Tải ảnh mẫu thực tế'}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      disabled={uploadingPhoto}
                      onChange={(e) => void handlePhotoUpload(e)}
                      className="hidden"
                    />
                  </label>
                  {formImageUrl ? (
                    <button
                      type="button"
                      onClick={() => setFormImageUrl('')}
                      className="text-xs font-semibold text-rose-600"
                    >
                      Xóa ảnh
                    </button>
                  ) : null}
                </div>
              </div>

              <label className="block">
                <span className="block font-semibold">
                  Ghi chú thêm từ xưởng
                </span>
                <input
                  type="text"
                  value={formNote}
                  onChange={(e) => setFormNote(e.target.value)}
                  placeholder="VD: Nhận thêu logo nhãn cổ từ 50 chiếc..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                />
              </label>

              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  disabled={busyId === 'create-manual-proposal'}
                  className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-45"
                >
                  {busyId === 'create-manual-proposal'
                    ? 'Đang lưu...'
                    : 'Lưu đề xuất mẫu mới'}
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </div>
    </AdminModalShell>
  );
}
