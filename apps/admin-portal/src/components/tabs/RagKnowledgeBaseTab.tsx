'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import { Role, formatRoleLabelVi } from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch, buildQueryString } from '@/lib/api-client';
import {
  asFiniteNumber as asNullableNumber,
  asRecord,
  foldVietnamese,
  formatDateTimeVi,
  slugifyVi,
} from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import { emitPortalToast } from '../PortalToastBanner';

export interface RagTabNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface RagKnowledgeBaseTabProps {
  roles: readonly Role[];
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: RagTabNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type RagCategoryKey =
  | 'all'
  | 'policy_rma'
  | 'operations_sop'
  | 'fabric_care'
  | 'sizing'
  | 'privacy_tryon'
  | 'general';

interface RagCategoryOption {
  key: Exclude<RagCategoryKey, 'all'>;
  label: string;
  defaultDomain: string;
  uriPrefix: string;
}

const RAG_CATEGORIES: readonly RagCategoryOption[] = [
  {
    key: 'policy_rma',
    label: 'Chính sách Đổi/Trả',
    defaultDomain: 'policy_rma',
    uriPrefix: 'atelier://policies/',
  },
  {
    key: 'operations_sop',
    label: 'Quy trình Kho vận',
    defaultDomain: 'operations_sop',
    uriPrefix: 'atelier://sop/',
  },
  {
    key: 'fabric_care',
    label: 'Bảo quản Vải',
    defaultDomain: 'fabric_care',
    uriPrefix: 'atelier://care/',
  },
  {
    key: 'sizing',
    label: 'Bảng Size',
    defaultDomain: 'sizing',
    uriPrefix: 'atelier://sizing/',
  },
  {
    key: 'privacy_tryon',
    label: 'Quyền riêng tư',
    defaultDomain: 'privacy_tryon',
    uriPrefix: 'atelier://privacy/',
  },
  {
    key: 'general',
    label: 'Câu hỏi khác',
    defaultDomain: 'storefront_service',
    uriPrefix: 'atelier://knowledge/',
  },
] as const;

const RAG_CHANNEL_SCOPE_VI: Record<string, string> = {
  ALL: 'Mọi kênh',
  STOREFRONT: 'Kênh bán hàng',
  ADMIN_INTERNAL: 'Nội bộ quản trị',
};

function formatEmbeddingStatusVi(status: string): string {
  const upper = status.trim().toUpperCase();
  if (upper === 'EMBEDDED' || upper === 'READY') return 'Đã nạp AI';
  if (upper === 'FALLBACK' || upper === 'DETERMINISTIC') return 'Chế độ dự phòng';
  if (upper === 'FAILED' || upper === 'ERROR') return 'Lỗi nạp AI';
  return 'Đang chờ nạp';
}

function formatChannelScopeVi(scope: string): string {
  const upper = scope.trim().toUpperCase();
  return RAG_CHANNEL_SCOPE_VI[upper] ?? scope;
}

function formatUpdatedByVi(actor: string): string {
  const clean = actor.trim();
  if (!clean || clean.toLowerCase() === 'system') return 'Hệ thống';
  return clean;
}

interface RagDocumentItem {
  id: string;
  title: string;
  content: string;
  category: Exclude<RagCategoryKey, 'all'>;
  rawCategory: string;
  domain: string;
  channelScope: string;
  sourceUri: string;
  version: number;
  chunkCount: number;
  isActive: boolean;
  embeddingStatus: string;
  embeddingModel: string;
  updatedBy: string;
  updatedAt: string | null;
}

interface RagRetrievalHitItem {
  id: string;
  title: string;
  sourceUri: string;
  channelScope: string;
  score: number | null;
  snippet: string;
}

interface RagCorpusSummary {
  totalDocuments: number;
  activeDocuments: number;
  totalChunks: number;
  embeddingModel: string;
  embeddingDim: number;
  hnswIndexActive: boolean;
}

interface RagDocFormState {
  id: string | null;
  title: string;
  category: Exclude<RagCategoryKey, 'all'>;
  domain: string;
  sourceUri: string;
  content: string;
}

function asNumber(value: unknown, fallback = 0): number {
  return asNullableNumber(value) ?? fallback;
}

function normalizeCategoryKey(
  rawCategory: unknown,
  rawDomain?: unknown,
): Exclude<RagCategoryKey, 'all'> {
  const combined = foldVietnamese(
    `${String(rawCategory ?? '').trim()} ${String(rawDomain ?? '').trim()}`,
  );

  if (
    combined.includes('policy_rma') ||
    combined.includes('rma') ||
    combined.includes('doi') ||
    combined.includes('tra') ||
    combined.includes('hoan') ||
    combined.includes('policy')
  ) {
    return 'policy_rma';
  }
  if (
    combined.includes('operations_sop') ||
    combined.includes('sop') ||
    combined.includes('kho') ||
    combined.includes('nhap_ai') ||
    combined.includes('media') ||
    combined.includes('operations')
  ) {
    return 'operations_sop';
  }
  if (
    combined.includes('fabric_care') ||
    combined.includes('care') ||
    combined.includes('bao quan') ||
    combined.includes('vai') ||
    combined.includes('giat')
  ) {
    return 'fabric_care';
  }
  if (
    combined.includes('sizing') ||
    combined.includes('size') ||
    combined.includes('co gian') ||
    combined.includes('bang size')
  ) {
    return 'sizing';
  }
  if (
    combined.includes('privacy_tryon') ||
    combined.includes('privacy') ||
    combined.includes('rieng tu') ||
    combined.includes('tryon') ||
    combined.includes('15 phut')
  ) {
    return 'privacy_tryon';
  }
  return 'general';
}

function getCategoryLabel(key: Exclude<RagCategoryKey, 'all'>): string {
  return RAG_CATEGORIES.find((c) => c.key === key)?.label ?? 'Khác';
}

function slugifyUriSegment(input: string): string {
  return slugifyVi(input).slice(0, 48);
}

/**
 * Mirrors PgVectorRagStore's overlapping chunking parameters (maxChunkChars=700, overlapChars=120)
 * so operators get an accurate live chunk preview before saving.
 */
function estimateRagChunks(
  title: string,
  content: string,
  maxChunkChars = 700,
  overlapChars = 120,
): string[] {
  const clean = content.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) {
    return [clean];
  }

  const chunks: string[] = [];
  const step = Math.max(120, maxChunkChars - overlapChars);
  let cursor = 0;

  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + maxChunkChars);
    if (end < clean.length) {
      const slice = clean.slice(cursor, end);
      const sentenceBreak = Math.max(
        slice.lastIndexOf('\n\n'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('\n'),
      );
      if (sentenceBreak > Math.floor(maxChunkChars * 0.45)) {
        end = cursor + sentenceBreak + 1;
      }
    }

    const body = clean.slice(cursor, end).trim();
    if (body) {
      const prefix =
        chunks.length > 0 && title.trim() ? `[${title.trim()}] ` : '';
      chunks.push(`${prefix}${body}`);
    }
    if (end >= clean.length) break;
    cursor = Math.max(cursor + step, end - overlapChars);
    if (chunks.length >= 64) break;
  }

  return chunks;
}

function foldVietnameseForMatch(input: string): string {
  return foldVietnamese(input);
}

function normalizeDocument(raw: Record<string, unknown>): RagDocumentItem {
  const domain = String(raw.domain ?? 'general').trim() || 'general';
  const rawCat = String(raw.category ?? domain).trim() || 'general';
  const category = normalizeCategoryKey(rawCat, domain);
  const versionRaw = asNumber(raw.version, 1);
  const chunkCountRaw = asNumber(
    raw.chunkCount ?? raw.chunksCount ?? raw.totalChunks,
    1,
  );
  const isActive =
    typeof raw.isActive === 'boolean'
      ? raw.isActive
      : typeof raw.is_active === 'boolean'
        ? raw.is_active
        : true;

  const channelScope = (
    String(raw.channelScope ?? raw.channel_scope ?? '').trim() ||
    (domain.includes('sop') || domain.includes('admin') ? 'ADMIN_INTERNAL' : 'ALL')
  ).toUpperCase();

  return {
    id: String(raw.id ?? raw.parentDocId ?? raw.parent_doc_id ?? ''),
    title: String(raw.title ?? 'Tài liệu không tiêu đề'),
    content: String(raw.content ?? raw.snippet ?? ''),
    category,
    rawCategory: rawCat,
    domain,
    channelScope,
    sourceUri: String(raw.sourceUri ?? raw.source_uri ?? ''),
    version: Math.max(1, Math.round(versionRaw)),
    chunkCount: Math.max(1, Math.round(chunkCountRaw)),
    isActive,
    embeddingStatus: String(
      raw.embeddingStatus ?? raw.embedding_status ?? 'EMBEDDED',
    ).toUpperCase(),
    embeddingModel: String(
      raw.embeddingModel ?? raw.embedding_model ?? 'nomic-embed-text',
    ),
    updatedBy: String(raw.updatedBy ?? raw.updated_by ?? 'system'),
    updatedAt:
      typeof raw.updatedAt === 'string'
        ? raw.updatedAt
        : typeof raw.updated_at === 'string'
          ? raw.updated_at
          : null,
  };
}

function parseDocumentsPayload(data: unknown): {
  documents: RagDocumentItem[];
  summary: RagCorpusSummary;
} {
  const root = asRecord(data) ?? {};
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(root.documents)
      ? root.documents
      : Array.isArray(root.items)
        ? root.items
        : [];

  const documents = rawList
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map(normalizeDocument);

  const rawSummary = asRecord(root.summary) ?? asRecord(root.stats) ?? root;

  const activeDocsComputed = documents.filter((d) => d.isActive);
  const totalChunksComputed = activeDocsComputed.reduce(
    (sum, d) => sum + d.chunkCount,
    0,
  );

  const summary: RagCorpusSummary = {
    totalDocuments: Math.max(
      documents.length,
      asNumber(rawSummary.totalDocuments ?? root.totalDocuments, documents.length),
    ),
    activeDocuments: asNumber(
      rawSummary.activeDocuments ?? root.activeDocuments,
      activeDocsComputed.length,
    ),
    totalChunks: asNumber(
      rawSummary.totalChunks ?? root.totalChunks,
      totalChunksComputed,
    ),
    embeddingModel: String(
      rawSummary.embeddingModel ??
        root.embeddingModel ??
        documents[0]?.embeddingModel ??
        'nomic-embed-text',
    ),
    embeddingDim: asNumber(
      rawSummary.embeddingDim ?? root.embeddingDim,
      768,
    ),
    hnswIndexActive: Boolean(
      rawSummary.hnswIndexActive ?? root.hnswIndexActive ?? false,
    ),
  };

  return { documents, summary };
}

export function RagKnowledgeBaseTab({
  roles,
  mfaVerified = false,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: RagKnowledgeBaseTabProps) {
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const canManageRag =
    isSuperAdmin || roles.includes(Role.CATALOG_AI_OPERATOR);
  const canTriggerReindex = canManageRag && (!isSuperAdmin || mfaVerified);

  const [documents, setDocuments] = useState<RagDocumentItem[]>([]);
  const [summary, setSummary] = useState<RagCorpusSummary>({
    totalDocuments: 0,
    activeDocuments: 0,
    totalChunks: 0,
    embeddingModel: 'nomic-embed-text',
    embeddingDim: 768,
    hnswIndexActive: false,
  });

  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Filters
  const [categoryFilter, setCategoryFilter] = useState<RagCategoryKey>('all');
  const [includeInactive, setIncludeInactive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Mutations
  const [reindexing, setReindexing] = useState(false);
  const [confirmDeactivateId, setConfirmDeactivateId] = useState<string | null>(
    null,
  );
  const [busyDocId, setBusyDocId] = useState<string | null>(null);

  // Create / Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [savingDoc, setSavingDoc] = useState(false);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState<RagDocFormState>({
    id: null,
    title: '',
    category: 'policy_rma',
    domain: 'policy_rma',
    sourceUri: '',
    content: '',
  });

  const notify = useCallback(
    (payload: RagTabNotifyPayload) => {
      if (onNotify) {
        onNotify(payload);
      } else {
        emitPortalToast(payload);
      }
    },
    [onNotify],
  );

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);

    const qs = buildQueryString({
      includeInactive: includeInactive ? 'true' : undefined,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/rag/documents${qs}`, {
      timeoutMs: 15_000,
    });

    if (res.ok && res.data) {
      const parsed = parseDocumentsPayload(res.data);
      setDocuments(parsed.documents);
      setSummary(parsed.summary);
    } else {
      setErrorBanner(
        res.error?.message ||
          'Không thể tải danh sách câu hỏi thường gặp và quy chế tư vấn AI.',
      );
    }

    setLoading(false);
  }, [includeInactive]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const filteredDocuments = useMemo(() => {
    const qFolded = foldVietnameseForMatch(searchQuery.trim());
    return documents.filter((doc) => {
      if (!includeInactive && !doc.isActive) {
        return false;
      }
      if (categoryFilter !== 'all' && doc.category !== categoryFilter) {
        return false;
      }
      if (qFolded) {
        const hay = foldVietnameseForMatch(
          `${doc.title} ${doc.content} ${doc.sourceUri} ${doc.domain} ${doc.id}`,
        );
        if (!hay.includes(qFolded)) {
          return false;
        }
      }
      return true;
    });
  }, [documents, includeInactive, categoryFilter, searchQuery]);

  const categoryCounts = useMemo(() => {
    const counts: Record<RagCategoryKey, number> = {
      all: 0,
      policy_rma: 0,
      operations_sop: 0,
      fabric_care: 0,
      sizing: 0,
      privacy_tryon: 0,
      general: 0,
    };
    for (const doc of documents) {
      if (!includeInactive && !doc.isActive) continue;
      counts.all += 1;
      counts[doc.category] = (counts[doc.category] ?? 0) + 1;
    }
    return counts;
  }, [documents, includeInactive]);

  const estimatedChunks = useMemo(
    () => estimateRagChunks(form.title, form.content),
    [form.title, form.content],
  );

  const docsPag = usePagination(filteredDocuments, {
    defaultPageSize: 15,
    resetDeps: [categoryFilter, includeInactive, searchQuery],
  });

  const openCreateModal = () => {
    setFormError(null);
    setForm({
      id: null,
      title: '',
      category: 'policy_rma',
      domain: 'policy_rma',
      sourceUri: '',
      content: '',
    });
    setModalOpen(true);
  };

  const openEditModal = async (doc: RagDocumentItem) => {
    setFormError(null);
    let fullContent = doc.content;

    if (!fullContent || fullContent.length < 40) {
      setLoadingEditId(doc.id);
      const detailRes = await adminFetch<unknown>(
        `/api/v1/admin/rag/documents/${encodeURIComponent(doc.id)}`,
        { timeoutMs: 10_000 },
      );
      setLoadingEditId(null);
      if (detailRes.ok && detailRes.data) {
        const rec = asRecord(detailRes.data);
        const docRec = asRecord(rec?.document) ?? rec;
        if (typeof docRec?.content === 'string' && docRec.content.trim()) {
          fullContent = docRec.content;
        }
      }
    }

    setForm({
      id: doc.id,
      title: doc.title,
      category: doc.category,
      domain: doc.domain,
      sourceUri: doc.sourceUri,
      content: fullContent,
    });
    setModalOpen(true);
  };

  const handleSaveDocument = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const title = form.title.trim();
    const content = form.content.trim();
    const domain = form.domain.trim() || form.category;
    const catMeta = RAG_CATEGORIES.find((c) => c.key === form.category);
    const sourceUri =
      form.sourceUri.trim() ||
      `${catMeta?.uriPrefix ?? 'atelier://knowledge/'}${slugifyUriSegment(title) || 'doc'}-v1`;

    if (!title) {
      setFormError('Vui lòng nhập tiêu đề câu hỏi hoặc quy chế.');
      return;
    }
    if (content.length < 20) {
      setFormError('Nội dung câu trả lời cần tối thiểu 20 ký tự để nạp dữ liệu cho AI.');
      return;
    }

    setSavingDoc(true);
    const isEdit = Boolean(form.id);
    const endpoint = isEdit
      ? `/api/v1/admin/rag/documents/${encodeURIComponent(form.id!)}`
      : '/api/v1/admin/rag/documents';

    const res = await adminFetch<unknown>(endpoint, {
      method: isEdit ? 'PUT' : 'POST',
      timeoutMs: 35_000,
      body: JSON.stringify({
        title,
        category: form.category,
        domain,
        sourceUri,
        content,
      }),
    });

    setSavingDoc(false);
    if (res.ok) {
      setModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'Đã cập nhật câu hỏi / quy chế' : 'Đã thêm câu hỏi / quy chế mới',
        message: isEdit
          ? `Đã nâng phiên bản "${title}", nạp lại cho AI (${estimatedChunks.length} đoạn văn) và làm mới bộ nhớ tư vấn.`
          : `Đã lưu "${title}" (${estimatedChunks.length} đoạn văn) và nạp ngay cho Trợ lý AI.`,
      });
      await loadDocuments();
      onRefreshOverview?.();
    } else {
      setFormError(
        res.error?.message ||
          (isEdit
            ? 'Không thể cập nhật câu hỏi / quy chế này.'
            : 'Không thể lưu câu hỏi / quy chế mới.'),
      );
    }
  };

  const handleDeactivateDocument = async (doc: RagDocumentItem) => {
    setBusyDocId(doc.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rag/documents/${encodeURIComponent(doc.id)}`,
      {
        method: 'DELETE',
        timeoutMs: 20_000,
      },
    );
    setBusyDocId(null);
    setConfirmDeactivateId(null);

    if (res.ok) {
      notify({
        kind: 'info',
        title: 'Đã tạm ẩn câu hỏi / quy chế',
        message: `Đã vô hiệu hóa "${doc.title}" và làm mới bộ nhớ tư vấn của Trợ lý AI.`,
      });
      await loadDocuments();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'Lỗi vô hiệu hóa',
        message: res.error?.message || 'Không thể vô hiệu hóa câu hỏi / quy chế này.',
      });
    }
  };

  const handleReactivateDocument = async (doc: RagDocumentItem) => {
    setBusyDocId(doc.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rag/documents/${encodeURIComponent(doc.id)}`,
      {
        method: 'PUT',
        timeoutMs: 25_000,
        body: JSON.stringify({ isActive: true }),
      },
    );
    setBusyDocId(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'Đã bật lại câu hỏi / quy chế',
        message: `Đã bật lại "${doc.title}" để Trợ lý AI sử dụng khi tư vấn khách.`,
      });
      await loadDocuments();
    } else {
      notify({
        kind: 'error',
        title: 'Lỗi bật lại tài liệu',
        message: res.error?.message || 'Không thể bật lại tài liệu này.',
      });
    }
  };

  const handleReindexCorpus = async () => {
    if (!canTriggerReindex || reindexing) return;
    setReindexing(true);

    const res = await adminFetch<unknown>('/api/v1/admin/rag/reindex', {
      method: 'POST',
      timeoutMs: 65_000,
      body: JSON.stringify({}),
    });

    setReindexing(false);

    if (res.ok) {
      const rec = asRecord(res.data) ?? {};
      const reindexedDocs = asNumber(rec.reindexedDocuments, summary.activeDocuments);
      const reindexedChunks = asNumber(rec.reindexedChunks, summary.totalChunks);
      const durationMs = Math.round(asNumber(rec.durationMs, 0));

      notify({
        kind: 'success',
        title: 'Đã cập nhật lại dữ liệu cho AI',
        message: `Đã nạp đồng bộ ${reindexedDocs} tài liệu (${reindexedChunks} đoạn văn) trong ${durationMs}ms và làm mới bộ nhớ tư vấn.`,
      });
      await loadDocuments();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'Cập nhật dữ liệu AI thất bại',
        message:
          res.error?.message ||
          'Không thể cập nhật lại dữ liệu câu hỏi cho AI lúc này.',
      });
    }
  };

  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const inputCls = darkMode
    ? 'border-white/20 bg-[#17181C] text-[#F4F4F5] placeholder:text-zinc-500 focus:border-white/20'
    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = darkMode
    ? 'border-b border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = darkMode ? 'hover:bg-[#272930]' : 'hover:bg-[var(--adm-surface-subtle)]';

  const getEmbeddingBadgeCls = (status: string): string => {
    if (status === 'EMBEDDED' || status === 'READY') {
      return darkMode
        ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
        : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]';
    }
    if (status === 'FALLBACK' || status === 'DETERMINISTIC') {
      return darkMode
 ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
 : 'border-[var(--adm-border-strong)] bg-[#B45309]/10 text-[var(--adm-text-muted)]';
    }
    if (status === 'FAILED' || status === 'ERROR') {
      return darkMode
        ? 'border-rose-500/45 bg-rose-950/50 text-rose-300'
        : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]';
    }
    return darkMode
      ? 'border-amber-500/45 bg-amber-950/50 text-amber-300'
      : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]';
  };

  return (
    <div data-testid="rag-knowledge-base-tab" className="min-w-0 space-y-4">
      {/* ==================================================================== */}
      {/* 1. Compact ~56px 1-Line Header + Primary Drawer CTA                  */}
      {/* ==================================================================== */}
      <section className={`rounded-2xl border px-5 py-3.5 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-editorial text-2xl font-normal tracking-tight">
                Câu hỏi thường gặp &amp; Dạy AI
              </h2>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${subCardCls}`}
              >
                <strong className="font-semibold">
                  <AnimatedTelemetryNumber value={summary.activeDocuments} />
                </strong>
                <span>/</span>
                <AnimatedTelemetryNumber value={summary.totalDocuments} />
                <span>bài đang bật</span>
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${subCardCls}`}
              >
                <strong className="font-semibold">
                  <AnimatedTelemetryNumber value={summary.totalChunks} />
                </strong>
                <span>đoạn văn</span>
              </span>
              <span
                data-testid="rag-hnsw-badge"
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                  summary.hnswIndexActive
                    ? darkMode
                      ? 'border-emerald-400/45 bg-emerald-500/15 text-emerald-300'
                      : 'border-emerald-600/35 bg-emerald-500/12 text-emerald-700'
                    : subCardCls
                }`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                {summary.hnswIndexActive
                  ? 'Đã đồng bộ AI'
                  : 'Sẵn sàng tư vấn'}
              </span>
            </div>
            <p className={`mt-0.5 truncate text-xs ${mutedCls}`}>
              Soạn câu hỏi thường gặp, chính sách đổi trả 14 ngày, bảo hành 365 ngày &amp; bảng size để Trợ lý AI trả lời khách hàng nhất quán.
            </p>
            <div className="mt-1.5 max-w-xs">
              <LiveStreamProgressBar
                percent={
                  summary.totalDocuments > 0
                    ? Math.round(
                        (summary.activeDocuments / summary.totalDocuments) * 100,
                      )
                    : 0
                }
                tone="emerald"
                height="xs"
                isDark={darkMode}
                ariaLabel="Tỷ lệ câu hỏi và quy chế đang bật cho AI"
              />
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadDocuments()}
              disabled={loading}
              className={`rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                darkMode
                  ? 'border-[var(--adm-border-strong)] text-[#F4F4F5] hover:bg-[#272930]'
                  : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]'
              }`}
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>

            {canManageRag ? (
              <button
                type="button"
                data-testid="rag-reindex-btn"
                onClick={() => void handleReindexCorpus()}
                disabled={reindexing || !canTriggerReindex}
                title={
                  !canTriggerReindex
                    ? `${formatRoleLabelVi(Role.SUPER_ADMIN)} cần xác thực 2 lớp trước khi cập nhật lại dữ liệu cho AI`
                    : 'Nạp lại toàn bộ câu hỏi & quy chế đang bật cho Trợ lý AI'
                }
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                  darkMode
                    ? 'border-white/20 bg-[#202227] text-[#F4F4F5] hover:bg-[#272930]'
                    : 'border-[var(--adm-border-strong)] bg-amber-500/10 text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                }`}
              >
                <span>
                  {reindexing
                    ? 'Đang cập nhật dữ liệu AI...'
                    : 'Cập nhật lại dữ liệu cho AI'}
                </span>
              </button>
            ) : null}

            {canManageRag ? (
              <button
                type="button"
                data-testid="rag-create-doc-btn"
                onClick={openCreateModal}
                className={`rounded-xl px-4 py-2 text-xs font-semibold transition-opacity hover:opacity-90 ${
                  darkMode
                    ? 'bg-white text-[#111111]'
                    : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                }`}
              >
                + Thêm câu hỏi / quy chế mới
              </button>
            ) : null}
          </div>
        </div>

        {errorBanner ? (
          <div
            role="alert"
            className={`mt-3 rounded-xl border px-3.5 py-2.5 text-xs ${
              darkMode
                ? 'border-rose-500/45 bg-rose-500/15 text-rose-200'
                : 'border-rose-500/35 bg-rose-500/12 text-rose-700'
            }`}
          >
            {errorBanner}
          </div>
        ) : null}
      </section>

      {/* ==================================================================== */}
      {/* 2. FAQ / Policy Table FIRST (Search + Category Filter + Pagination)  */}
      {/* ==================================================================== */}
      <section className={`rounded-2xl border p-4 sm:p-5 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { key: 'all' as const, label: 'Tất cả' },
                ...RAG_CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
              ] as const
            ).map((tab) => {
              const active = categoryFilter === tab.key;
              const count = categoryCounts[tab.key] ?? 0;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setCategoryFilter(tab.key)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? darkMode
                        ? 'border-white bg-white text-[#111111]'
                        : 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : darkMode
                        ? 'border-white/10 bg-[#202227] text-[#A1A1AA] hover:border-white/20'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-border-strong)]'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`adm-tabular rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                      active
                        ? darkMode
                          ? 'bg-black/10 text-[#111111]'
                          : 'bg-white/20 text-white'
                        : darkMode
                          ? 'bg-[#17181C] text-[#A1A1AA]'
                          : 'bg-white text-[var(--adm-text-muted)]'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              data-testid="rag-doc-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm câu hỏi, nội dung quy chế..."
              className={`w-56 rounded-full border px-3.5 py-1.5 text-xs outline-none transition-colors sm:w-64 ${inputCls}`}
            />

            <label
              className={`inline-flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-[11px] font-medium ${subCardCls}`}
            >
              <input
                type="checkbox"
                data-testid="rag-include-inactive-toggle"
                checked={includeInactive}
                onChange={(e) => setIncludeInactive(e.target.checked)}
                className="accent-[#111111]"
              />
              <span>Hiện bài đã tạm ẩn</span>
            </label>
          </div>
        </div>

        {/* Corpus Table */}
        {loading && documents.length === 0 ? (
          <div className={`mt-4 rounded-2xl border p-8 text-center text-xs ${subCardCls}`}>
            Đang tải danh sách câu hỏi thường gặp &amp; quy chế AI...
          </div>
        ) : filteredDocuments.length === 0 ? (
          <div className={`mt-4 rounded-2xl border p-8 text-center text-xs ${subCardCls}`}>
            <p className="font-medium">Không có câu hỏi hoặc quy chế nào khớp bộ lọc hiện tại.</p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              Hãy thử đổi nhóm chủ đề hoặc nhấn &ldquo;+ Thêm câu hỏi / quy chế mới&rdquo; ở góc trên để dạy thêm cho AI.
            </p>
          </div>
        ) : (
          <div className="mt-3.5 overflow-hidden rounded-2xl border border-[var(--adm-border)]">
            <div className="overflow-x-auto w-full">
              <table className="w-full min-w-[740px] border-collapse text-left text-xs">
                <thead>
                  <tr className={tableHeadCls}>
                    <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Câu hỏi / Quy chế tư vấn
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Nhóm chủ đề
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Phiên bản
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-center text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Số đoạn văn
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Trạng thái nạp AI
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Cập nhật
                    </th>
                    <th className="whitespace-nowrap px-4 py-3 text-right text-[10px] font-semibold uppercase tracking-[0.12em]">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {docsPag.paginatedItems.map((doc) => (
                    <tr
                      key={doc.id}
                      data-testid={`rag-doc-row-${doc.id}`}
                      className={`transition-colors ${rowHoverCls} ${
                        !doc.isActive ? 'opacity-65' : ''
                      }`}
                    >
                      <td className="max-w-[300px] px-4 py-3 align-top">
                        <p className="max-w-[280px] truncate font-semibold leading-snug" title={doc.title}>
                          {doc.title}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span
                            data-testid={`rag-doc-scope-${doc.id}`}
                            className="inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--adm-text)]"
                          >
                            {formatChannelScopeVi(doc.channelScope)}
                          </span>
                          {doc.content ? (
                            <span
                              className={`max-w-[210px] truncate text-[11px] ${mutedCls}`}
                              title={doc.content}
                            >
                              {doc.content}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${
                            darkMode
                              ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
                              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          {getCategoryLabel(doc.category)}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                        <div className="flex flex-col items-start gap-1">
                          <span className="adm-tabular rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--adm-surface)]">
                            Bản {doc.version}
                          </span>
                          <span
                            className={`text-[10px] font-medium ${
                              doc.isActive
                                ? darkMode
                                  ? 'text-emerald-300'
                                  : 'text-[#15803D]'
                                : mutedCls
                            }`}
                          >
                            {doc.isActive ? '● Đang bật' : '○ Đã tạm ẩn'}
                          </span>
                        </div>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 text-center align-top tabular-nums">
                        <span className="adm-tabular font-mono text-xs font-semibold">
                          {doc.chunkCount}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getEmbeddingBadgeCls(doc.embeddingStatus)}`}
                        >
                          {formatEmbeddingStatusVi(doc.embeddingStatus)}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                        <p className="max-w-[135px] truncate text-[11px] font-medium" title={formatUpdatedByVi(doc.updatedBy)}>
                          {formatUpdatedByVi(doc.updatedBy)}
                        </p>
                        <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                          {formatDateTimeVi(doc.updatedAt)}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                        {canManageRag ? (
                          <div className="flex shrink-0 items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={loadingEditId === doc.id || busyDocId === doc.id}
                              onClick={() => void openEditModal(doc)}
                              className={`whitespace-nowrap rounded-full border px-3 py-1 text-[10.5px] transition-colors disabled:opacity-50 ${
                                darkMode
                                  ? 'border-[var(--adm-border-strong)] text-[#F4F4F5] hover:border-white hover:bg-[#272930]'
                                  : 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                              }`}
                            >
                              {loadingEditId === doc.id ? 'Đang mở...' : 'Chỉnh sửa'}
                            </button>

                            {doc.isActive ? (
                              confirmDeactivateId === doc.id ? (
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={busyDocId === doc.id}
                                    onClick={() => void handleDeactivateDocument(doc)}
                                    className="whitespace-nowrap rounded-full bg-[#C81E1E] px-2.5 py-1 text-[10px] font-semibold text-white"
                                  >
                                    {busyDocId === doc.id ? '...' : 'Xác nhận'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeactivateId(null)}
                                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-1 text-[10px]"
                                  >
                                    Hủy
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeactivateId(doc.id)}
                                  className={`whitespace-nowrap rounded-full border px-3 py-1 text-[10.5px] transition-colors ${
                                    darkMode
                                      ? 'border-rose-400/45 text-rose-300 hover:bg-rose-950/40'
                                      : 'border-[#C81E1E]/35 text-[#C81E1E] hover:bg-[#C81E1E]/10'
                                  }`}
                                >
                                  Tạm ẩn
                                </button>
                              )
                            ) : (
                              <button
                                type="button"
                                disabled={busyDocId === doc.id}
                                onClick={() => void handleReactivateDocument(doc)}
                                className={`whitespace-nowrap rounded-full border px-3 py-1 text-[10.5px] transition-colors disabled:opacity-50 ${
                                  darkMode
                                    ? 'border-emerald-400/45 text-emerald-300 hover:bg-emerald-950/40'
                                    : 'border-[#15803D]/35 text-[#15803D] hover:bg-[#15803D]/10'
                                }`}
                              >
                                {busyDocId === doc.id ? '...' : 'Bật lại'}
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className={`text-[10.5px] ${mutedCls}`}>
                            Chỉ xem
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={docsPag.page}
              pageSize={docsPag.pageSize}
              totalItems={docsPag.totalItems}
              onPageChange={docsPag.setPage}
              onPageSizeChange={docsPag.setPageSize}
              pageSizeOptions={docsPag.pageSizeOptions}
              itemLabel="câu hỏi & quy chế"
              loading={loading}
            />
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* 3. Compact AI Question Probe (Below Table)                           */}
      {/* ==================================================================== */}
      <RagTestRetrievalSandbox
        darkMode={darkMode}
        cardCls={cardCls}
        subCardCls={subCardCls}
        inputCls={inputCls}
        mutedCls={mutedCls}
      />

      {/* ==================================================================== */}
      {/* 4. Slide-Over Create / Edit FAQ & Policy Drawer                      */}
      {/* ==================================================================== */}
      <AdminModalShell
        open={modalOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        ariaLabel={
          form.id
            ? 'Chỉnh sửa câu hỏi hoặc quy chế tư vấn AI'
            : 'Thêm câu hỏi hoặc quy chế tư vấn mới'
        }
        title={
          form.id
            ? 'Chỉnh sửa câu hỏi / quy chế tư vấn'
            : 'Thêm câu hỏi / quy chế mới cho AI'
        }
        headerExtra={
          <p className={`mt-1 text-xs ${mutedCls}`}>
            Khi bấm lưu, hệ thống sẽ tự động chia đoạn văn và nạp ngay cho Trợ lý AI sử dụng trên mọi kênh tư vấn.
          </p>
        }
        onClose={() => setModalOpen(false)}
        onSubmit={handleSaveDocument}
        cancelLabel="Hủy"
        submitLabel={form.id ? 'Lưu phiên bản mới' : 'Lưu & Nạp cho AI'}
        submittingLabel="Đang lưu & nạp cho AI..."
        submitting={savingDoc}
        submitTestId="rag-form-submit-btn"
      >
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {formError ? (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
            >
              {formError}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-xs sm:col-span-2">
              <span className="font-medium">Tiêu đề câu hỏi hoặc quy chế *</span>
              <input
                type="text"
                required
                data-testid="rag-form-title"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="VD: Chính sách Đổi size tận nhà 14 ngày & Bảo hành 365 ngày"
                className={`mt-1.5 w-full rounded-xl border px-3.5 py-2.5 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className="font-medium">Nhóm chủ đề *</span>
              <select
                data-testid="rag-form-category"
                value={form.category}
                onChange={(e) => {
                  const nextCat = e.target.value as Exclude<RagCategoryKey, 'all'>;
                  const catMeta = RAG_CATEGORIES.find((c) => c.key === nextCat);
                  setForm((prev) => ({
                    ...prev,
                    category: nextCat,
                    domain: prev.id
                      ? prev.domain
                      : (catMeta?.defaultDomain ?? nextCat),
                  }));
                }}
                className={`mt-1.5 w-full rounded-xl border px-3.5 py-2.5 text-xs outline-none ${inputCls}`}
              >
                {RAG_CATEGORIES.map((cat) => (
                  <option key={cat.key} value={cat.key}>
                    {cat.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className="font-medium">Phân nhóm nghiệp vụ *</span>
              <input
                type="text"
                required
                data-testid="rag-form-domain"
                value={form.domain}
                onChange={(e) => setForm({ ...form, domain: e.target.value })}
                placeholder="VD: Đổi trả, Kho vận, Bảng size..."
                className={`mt-1.5 w-full rounded-xl border px-3.5 py-2.5 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs sm:col-span-2">
              <span className="font-medium">
                Mã tham chiếu tài liệu (tùy chọn — để trống sẽ tự tạo theo tiêu đề)
              </span>
              <input
                type="text"
                data-testid="rag-form-source-uri"
                value={form.sourceUri}
                onChange={(e) =>
                  setForm({ ...form, sourceUri: e.target.value })
                }
                placeholder="VD: quy-che-doi-size-14-ngay"
                className={`mt-1.5 w-full rounded-xl border px-3.5 py-2.5 text-xs outline-none ${inputCls}`}
              />
            </label>

            <div className="sm:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="rag-form-content" className="text-xs font-medium">
                  Nội dung câu trả lời / quy định chi tiết *
                </label>
                <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
                  <span className={mutedCls}>
                    {form.content.trim().length} ký tự
                  </span>
                  <span
                    data-testid="rag-chunk-estimate"
                    className={`rounded-full border px-2.5 py-0.5 font-semibold ${
                      darkMode
                        ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
                        : 'border-[var(--adm-border-strong)] bg-amber-500/10 text-[var(--adm-text)]'
                    }`}
                  >
                    Ước tính: {estimatedChunks.length} đoạn văn
                  </span>
                </div>
              </div>

              <textarea
                id="rag-form-content"
                data-testid="rag-form-content"
                required
                rows={11}
                value={form.content}
                onChange={(e) =>
                  setForm({ ...form, content: e.target.value })
                }
                placeholder="Nhập rõ điều kiện áp dụng, thời hạn, mức phí hoặc hướng dẫn chi tiết bằng tiếng Việt để Trợ lý AI trích dẫn chính xác khi tư vấn khách..."
                className={`mt-1.5 w-full rounded-2xl border px-3.5 py-3 text-xs leading-relaxed outline-none ${inputCls}`}
              />

              {estimatedChunks.length > 1 ? (
                <div className={`mt-2.5 rounded-2xl border p-3 ${subCardCls}`}>
                  <p className="text-[11px] font-semibold">
                    Xem trước số đoạn văn AI sẽ ghi nhớ:
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {estimatedChunks.map((chunk, idx) => (
                      <span
                        key={idx}
                        className={`rounded-lg border px-2 py-0.5 text-[10.5px] tabular-nums ${
                          darkMode
                            ? 'border-white/10 bg-[#17181C] text-[#A1A1AA]'
                            : 'border-[var(--adm-border)] bg-white text-[var(--adm-text-muted)]'
                        }`}
                      >
                        Đoạn #{idx + 1}: {chunk.length} ký tự
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </AdminModalShell>
    </div>
  );
}

function RagTestRetrievalSandbox({
  darkMode,
  cardCls,
  subCardCls,
  inputCls,
  mutedCls,
}: {
  darkMode: boolean;
  cardCls: string;
  subCardCls: string;
  inputCls: string;
  mutedCls: string;
}) {
  const [query, setQuery] = useState('');
  const [testing, setTesting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hits, setHits] = useState<RagRetrievalHitItem[] | null>(null);

  const handleRunRetrieval = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    setTesting(true);
    setErrorMsg(null);
    const res = await adminFetch<unknown>('/api/v1/admin/rag/test-retrieval', {
      method: 'POST',
      body: JSON.stringify({ query: q, topK: 3 }),
    });
    setTesting(false);
    if (!res.ok) {
      setHits(null);
      setErrorMsg(
        res.error?.message ||
          'Không thể chạy thử câu hỏi với Trợ lý AI lúc này.',
      );
      return;
    }
    const root = asRecord(res.data) ?? {};
    const rawList = Array.isArray(res.data)
      ? res.data
      : Array.isArray(root.results)
        ? root.results
        : Array.isArray(root.chunks)
          ? root.chunks
          : Array.isArray(root.matches)
            ? root.matches
            : Array.isArray(root.items)
              ? root.items
              : [];
    const normalized = rawList
      .slice(0, 5)
      .map((entry, idx): RagRetrievalHitItem => {
        const rec = asRecord(entry) ?? {};
        const scoreVal = asNullableNumber(
          rec.score ?? rec.similarity ?? rec.cosineSimilarity,
        );
        return {
          id: String(rec.id ?? rec.chunkId ?? `hit-${idx}`),
          title: String(rec.title ?? rec.docTitle ?? 'Đoạn quy chế khớp'),
          sourceUri: String(rec.sourceUri ?? rec.source_uri ?? ''),
          channelScope: String(
            rec.channelScope ?? rec.channel_scope ?? 'ALL',
          ).toUpperCase(),
          score: scoreVal,
          snippet: String(rec.content ?? rec.snippet ?? rec.text ?? ''),
        };
      });
    setHits(normalized);
  };

  return (
    <section
      data-testid="rag-test-retrieval-panel"
      className={`rounded-2xl border p-4 sm:p-5 ${cardCls}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">
            Kiểm tra thử câu trả lời của AI
          </h3>
          <p className={`text-[11px] ${mutedCls}`}>
            Nhập thử một câu hỏi của khách để xem AI đang lấy đúng quy chế nào ra tư vấn.
          </p>
        </div>
        <form
          onSubmit={handleRunRetrieval}
          className="flex flex-1 flex-wrap items-center justify-end gap-2"
        >
          <input
            type="text"
            data-testid="rag-test-retrieval-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Nhập câu hỏi khách hàng (VD: Chính sách đổi size trong 14 ngày cần điều kiện gì?)..."
            className={`min-w-[260px] flex-1 rounded-full border px-4 py-1.5 text-xs outline-none ${inputCls}`}
          />
          <button
            type="submit"
            data-testid="rag-test-retrieval-btn"
            disabled={testing || !query.trim()}
            className={`shrink-0 whitespace-nowrap rounded-full px-4 py-1.5 text-xs font-semibold disabled:opacity-50 ${
              darkMode
                ? 'bg-white text-[#111111]'
                : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
            }`}
          >
            {testing ? 'Đang kiểm tra...' : 'Kiểm tra 3 đoạn khớp nhất'}
          </button>
        </form>
      </div>

      {errorMsg ? (
        <p className="mt-3 text-xs text-[#C81E1E] dark:text-rose-300">
          {errorMsg}
        </p>
      ) : null}

      {hits ? (
        hits.length === 0 ? (
          <p className={`mt-3 text-xs ${mutedCls}`}>
            Chưa có quy chế nào khớp với câu hỏi này. Bạn có thể bấm &ldquo;+ Thêm câu hỏi / quy chế mới&rdquo; ở trên để bổ sung.
          </p>
        ) : (
          <div className="mt-3 grid gap-2.5 md:grid-cols-3">
            {hits.map((hit) => (
              <article
                key={hit.id}
                className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="max-w-[180px] truncate font-semibold" title={hit.title}>
                    {hit.title}
                  </span>
                  <div className="flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums">
                    <span className="rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5">
                      {formatChannelScopeVi(hit.channelScope)}
                    </span>
                    {hit.score !== null ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-bold text-emerald-700 dark:text-emerald-300">
                        Khớp {(hit.score * 100).toFixed(0)}%
                      </span>
                    ) : null}
                  </div>
                </div>
                <p className="mt-1.5 line-clamp-3 text-[11px] leading-relaxed">
                  {hit.snippet}
                </p>
              </article>
            ))}
          </div>
        )
      ) : null}
    </section>
  );
}
