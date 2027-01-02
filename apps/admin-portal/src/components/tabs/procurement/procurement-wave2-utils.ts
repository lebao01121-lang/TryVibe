import {
  SupplierPaymentType,
  type RecordSupplierPaymentInput,
  type ZaloDocumentFormat,
} from '@atelier/contracts';

export const ADMIN_REPORTS_PAGE_SIZE_OPTIONS: readonly number[] = [
  10, 20, 50, 100,
];

// ============================================================================
// 1. Deterministic Monotonic Line ID Counter (inboundDraftLineSeq)
// ============================================================================

let inboundDraftLineSeq = 0;

export function getInboundDraftLineSeq(): number {
  return inboundDraftLineSeq;
}

export function resetInboundDraftLineSeq(): void {
  inboundDraftLineSeq = 0;
}

export function nextInboundDraftLineId(
  prefix: 'po' | 'qgrn',
  nowMs: number = Date.now(),
): string {
  inboundDraftLineSeq += 1;
  return `${prefix}-${nowMs}-${String(inboundDraftLineSeq).padStart(4, '0')}`;
}

export interface PoDraftLine {
  rowId: string;
  skuId: string;
  skuCode: string;
  orderedQty: number;
  unitCostVnd: number;
  quoteHint?: string;
  isManualCost?: boolean;
  matchedTierMinQty?: number | null;
}

export interface QuickGrnLine {
  rowId: string;
  skuId: string;
  skuCode: string;
  acceptedQty: number;
  rejectedDefectQty: number;
  unitCostVnd: number;
  batchCode: string;
  defectReasonCode: string;
  quoteHint?: string;
  isManualCost?: boolean;
  matchedTierMinQty?: number | null;
}

export function makePoLine(
  skuId = '',
  skuCode = '',
  orderedQty = 20,
  unitCostVnd = 0,
  nowMs: number = Date.now(),
): PoDraftLine {
  return {
    rowId: nextInboundDraftLineId('po', nowMs),
    skuId,
    skuCode,
    orderedQty,
    unitCostVnd,
  };
}

export function makeQuickLine(
  skuId = '',
  skuCode = '',
  acceptedQty = 10,
  unitCostVnd = 0,
  nowMs: number = Date.now(),
): QuickGrnLine {
  const ymd = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '');
  return {
    rowId: nextInboundDraftLineId('qgrn', nowMs),
    skuId,
    skuCode,
    acceptedQty,
    rejectedDefectQty: 0,
    unitCostVnd,
    batchCode: `LOT-QGRN-${ymd}-${(skuCode || 'SKU').slice(-6).toUpperCase()}`,
    defectReasonCode: '',
  };
}

// ============================================================================
// 2. Zalo Dual-Format (PDF + PNG) Export URL & Filename Builders
// ============================================================================

export function sanitizeZaloFilenameStem(
  poNumber?: string | null,
  fallbackId = '',
): string {
  const raw = poNumber?.trim() || fallbackId.trim().slice(0, 8) || 'PO';
  return raw.replace(/[^A-Za-z0-9_-]/g, '_');
}

export function buildPoZaloSheetUrl(
  rawPoId: string,
  format: ZaloDocumentFormat = 'pdf',
): string {
  const cleanId = rawPoId.trim();
  const base = `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(cleanId)}/zalo-sheet`;
  return format === 'png' ? `${base}?format=png` : base;
}

export function buildPoZaloDownloadFilename(
  poNumberOrStem: string,
  format: ZaloDocumentFormat = 'pdf',
  variant: 'panel' | 'copilot' = 'copilot',
): string {
  const trimmed = poNumberOrStem.trim() || 'PO';
  if (format === 'png') {
    return `${trimmed}-phieu-dat-hang-zalo.png`;
  }
  return variant === 'panel'
    ? `${trimmed}-zalo-sheet.pdf`
    : `${trimmed}-phieu-dat-hang-zalo.pdf`;
}

export function buildInternalStatementExportUrl(
  rawInvoiceId: string,
  format: ZaloDocumentFormat = 'pdf',
): string {
  const cleanId = rawInvoiceId.trim();
  const base = `/api/v1/admin/procurement/invoices/${encodeURIComponent(cleanId)}/statement-pdf`;
  return format === 'png' ? `${base}?format=png` : base;
}

export function buildInternalStatementFilename(
  invoiceNumber: string,
  format: ZaloDocumentFormat = 'pdf',
): string {
  const safeNo = sanitizeZaloFilenameStem(invoiceNumber, 'STMT');
  return format === 'png'
    ? `${safeNo}-bang-ke-zalo.png`
    : `${safeNo}-bang-ke.pdf`;
}

// ============================================================================
// 3. MinIO VietQR Payment Proof Asset & Payload Builders
// ============================================================================

export interface ResolvedMinioProofAsset {
  url: string;
  objectKey: string | null;
  assetId: string | null;
}

export function resolveMinioUploadedProofAsset(
  raw: unknown,
): ResolvedMinioProofAsset {
  if (!raw || typeof raw !== 'object') {
    return { url: '', objectKey: null, assetId: null };
  }
  const rec = raw as Record<string, unknown>;
  const assetId =
    (typeof rec.id === 'string' && rec.id.trim()) ||
    (typeof rec.assetId === 'string' && rec.assetId.trim()) ||
    null;
  const objectKey =
    (typeof rec.objectKey === 'string' && rec.objectKey.trim()) ||
    (typeof rec.originalKey === 'string' && rec.originalKey.trim()) ||
    null;

  const directUrl =
    (typeof rec.publicUrl === 'string' && rec.publicUrl.trim()) ||
    (typeof rec.url === 'string' && rec.url.trim()) ||
    '';
  if (directUrl) {
    return { url: directUrl, objectKey, assetId };
  }

  const variants =
    rec.variants && typeof rec.variants === 'object' && !Array.isArray(rec.variants)
      ? (rec.variants as Record<string, unknown>)
      : {};
  for (const key of ['1600w', '960w', '720w', 'preview_url', '480w']) {
    const entry = variants[key];
    if (typeof entry === 'string' && entry.trim()) {
      return { url: entry.trim(), objectKey, assetId };
    }
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as Record<string, unknown>).url === 'string'
    ) {
      const candidate = ((entry as Record<string, unknown>).url as string).trim();
      if (candidate) {
        return { url: candidate, objectKey, assetId };
      }
    }
  }

  return { url: '', objectKey, assetId };
}

export function buildSupplierPaymentPayload(input: {
  amountVnd: number;
  paymentType: SupplierPaymentType;
  bankReference: string;
  paymentProofImageUrl?: string | null;
  paymentAdviceUrl?: string | null;
  paymentProofObjectKey?: string | null;
  note?: string | null;
}): RecordSupplierPaymentInput {
  const proofUrl =
    input.paymentProofImageUrl?.trim() ||
    input.paymentAdviceUrl?.trim() ||
    null;
  const adviceUrl =
    input.paymentAdviceUrl?.trim() ||
    input.paymentProofImageUrl?.trim() ||
    null;
  const objectKey = input.paymentProofObjectKey?.trim() || null;
  const cleanNote = input.note?.trim() || undefined;

  return {
    amountVnd: Math.max(1, Math.round(Number(input.amountVnd) || 0)),
    paymentType: input.paymentType ?? SupplierPaymentType.FINAL_SETTLEMENT,
    bankReference: input.bankReference.trim(),
    paymentMethod: 'BANK_TRANSFER',
    paymentAdviceUrl: adviceUrl,
    paymentProofImageUrl: proofUrl,
    ...(objectKey ? { paymentProofObjectKey: objectKey } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
  };
}

// ============================================================================
// 4. ReportsReconciliationTab Server-Pagination Query Builders & Slice Resolver
// ============================================================================

export function normalizePaginationParams(
  page: number,
  limit: number,
  defaultLimit = 20,
): { page: number; limit: number } {
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const rawLimit = Math.floor(Number(limit) || defaultLimit);
  const safeLimit = Math.max(1, Math.min(100, rawLimit));
  return { page: safePage, limit: safeLimit };
}

export function buildReportsAdminOrdersUrl(
  page: number,
  limit: number,
): string {
  const norm = normalizePaginationParams(page, limit, 20);
  return `/api/v1/admin/orders?page=${norm.page}&limit=${norm.limit}`;
}

export function buildReportsAdminRmaUrl(page: number, limit: number): string {
  const norm = normalizePaginationParams(page, limit, 10);
  return `/api/v1/admin/rma?page=${norm.page}&limit=${norm.limit}`;
}

export function buildReportsAdminInventoryLedgerUrl(
  page: number,
  limit: number,
): string {
  const norm = normalizePaginationParams(page, limit, 10);
  return `/api/v1/admin/inventory/ledger?page=${norm.page}&limit=${norm.limit}`;
}

export interface ExtractedServerPage<T> {
  items: T[];
  total: number;
  hasExplicitServerTotal: boolean;
  page: number;
  limit: number;
  totalPages: number;
}

export function extractServerPaginatedPayload<T>(
  data: unknown,
  listKeys: readonly string[],
  requestedPage: number,
  requestedLimit: number,
): ExtractedServerPage<T> {
  const norm = normalizePaginationParams(requestedPage, requestedLimit);
  let items: T[] = [];
  let explicitTotal: number | null = null;

  if (Array.isArray(data)) {
    items = data as T[];
  } else if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const key of listKeys) {
      if (Array.isArray(rec[key])) {
        items = rec[key] as T[];
        break;
      }
    }
    const pagRec =
      rec.pagination &&
      typeof rec.pagination === 'object' &&
      !Array.isArray(rec.pagination)
        ? (rec.pagination as Record<string, unknown>)
        : null;

    const rawTotal =
      pagRec?.total ?? pagRec?.totalCount ?? rec.total ?? rec.totalCount;
    if (
      typeof rawTotal === 'number' &&
      Number.isFinite(rawTotal) &&
      rawTotal >= 0
    ) {
      explicitTotal = Math.floor(rawTotal);
    } else if (typeof rawTotal === 'string' && rawTotal.trim().length > 0) {
      const parsed = Number(rawTotal);
      if (Number.isFinite(parsed) && parsed >= 0) {
        explicitTotal = Math.floor(parsed);
      }
    }
  }

  const hasExplicitServerTotal = explicitTotal !== null;
  const total = hasExplicitServerTotal
    ? Math.max(items.length, explicitTotal ?? 0)
    : items.length;
  const totalPages = Math.max(1, Math.ceil(total / norm.limit));

  return {
    items,
    total,
    hasExplicitServerTotal,
    page: Math.min(norm.page, totalPages),
    limit: norm.limit,
    totalPages,
  };
}

export interface ResolvedDisplayPageSlice<T> {
  visibleItems: T[];
  totalItems: number;
  safePage: number;
  totalPages: number;
}

export function resolveReportsDisplaySlice<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
  serverTotal: number | null,
  hasClientFilterActive = false,
): ResolvedDisplayPageSlice<T> {
  const norm = normalizePaginationParams(page, pageSize);
  const serverAlreadySliced =
    serverTotal !== null && items.length <= norm.limit && !hasClientFilterActive;

  if (serverAlreadySliced) {
    const totalItems = Math.max(items.length, serverTotal);
    const totalPages = Math.max(1, Math.ceil(totalItems / norm.limit));
    const safePage = Math.min(norm.page, totalPages);
    return {
      visibleItems: [...items],
      totalItems,
      safePage,
      totalPages,
    };
  }

  const totalItems =
    !hasClientFilterActive && serverTotal !== null
      ? Math.max(items.length, serverTotal)
      : items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / norm.limit));
  const safePage = Math.min(norm.page, totalPages);
  const start = (safePage - 1) * norm.limit;
  const visibleItems = items.slice(start, start + norm.limit);

  return {
    visibleItems,
    totalItems,
    safePage,
    totalPages,
  };
}
