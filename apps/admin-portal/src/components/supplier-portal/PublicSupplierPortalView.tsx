'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { PaginationBar } from '@/components/PaginationBar';
import {
  AlertTriangleIcon,
  BoxIcon,
  CheckCircleIcon,
  DownloadIcon,
  MoonIcon,
  PlusIcon,
  RefreshIcon,
  ShieldLockIcon,
  SunIcon,
  TrashIcon,
} from '@/components/AdminIcons';
import { usePagination } from '@/hooks/usePagination';
import {
  asFiniteNumber,
  asNullableStr,
  asRecord,
  formatDateTimeVi,
  formatVnd,
} from '@/lib/admin-format';
import { normalizeAdminMediaUrl } from '@/lib/api-client';
import {
  buildSupplierProposalPriceTiers,
  downloadSupplierProposalsCsvTemplate,
  parseSupplierProposalsCsv,
  resolveVietnameseColorHex,
  type ParsedSupplierCsvRowError,
  type SupplierCategoryOption,
  type SupplierProposalColorInput,
  type SupplierProposalPriceTierInput,
  type SupplierProposalSubmitItem,
} from './supplier-csv-utils';

export interface PublicSupplierPortalViewProps {
  token: string;
}

interface PublicSupplierProfile {
  id: string;
  code: string;
  name: string;
  legalName: string | null;
  contactName: string | null;
  leadTimeDays: number;
  paymentTermCode: string | null;
}

interface PublicOpenRfq {
  id: string;
  rfqNumber: string;
  title: string;
  dueDate: string | null;
  notes: string | null;
  createdAt: string | null;
}

interface PublicSubmittedProposal {
  id: string;
  proposalCode: string;
  productName: string;
  categorySlug: string;
  fabricComposition: string | null;
  supplierSkuCode: string | null;
  proposedUnitCostVnd: number;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  priceTiers: SupplierProposalPriceTierInput[];
  colors: SupplierProposalColorInput[];
  sizes: string[];
  primaryImageUrl: string | null;
  supplierNote: string | null;
  status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string | null;
}

type PortalSubmissionMode = 'single' | 'csv';
type PortalLoadState = 'loading' | 'ready' | 'invalid_token' | 'network_error';

const TOKEN_FORMAT_RE = /^[a-f0-9]{32,128}$/i;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const QUICK_COLOR_PRESETS: readonly SupplierProposalColorInput[] = [
  { name: 'Đen', hex: '#1C1C1E' },
  { name: 'Trắng Kem', hex: '#F6F3EC' },
  { name: 'Xanh Navy', hex: '#1E293B' },
  { name: 'Be Cát', hex: '#D6C5A9' },
  { name: 'Xám Đậm', hex: '#4B5563' },
  { name: 'Nâu Đất', hex: '#6D4C3D' },
];

const QUICK_SIZE_PRESETS: readonly string[] = [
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
];

function toNum(raw: unknown, fallback = 0): number {
  return asFiniteNumber(raw) ?? fallback;
}

function unwrapPublicApiEnvelope(json: unknown): Record<string, unknown> | null {
  const root = asRecord(json);
  if (!root) return null;
  const inner = asRecord(root.data);
  return inner ?? root;
}

function extractPublicErrorMessage(json: unknown, fallback: string): string {
  const root = asRecord(json);
  const errObj = asRecord(root?.error);
  const msg =
    asNullableStr(errObj?.message) ||
    asNullableStr(root?.message) ||
    fallback;
  return msg;
}

export function normalizePaymentTermVi(code: string | null): string {
  if (!code) return 'Theo thỏa thuận hợp đồng';
  const upper = code.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!upper) return 'Theo thỏa thuận hợp đồng';
  if (upper === 'COD' || upper === 'IMMEDIATE' || upper === 'CASH') {
    return 'Thanh toán ngay khi nhận hàng';
  }
  if (upper === 'PREPAID' || upper === '100_0' || upper === 'ADVANCE_100') {
    return 'Thanh toán trước 100%';
  }
  const depositMatch = /^(?:DEPOSIT_)?(\d{1,2})_(\d{1,2})$/.exec(upper);
  if (depositMatch) {
    return `Cọc ${depositMatch[1]}% · Tất toán ${depositMatch[2]}% khi nhận`;
  }
  const netMatch = /^NET_?(\d{1,3})$/.exec(upper);
  if (netMatch) {
    return `Công nợ ${netMatch[1]} ngày`;
  }
  return 'Theo thỏa thuận hợp đồng';
}

function normalizeProposalRow(raw: unknown): PublicSubmittedProposal | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = asNullableStr(rec.id) || '';
  const proposalCode =
    asNullableStr(rec.proposalCode) ||
    asNullableStr(rec.proposal_code) ||
    '';
  const productName =
    asNullableStr(rec.productName) ||
    asNullableStr(rec.product_name) ||
    '';
  if (!id && !proposalCode && !productName) return null;

  const rawColors = Array.isArray(rec.colors)
    ? rec.colors
    : Array.isArray(rec.colorsJsonb)
      ? rec.colorsJsonb
      : Array.isArray(rec.colors_jsonb)
        ? rec.colors_jsonb
        : [];
  const colors: SupplierProposalColorInput[] = [];
  for (const item of rawColors) {
    if (typeof item === 'string' && item.trim()) {
      colors.push({
        name: item.trim(),
        hex: resolveVietnameseColorHex(item.trim()),
      });
    } else {
      const c = asRecord(item);
      const name = asNullableStr(c?.name);
      if (name) {
        colors.push({
          name,
          hex: asNullableStr(c?.hex) || resolveVietnameseColorHex(name),
        });
      }
    }
  }

  const rawSizes = Array.isArray(rec.sizes)
    ? rec.sizes
    : Array.isArray(rec.sizesJsonb)
      ? rec.sizesJsonb
      : Array.isArray(rec.sizes_jsonb)
        ? rec.sizes_jsonb
        : [];
  const sizes = rawSizes
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean);

  const rawTiers = Array.isArray(rec.priceTiers)
    ? rec.priceTiers
    : Array.isArray(rec.priceTiersJsonb)
      ? rec.priceTiersJsonb
      : Array.isArray(rec.price_tiers_jsonb)
        ? rec.price_tiers_jsonb
        : [];
  const priceTiers: SupplierProposalPriceTierInput[] = [];
  for (const t of rawTiers) {
    const tr = asRecord(t);
    const minQty = toNum(tr?.minQty ?? tr?.min_qty, 0);
    const unitCostVnd = toNum(tr?.unitCostVnd ?? tr?.unit_cost_vnd, 0);
    if (minQty > 0 && unitCostVnd > 0) {
      const maxRaw = tr?.maxQty ?? tr?.max_qty;
      priceTiers.push({
        minQty,
        maxQty: typeof maxRaw === 'number' && Number.isFinite(maxRaw) ? maxRaw : null,
        unitCostVnd,
      });
    }
  }

  const rawStatus = (asNullableStr(rec.status) || 'PENDING_REVIEW').toUpperCase();
  const status: PublicSubmittedProposal['status'] =
    rawStatus === 'APPROVED'
      ? 'APPROVED'
      : rawStatus === 'REJECTED'
        ? 'REJECTED'
        : 'PENDING_REVIEW';

  return {
    id: id || proposalCode,
    proposalCode: proposalCode || 'Đang cấp mã',
    productName,
    categorySlug:
      asNullableStr(rec.categorySlug) ||
      asNullableStr(rec.category_slug) ||
      'thoi-trang',
    fabricComposition:
      asNullableStr(rec.fabricComposition) ??
      asNullableStr(rec.fabric_composition),
    supplierSkuCode:
      asNullableStr(rec.supplierSkuCode) ??
      asNullableStr(rec.supplier_sku_code),
    proposedUnitCostVnd: toNum(
      rec.proposedUnitCostVnd ?? rec.proposed_unit_cost_vnd,
      0,
    ),
    moq: Math.max(1, toNum(rec.moq, 10)),
    readyStockQty: Math.max(
      0,
      toNum(rec.readyStockQty ?? rec.ready_stock_qty, 0),
    ),
    leadTimeDays: Math.max(
      1,
      toNum(rec.leadTimeDays ?? rec.lead_time_days, 7),
    ),
    priceTiers,
    colors,
    sizes,
    primaryImageUrl:
      asNullableStr(rec.primaryImageUrl) ??
      asNullableStr(rec.primary_image_url),
    supplierNote:
      asNullableStr(rec.supplierNote) ?? asNullableStr(rec.supplier_note),
    status,
    reviewNote:
      asNullableStr(rec.reviewNote) ?? asNullableStr(rec.review_note),
    reviewedAt:
      asNullableStr(rec.reviewedAt) ?? asNullableStr(rec.reviewed_at),
    createdAt:
      asNullableStr(rec.createdAt) ?? asNullableStr(rec.created_at),
  };
}

function readFileAsBase64Payload(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => {
      reject(new Error('Không thể đọc tệp ảnh từ thiết bị.'));
    };
    reader.readAsDataURL(file);
  });
}

function matchCategorySlugFromRfqTitle(
  title: string,
  categories: readonly SupplierCategoryOption[],
): string {
  const lower = title.toLowerCase();
  for (const cat of categories) {
    if (
      lower.includes(cat.name.toLowerCase()) ||
      lower.includes(cat.slug.replace(/-/g, ' ').toLowerCase())
    ) {
      return cat.slug;
    }
  }
  return categories[0]?.slug || '';
}

export function PublicSupplierPortalView({
  token,
}: PublicSupplierPortalViewProps) {
  const cleanToken = token.trim();
  const [darkMode, setDarkMode] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const body = document.body;
    html.classList.toggle('atelier-admin-dark', darkMode);
    body.classList.toggle('atelier-admin-dark', darkMode);
    const scheme = darkMode ? 'dark' : 'light';
    html.style.colorScheme = scheme;
    body.style.colorScheme = scheme;
    return () => {
      html.classList.remove('atelier-admin-dark');
      body.classList.remove('atelier-admin-dark');
      html.style.colorScheme = '';
      body.style.colorScheme = '';
    };
  }, [darkMode]);
  const [loadState, setLoadState] = useState<PortalLoadState>('loading');
  const [loadErrorMessage, setLoadErrorMessage] = useState<string>('');

  const [supplier, setSupplier] = useState<PublicSupplierProfile | null>(null);
  const [openRfqs, setOpenRfqs] = useState<PublicOpenRfq[]>([]);
  const [proposals, setProposals] = useState<PublicSubmittedProposal[]>([]);
  const [categories, setCategories] = useState<SupplierCategoryOption[]>([]);

  const [mode, setMode] = useState<PortalSubmissionMode>('single');
  const [feedbackBanner, setFeedbackBanner] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Mode 1 — Single Sample Form (100% empty/honest defaults, 0 fake pre-filled sample data)
  const [productName, setProductName] = useState('');
  const [categorySlug, setCategorySlug] = useState('');
  const [supplierSkuCode, setSupplierSkuCode] = useState('');
  const [fabricComposition, setFabricComposition] = useState('');
  const [primaryImageUrl, setPrimaryImageUrl] = useState('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [imageUploadError, setImageUploadError] = useState('');
  const [selectedColors, setSelectedColors] = useState<
    SupplierProposalColorInput[]
  >([]);
  const [customColorName, setCustomColorName] = useState('');
  const [customColorHex, setCustomColorHex] = useState('#1C1C1E');
  const [selectedSizes, setSelectedSizes] = useState<string[]>([]);
  const [proposedUnitCostInput, setProposedUnitCostInput] = useState('');
  const [tier30CostInput, setTier30CostInput] = useState('');
  const [tier100CostInput, setTier100CostInput] = useState('');
  const [moqInput, setMoqInput] = useState('10');
  const [readyStockInput, setReadyStockInput] = useState('0');
  const [leadTimeInput, setLeadTimeInput] = useState('7');
  const [supplierNote, setSupplierNote] = useState('');
  const [submittingSingle, setSubmittingSingle] = useState(false);

  // Mode 2 — CSV Batch Import
  const [csvFileName, setCsvFileName] = useState('');
  const [csvItems, setCsvItems] = useState<SupplierProposalSubmitItem[]>([]);
  const [csvErrors, setCsvErrors] = useState<ParsedSupplierCsvRowError[]>([]);
  const [submittingCsv, setSubmittingCsv] = useState(false);

  const formSectionRef = useRef<HTMLElement | null>(null);

  const loadPortalData = useCallback(async () => {
    if (!TOKEN_FORMAT_RE.test(cleanToken)) {
      setLoadState('invalid_token');
      setLoadErrorMessage(
        'Liên kết chào mẫu không đúng định dạng hoặc đã hết hiệu lực.',
      );
      return;
    }

    setLoadState('loading');
    setLoadErrorMessage('');

    try {
      const response = await fetch(
        `/api/v1/public/supplier-portal/${encodeURIComponent(cleanToken)}`,
        {
          method: 'GET',
          cache: 'no-store',
          credentials: 'omit',
          headers: {
            Accept: 'application/json',
          },
        },
      );

      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if ([400, 401, 403, 404, 410].includes(response.status)) {
          setLoadState('invalid_token');
          setLoadErrorMessage(
            extractPublicErrorMessage(
              json,
              'Liên kết chào mẫu không hợp lệ hoặc đã được thu hồi.',
            ),
          );
          return;
        }
        setLoadState('network_error');
        setLoadErrorMessage(
          extractPublicErrorMessage(
            json,
            `Hệ thống đang bận tạm thời (mã ${response.status}). Vui lòng thử lại sau ít phút.`,
          ),
        );
        return;
      }

      const payload = unwrapPublicApiEnvelope(json);
      const supRec = asRecord(payload?.supplier);
      if (!supRec) {
        setLoadState('invalid_token');
        setLoadErrorMessage(
          'Liên kết chào mẫu không hợp lệ hoặc đã được thu hồi.',
        );
        return;
      }

      const supLeadTime = Math.max(
        1,
        toNum(supRec.leadTimeDays ?? supRec.lead_time_days, 7),
      );
      setSupplier({
        id: asNullableStr(supRec.id) || '',
        code: asNullableStr(supRec.code) || 'NCC',
        name: asNullableStr(supRec.name) || 'Đối tác cung ứng TryVibe',
        legalName:
          asNullableStr(supRec.legalName) ?? asNullableStr(supRec.legal_name),
        contactName:
          asNullableStr(supRec.contactName) ??
          asNullableStr(supRec.contact_name),
        leadTimeDays: supLeadTime,
        paymentTermCode:
          asNullableStr(supRec.paymentTermCode) ??
          asNullableStr(supRec.payment_term_code),
      });
      setLeadTimeInput((prev) => (prev === '7' ? String(supLeadTime) : prev));

      const rawCategories = Array.isArray(payload?.categories)
        ? payload.categories
        : [];
      const parsedCategories: SupplierCategoryOption[] = rawCategories
        .map((c): SupplierCategoryOption | null => {
          const cr = asRecord(c);
          const slug = asNullableStr(cr?.slug);
          const name = asNullableStr(cr?.name);
          if (!slug || !name) return null;
          const id = asNullableStr(cr?.id);
          return {
            ...(id ? { id } : {}),
            name,
            slug,
          };
        })
        .filter((item): item is SupplierCategoryOption => item !== null);
      setCategories(parsedCategories);

      const rawRfqs = Array.isArray(payload?.openRfqs) ? payload.openRfqs : [];
      const parsedRfqs: PublicOpenRfq[] = rawRfqs
        .map((r) => {
          const rr = asRecord(r);
          if (!rr) return null;
          const rfqNumber =
            asNullableStr(rr.rfqNumber) ||
            asNullableStr(rr.rfq_number) ||
            '';
          const title = asNullableStr(rr.title) || '';
          if (!rfqNumber && !title) return null;
          return {
            id: asNullableStr(rr.id) || rfqNumber,
            rfqNumber: rfqNumber || 'Yêu cầu báo giá',
            title,
            dueDate:
              asNullableStr(rr.dueDate) ?? asNullableStr(rr.due_date),
            notes: asNullableStr(rr.notes),
            createdAt:
              asNullableStr(rr.createdAt) ?? asNullableStr(rr.created_at),
          };
        })
        .filter((item): item is PublicOpenRfq => item !== null);
      setOpenRfqs(parsedRfqs);

      const rawProposals = Array.isArray(payload?.proposals)
        ? payload.proposals
        : [];
      const parsedProposals = rawProposals
        .map((p) => normalizeProposalRow(p))
        .filter((item): item is PublicSubmittedProposal => item !== null);
      setProposals(parsedProposals);

      setLoadState('ready');
    } catch {
      setLoadState('network_error');
      setLoadErrorMessage(
        'Không thể kết nối tới cổng đối tác TryVibe. Vui lòng kiểm tra mạng Internet và bấm Tải lại.',
      );
    }
  }, [cleanToken]);

  useEffect(() => {
    void loadPortalData();
  }, [loadPortalData]);

  const categoryNameBySlug = useMemo(() => {
    const map = new Map<string, SupplierCategoryOption>();
    for (const cat of categories) {
      map.set(cat.slug, cat);
    }
    return map;
  }, [categories]);

  const csvPreviewPagination = usePagination(csvItems, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
    resetDeps: [csvFileName, csvItems.length],
  });

  const historyPagination = usePagination(proposals, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
    resetDeps: [cleanToken],
  });

  const handleToggleColor = (preset: SupplierProposalColorInput) => {
    setSelectedColors((prev) => {
      const exists = prev.some(
        (c) => c.name.toLowerCase() === preset.name.toLowerCase(),
      );
      if (exists) {
        return prev.filter(
          (c) => c.name.toLowerCase() !== preset.name.toLowerCase(),
        );
      }
      if (prev.length >= 12) return prev;
      return [...prev, preset];
    });
  };

  const handleAddCustomColor = () => {
    const trimmed = customColorName.trim();
    if (!trimmed) return;
    setSelectedColors((prev) => {
      if (
        prev.length >= 12 ||
        prev.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())
      ) {
        return prev;
      }
      return [
        ...prev,
        {
          name: trimmed,
          hex: /^#[0-9a-f]{6}$/i.test(customColorHex)
            ? customColorHex
            : resolveVietnameseColorHex(trimmed),
        },
      ];
    });
    setCustomColorName('');
  };

  const handleToggleSize = (sizeCode: string) => {
    setSelectedSizes((prev) => {
      if (prev.includes(sizeCode)) {
        return prev.filter((s) => s !== sizeCode);
      }
      if (prev.length >= 16) return prev;
      return [...prev, sizeCode];
    });
  };

  const handlePrefillFromRfq = (rfq: PublicOpenRfq) => {
    setMode('single');
    const matchedSlug = matchCategorySlugFromRfqTitle(rfq.title, categories);
    if (matchedSlug) {
      setCategorySlug(matchedSlug);
    }
    const noteLine = `Chào mẫu phản hồi yêu cầu ${rfq.rfqNumber}: ${rfq.title}`;
    setSupplierNote((prev) =>
      prev.trim() ? `${noteLine}\n${prev.trim()}` : noteLine,
    );
    formSectionRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  };

  const handleImageFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setImageUploadError('');
    if (!ALLOWED_IMAGE_MIMES.has(file.type)) {
      setImageUploadError(
        'Chỉ chấp nhận ảnh chụp thực tế định dạng JPG, PNG hoặc WEBP.',
      );
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setImageUploadError(
        'Dung lượng ảnh vượt quá 5MB. Vui lòng chọn ảnh nhẹ hơn.',
      );
      return;
    }

    setUploadingImage(true);
    try {
      const dataBase64 = await readFileAsBase64Payload(file);
      const response = await fetch(
        `/api/v1/public/supplier-portal/${encodeURIComponent(cleanToken)}/upload-image`,
        {
          method: 'POST',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            fileName: file.name,
            mimeType: file.type,
            dataBase64,
          }),
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setImageUploadError(
          extractPublicErrorMessage(
            json,
            'Không thể tải ảnh mẫu lên hệ thống. Vui lòng thử lại.',
          ),
        );
        return;
      }
      const payload = unwrapPublicApiEnvelope(json);
      const uploadedUrl =
        asNullableStr(payload?.mediaUrl) || asNullableStr(payload?.url) || '';
      if (!uploadedUrl) {
        setImageUploadError('Hệ thống chưa trả về đường dẫn ảnh hợp lệ.');
        return;
      }
      setPrimaryImageUrl(uploadedUrl);
    } catch {
      setImageUploadError(
        'Lỗi kết nối khi tải ảnh mẫu lên. Vui lòng kiểm tra mạng và thử lại.',
      );
    } finally {
      setUploadingImage(false);
    }
  };

  const resetSingleForm = () => {
    setProductName('');
    setSupplierSkuCode('');
    setFabricComposition('');
    setPrimaryImageUrl('');
    setImageUploadError('');
    setSelectedColors([]);
    setCustomColorName('');
    setSelectedSizes([]);
    setProposedUnitCostInput('');
    setTier30CostInput('');
    setTier100CostInput('');
    setMoqInput('10');
    setReadyStockInput('0');
    setLeadTimeInput(String(supplier?.leadTimeDays ?? 7));
    setSupplierNote('');
  };

  const handleSubmitSingle = async (e: FormEvent) => {
    e.preventDefault();
    setFeedbackBanner(null);

    const trimmedName = productName.trim();
    if (trimmedName.length < 2) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Vui lòng nhập tên mẫu sản phẩm (tối thiểu 2 ký tự).',
      });
      return;
    }

    const effectiveSlug = categorySlug || categories[0]?.slug || '';
    if (!effectiveSlug) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Vui lòng chọn nhóm danh mục sản phẩm.',
      });
      return;
    }

    if (selectedColors.length === 0) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 màu trong bảng màu xưởng nhận sản xuất.',
      });
      return;
    }

    if (selectedSizes.length === 0) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 kích cỡ trong dải kích cỡ cung cấp.',
      });
      return;
    }

    const baseCost = Math.round(
      Number(proposedUnitCostInput.replace(/[.,\s]/g, '')),
    );
    if (!Number.isFinite(baseCost) || baseCost <= 0) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Vui lòng nhập đơn giá sỉ đề xuất hợp lệ (lớn hơn 0 VND).',
      });
      return;
    }

    const tier30Raw = tier30CostInput.trim()
      ? Math.round(Number(tier30CostInput.replace(/[.,\s]/g, '')))
      : null;
    if (tier30Raw !== null && (!Number.isFinite(tier30Raw) || tier30Raw <= 0)) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Giá sỉ ưu đãi từ 30 chiếc phải là số nguyên dương.',
      });
      return;
    }

    const tier100Raw = tier100CostInput.trim()
      ? Math.round(Number(tier100CostInput.replace(/[.,\s]/g, '')))
      : null;
    if (
      tier100Raw !== null &&
      (!Number.isFinite(tier100Raw) || tier100Raw <= 0)
    ) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Giá sỉ ưu đãi từ 100 chiếc phải là số nguyên dương.',
      });
      return;
    }

    const moq = Math.round(Number(moqInput));
    if (!Number.isFinite(moq) || moq < 1) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Số lượng đặt tối thiểu (MOQ) phải từ 1 chiếc trở lên.',
      });
      return;
    }

    const readyStockQty = Math.max(
      0,
      Math.round(Number(readyStockInput || '0') || 0),
    );
    const leadTimeDays = Math.round(Number(leadTimeInput));
    if (!Number.isFinite(leadTimeDays) || leadTimeDays < 1 || leadTimeDays > 180) {
      setFeedbackBanner({
        kind: 'error',
        message: 'Thời gian sản xuất & giao hàng phải từ 1 đến 180 ngày.',
      });
      return;
    }

    const selectedCat = categoryNameBySlug.get(effectiveSlug);
    const payload: SupplierProposalSubmitItem = {
      productName: trimmedName,
      ...(selectedCat?.id ? { categoryId: selectedCat.id } : {}),
      categorySlug: effectiveSlug,
      ...(fabricComposition.trim()
        ? { fabricComposition: fabricComposition.trim() }
        : {}),
      ...(supplierSkuCode.trim()
        ? { supplierSkuCode: supplierSkuCode.trim() }
        : {}),
      proposedUnitCostVnd: baseCost,
      moq,
      readyStockQty,
      leadTimeDays,
      priceTiers: buildSupplierProposalPriceTiers({
        moq,
        baseUnitCostVnd: baseCost,
        tier30UnitCostVnd: tier30Raw,
        tier100UnitCostVnd: tier100Raw,
      }),
      colors: selectedColors,
      sizes: selectedSizes,
      ...(primaryImageUrl ? { primaryImageUrl } : {}),
      ...(supplierNote.trim() ? { supplierNote: supplierNote.trim() } : {}),
    };

    setSubmittingSingle(true);
    try {
      const response = await fetch(
        `/api/v1/public/supplier-portal/${encodeURIComponent(cleanToken)}/proposals`,
        {
          method: 'POST',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFeedbackBanner({
          kind: 'error',
          message: extractPublicErrorMessage(
            json,
            'Không thể gửi đề xuất mẫu lúc này. Vui lòng kiểm tra lại thông tin.',
          ),
        });
        return;
      }

      resetSingleForm();
      await loadPortalData();
      setFeedbackBanner({
        kind: 'success',
        message:
          'Đã gửi đề xuất mẫu mới tới bộ phận thu mua TryVibe. Trạng thái duyệt sẽ được cập nhật trực tiếp tại bảng lịch sử bên dưới.',
      });
    } catch {
      setFeedbackBanner({
        kind: 'error',
        message:
          'Mất kết nối mạng khi gửi đề xuất mẫu. Vui lòng thử lại.',
      });
    } finally {
      setSubmittingSingle(false);
    }
  };

  const handleCsvFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setFeedbackBanner(null);
    setCsvFileName(file.name);
    try {
      const rawText = await file.text();
      const parsed = parseSupplierProposalsCsv(rawText, categories);
      setCsvItems(parsed.items);
      setCsvErrors(parsed.errors);
      if (parsed.items.length === 0 && parsed.errors.length === 0) {
        setFeedbackBanner({
          kind: 'error',
          message:
            'Tệp CSV chưa có dòng dữ liệu mẫu nào (các dòng hướng dẫn bắt đầu bằng dấu # đã được bỏ qua).',
        });
      }
    } catch {
      setCsvItems([]);
      setCsvErrors([]);
      setFeedbackBanner({
        kind: 'error',
        message: 'Không thể đọc tệp CSV đã chọn. Vui lòng lưu tệp ở mã hóa UTF-8.',
      });
    }
  };

  const handleSubmitCsvBatch = async () => {
    if (csvItems.length === 0) return;
    setFeedbackBanner(null);
    setSubmittingCsv(true);

    try {
      const response = await fetch(
        `/api/v1/public/supplier-portal/${encodeURIComponent(cleanToken)}/proposals`,
        {
          method: 'POST',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ items: csvItems }),
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFeedbackBanner({
          kind: 'error',
          message: extractPublicErrorMessage(
            json,
            'Không thể gửi lô mẫu CSV. Vui lòng kiểm tra lại dữ liệu từng dòng.',
          ),
        });
        return;
      }

      const submittedCount = csvItems.length;
      setCsvFileName('');
      setCsvItems([]);
      setCsvErrors([]);
      await loadPortalData();
      setFeedbackBanner({
        kind: 'success',
        message: `Đã gửi thành công ${submittedCount} mẫu chào hàng từ tệp CSV tới bộ phận thu mua TryVibe.`,
      });
    } catch {
      setFeedbackBanner({
        kind: 'error',
        message: 'Lỗi kết nối mạng khi gửi bảng giá CSV. Vui lòng thử lại.',
      });
    } finally {
      setSubmittingCsv(false);
    }
  };

  const normalizedPreviewImage = useMemo(
    () => normalizeAdminMediaUrl(primaryImageUrl),
    [primaryImageUrl],
  );

  const shellCls = darkMode
    ? 'atelier-admin-dark min-h-dvh bg-[#0C0D10] text-[#F4F4F5]'
    : 'min-h-dvh bg-[#F6F6F7] text-[#111111]';
  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-white text-[#111111]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[#666660]';
  const inputCls = darkMode
    ? 'w-full rounded-xl border border-white/15 bg-[#0F1012] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder:text-[#71717A] outline-none transition focus:border-white'
    : 'w-full rounded-xl border border-[#D4D4D0] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#8A8A84] outline-none transition focus:border-[#111111]';
  const primaryBtnCls = darkMode
    ? 'inline-flex items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-[#111111] transition hover:bg-[#E4E4E7] disabled:cursor-not-allowed disabled:opacity-50'
    : 'inline-flex items-center justify-center gap-2 rounded-xl bg-[#111111] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#27272A] disabled:cursor-not-allowed disabled:opacity-50';
  const secondaryBtnCls = darkMode
    ? 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-[#202227] px-3.5 py-2 text-xs font-semibold text-[#F4F4F5] transition hover:border-white/35 disabled:opacity-50'
    : 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#D4D4D0] bg-white px-3.5 py-2 text-xs font-semibold text-[#111111] transition hover:border-[#111111] disabled:opacity-50';

  const renderStatusBadge = (status: PublicSubmittedProposal['status']) => {
    if (status === 'APPROVED') {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCircleIcon size={13} />
          Đã duyệt nhận mẫu
        </span>
      );
    }
    if (status === 'REJECTED') {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
          Chưa phù hợp đợt này
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
        Chờ shop duyệt
      </span>
    );
  };

  return (
    <div data-testid="public-supplier-portal" className={shellCls}>
      {/* Standalone Partner Top Strip (Zero internal Admin sidebar/topbar/links) */}
      <header
        className={`sticky top-0 z-20 border-b backdrop-blur-md ${
          darkMode
            ? 'border-white/10 bg-[#0C0D10]/92'
            : 'border-[#E5E5E3] bg-white/92'
        }`}
      >
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold tracking-wider ${
                darkMode
                  ? 'bg-white text-[#111111]'
                  : 'bg-[#111111] text-white'
              }`}
            >
              TV
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold tracking-tight">
                TryVibe Fashion Store
              </p>
              <p className={`flex items-center gap-1 truncate text-xs ${mutedCls}`}>
                <ShieldLockIcon size={12} />
                <span>Cổng đối tác cung ứng bảo mật · TryVibe</span>
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {loadState === 'ready' ? (
              <button
                type="button"
                onClick={() => void loadPortalData()}
                className={secondaryBtnCls}
                aria-label="Làm mới dữ liệu cổng đối tác"
              >
                <RefreshIcon size={14} />
                <span className="hidden sm:inline">Làm mới</span>
              </button>
            ) : null}

            <button
              type="button"
              data-testid="supplier-portal-theme-toggle"
              onClick={() => setDarkMode((prev) => !prev)}
              className={secondaryBtnCls}
              aria-label={
                darkMode
                  ? 'Chuyển sang giao diện Sáng'
                  : 'Chuyển sang giao diện Tối'
              }
            >
              {darkMode ? <SunIcon size={14} /> : <MoonIcon size={14} />}
              <span>{darkMode ? 'Sáng' : 'Tối'}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6">
        {loadState === 'loading' ? (
          <section
            data-testid="supplier-portal-loading"
            className={`rounded-2xl border p-8 text-center ${cardCls}`}
          >
            <p className="text-sm font-semibold">
              Đang xác thực liên kết đối tác cung ứng TryVibe...
            </p>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              Hệ thống đang kiểm tra mã định danh bảo mật của xưởng.
            </p>
          </section>
        ) : null}

        {loadState === 'invalid_token' ? (
          <section
            data-testid="supplier-portal-invalid-token"
            className={`mx-auto max-w-xl rounded-2xl border p-6 sm:p-8 ${cardCls}`}
          >
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-rose-500/15 text-rose-600 dark:text-rose-300">
              <AlertTriangleIcon size={22} />
            </div>
            <h1 className="mt-4 text-lg font-bold tracking-tight">
              Liên kết chào mẫu không hợp lệ hoặc đã được thu hồi
            </h1>
            <p className={`mt-2 text-sm leading-relaxed ${mutedCls}`}>
              {loadErrorMessage ||
                'Liên kết này đã hết thời hạn sử dụng hoặc đã được bộ phận thu mua cấp lại bằng một liên kết bảo mật mới.'}
            </p>
            <div className={`mt-4 rounded-xl border p-4 text-xs leading-relaxed ${subCardCls}`}>
              <p className="font-semibold">Hướng dẫn cấp lại liên kết mới:</p>
              <p className={`mt-1 ${mutedCls}`}>
                Quý xưởng vui lòng nhắn tin trực tiếp qua Zalo cho phụ trách thu
                mua của TryVibe Fashion Store để nhận liên kết chào mẫu mới.
              </p>
            </div>
          </section>
        ) : null}

        {loadState === 'network_error' ? (
          <section
            data-testid="supplier-portal-network-error"
            className={`mx-auto max-w-xl rounded-2xl border p-6 ${cardCls}`}
          >
            <div className="flex items-start gap-3">
              <AlertTriangleIcon
                size={20}
                className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-300"
              />
              <div>
                <h1 className="text-base font-bold">
                  Tạm thời chưa tải được thông tin cổng đối tác
                </h1>
                <p className={`mt-1 text-sm ${mutedCls}`}>{loadErrorMessage}</p>
                <button
                  type="button"
                  onClick={() => void loadPortalData()}
                  className={`mt-4 ${primaryBtnCls}`}
                >
                  <RefreshIcon size={15} />
                  <span>Thử tải lại</span>
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {loadState === 'ready' && supplier ? (
          <>
            {/* Verified Partner Header Card */}
            <section
              data-testid="supplier-portal-partner-header"
              className={`rounded-2xl border p-5 ${cardCls}`}
            >
              <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                      <CheckCircleIcon size={13} />
                      Cổng đối tác cung ứng bảo mật · TryVibe
                    </span>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold tabular-nums ${subCardCls}`}
                    >
                      Mã xưởng: {supplier.code}
                    </span>
                  </div>
                  <h1 className="text-lg font-bold tracking-tight sm:text-xl">
                    {supplier.name}
                  </h1>
                  {supplier.legalName && supplier.legalName !== supplier.name ? (
                    <p className={`text-xs ${mutedCls}`}>
                      Pháp nhân đăng ký: {supplier.legalName}
                    </p>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:shrink-0">
                  <div className={`rounded-xl border px-3.5 py-2.5 ${subCardCls}`}>
                    <p className={`text-[11px] ${mutedCls}`}>Đầu mối liên hệ</p>
                    <p className="mt-0.5 truncate text-xs font-semibold">
                      {supplier.contactName || 'Phòng kinh doanh xưởng'}
                    </p>
                  </div>
                  <div className={`rounded-xl border px-3.5 py-2.5 ${subCardCls}`}>
                    <p className={`text-[11px] ${mutedCls}`}>Tiến độ chuẩn</p>
                    <p className="adm-tabular mt-0.5 font-mono text-xs font-semibold tabular-nums">
                      ~{supplier.leadTimeDays} ngày giao
                    </p>
                  </div>
                  <div
                    className={`col-span-2 rounded-xl border px-3.5 py-2.5 sm:col-span-1 ${subCardCls}`}
                  >
                    <p className={`text-[11px] ${mutedCls}`}>Điều khoản thanh toán</p>
                    <p className="mt-0.5 truncate text-xs font-semibold">
                      {normalizePaymentTermVi(supplier.paymentTermCode)}
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* Open RFQ Banner (Rendered strictly when real SQL openRfqs exist) */}
            {openRfqs.length > 0 ? (
              <section
                data-testid="supplier-portal-open-rfqs"
                className={`rounded-2xl border p-5 ${
                  darkMode
                    ? 'border-emerald-400/30 bg-emerald-950/20'
                    : 'border-emerald-700/25 bg-emerald-50/70'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                      Nhu cầu thu mua đang mở từ TryVibe ({openRfqs.length})
                    </p>
                    <p className={`mt-0.5 text-xs ${mutedCls}`}>
                      Quý xưởng có thể bấm chọn yêu cầu bên dưới để điền nhanh ghi chú tham chiếu khi gửi mẫu báo giá.
                    </p>
                  </div>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  {openRfqs.map((rfq) => (
                    <div
                      key={rfq.id}
                      className={`flex flex-col justify-between gap-3 rounded-xl border p-4 ${cardCls}`}
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-xs font-bold tabular-nums">
                            {rfq.rfqNumber}
                          </span>
                          {rfq.dueDate ? (
                            <span className={`font-mono text-[11px] tabular-nums ${mutedCls}`}>
                              Hạn nhận mẫu:{' '}
                              {formatDateTimeVi(rfq.dueDate, {
                                variant: 'dateOnlyVn',
                              })}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-sm font-semibold">{rfq.title}</p>
                        {rfq.notes ? (
                          <p className={`text-xs ${mutedCls}`}>{rfq.notes}</p>
                        ) : null}
                      </div>

                      <div>
                        <button
                          type="button"
                          onClick={() => handlePrefillFromRfq(rfq)}
                          className={secondaryBtnCls}
                        >
                          <PlusIcon size={14} />
                          <span>Chào mẫu theo yêu cầu này</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {feedbackBanner ? (
              <div
                role="status"
                data-testid="supplier-portal-feedback-banner"
                className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
                  feedbackBanner.kind === 'success'
                    ? darkMode
                      ? 'border-emerald-400/35 bg-emerald-950/35 text-emerald-200'
                      : 'border-emerald-600/30 bg-emerald-50 text-emerald-900'
                    : darkMode
                      ? 'border-rose-400/35 bg-rose-950/35 text-rose-200'
                      : 'border-rose-600/30 bg-rose-50 text-rose-900'
                }`}
              >
                {feedbackBanner.kind === 'success' ? (
                  <CheckCircleIcon size={18} className="mt-0.5 shrink-0" />
                ) : (
                  <AlertTriangleIcon size={18} className="mt-0.5 shrink-0" />
                )}
                <span>{feedbackBanner.message}</span>
              </div>
            ) : null}

            {/* Submission Workspace: Mode 1 (Single Sample) | Mode 2 (CSV Batch) */}
            <section
              ref={formSectionRef}
              className={`rounded-2xl border p-5 ${cardCls}`}
            >
              <div className="flex flex-col justify-between gap-3 border-b border-[var(--adm-border)] pb-4 sm:flex-row sm:items-center">
                <div>
                  <h2 className="text-base font-bold tracking-tight">
                    Gửi mẫu chào hàng &amp; Bảng giá sỉ trực tiếp
                  </h2>
                  <p className={`mt-0.5 text-xs ${mutedCls}`}>
                    Thông tin báo giá được bảo mật riêng giữa xưởng và bộ phận thu mua TryVibe
                  </p>
                </div>

                <div
                  role="tablist"
                  aria-label="Phương thức gửi mẫu chào hàng"
                  className={`inline-flex rounded-xl border p-1 ${subCardCls}`}
                >
                  <button
                    type="button"
                    role="tab"
                    data-testid="portal-mode-single"
                    aria-selected={mode === 'single'}
                    onClick={() => setMode('single')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                      mode === 'single'
                        ? darkMode
                          ? 'bg-white text-[#111111]'
                          : 'bg-[#111111] text-white'
                        : mutedCls
                    }`}
                  >
                    1. Gửi mẫu mới kèm ảnh thực tế
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="portal-mode-csv"
                    aria-selected={mode === 'csv'}
                    onClick={() => setMode('csv')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                      mode === 'csv'
                        ? darkMode
                          ? 'bg-white text-[#111111]'
                          : 'bg-[#111111] text-white'
                        : mutedCls
                    }`}
                  >
                    2. Nhập bảng giá nhiều mẫu (.CSV)
                  </button>
                </div>
              </div>

              {mode === 'single' ? (
                <form
                  onSubmit={(e) => void handleSubmitSingle(e)}
                  className="mt-5 space-y-5"
                  data-testid="supplier-single-proposal-form"
                >
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                    <div className="md:col-span-6">
                      <label
                        htmlFor="sp-product-name"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Tên mẫu sản phẩm *
                      </label>
                      <input
                        id="sp-product-name"
                        type="text"
                        required
                        maxLength={200}
                        value={productName}
                        onChange={(e) => setProductName(e.target.value)}
                        placeholder="VD: Áo Sơ Mi Linen Cổ Tàu Dài Tay..."
                        className={inputCls}
                      />
                    </div>

                    <div className="md:col-span-3">
                      <label
                        htmlFor="sp-category-slug"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Nhóm danh mục *
                      </label>
                      <select
                        id="sp-category-slug"
                        required
                        value={categorySlug}
                        onChange={(e) => setCategorySlug(e.target.value)}
                        className={inputCls}
                      >
                        <option value="">-- Chọn nhóm danh mục --</option>
                        {categories.map((cat) => (
                          <option key={cat.slug} value={cat.slug}>
                            {cat.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="md:col-span-3">
                      <label
                        htmlFor="sp-supplier-sku"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Mã mẫu tại xưởng (tùy chọn)
                      </label>
                      <input
                        id="sp-supplier-sku"
                        type="text"
                        maxLength={80}
                        value={supplierSkuCode}
                        onChange={(e) => setSupplierSkuCode(e.target.value)}
                        placeholder="VD: XM-LN-204"
                        className={inputCls}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
                    <div className="md:col-span-7">
                      <label
                        htmlFor="sp-fabric"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Thành phần chất liệu &amp; định lượng vải
                      </label>
                      <input
                        id="sp-fabric"
                        type="text"
                        maxLength={300}
                        value={fabricComposition}
                        onChange={(e) => setFabricComposition(e.target.value)}
                        placeholder="VD: 100% Linen tưng tự nhiên 185gsm, đã xử lý co rút"
                        className={inputCls}
                      />
                    </div>

                    <div className="md:col-span-5">
                      <label
                        htmlFor="sp-image-upload"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Ảnh chụp mẫu thực tế
                      </label>
                      <div className="flex items-center gap-3">
                        <div
                          className={`flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl border text-[11px] ${subCardCls}`}
                        >
                          {normalizedPreviewImage ? (
                            <img
                              src={normalizedPreviewImage}
                              alt="Ảnh mẫu thực tế đã tải lên"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <span className={`px-1 text-center text-[10px] ${mutedCls}`}>
                              Chưa tải ảnh
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <input
                            id="sp-image-upload"
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            disabled={uploadingImage}
                            onChange={(e) => void handleImageFileChange(e)}
                            className={`block w-full text-xs file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:px-3 file:py-1.5 file:text-xs file:font-semibold ${
                              darkMode
                                ? 'text-[#A1A1AA] file:bg-white file:text-[#111111]'
                                : 'text-[#666660] file:bg-[#111111] file:text-white'
                            }`}
                          />
                          <p className={`text-[11px] ${mutedCls}`}>
                            {uploadingImage
                              ? 'Đang tải ảnh mẫu lên hệ thống...'
                              : 'Hỗ trợ JPG, PNG, WEBP tối đa 5MB'}
                          </p>
                          {imageUploadError ? (
                            <p className="text-xs font-medium text-rose-600 dark:text-rose-300">
                              {imageUploadError}
                            </p>
                          ) : null}
                        </div>

                        {primaryImageUrl ? (
                          <button
                            type="button"
                            onClick={() => setPrimaryImageUrl('')}
                            className={secondaryBtnCls}
                            aria-label="Xóa ảnh mẫu đã tải"
                          >
                            <TrashIcon size={14} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {/* Color & Size Pickers */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div className={`rounded-xl border p-4 ${subCardCls}`}>
                      <label
                        htmlFor="sp-custom-color"
                        className="block text-xs font-semibold"
                      >
                        Bảng màu xưởng nhận sản xuất *
                      </label>
                      <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                        Bấm chọn nhanh hoặc thêm tên màu riêng của xưởng (đã chọn{' '}
                        {selectedColors.length} màu)
                      </p>

                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {QUICK_COLOR_PRESETS.map((preset) => {
                          const active = selectedColors.some(
                            (c) =>
                              c.name.toLowerCase() ===
                              preset.name.toLowerCase(),
                          );
                          return (
                            <button
                              key={preset.name}
                              type="button"
                              onClick={() => handleToggleColor(preset)}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                                active
                                  ? darkMode
                                    ? 'border-white bg-white text-[#111111]'
                                    : 'border-[#111111] bg-[#111111] text-white'
                                  : darkMode
                                    ? 'border-white/15 bg-[#17181C] text-[#F4F4F5]'
                                    : 'border-[#D4D4D0] bg-white text-[#111111]'
                              }`}
                            >
                              <span
                                className="h-3 w-3 rounded-full border border-black/20"
                                style={{ backgroundColor: preset.hex }}
                              />
                              <span>{preset.name}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="mt-3 flex items-center gap-2">
                        <input
                          type="color"
                          aria-label="Mã màu tùy chọn"
                          value={customColorHex}
                          onChange={(e) => setCustomColorHex(e.target.value)}
                          className="h-9 w-10 shrink-0 cursor-pointer rounded-lg border border-[var(--adm-border-strong)] bg-transparent p-0.5"
                        />
                        <input
                          id="sp-custom-color"
                          type="text"
                          maxLength={40}
                          value={customColorName}
                          onChange={(e) => setCustomColorName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddCustomColor();
                            }
                          }}
                          placeholder="Thêm màu khác (VD: Xanh Rêu)..."
                          className={inputCls}
                        />
                        <button
                          type="button"
                          onClick={handleAddCustomColor}
                          className={`${secondaryBtnCls} shrink-0`}
                        >
                          <PlusIcon size={14} />
                          <span>Thêm</span>
                        </button>
                      </div>

                      {selectedColors.length > 0 ? (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {selectedColors.map((c) => (
                            <span
                              key={c.name}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${cardCls}`}
                            >
                              <span
                                className="h-2.5 w-2.5 rounded-full border border-black/20"
                                style={{ backgroundColor: c.hex || '#3F3F46' }}
                              />
                              <span>{c.name}</span>
                              <button
                                type="button"
                                onClick={() => handleToggleColor(c)}
                                aria-label={`Bỏ màu ${c.name}`}
                                className={`ml-0.5 font-bold ${mutedCls}`}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <div className={`rounded-xl border p-4 ${subCardCls}`}>
                      <span className="block text-xs font-semibold">
                        Dải kích cỡ cung cấp *
                      </span>
                      <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                        Chọn tất cả các kích cỡ xưởng có thể giao cho mẫu này (đã chọn{' '}
                        {selectedSizes.length} cỡ)
                      </p>

                      <div
                        role="group"
                        aria-label="Dải kích cỡ cung cấp"
                        className="mt-2.5 flex flex-wrap gap-1.5"
                      >
                        {QUICK_SIZE_PRESETS.map((sz) => {
                          const active = selectedSizes.includes(sz);
                          return (
                            <button
                              key={sz}
                              type="button"
                              onClick={() => handleToggleSize(sz)}
                              className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold transition ${
                                active
                                  ? darkMode
                                    ? 'border-white bg-white text-[#111111]'
                                    : 'border-[#111111] bg-[#111111] text-white'
                                  : darkMode
                                    ? 'border-white/15 bg-[#17181C] text-[#F4F4F5]'
                                    : 'border-[#D4D4D0] bg-white text-[#111111]'
                              }`}
                            >
                              {sz}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Wholesale Price Tiers & MOQ / Lead Time */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div>
                      <label
                        htmlFor="sp-unit-cost"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Đơn giá sỉ đề xuất (VND / chiếc) *
                      </label>
                      <input
                        id="sp-unit-cost"
                        type="number"
                        required
                        min={1000}
                        step={1000}
                        value={proposedUnitCostInput}
                        onChange={(e) => setProposedUnitCostInput(e.target.value)}
                        placeholder="VD: 280000"
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="sp-tier30-cost"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Giá sỉ ưu đãi từ 30 chiếc (VND - tùy chọn)
                      </label>
                      <input
                        id="sp-tier30-cost"
                        type="number"
                        min={1000}
                        step={1000}
                        value={tier30CostInput}
                        onChange={(e) => setTier30CostInput(e.target.value)}
                        placeholder="Bỏ trống nếu 1 mức giá"
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="sp-tier100-cost"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Giá sỉ ưu đãi từ 100 chiếc (VND - tùy chọn)
                      </label>
                      <input
                        id="sp-tier100-cost"
                        type="number"
                        min={1000}
                        step={1000}
                        value={tier100CostInput}
                        onChange={(e) => setTier100CostInput(e.target.value)}
                        placeholder="Bỏ trống nếu không áp dụng"
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div>
                      <label
                        htmlFor="sp-moq"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Số lượng đặt tối thiểu (MOQ - chiếc) *
                      </label>
                      <input
                        id="sp-moq"
                        type="number"
                        required
                        min={1}
                        max={10000}
                        value={moqInput}
                        onChange={(e) => setMoqInput(e.target.value)}
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="sp-ready-stock"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Số lượng có sẵn giao ngay tại xưởng (chiếc)
                      </label>
                      <input
                        id="sp-ready-stock"
                        type="number"
                        min={0}
                        max={100000}
                        value={readyStockInput}
                        onChange={(e) => setReadyStockInput(e.target.value)}
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="sp-lead-time"
                        className="mb-1.5 block text-xs font-semibold"
                      >
                        Thời gian sản xuất &amp; giao hàng (ngày) *
                      </label>
                      <input
                        id="sp-lead-time"
                        type="number"
                        required
                        min={1}
                        max={180}
                        value={leadTimeInput}
                        onChange={(e) => setLeadTimeInput(e.target.value)}
                        className={`${inputCls} font-mono tabular-nums`}
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="sp-supplier-note"
                      className="mb-1.5 block text-xs font-semibold"
                    >
                      Ghi chú thêm cho bộ phận thu mua
                    </label>
                    <textarea
                      id="sp-supplier-note"
                      rows={3}
                      maxLength={1000}
                      value={supplierNote}
                      onChange={(e) => setSupplierNote(e.target.value)}
                      placeholder="VD: Có sẵn áo mẫu thật gửi ship về kho kiểm form, nhận gắn nhãn cổ riêng từ 50 chiếc..."
                      className={inputCls}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--adm-border)] pt-4">
                    <button
                      type="button"
                      onClick={resetSingleForm}
                      className={secondaryBtnCls}
                    >
                      Xóa trắng biểu mẫu
                    </button>
                    <button
                      type="submit"
                      data-testid="btn-submit-single-proposal"
                      disabled={submittingSingle || uploadingImage}
                      className={primaryBtnCls}
                    >
                      <span>
                        {submittingSingle
                          ? 'Đang gửi đề xuất mẫu...'
                          : 'Gửi đề xuất mẫu cho TryVibe'}
                      </span>
                    </button>
                  </div>
                </form>
              ) : (
                /* Mode 2 — CSV Batch Import */
                <div
                  className="mt-5 space-y-4"
                  data-testid="supplier-csv-batch-panel"
                >
                  <div
                    className={`flex flex-col justify-between gap-3 rounded-xl border p-4 sm:flex-row sm:items-center ${subCardCls}`}
                  >
                    <div className="space-y-0.5">
                      <p className="text-sm font-semibold">
                        Nhập nhanh danh sách nhiều mẫu chào hàng bằng tệp .CSV
                      </p>
                      <p className={`text-xs ${mutedCls}`}>
                        Tải tệp mẫu tiếng Việt về điền trên Excel hoặc Google Trang tính, sau đó tải lên để kiểm tra trước khi gửi (tối đa 50 mẫu/lần).
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="btn-download-supplier-csv-template"
                      onClick={() =>
                        downloadSupplierProposalsCsvTemplate(
                          categories,
                          supplier.code,
                        )
                      }
                      className={`${secondaryBtnCls} shrink-0`}
                    >
                      <DownloadIcon size={14} />
                      <span>Tải tệp CSV mẫu chuẩn tiếng Việt</span>
                    </button>
                  </div>

                  <div>
                    <label
                      htmlFor="sp-csv-upload"
                      className="mb-1.5 block text-xs font-semibold"
                    >
                      Chọn tệp bảng giá .CSV từ máy tính hoặc điện thoại
                    </label>
                    <input
                      id="sp-csv-upload"
                      type="file"
                      accept=".csv,text/csv"
                      onChange={(e) => void handleCsvFileUpload(e)}
                      className={`block w-full rounded-xl border p-2.5 text-xs file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:px-3 file:py-1.5 file:text-xs file:font-semibold ${
                        darkMode
                          ? 'border-white/15 bg-[#0F1012] text-[#A1A1AA] file:bg-white file:text-[#111111]'
                          : 'border-[#D4D4D0] bg-white text-[#666660] file:bg-[#111111] file:text-white'
                      }`}
                    />
                    {csvFileName ? (
                      <p className={`mt-1.5 text-xs ${mutedCls}`}>
                        Tệp đang kiểm tra: <strong>{csvFileName}</strong> ·{' '}
                        <strong>{csvItems.length}</strong> mẫu hợp lệ
                        {csvErrors.length > 0
                          ? ` · ${csvErrors.length} dòng cần chỉnh lại`
                          : ''}
                      </p>
                    ) : null}
                  </div>

                  {csvErrors.length > 0 ? (
                    <div
                      className={`rounded-xl border p-4 text-xs ${
                        darkMode
                          ? 'border-rose-400/35 bg-rose-950/30 text-rose-200'
                          : 'border-rose-600/30 bg-rose-50 text-rose-900'
                      }`}
                    >
                      <p className="font-semibold">
                        Phát hiện {csvErrors.length} dòng chưa đúng định dạng:
                      </p>
                      <ul className="mt-1.5 list-disc space-y-1 pl-4">
                        {csvErrors.slice(0, 8).map((err) => (
                          <li key={`${err.rowNumber}-${err.productName}`}>
                            <strong>Dòng {err.rowNumber}</strong> ({err.productName}):{' '}
                            {err.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {csvItems.length > 0 ? (
                    <div className={`overflow-hidden rounded-xl border ${cardCls}`}>
                      <div className="overflow-x-auto w-full">
                        <table className="w-full border-collapse text-left text-xs">
                          <thead>
                            <tr className={`border-b text-[11px] font-semibold ${subCardCls}`}>
                              <th className="px-3 py-2.5">Tên mẫu sản phẩm</th>
                              <th className="whitespace-nowrap px-3 py-2.5">Danh mục</th>
                              <th className="px-3 py-2.5">Bảng màu &amp; Kích cỡ</th>
                              <th className="whitespace-nowrap px-3 py-2.5 text-right">
                                Giá sỉ đề xuất
                              </th>
                              <th className="whitespace-nowrap px-3 py-2.5 text-right">
                                MOQ / Tồn sẵn
                              </th>
                              <th className="whitespace-nowrap px-3 py-2.5 text-right">
                                Giao hàng
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--adm-border)]">
                            {csvPreviewPagination.paginatedItems.map(
                              (item, idx) => (
                                <tr key={`${item.productName}-${idx}`}>
                                  <td className="px-3 py-2.5">
                                    <p
                                      className="max-w-[240px] truncate font-semibold"
                                      title={item.productName}
                                    >
                                      {item.productName}
                                    </p>
                                    {item.fabricComposition ? (
                                      <p
                                        className={`max-w-[240px] truncate text-[11px] ${mutedCls}`}
                                        title={item.fabricComposition}
                                      >
                                        {item.fabricComposition}
                                      </p>
                                    ) : null}
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-2.5">
                                    {categoryNameBySlug.get(item.categorySlug)
                                      ?.name || item.categorySlug}
                                  </td>
                                  <td className="px-3 py-2.5">
                                    <p
                                      className="max-w-[210px] truncate"
                                      title={item.colors
                                        .map((c) => c.name)
                                        .join(', ')}
                                    >
                                      {item.colors.map((c) => c.name).join(', ')}
                                    </p>
                                    <p className={`font-mono text-[11px] ${mutedCls}`}>
                                      Cỡ: {item.sizes.join(' · ')}
                                    </p>
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                                    {formatVnd(item.proposedUnitCostVnd)}
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                                    {item.moq}c · sẵn {item.readyStockQty}c
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                                    {item.leadTimeDays} ngày
                                  </td>
                                </tr>
                              ),
                            )}
                          </tbody>
                        </table>
                      </div>

                      <PaginationBar
                        page={csvPreviewPagination.page}
                        pageSize={csvPreviewPagination.pageSize}
                        totalItems={csvPreviewPagination.totalItems}
                        pageSizeOptions={csvPreviewPagination.pageSizeOptions}
                        onPageChange={csvPreviewPagination.setPage}
                        onPageSizeChange={csvPreviewPagination.setPageSize}
                        itemLabel="mẫu"
                        compact
                      />
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--adm-border)] pt-4">
                    {csvItems.length > 0 || csvErrors.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCsvFileName('');
                          setCsvItems([]);
                          setCsvErrors([]);
                        }}
                        className={secondaryBtnCls}
                      >
                        Hủy tệp đã chọn
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="btn-submit-csv-proposals"
                      disabled={csvItems.length === 0 || submittingCsv}
                      onClick={() => void handleSubmitCsvBatch()}
                      className={primaryBtnCls}
                    >
                      <span>
                        {submittingCsv
                          ? 'Đang gửi bảng giá CSV...'
                          : `Gửi ${csvItems.length} mẫu hợp lệ cho TryVibe`}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* Submitted Proposals History Table */}
            <section
              data-testid="supplier-proposals-history"
              className={`overflow-hidden rounded-2xl border ${cardCls}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-5 py-4">
                <div>
                  <h2 className="text-base font-bold tracking-tight">
                    Lịch sử đề xuất mẫu đã gửi ({proposals.length})
                  </h2>
                  <p className={`mt-0.5 text-xs ${mutedCls}`}>
                    Theo dõi trạng thái thẩm định mẫu và phản hồi từ bộ phận thu mua TryVibe
                  </p>
                </div>
              </div>

              {proposals.length === 0 ? (
                <div
                  data-testid="supplier-proposals-empty"
                  className="px-5 py-12 text-center"
                >
                  <div
                    className={`mx-auto flex h-11 w-11 items-center justify-center rounded-xl border ${subCardCls}`}
                  >
                    <BoxIcon size={20} />
                  </div>
                  <p className="mt-3 text-sm font-semibold">
                    Xưởng chưa gửi đề xuất mẫu mới nào qua cổng này
                  </p>
                  <p className={`mt-1 text-xs ${mutedCls}`}>
                    Khi quý xưởng gửi mẫu ở biểu mẫu phía trên, mã hồ sơ và kết quả duyệt của shop sẽ hiển thị tại đây.
                  </p>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto w-full">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className={`border-b text-[11px] font-semibold ${subCardCls}`}>
                          <th className="whitespace-nowrap px-3.5 py-2.5">
                            Mã đề xuất &amp; Ngày gửi
                          </th>
                          <th className="px-3.5 py-2.5">Mẫu chào hàng</th>
                          <th className="px-3.5 py-2.5">Màu sắc &amp; Kích cỡ</th>
                          <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                            Giá sỉ đề xuất
                          </th>
                          <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                            MOQ / Tiến độ
                          </th>
                          <th className="whitespace-nowrap px-3.5 py-2.5">
                            Trạng thái duyệt
                          </th>
                          <th className="px-3.5 py-2.5">Phản hồi từ shop</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--adm-border)]">
                        {historyPagination.paginatedItems.map((prop) => {
                          const thumbUrl = normalizeAdminMediaUrl(
                            prop.primaryImageUrl,
                          );
                          return (
                            <tr key={prop.id}>
                              <td className="whitespace-nowrap px-3.5 py-3 align-top tabular-nums">
                                <p className="font-mono font-semibold">
                                  {prop.proposalCode}
                                </p>
                                <p className={`mt-0.5 font-mono text-[11px] ${mutedCls}`}>
                                  {formatDateTimeVi(prop.createdAt, {
                                    variant: 'fullVn',
                                  })}
                                </p>
                              </td>

                              <td className="px-3.5 py-3 align-top">
                                <div className="flex items-center gap-2.5">
                                  <div
                                    className={`flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border text-[10px] ${subCardCls}`}
                                  >
                                    {thumbUrl ? (
                                      <img
                                        src={thumbUrl}
                                        alt={prop.productName}
                                        className="h-full w-full object-cover"
                                      />
                                    ) : (
                                      <span className={`px-1 text-center ${mutedCls}`}>
                                        Chưa tải ảnh
                                      </span>
                                    )}
                                  </div>
                                  <div className="min-w-0">
                                    <p
                                      className="max-w-[230px] truncate font-semibold"
                                      title={prop.productName}
                                    >
                                      {prop.productName}
                                    </p>
                                    <p
                                      className={`max-w-[230px] truncate text-[11px] ${mutedCls}`}
                                      title={
                                        prop.fabricComposition ||
                                        prop.supplierSkuCode ||
                                        prop.categorySlug
                                      }
                                    >
                                      {[
                                        prop.supplierSkuCode
                                          ? `Mã xưởng: ${prop.supplierSkuCode}`
                                          : '',
                                        prop.fabricComposition || '',
                                      ]
                                        .filter(Boolean)
                                        .join(' · ') ||
                                        categoryNameBySlug.get(prop.categorySlug)
                                          ?.name ||
                                        prop.categorySlug}
                                    </p>
                                  </div>
                                </div>
                              </td>

                              <td className="px-3.5 py-3 align-top">
                                <p
                                  className="max-w-[190px] truncate"
                                  title={prop.colors.map((c) => c.name).join(', ')}
                                >
                                  {prop.colors.map((c) => c.name).join(', ') || '—'}
                                </p>
                                <p className={`mt-0.5 font-mono text-[11px] ${mutedCls}`}>
                                  Cỡ: {prop.sizes.join(' · ') || '—'}
                                </p>
                              </td>

                              <td className="whitespace-nowrap px-3.5 py-3 text-right align-top font-mono tabular-nums">
                                <p className="font-semibold">
                                  {formatVnd(prop.proposedUnitCostVnd)}
                                </p>
                                {prop.priceTiers.length > 1 ? (
                                  <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                                    ≥{prop.priceTiers[1]?.minQty}c:{' '}
                                    {formatVnd(prop.priceTiers[1]?.unitCostVnd)}
                                  </p>
                                ) : null}
                              </td>

                              <td className="whitespace-nowrap px-3.5 py-3 text-right align-top font-mono tabular-nums">
                                <p>MOQ {prop.moq}c</p>
                                <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                                  Sẵn {prop.readyStockQty}c · ~{prop.leadTimeDays} ngày
                                </p>
                              </td>

                              <td className="whitespace-nowrap px-3.5 py-3 align-top">
                                {renderStatusBadge(prop.status)}
                              </td>

                              <td className="px-3.5 py-3 align-top">
                                <p
                                  className={`max-w-[220px] truncate ${
                                    prop.reviewNote ? '' : mutedCls
                                  }`}
                                  title={
                                    prop.reviewNote ||
                                    prop.supplierNote ||
                                    'Đang chờ bộ phận thu mua xem xét'
                                  }
                                >
                                  {prop.reviewNote ||
                                    (prop.status === 'PENDING_REVIEW'
                                      ? 'Đang chờ bộ phận thu mua xem xét'
                                      : '—')}
                                </p>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <PaginationBar
                    page={historyPagination.page}
                    pageSize={historyPagination.pageSize}
                    totalItems={historyPagination.totalItems}
                    pageSizeOptions={historyPagination.pageSizeOptions}
                    onPageChange={historyPagination.setPage}
                    onPageSizeChange={historyPagination.setPageSize}
                    itemLabel="đề xuất"
                    compact
                  />
                </>
              )}
            </section>
          </>
        ) : null}
      </main>
    </div>
  );
}
