'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  EditorialArticleStatus,
  EditorialBlockType,
  MediaAssetType,
  type EditorialArticleDto,
  type EditorialBlock,
  type LookbookHotspot,
  type MediaAssetDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  adminFetch,
  extractList,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import {
  formatDateTimeVi,
  slugifyVi,
  toIsoOrNull,
  toLocalDtInput,
} from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';

export interface EditorialSubPanelNotify {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface CampaignSelectOption {
  id: string;
  slug: string;
  name: string;
  status: string;
}


function clampPct(val: number): number {
  return Math.round(Math.min(100, Math.max(0, val)) * 10) / 10;
}

const formatVnDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'fullVn' });

function resolveUploadedUrl(
  asset: (MediaAssetDto & { url?: string; assetId?: string }) | null,
): { url: string; assetId: string | null } {
  if (!asset) return { url: '', assetId: null };
  const direct = asset.publicUrl || asset.url;
  if (direct) return { url: direct, assetId: asset.id || asset.assetId || null };
  const variants = asset.variants ?? {};
  for (const key of ['1600w', '960w', '720w', 'preview_url', '480w']) {
    const entry = variants[key];
    if (typeof entry === 'string') {
      return { url: entry, assetId: asset.id || asset.assetId || null };
    }
    if (entry && typeof entry === 'object' && 'url' in entry) {
      return { url: entry.url, assetId: asset.id || asset.assetId || null };
    }
  }
  return { url: '', assetId: asset.id || asset.assetId || null };
}

async function uploadMediaFormData(
  file: File,
  assetType: MediaAssetType,
): Promise<{ ok: boolean; url: string; assetId: string | null; error?: string }> {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('assetType', assetType);
  const res = await adminFetch<MediaAssetDto & { url?: string; assetId?: string }>(
    '/api/v1/admin/media/upload',
    {
      method: 'POST',
      timeoutMs: 60_000,
      body: fd,
    },
  );
  if (!res.ok || !res.data) {
    return {
      ok: false,
      url: '',
      assetId: null,
      error: res.error?.message || 'Tải tệp lên kho lưu trữ ảnh thất bại.',
    };
  }
  const resolved = resolveUploadedUrl(res.data);
  if (!resolved.url) {
    return {
      ok: false,
      url: '',
      assetId: resolved.assetId,
      error: 'Kho lưu trữ ảnh không trả về đường dẫn hiển thị.',
    };
  }
  return { ok: true, url: resolved.url, assetId: resolved.assetId };
}

// ============================================================================
// 1. Shoppable Lookbook & Editorial Articles Publisher (editorial_articles)
// ============================================================================

interface ArticleHotspotDraft {
  localId: string;
  productId: string;
  pinXPct: number;
  pinYPct: number;
  labelVi: string;
}

interface ArticleBlockDraft {
  localId: string;
  type: EditorialBlockType;
  headingVi: string;
  bodyVi: string;
  imageUrl: string;
  videoUrl: string;
  captionVi: string;
  ctaLabel: string;
  ctaUrl: string;
}

interface ArticleFormState {
  id: string | null;
  title: string;
  slug: string;
  summary: string;
  campaignId: string;
  autoExpireWithCampaign: boolean;
  status: EditorialArticleStatus;
  publishAt: string;
  unpublishAt: string;
  coverImageUrl: string;
  coverVideoUrl: string;
  seoTitle: string;
  seoDescription: string;
  embeddedProductIds: string[];
  blocks: ArticleBlockDraft[];
  hotspots: ArticleHotspotDraft[];
}

const EMPTY_ARTICLE_FORM: ArticleFormState = {
  id: null,
  title: '',
  slug: '',
  summary: '',
  campaignId: '',
  autoExpireWithCampaign: false,
  status: EditorialArticleStatus.DRAFT,
  publishAt: '',
  unpublishAt: '',
  coverImageUrl: '',
  coverVideoUrl: '',
  seoTitle: '',
  seoDescription: '',
  embeddedProductIds: [],
  blocks: [
    {
      localId: 'blk-init-1',
      type: EditorialBlockType.RICH_TEXT,
      headingVi: 'Câu chuyện Chất liệu & Phom dáng',
      bodyVi: '',
      imageUrl: '',
      videoUrl: '',
      captionVi: '',
      ctaLabel: '',
      ctaUrl: '',
    },
  ],
  hotspots: [],
};

const BLOCK_TYPE_LABEL: Record<EditorialBlockType, string> = {
  [EditorialBlockType.HERO_TEXT]: 'Tiêu đề mở màn',
  [EditorialBlockType.RICH_TEXT]: 'Đoạn văn biên tập',
  [EditorialBlockType.QUOTE]: 'Trích dẫn nhà thiết kế',
  [EditorialBlockType.IMAGE_FULL]: 'Ảnh toàn khổ',
  [EditorialBlockType.VIDEO_EMBED]: 'Video nhúng',
  [EditorialBlockType.LOOKBOOK_SHOPPABLE]: 'Ảnh Lookbook mua sắm',
  [EditorialBlockType.PRODUCT_GRID]: 'Lưới sản phẩm nhúng',
  [EditorialBlockType.CTA_BANNER]: 'Khối nút kêu gọi hành động',
};

const ARTICLE_STATUS_LABELS_VI: Record<EditorialArticleStatus, string> = {
  [EditorialArticleStatus.PUBLISHED]: 'Đang hiển thị',
  [EditorialArticleStatus.SCHEDULED]: 'Đã lên lịch',
  [EditorialArticleStatus.DRAFT]: 'Bản nháp',
  [EditorialArticleStatus.EXPIRED]: 'Đã kết thúc',
  [EditorialArticleStatus.ARCHIVED]: 'Lưu trữ',
};

const CAMPAIGN_STATUS_LABELS_VI: Record<string, string> = {
  ACTIVE: 'Đang chạy',
  SCHEDULED: 'Đã lên lịch',
  PAUSED: 'Tạm dừng',
  DRAFT: 'Bản nháp',
  ENDED: 'Đã kết thúc',
  EXPIRED: 'Đã kết thúc',
};

export interface EditorialArticlesPublisherPanelProps {
  products: readonly ProductSpuDto[];
  canWrite: boolean;
  darkMode: boolean;
  onNotify: (payload: EditorialSubPanelNotify) => void;
}

export function EditorialArticlesPublisherPanel({
  products,
  canWrite,
  darkMode,
  onNotify,
}: EditorialArticlesPublisherPanelProps) {
  const [articles, setArticles] = useState<EditorialArticleDto[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSelectOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'ALL' | EditorialArticleStatus>('ALL');
  const [campaignFilter, setCampaignFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  const [editorOpen, setEditorOpen] = useState(false);
  const [form, setForm] = useState<ArticleFormState>(EMPTY_ARTICLE_FORM);
  const [saving, setSaving] = useState(false);
  const [savingHotspots, setSavingHotspots] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [isDraggingCover, setIsDraggingCover] = useState(false);
  const [spuSearch, setSpuSearch] = useState('');

  // Interactive Hotspot Dragging on Article Cover
  const hotspotCanvasRef = useRef<HTMLDivElement | null>(null);
  const [selectedHotspotId, setSelectedHotspotId] = useState<string | null>(null);
  const [draggingHotspotId, setDraggingHotspotId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    const [artRes, campRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/editorial-articles?limit=200'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
    ]);
    if (artRes.ok) {
      setArticles(extractList<EditorialArticleDto>(artRes.data, ['items', 'articles', 'list']));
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
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const campaignNameById = useMemo(() => {
    const map = new Map<string, string>();
    campaigns.forEach((c) => map.set(c.id, c.name));
    return map;
  }, [campaigns]);

  const productById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    products.forEach((p) => map.set(p.id, p));
    return map;
  }, [products]);

  const filteredArticles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return articles.filter((a) => {
      if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
      if (campaignFilter !== 'ALL' && (a.campaignId ?? '') !== campaignFilter) return false;
      if (q) {
        const hay = `${a.title} ${a.slug} ${a.summary ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [articles, statusFilter, campaignFilter, searchQuery]);

  const articlesPag = usePagination(filteredArticles, {
    defaultPageSize: 10,
    resetDeps: [statusFilter, campaignFilter, searchQuery],
  });

  const filteredSpus = useMemo(() => {
    const q = spuSearch.trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) =>
      `${p.name} ${p.slug} ${p.categorySlug}`.toLowerCase().includes(q),
    );
  }, [products, spuSearch]);

  const spuPickerPag = usePagination(filteredSpus, {
    defaultPageSize: 10,
    resetDeps: [spuSearch, editorOpen],
  });

  const openCreateArticle = () => {
    setForm({
      ...EMPTY_ARTICLE_FORM,
      blocks: [
        {
          localId: `blk-${Date.now()}`,
          type: EditorialBlockType.RICH_TEXT,
          headingVi: 'Góc nhìn Biên tập Atelier',
          bodyVi: '',
          imageUrl: '',
          videoUrl: '',
          captionVi: '',
          ctaLabel: '',
          ctaUrl: '',
        },
      ],
    });
    setSelectedHotspotId(null);
    setSpuSearch('');
    setEditorOpen(true);
  };

  const openEditArticle = (article: EditorialArticleDto) => {
    const mappedBlocks: ArticleBlockDraft[] = (article.blocks ?? []).map(
      (b: EditorialBlock, idx: number) => ({
        localId: b.id || `blk-${idx}-${Date.now()}`,
        type: b.type,
        headingVi: b.headingVi ?? '',
        bodyVi: b.bodyVi ?? '',
        imageUrl: b.imageUrl ?? '',
        videoUrl: b.videoUrl ?? '',
        captionVi: b.captionVi ?? '',
        ctaLabel: b.ctaLabel ?? '',
        ctaUrl: b.ctaUrl ?? '',
      }),
    );
    const mappedHotspots: ArticleHotspotDraft[] = (article.hotspots ?? []).map(
      (h: LookbookHotspot, idx: number) => ({
        localId: h.id || `hs-${idx}-${Date.now()}`,
        productId: h.productId,
        pinXPct: clampPct(Number(h.pinXPct ?? 50)),
        pinYPct: clampPct(Number(h.pinYPct ?? 50)),
        labelVi: h.labelVi ?? h.label ?? '',
      }),
    );
    setForm({
      id: article.id,
      title: article.title,
      slug: article.slug,
      summary: article.summary ?? '',
      campaignId: article.campaignId ?? '',
      autoExpireWithCampaign: Boolean(article.autoExpireWithCampaign),
      status: article.status,
      publishAt: toLocalDtInput(article.publishAt),
      unpublishAt: toLocalDtInput(article.unpublishAt),
      coverImageUrl: article.coverImageUrl ?? '',
      coverVideoUrl: article.coverVideoUrl ?? '',
      seoTitle: article.seoTitle ?? '',
      seoDescription: article.seoDescription ?? '',
      embeddedProductIds: [...(article.embeddedProductIds ?? [])],
      blocks: mappedBlocks,
      hotspots: mappedHotspots,
    });
    setSelectedHotspotId(mappedHotspots[0]?.localId ?? null);
    setSpuSearch('');
    setEditorOpen(true);
  };

  const handleCoverUpload = async (file: File | undefined, isVideo = false) => {
    if (!file) return;
    const key = isVideo ? 'coverVideo' : 'coverImage';
    setUploadingKey(key);
    const result = await uploadMediaFormData(
      file,
      isVideo ? MediaAssetType.HERO_VIDEO : MediaAssetType.EDITORIAL_PHOTO,
    );
    setUploadingKey(null);
    if (result.ok) {
      setForm((prev) =>
        isVideo
          ? { ...prev, coverVideoUrl: result.url }
          : { ...prev, coverImageUrl: result.url },
      );
      onNotify({
        kind: 'success',
        title: 'TẢI ẢNH BÌA THÀNH CÔNG',
        message: `Đã lưu ${file.name} vào kho lưu trữ ảnh và gắn vào bài viết.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẢI LÊN THẤT BẠI',
        message: result.error || 'Không thể tải tệp lên kho lưu trữ ảnh.',
      });
    }
  };

  const handleCoverDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDraggingCover(false);
    if (!canWrite) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    const isVideo = file.type.startsWith('video/');
    void handleCoverUpload(file, isVideo);
  };

  const handleBlockImageUpload = async (blockLocalId: string, file: File | undefined) => {
    if (!file) return;
    setUploadingKey(`block-${blockLocalId}`);
    const isVideo = file.type.startsWith('video/');
    const result = await uploadMediaFormData(
      file,
      isVideo ? MediaAssetType.HERO_VIDEO : MediaAssetType.EDITORIAL_PHOTO,
    );
    setUploadingKey(null);
    if (result.ok) {
      setForm((prev) => ({
        ...prev,
        blocks: prev.blocks.map((b) =>
          b.localId === blockLocalId
            ? isVideo
              ? { ...b, videoUrl: result.url }
              : { ...b, imageUrl: result.url }
            : b,
        ),
      }));
      onNotify({
        kind: 'success',
        title: 'TẢI TỆP NỘI DUNG THÀNH CÔNG',
        message: `Đã gắn ${file.name} vào khối nội dung.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẢI TỆP NỘI DUNG THẤT BẠI',
        message: result.error || 'Không thể tải tệp lên kho lưu trữ ảnh.',
      });
    }
  };

  // Interactive Hotspot Canvas on Cover Image
  const handleHotspotCanvasClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!canWrite || draggingHotspotId || !hotspotCanvasRef.current) return;
    if ((event.target as HTMLElement).closest('[data-article-hotspot="true"]')) return;
    const rect = hotspotCanvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = clampPct(((event.clientX - rect.left) / rect.width) * 100);
    const yPct = clampPct(((event.clientY - rect.top) / rect.height) * 100);
    const defaultProd =
      productById.get(form.embeddedProductIds[0] ?? '') ?? products[0] ?? null;
    const nextId = `hs-${Date.now()}-${String(form.hotspots.length + 1).padStart(3, '0')}`;
    const nextPin: ArticleHotspotDraft = {
      localId: nextId,
      productId: defaultProd?.id ?? '',
      pinXPct: xPct,
      pinYPct: yPct,
      labelVi: defaultProd?.name ?? `Điểm Lookbook #${form.hotspots.length + 1}`,
    };
    setForm((prev) => ({ ...prev, hotspots: [...prev.hotspots, nextPin] }));
    setSelectedHotspotId(nextId);
  };

  const handleHotspotPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingHotspotId || !hotspotCanvasRef.current) return;
    const rect = hotspotCanvasRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xPct = clampPct(((event.clientX - rect.left) / rect.width) * 100);
    const yPct = clampPct(((event.clientY - rect.top) / rect.height) * 100);
    setForm((prev) => ({
      ...prev,
      hotspots: prev.hotspots.map((h) =>
        h.localId === draggingHotspotId ? { ...h, pinXPct: xPct, pinYPct: yPct } : h,
      ),
    }));
  };

  const handleSaveArticleHotspotsOnly = async () => {
    if (!form.id || !canWrite) return;
    const valid = form.hotspots.filter((h) => h.productId.trim().length > 0);
    if (valid.length !== form.hotspots.length) {
      onNotify({
        kind: 'error',
        title: 'THIẾU SẢN PHẨM HOTSPOT',
        message: 'Mỗi điểm ghim trên ảnh Lookbook cần được chọn 1 sản phẩm SPU hợp lệ.',
      });
      return;
    }
    setSavingHotspots(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/editorial-articles/${encodeURIComponent(form.id)}/hotspots`,
      {
        method: 'PUT',
        body: JSON.stringify({
          hotspots: valid.map((h, idx) => ({
            productId: h.productId,
            pinXPct: h.pinXPct,
            pinYPct: h.pinYPct,
            label: h.labelVi.trim() || null,
            labelVi: h.labelVi.trim() || null,
            sortOrder: idx,
          })),
        }),
      },
    );
    setSavingHotspots(false);
    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'LƯU HOTSPOTS BÀI VIẾT',
        message: `Đã lưu ${valid.length} điểm ghim Shoppable cho bài viết "${form.title}".`,
      });
      await loadData();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU HOTSPOTS THẤT BẠI',
        message: res.error?.message || 'Không thể lưu điểm ghim Hotspot.',
      });
    }
  };

  const handleSaveArticle = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canWrite) return;
    const slug = (form.slug || slugifyVi(form.title)).trim();
    if (form.title.trim().length < 2 || slug.length < 2) {
      onNotify({
        kind: 'error',
        title: 'THIẾU TIÊU ĐỀ / SLUG',
        message: 'Tiêu đề và slug bài viết phải có tối thiểu 2 ký tự.',
      });
      return;
    }
    const validHotspots = form.hotspots
      .filter((h) => h.productId.trim().length > 0)
      .map((h, idx) => ({
        productId: h.productId,
        pinXPct: h.pinXPct,
        pinYPct: h.pinYPct,
        label: h.labelVi.trim() || null,
        labelVi: h.labelVi.trim() || null,
        sortOrder: idx,
      }));

    const payload = {
      title: form.title.trim(),
      slug,
      summary: form.summary.trim() || null,
      campaignId: form.campaignId || null,
      autoExpireWithCampaign: form.autoExpireWithCampaign,
      status: form.status,
      publishAt: toIsoOrNull(form.publishAt),
      unpublishAt: toIsoOrNull(form.unpublishAt),
      coverImageUrl: form.coverImageUrl.trim() || null,
      coverVideoUrl: form.coverVideoUrl.trim() || null,
      seoTitle: form.seoTitle.trim() || null,
      seoDescription: form.seoDescription.trim() || null,
      embeddedProductIds: form.embeddedProductIds,
      blocks: form.blocks.map((b, idx) => ({
        type: b.type,
        headingVi: b.headingVi.trim() || null,
        bodyVi: b.bodyVi.trim() || null,
        imageUrl: b.imageUrl.trim() || null,
        videoUrl: b.videoUrl.trim() || null,
        captionVi: b.captionVi.trim() || null,
        ctaLabel: b.ctaLabel.trim() || null,
        ctaUrl: b.ctaUrl.trim() || null,
        sortOrder: idx,
      })),
      hotspots: validHotspots,
    };

    setSaving(true);
    const isEdit = Boolean(form.id);
    const res = await adminFetch<EditorialArticleDto>(
      isEdit
        ? `/api/v1/admin/editorial-articles/${encodeURIComponent(form.id!)}`
        : '/api/v1/admin/editorial-articles',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    if (res.ok && res.data?.id && validHotspots.length > 0) {
      // Sync hotspots explicitly via dedicated endpoint as well
      await adminFetch<unknown>(
        `/api/v1/admin/editorial-articles/${encodeURIComponent(res.data.id)}/hotspots`,
        {
          method: 'PUT',
          body: JSON.stringify({ hotspots: validHotspots }),
        },
      );
    }
    setSaving(false);

    if (res.ok) {
      setEditorOpen(false);
      onNotify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT BÀI VIẾT EDITORIAL' : 'XUẤT BẢN BÀI VIẾT MỚI',
        message: `Đã lưu bài viết "${form.title}" (/tap-chi/${slug}) và đồng bộ Storefront.`,
      });
      await loadData();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU BÀI VIẾT THẤT BẠI',
        message: res.error?.message || 'Không thể lưu bài viết Editorial.',
      });
    }
  };

  const handleDeleteArticle = async (article: EditorialArticleDto) => {
    if (!canWrite) return;
    setDeletingId(article.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/editorial-articles/${encodeURIComponent(article.id)}`,
      { method: 'DELETE' },
    );
    setDeletingId(null);
    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'ĐÃ XÓA BÀI VIẾT',
        message: `Đã xóa bài viết "${article.title}".`,
      });
      await loadData();
    } else {
      onNotify({
        kind: 'error',
        title: 'XÓA THẤT BẠI',
        message: res.error?.message || 'Không thể xóa bài viết.',
      });
    }
  };

  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  return (
    <div data-testid="editorial-articles-panel" className="space-y-4">
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold">
              Danh sách bài viết Gu Mặc &amp; Lookbook ({articles.length})
            </h3>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canWrite ? (
              <button
                type="button"
                data-testid="editorial-article-create-btn"
                onClick={openCreateArticle}
                className="rounded-lg bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
              >
                + Soạn bài viết mới
              </button>
            ) : null}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${articles.length})`],
                [EditorialArticleStatus.PUBLISHED, 'Đang hiển thị'],
                [EditorialArticleStatus.SCHEDULED, 'Đã lên lịch'],
                [EditorialArticleStatus.DRAFT, 'Bản nháp'],
                [EditorialArticleStatus.EXPIRED, 'Đã kết thúc'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setStatusFilter(k)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium ${
                  statusFilter === k
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)]'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={campaignFilter}
              onChange={(e) => setCampaignFilter(e.target.value)}
              aria-label="Lọc theo chiến dịch"
              className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi chiến dịch</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tiêu đề, đường dẫn..."
              className={`w-52 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {/* Paginated Editorial Articles Table */}
        <div className="w-full overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
              <tr>
                <th className="px-4 py-3">Bài viết &amp; Đường dẫn (/tap-chi)</th>
                <th className="whitespace-nowrap px-3 py-3">Chiến dịch &amp; Tự hạ</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">Sản phẩm / Điểm chạm</th>
                <th className="whitespace-nowrap px-3 py-3">Lịch xuất bản</th>
                <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {loading ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Đang tải danh sách bài viết...
                  </td>
                </tr>
              ) : filteredArticles.length === 0 ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có bài viết nào khớp bộ lọc. Nhấn &ldquo;+ Soạn bài viết mới&rdquo; để bắt đầu.
                  </td>
                </tr>
              ) : (
                articlesPag.paginatedItems.map((art) => (
                  <tr key={art.id} className="hover:bg-[var(--adm-surface-subtle)]">
                    <td className="px-4 py-3 align-top">
                      <div className="flex items-start gap-3">
                        {art.coverImageUrl ? (
                          <img
                            src={
                              normalizeAdminMediaUrl(art.coverImageUrl) ||
                              art.coverImageUrl
                            }
                            alt={art.title}
                            className="h-12 w-16 shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                          />
                        ) : (
                          <div className="flex h-12 w-16 shrink-0 items-center justify-center rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[9.5px] font-medium text-[var(--adm-text-muted)]">
                            Chưa có ảnh
                          </div>
                        )}
                        <div className="min-w-0">
                          <p
                            className="max-w-[260px] truncate font-semibold"
                            title={art.title}
                          >
                            {art.title}
                          </p>
                          <p
                            className={`max-w-[260px] truncate font-mono text-[10.5px] ${goldTextCls}`}
                            title={`/tap-chi/${art.slug}`}
                          >
                            /tap-chi/{art.slug}
                          </p>
                          {art.summary ? (
                            <p
                              className={`mt-0.5 max-w-[260px] truncate text-[11px] ${mutedCls}`}
                              title={art.summary}
                            >
                              {art.summary}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 align-top">
                      {art.campaignId ? (
                        <span
                          className="inline-block max-w-[180px] truncate rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium"
                          title={campaignNameById.get(art.campaignId) || art.campaignId}
                        >
                          {campaignNameById.get(art.campaignId) || art.campaignId.slice(0, 8)}
                        </span>
                      ) : (
                        <span className={`text-[11px] ${mutedCls}`}>Độc lập</span>
                      )}
                      {art.autoExpireWithCampaign ? (
                        <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                          ⏱ Tự hạ theo chiến dịch
                        </p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                      <p className="font-semibold">{art.embeddedProductIds?.length ?? 0} sản phẩm</p>
                      <p className={`text-[10.5px] ${mutedCls}`}>
                        {art.hotspots?.length ?? 0} điểm chạm · {art.blocks?.length ?? 0} khối
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 align-top font-mono text-[10.5px] tabular-nums">
                      <p className={secondaryCls}>Đăng: {formatVnDateTime(art.publishAt)}</p>
                      <p className={`mt-0.5 ${mutedCls}`}>
                        Hạ: {formatVnDateTime(art.unpublishAt)}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 align-top">
                      <span
                        className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                          art.status === EditorialArticleStatus.PUBLISHED
                            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : art.status === EditorialArticleStatus.SCHEDULED
                              ? 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                              : art.status === EditorialArticleStatus.EXPIRED
                                ? 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {ARTICLE_STATUS_LABELS_VI[art.status] ?? art.status}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                      <div className="flex shrink-0 items-center justify-end gap-1.5">
                        {canWrite ? (
                          <>
                            <button
                              type="button"
                              onClick={() => openEditArticle(art)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                            >
                              Sửa &amp; Điểm chạm
                            </button>
                            <button
                              type="button"
                              disabled={deletingId === art.id}
                              onClick={() => void handleDeleteArticle(art)}
                              className="whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-700 disabled:opacity-45 dark:text-rose-300"
                            >
                              {deletingId === art.id ? '...' : 'Xóa'}
                            </button>
                          </>
                        ) : (
                          <span className={`text-[10.5px] ${mutedCls}`}>Chỉ đọc</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <PaginationBar
          page={articlesPag.page}
          pageSize={articlesPag.pageSize}
          totalItems={articlesPag.totalItems}
          onPageChange={articlesPag.setPage}
          onPageSizeChange={articlesPag.setPageSize}
          pageSizeOptions={articlesPag.pageSizeOptions}
          itemLabel="bài viết"
          loading={loading}
        />
      </section>

      {/* Slide-Over Drawer Editor: Article + Cover Upload + Interactive Hotspot Canvas */}
      <AdminModalShell
        open={editorOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        ariaLabel="Trình biên tập bài viết Gu Mặc & Lookbook"
        title={
          form.id
            ? `Chỉnh sửa bài viết: ${form.title}`
            : 'Soạn bài viết Lookbook mua sắm mới'
        }
        onClose={() => setEditorOpen(false)}
        onSubmit={handleSaveArticle}
        submitLabel={form.id ? 'Cập nhật bài viết' : 'Lưu bài viết'}
        submittingLabel="Đang lưu..."
        submitting={saving}
        submitTestId="editorial-article-save-btn"
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tiêu đề bài viết *</span>
            <input
              type="text"
              required
              value={form.title}
              onChange={(e) => {
                const nextTitle = e.target.value;
                setForm((prev) => ({
                  ...prev,
                  title: nextTitle,
                  slug: prev.id || prev.slug ? prev.slug : slugifyVi(nextTitle),
                }));
              }}
              placeholder="VD: Gu Mặc Nam 2026 — Chọn Phom F1–F5 & Phối Quần Jeans"
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đường dẫn bài viết (/tap-chi/...) *</span>
            <input
              type="text"
              required
              value={form.slug}
              onChange={(e) => setForm({ ...form, slug: slugifyVi(e.target.value) })}
              placeholder="gu-mac-nam-2026-chon-phom-f1-f5"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tóm tắt ngắn</span>
            <textarea
              rows={2}
              value={form.summary}
              onChange={(e) => setForm({ ...form, summary: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Gắn chiến dịch khuyến mãi</span>
            <select
              value={form.campaignId}
              onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              <option value="">— Không gắn chiến dịch —</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({CAMPAIGN_STATUS_LABELS_VI[c.status] ?? c.status})
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trạng thái xuất bản</span>
            <select
              value={form.status}
              onChange={(e) =>
                setForm({ ...form, status: e.target.value as EditorialArticleStatus })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(EditorialArticleStatus).map((st) => (
                <option key={st} value={st}>
                  {ARTICLE_STATUS_LABELS_VI[st]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Thời gian đăng bài (giờ Việt Nam)</span>
            <input
              type="datetime-local"
              value={form.publishAt}
              onChange={(e) => setForm({ ...form, publishAt: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Thời gian tự động gỡ bài (giờ Việt Nam)</span>
            <input
              type="datetime-local"
              value={form.unpublishAt}
              onChange={(e) => setForm({ ...form, unpublishAt: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="flex cursor-pointer items-center gap-2 text-xs sm:col-span-2">
            <input
              type="checkbox"
              checked={form.autoExpireWithCampaign}
              onChange={(e) =>
                setForm({ ...form, autoExpireWithCampaign: e.target.checked })
              }
              className="accent-[var(--adm-text)]"
            />
            <span>
              Tự động chuyển sang trạng thái Đã kết thúc khi chiến dịch gắn kết khép lại
            </span>
          </label>

          {/* Cover Upload */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingCover(true);
            }}
            onDragLeave={() => setIsDraggingCover(false)}
            onDrop={handleCoverDrop}
            className={`rounded-2xl border-2 border-dashed p-4 text-xs transition-colors sm:col-span-2 ${
              isDraggingCover
                ? 'border-[var(--adm-text)] bg-[var(--adm-surface-subtle)]'
                : subCardCls
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="font-semibold">
                  Kéo thả ảnh bìa Lookbook hoặc video vào đây
                </p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Hỗ trợ ảnh WebP, PNG, JPG và video MP4, WebM tối đa 25 MB.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-surface)]">
                  {uploadingKey === 'coverImage' ? 'Đang tải ảnh...' : '↑ Chọn ảnh bìa'}
                  <input
                    type="file"
                    accept="image/webp,image/png,image/jpeg"
                    disabled={uploadingKey === 'coverImage'}
                    onChange={(e) => {
                      void handleCoverUpload(e.target.files?.[0], false);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>
                <label className="cursor-pointer rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-[11px] font-medium">
                  {uploadingKey === 'coverVideo' ? 'Đang tải video...' : '↑ Chọn video'}
                  <input
                    type="file"
                    accept="video/mp4,video/webm"
                    disabled={uploadingKey === 'coverVideo'}
                    onChange={(e) => {
                      void handleCoverUpload(e.target.files?.[0], true);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="block text-[11px]">
                <span className={`mb-1 block font-medium ${secondaryCls}`}>Đường dẫn ảnh bìa</span>
                <input
                  type="text"
                  value={form.coverImageUrl}
                  onChange={(e) => setForm({ ...form, coverImageUrl: e.target.value })}
                  placeholder="Tự động điền sau khi tải ảnh lên"
                  className={`w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                />
              </label>
              <label className="block text-[11px]">
                <span className={`mb-1 block font-medium ${secondaryCls}`}>Đường dẫn video bìa (tùy chọn)</span>
                <input
                  type="text"
                  value={form.coverVideoUrl}
                  onChange={(e) => setForm({ ...form, coverVideoUrl: e.target.value })}
                  placeholder="Đường dẫn video bìa (tùy chọn)"
                  className={`w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                />
              </label>
            </div>
          </div>

          {/* Interactive Hotspot Pin Placement on Cover Image */}
          <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className={`text-xs font-semibold ${goldTextCls}`}>
                  Ghim điểm chạm sản phẩm trực quan trên ảnh ({form.hotspots.length})
                </p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Nhấp lên ảnh để thêm điểm chạm, kéo thả chốt tròn để căn vị trí chính xác.
                </p>
              </div>
              {form.id && canWrite ? (
                <button
                  type="button"
                  disabled={savingHotspots}
                  onClick={() => void handleSaveArticleHotspotsOnly()}
                  className="rounded-lg border border-[var(--adm-text)] bg-[var(--adm-text)] px-3.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)] disabled:opacity-45"
                >
                  {savingHotspots ? 'Đang lưu...' : 'Lưu riêng điểm chạm'}
                </button>
              ) : null}
            </div>

            <div className="grid gap-4 lg:grid-cols-[1.15fr_1fr]">
              <div
                ref={hotspotCanvasRef}
                data-testid="article-hotspot-canvas"
                onClick={handleHotspotCanvasClick}
                onPointerMove={handleHotspotPointerMove}
                onPointerUp={() => setDraggingHotspotId(null)}
                onPointerLeave={() => setDraggingHotspotId(null)}
                className="relative aspect-[4/3] w-full cursor-crosshair select-none overflow-hidden rounded-2xl border border-white/15 bg-[#111214]"
              >
                {form.coverImageUrl ? (
                  <img
                    src={
                      normalizeAdminMediaUrl(form.coverImageUrl) ||
                      form.coverImageUrl
                    }
                    alt={form.title || 'Ảnh bìa bài viết'}
                    draggable={false}
                    className="pointer-events-none h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center p-4 text-center text-xs text-[#F4F4F5]">
                    Tải ảnh bìa phía trên hoặc nhấp trực tiếp để căn tọa độ điểm chạm (%)
                  </div>
                )}
                {form.hotspots.map((pin, idx) => {
                  const active = pin.localId === selectedHotspotId;
                  return (
                    <button
                      key={pin.localId}
                      type="button"
                      data-article-hotspot="true"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        setSelectedHotspotId(pin.localId);
                        if (canWrite) setDraggingHotspotId(pin.localId);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedHotspotId(pin.localId);
                      }}
                      style={{ left: `${pin.pinXPct}%`, top: `${pin.pinYPct}%` }}
                      title={`${pin.labelVi || 'Điểm chạm'} (${pin.pinXPct}%, ${pin.pinYPct}%)`}
                      className={`absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 font-mono text-[11px] font-bold shadow-md ${
                        active
                          ? 'z-20 scale-110 border-white bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'z-10 border-white/40 bg-[#111214]/90 text-[#F4F4F5]'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>

              <div className="max-h-[300px] space-y-2 overflow-y-auto pr-1">
                {form.hotspots.length === 0 ? (
                  <p className={`py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có điểm chạm nào. Nhấn lên khung ảnh bên trái để đặt điểm chạm.
                  </p>
                ) : (
                  form.hotspots.map((pin, idx) => (
                    <div
                      key={pin.localId}
                      onClick={() => setSelectedHotspotId(pin.localId)}
                      className={`space-y-2 rounded-xl border p-2.5 text-xs ${
                        pin.localId === selectedHotspotId
                          ? 'border-[var(--adm-text)] ring-1 ring-[var(--adm-text)]'
                          : 'border-[var(--adm-border)]'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-[11px] font-bold">
                          #{idx + 1} · ({pin.pinXPct}%, {pin.pinYPct}%)
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setForm((prev) => ({
                              ...prev,
                              hotspots: prev.hotspots.filter((h) => h.localId !== pin.localId),
                            }));
                          }}
                          className="text-[10.5px] text-rose-600 dark:text-rose-300"
                        >
                          Xóa
                        </button>
                      </div>
                      <label className="block text-[11px]">
                        <span className={`mb-1 block font-medium ${secondaryCls}`}>Sản phẩm gắn kết</span>
                        <select
                          value={pin.productId}
                          onChange={(e) => {
                            const nextProd = productById.get(e.target.value);
                            setForm((prev) => ({
                              ...prev,
                              hotspots: prev.hotspots.map((h) =>
                                h.localId === pin.localId
                                  ? {
                                      ...h,
                                      productId: e.target.value,
                                      labelVi: h.labelVi || nextProd?.name || '',
                                    }
                                  : h,
                              ),
                            }));
                          }}
                          className={`w-full rounded-lg border px-2 py-1 text-xs ${inputCls}`}
                        >
                          <option value="">— Chọn sản phẩm —</option>
                          {products.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block text-[11px]">
                        <span className={`mb-1 block font-medium ${secondaryCls}`}>Nhãn hiển thị trên ảnh</span>
                        <input
                          type="text"
                          value={pin.labelVi}
                          onChange={(e) =>
                            setForm((prev) => ({
                              ...prev,
                              hotspots: prev.hotspots.map((h) =>
                                h.localId === pin.localId
                                  ? { ...h, labelVi: e.target.value }
                                  : h,
                              ),
                            }))
                          }
                          placeholder="Nhãn hiển thị tiếng Việt"
                          className={`w-full rounded-lg border px-2 py-1 text-xs ${inputCls}`}
                        />
                      </label>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Structured Editorial Blocks */}
          <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={`text-xs font-semibold ${goldTextCls}`}>
                Các khối nội dung bài viết ({form.blocks.length})
              </p>
              <button
                type="button"
                onClick={() =>
                  setForm((prev) => ({
                    ...prev,
                    blocks: [
                      ...prev.blocks,
                      {
                        localId: `blk-${Date.now()}`,
                        type: EditorialBlockType.RICH_TEXT,
                        headingVi: '',
                        bodyVi: '',
                        imageUrl: '',
                        videoUrl: '',
                        captionVi: '',
                        ctaLabel: '',
                        ctaUrl: '',
                      },
                    ],
                  }))
                }
                className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium"
              >
                + Thêm khối nội dung
              </button>
            </div>

            <div className="space-y-2.5">
              {form.blocks.map((blk, bIdx) => (
                <div
                  key={blk.localId}
                  className="space-y-2 rounded-xl border border-[var(--adm-border)] p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <select
                      aria-label={`Loại khối nội dung ${bIdx + 1}`}
                      value={blk.type}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          blocks: prev.blocks.map((row) =>
                            row.localId === blk.localId
                              ? { ...row, type: e.target.value as EditorialBlockType }
                              : row,
                          ),
                        }))
                      }
                      className={`rounded-lg border px-2.5 py-1 text-xs ${inputCls}`}
                    >
                      {Object.values(EditorialBlockType).map((bt) => (
                        <option key={bt} value={bt}>
                          #{bIdx + 1} · {BLOCK_TYPE_LABEL[bt]}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          blocks: prev.blocks.filter((r) => r.localId !== blk.localId),
                        }))
                      }
                      className="text-[11px] text-rose-600 dark:text-rose-300"
                    >
                      Xóa khối
                    </button>
                  </div>

                  <label className="block text-[11px]">
                    <span className={`mb-1 block font-medium ${secondaryCls}`}>Tiêu đề khối</span>
                    <input
                      type="text"
                      value={blk.headingVi}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          blocks: prev.blocks.map((r) =>
                            r.localId === blk.localId ? { ...r, headingVi: e.target.value } : r,
                          ),
                        }))
                      }
                      placeholder="Nhập tiêu đề khối nội dung"
                      className={`w-full rounded-lg border px-2.5 py-1.5 text-xs ${inputCls}`}
                    />
                  </label>
                  <label className="block text-[11px]">
                    <span className={`mb-1 block font-medium ${secondaryCls}`}>Nội dung chi tiết</span>
                    <textarea
                      rows={2}
                      value={blk.bodyVi}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          blocks: prev.blocks.map((r) =>
                            r.localId === blk.localId ? { ...r, bodyVi: e.target.value } : r,
                          ),
                        }))
                      }
                      placeholder="Nhập nội dung bài viết tiếng Việt"
                      className={`w-full rounded-lg border px-2.5 py-1.5 text-xs ${inputCls}`}
                    />
                  </label>
                  {blk.type === EditorialBlockType.IMAGE_FULL ||
                  blk.type === EditorialBlockType.LOOKBOOK_SHOPPABLE ||
                  blk.type === EditorialBlockType.VIDEO_EMBED ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label="Đường dẫn ảnh hoặc video của khối nội dung"
                        value={
                          blk.type === EditorialBlockType.VIDEO_EMBED
                            ? blk.videoUrl
                            : blk.imageUrl
                        }
                        onChange={(e) =>
                          setForm((prev) => ({
                            ...prev,
                            blocks: prev.blocks.map((r) =>
                              r.localId === blk.localId
                                ? blk.type === EditorialBlockType.VIDEO_EMBED
                                  ? { ...r, videoUrl: e.target.value }
                                  : { ...r, imageUrl: e.target.value }
                                : r,
                            ),
                          }))
                        }
                        placeholder="Đường dẫn ảnh hoặc video của khối..."
                        className={`flex-1 rounded-lg border px-2.5 py-1 font-mono text-[11px] ${inputCls}`}
                      />
                      <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-surface)]">
                        {uploadingKey === `block-${blk.localId}`
                          ? 'Đang tải...'
                          : '↑ Tải tệp lên'}
                        <input
                          type="file"
                          accept={
                            blk.type === EditorialBlockType.VIDEO_EMBED
                              ? 'video/mp4,video/webm'
                              : 'image/webp,image/png,image/jpeg'
                          }
                          onChange={(e) => {
                            void handleBlockImageUpload(blk.localId, e.target.files?.[0]);
                            e.target.value = '';
                          }}
                          className="hidden"
                        />
                      </label>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>

          {/* Embedded SPU Picker (Paginated) */}
          <div className="sm:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={`text-xs font-semibold ${secondaryCls}`}>
                Sản phẩm nhúng trong bài ({form.embeddedProductIds.length} đã chọn)
              </span>
              <input
                type="search"
                value={spuSearch}
                onChange={(e) => setSpuSearch(e.target.value)}
                placeholder="Lọc sản phẩm..."
                className={`w-48 rounded-lg border px-3 py-1 text-[11px] outline-none ${inputCls}`}
              />
            </div>
            <div className={`mt-2 overflow-hidden rounded-2xl border ${subCardCls}`}>
              <div className="grid gap-1.5 p-2.5 sm:grid-cols-2">
                {spuPickerPag.paginatedItems.map((prod) => {
                  const checked = form.embeddedProductIds.includes(prod.id);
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
                          setForm((prev) => ({
                            ...prev,
                            embeddedProductIds: prev.embeddedProductIds.includes(prod.id)
                              ? prev.embeddedProductIds.filter((id) => id !== prod.id)
                              : [...prev.embeddedProductIds, prod.id],
                          }))
                        }
                        className="accent-[var(--adm-text)]"
                      />
                      <span className="truncate" title={prod.name}>
                        {prod.name}
                      </span>
                    </label>
                  );
                })}
              </div>
              <PaginationBar
                page={spuPickerPag.page}
                pageSize={spuPickerPag.pageSize}
                totalItems={spuPickerPag.totalItems}
                onPageChange={spuPickerPag.setPage}
                onPageSizeChange={spuPickerPag.setPageSize}
                pageSizeOptions={spuPickerPag.pageSizeOptions}
                itemLabel="sản phẩm"
                compact
              />
            </div>
          </div>
        </div>
      </AdminModalShell>
    </div>
  );
}

