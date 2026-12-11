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
  SocialPlatform,
  SocialPostStatus,
  SocialPublishMode,
  type EditorialArticleDto,
  type EditorialBlock,
  type LookbookHotspot,
  type MediaAssetDto,
  type ProductSpuDto,
  type PromoPosterGenerateResult,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';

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

const STOREFRONT_BASE_URL =
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://127.0.0.1:3000';

function slugifyVi(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function clampPct(val: number): number {
  return Math.round(Math.min(100, Math.max(0, val)) * 10) / 10;
}

function formatVnDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function toLocalDtInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function toIsoOrNull(localDt: string): string | null {
  const trimmed = localDt.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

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
      error: res.error?.message || 'Tải tệp lên MinIO thất bại.',
    };
  }
  const resolved = resolveUploadedUrl(res.data);
  if (!resolved.url) {
    return {
      ok: false,
      url: '',
      assetId: resolved.assetId,
      error: 'Media Pipeline không trả về publicUrl.',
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
  [EditorialBlockType.HERO_TEXT]: 'Tiêu đề Mở màn (HERO_TEXT)',
  [EditorialBlockType.RICH_TEXT]: 'Đoạn văn Biên tập (RICH_TEXT)',
  [EditorialBlockType.QUOTE]: 'Trích dẫn Nhà thiết kế (QUOTE)',
  [EditorialBlockType.IMAGE_FULL]: 'Ảnh Toàn khổ (IMAGE_FULL)',
  [EditorialBlockType.VIDEO_EMBED]: 'Video Nhúng (VIDEO_EMBED)',
  [EditorialBlockType.LOOKBOOK_SHOPPABLE]: 'Ảnh Lookbook Mua sắm',
  [EditorialBlockType.PRODUCT_GRID]: 'Lưới Sản phẩm Nhúng',
  [EditorialBlockType.CTA_BANNER]: 'Banner Nút Hành động (CTA)',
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
        title: 'TẢI LÊN MINIO THÀNH CÔNG',
        message: `Đã lưu ${file.name} vào MinIO và gắn vào bài viết Editorial.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẢI LÊN THẤT BẠI',
        message: result.error || 'Không thể tải tệp lên MinIO.',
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
        title: 'TẢI MEDIA BLOCK THÀNH CÔNG',
        message: `Đã gắn ${file.name} vào block nội dung.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẢI MEDIA BLOCK THẤT BẠI',
        message: result.error || 'Không thể tải tệp lên MinIO.',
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
    const nextId = `hs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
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
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';

  return (
    <div data-testid="editorial-articles-panel" className="space-y-6">
      <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 p-6">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Shoppable Editorial Publisher · /api/v1/admin/editorial-articles · Direct MinIO Upload
            </p>
            <h3 className="font-editorial mt-1 text-3xl">
              Trình Xuất Bản Lookbook &amp; Bài Viết Mua Sắm ({articles.length})
            </h3>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Soạn bài tạp chí Editorial, tải ảnh/video kéo-thả trực tiếp lên MinIO, gắn chiến dịch
              với cờ tự hạ khi hết chiến dịch (<code>autoExpireWithCampaign</code>), nhúng SPU và
              đặt điểm Hotspot mua sắm ngay trên ảnh.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canWrite ? (
              <button
                type="button"
                data-testid="editorial-article-create-btn"
                onClick={openCreateArticle}
                className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                + Soạn Bài Editorial / Lookbook
              </button>
            ) : null}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/15 px-6 py-3.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${articles.length})`],
                [EditorialArticleStatus.PUBLISHED, 'PUBLISHED'],
                [EditorialArticleStatus.SCHEDULED, 'SCHEDULED'],
                [EditorialArticleStatus.DRAFT, 'DRAFT'],
                [EditorialArticleStatus.EXPIRED, 'EXPIRED'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setStatusFilter(k)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium ${
                  statusFilter === k
                    ? darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                    : 'border border-[#B08A4A]/35'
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
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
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
              placeholder="Tìm tiêu đề, slug..."
              className={`w-52 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {/* Paginated Editorial Articles Table */}
        <div className="w-full overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
              <tr>
                <th className="px-5 py-3">Bài viết &amp; Đường dẫn (/tap-chi)</th>
                <th className="whitespace-nowrap px-4 py-3">Chiến dịch &amp; Tự hạ</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">SPU / Hotspots</th>
                <th className="whitespace-nowrap px-4 py-3">Lịch xuất bản (VN)</th>
                <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {loading ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Đang tải danh sách bài viết Editorial...
                  </td>
                </tr>
              ) : filteredArticles.length === 0 ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có bài viết Editorial nào khớp bộ lọc. Nhấn &ldquo;+ Soạn Bài Editorial&rdquo; để bắt đầu.
                  </td>
                </tr>
              ) : (
                articlesPag.paginatedItems.map((art) => (
                  <tr key={art.id}>
                    <td className="px-5 py-3.5 align-top">
                      <div className="flex items-start gap-3">
                        {art.coverImageUrl ? (
                          <img
                            src={art.coverImageUrl}
                            alt={art.title}
                            className="h-12 w-16 shrink-0 rounded-lg border border-[#B08A4A]/30 object-cover"
                          />
                        ) : (
                          <div className="flex h-12 w-16 shrink-0 items-center justify-center rounded-lg border border-[#B08A4A]/25 bg-[#1C1410]/10 font-mono text-[9px] text-[#B08A4A]">
                            NO IMG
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
                    <td className="whitespace-nowrap px-4 py-3.5 align-top">
                      {art.campaignId ? (
                        <span
                          className="inline-block max-w-[180px] truncate rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 font-mono text-[10px]"
                          title={campaignNameById.get(art.campaignId) || art.campaignId}
                        >
                          {campaignNameById.get(art.campaignId) || art.campaignId.slice(0, 8)}
                        </span>
                      ) : (
                        <span className={`text-[11px] ${mutedCls}`}>Độc lập</span>
                      )}
                      {art.autoExpireWithCampaign ? (
                        <p className="mt-1 font-mono text-[9.5px] text-amber-600 dark:text-amber-300">
                          ⏱ Tự hạ theo chiến dịch
                        </p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                      <p className="font-semibold">{art.embeddedProductIds?.length ?? 0} SPU</p>
                      <p className={`text-[10.5px] ${mutedCls}`}>
                        {art.hotspots?.length ?? 0} hotspots · {art.blocks?.length ?? 0} blocks
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
                      <p className={secondaryCls}>Đăng: {formatVnDateTime(art.publishAt)}</p>
                      <p className={`mt-0.5 ${mutedCls}`}>
                        Hạ: {formatVnDateTime(art.unpublishAt)}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 align-top">
                      <span
                        className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                          art.status === EditorialArticleStatus.PUBLISHED
                            ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                            : art.status === EditorialArticleStatus.SCHEDULED
                              ? 'border-sky-500/45 bg-sky-500/15 text-sky-600 dark:text-sky-300'
                              : 'border-[#7A6A5B]/35 text-[#7A6A5B]'
                        }`}
                      >
                        {art.status}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                      <div className="flex shrink-0 items-center justify-end gap-1.5">
                        {canWrite ? (
                          <>
                            <button
                              type="button"
                              onClick={() => openEditArticle(art)}
                              className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[10.5px]"
                            >
                              Sửa &amp; Hotspots
                            </button>
                            <button
                              type="button"
                              disabled={deletingId === art.id}
                              onClick={() => void handleDeleteArticle(art)}
                              className="whitespace-nowrap rounded-full border border-[#8B2E2E]/45 px-3 py-1 text-[10.5px] text-[#8B2E2E] disabled:opacity-45 dark:text-rose-300"
                            >
                              {deletingId === art.id ? '...' : 'Xóa'}
                            </button>
                          </>
                        ) : (
                          <span className={`font-mono text-[10px] ${mutedCls}`}>Chỉ đọc</span>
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
          itemLabel="bài viết Editorial"
          loading={loading}
        />
      </section>

      {/* Modal Editor: Article + Direct MinIO Drag-Drop + Interactive Hotspot Canvas */}
      {editorOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Trình xuất bản bài viết Editorial & Lookbook"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveArticle}
            className={`max-h-[92vh] w-full max-w-5xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Shoppable Lookbook &amp; Editorial Article Publisher
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {form.id ? `Chỉnh sửa: ${form.title}` : 'Soạn Bài viết Lookbook Mua sắm Mới'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Tiêu đề bài viết *</span>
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
                  placeholder="VD: Thu Đông 2026 — Nghệ thuật Lụa Tơ Tằm"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đường dẫn Slug (/tap-chi/...) *</span>
                <input
                  type="text"
                  required
                  value={form.slug}
                  onChange={(e) => setForm({ ...form, slug: slugifyVi(e.target.value) })}
                  placeholder="thu-dong-2026-lua-to-tam"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Tóm tắt ngắn (summary)</span>
                <textarea
                  rows={2}
                  value={form.summary}
                  onChange={(e) => setForm({ ...form, summary: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Gắn Chiến dịch Master (campaignId)</span>
                <select
                  value={form.campaignId}
                  onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Không gắn chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.status})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Trạng thái xuất bản</span>
                <select
                  value={form.status}
                  onChange={(e) =>
                    setForm({ ...form, status: e.target.value as EditorialArticleStatus })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(EditorialArticleStatus).map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Lịch Đăng (publishAt · VN)</span>
                <input
                  type="datetime-local"
                  value={form.publishAt}
                  onChange={(e) => setForm({ ...form, publishAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Lịch Tự Hạ (unpublishAt · VN)</span>
                <input
                  type="datetime-local"
                  value={form.unpublishAt}
                  onChange={(e) => setForm({ ...form, unpublishAt: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-xs sm:col-span-2">
                <input
                  type="checkbox"
                  checked={form.autoExpireWithCampaign}
                  onChange={(e) =>
                    setForm({ ...form, autoExpireWithCampaign: e.target.checked })
                  }
                  className="accent-[#B08A4A]"
                />
                <span>
                  Tự động chuyển sang <code>EXPIRED</code> khi Chiến dịch gắn kết khép lại (
                  <code>autoExpireWithCampaign</code>)
                </span>
              </label>

              {/* Direct MinIO Drag-and-Drop Cover Upload */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingCover(true);
                }}
                onDragLeave={() => setIsDraggingCover(false)}
                onDrop={handleCoverDrop}
                className={`rounded-2xl border-2 border-dashed p-4 text-xs transition-colors sm:col-span-2 ${
                  isDraggingCover
                    ? 'border-[#B08A4A] bg-[#B08A4A]/15'
                    : subCardCls
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-semibold">
                      Kéo-thả Ảnh Bìa Lookbook / Video lên MinIO (POST /api/v1/admin/media/upload)
                    </p>
                    <p className={`text-[11px] ${mutedCls}`}>
                      Hỗ trợ ảnh WebP/PNG/JPG (<code>EDITORIAL_PHOTO</code>) và Video MP4/WebM ≤
                      25MB (<code>HERO_VIDEO</code>).
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <label className="cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[11px] font-medium text-[#EBCF8F]">
                      {uploadingKey === 'coverImage' ? 'Đang tải ảnh...' : '↑ Chọn Ảnh Bìa'}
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
                    <label className="cursor-pointer rounded-full border border-[#B08A4A]/45 px-3.5 py-1.5 text-[11px] font-medium">
                      {uploadingKey === 'coverVideo' ? 'Đang tải video...' : '↑ Chọn Video'}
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
                  <input
                    type="text"
                    value={form.coverImageUrl}
                    onChange={(e) => setForm({ ...form, coverImageUrl: e.target.value })}
                    placeholder="URL ảnh bìa (tự điền sau khi tải lên MinIO)"
                    className={`w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                  />
                  <input
                    type="text"
                    value={form.coverVideoUrl}
                    onChange={(e) => setForm({ ...form, coverVideoUrl: e.target.value })}
                    placeholder="URL video bìa (tùy chọn)"
                    className={`w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                  />
                </div>
              </div>

              {/* Interactive Hotspot Pin Placement on Cover Image */}
              <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                      Ghim Điểm Hotspot Mua sắm Trực quan trên Ảnh ({form.hotspots.length})
                    </p>
                    <p className={`text-[11px] ${mutedCls}`}>
                      Click lên ảnh để thêm điểm ghim (<code>pinXPct</code>, <code>pinYPct</code>),
                      kéo thả chốt tròn để căn tọa độ chính xác.
                    </p>
                  </div>
                  {form.id && canWrite ? (
                    <button
                      type="button"
                      disabled={savingHotspots}
                      onClick={() => void handleSaveArticleHotspotsOnly()}
                      className="rounded-full border border-[#B08A4A]/50 bg-[#1C1410] px-3.5 py-1 text-[11px] font-semibold text-[#EBCF8F] disabled:opacity-45"
                    >
                      {savingHotspots ? 'Đang lưu...' : 'Lưu riêng Hotspots (PUT)'}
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
                    className="relative aspect-[4/3] w-full cursor-crosshair select-none overflow-hidden rounded-2xl border border-[#B08A4A]/40 bg-[#16100C]"
                  >
                    {form.coverImageUrl ? (
                      <img
                        src={form.coverImageUrl}
                        alt={form.title || 'Lookbook Cover'}
                        draggable={false}
                        className="pointer-events-none h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center p-4 text-center text-xs text-[#EBCF8F]/75">
                        Tải ảnh bìa phía trên hoặc click trực tiếp để căn tọa độ Hotspot (%)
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
                          title={`${pin.labelVi || 'Hotspot'} (${pin.pinXPct}%, ${pin.pinYPct}%)`}
                          className={`absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 font-mono text-[11px] font-bold shadow-md ${
                            active
                              ? 'z-20 scale-110 border-white bg-[#B08A4A] text-[#1C1410]'
                              : 'z-10 border-[#EBCF8F] bg-[#1C1410]/90 text-[#EBCF8F]'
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
                        Chưa có điểm ghim nào. Nhấn lên khung ảnh bên trái để đặt Hotspot.
                      </p>
                    ) : (
                      form.hotspots.map((pin, idx) => (
                        <div
                          key={pin.localId}
                          onClick={() => setSelectedHotspotId(pin.localId)}
                          className={`space-y-2 rounded-xl border p-2.5 text-xs ${
                            pin.localId === selectedHotspotId
                              ? 'border-[#B08A4A] ring-1 ring-[#B08A4A]'
                              : 'border-[#B08A4A]/25'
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
                              className="text-[10.5px] text-[#8B2E2E] dark:text-rose-300"
                            >
                              Xóa
                            </button>
                          </div>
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
                            <option value="">— Chọn sản phẩm SPU —</option>
                            {products.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </select>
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
                            placeholder="Nhãn hiển thị tiếng Việt (labelVi)"
                            className={`w-full rounded-lg border px-2 py-1 text-xs ${inputCls}`}
                          />
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              {/* Structured Editorial Blocks */}
              <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                    Các Khối Nội Dung Bài Viết (blocks · {form.blocks.length})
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
                    className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                  >
                    + Thêm Khối nội dung
                  </button>
                </div>

                <div className="space-y-2.5">
                  {form.blocks.map((blk, bIdx) => (
                    <div
                      key={blk.localId}
                      className="space-y-2 rounded-xl border border-[#B08A4A]/25 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <select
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
                          className="text-[11px] text-[#8B2E2E] dark:text-rose-300"
                        >
                          Xóa block
                        </button>
                      </div>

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
                        placeholder="Tiêu đề khối (headingVi)"
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs ${inputCls}`}
                      />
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
                        placeholder="Nội dung tiếng Việt (bodyVi)"
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs ${inputCls}`}
                      />
                      {blk.type === EditorialBlockType.IMAGE_FULL ||
                      blk.type === EditorialBlockType.LOOKBOOK_SHOPPABLE ||
                      blk.type === EditorialBlockType.VIDEO_EMBED ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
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
                            placeholder="URL ảnh/video của block..."
                            className={`flex-1 rounded-lg border px-2.5 py-1 font-mono text-[11px] ${inputCls}`}
                          />
                          <label className="cursor-pointer rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-medium text-[#EBCF8F]">
                            {uploadingKey === `block-${blk.localId}`
                              ? 'Đang tải...'
                              : '↑ Tải MinIO'}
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
                  <span className={`text-xs font-medium ${secondaryCls}`}>
                    Sản phẩm nhúng trong bài (embeddedProductIds · {form.embeddedProductIds.length}{' '}
                    đã chọn)
                  </span>
                  <input
                    type="search"
                    value={spuSearch}
                    onChange={(e) => setSpuSearch(e.target.value)}
                    placeholder="Lọc sản phẩm SPU..."
                    className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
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
                              setForm((prev) => ({
                                ...prev,
                                embeddedProductIds: prev.embeddedProductIds.includes(prod.id)
                                  ? prev.embeddedProductIds.filter((id) => id !== prod.id)
                                  : [...prev.embeddedProductIds, prod.id],
                              }))
                            }
                            className="accent-[#B08A4A]"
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
                    itemLabel="sản phẩm SPU"
                    compact
                  />
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                data-testid="editorial-article-save-btn"
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {saving ? 'Đang lưu...' : form.id ? 'Cập nhật Bài viết' : 'Lưu Bài viết'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}

// ============================================================================
// 2. Multi-Mode Social Post Kit Station (social_posts + AI Copy + Promo Poster)
// ============================================================================

interface AdminSocialPostRecord {
  id: string;
  campaignId?: string | null;
  campaignName?: string | null;
  platform: SocialPlatform;
  publishMode: SocialPublishMode;
  status: SocialPostStatus;
  title?: string | null;
  captionVi: string;
  hashtags?: string[];
  mediaUrls?: string[];
  posterAssetId?: string | null;
  posterImageUrl?: string | null;
  posterUrl?: string | null;
  targetUrl?: string | null;
  utmUrl?: string | null;
  voucherCode?: string | null;
  scheduledAt?: string | null;
  publishedAt?: string | null;
  webhookTargetUrl?: string | null;
  externalPostId?: string | null;
  externalPostUrl?: string | null;
  isSandbox?: boolean;
  isSandboxMode?: boolean;
  lastError?: string | null;
  createdAt?: string;
}

interface AiCopyVariantView {
  platform: string;
  formatLabel?: string;
  title?: string;
  headlineVi?: string;
  captionVi: string;
  hashtags?: string[];
  utmUrl: string;
}

interface AiCopyResponseView {
  source?: string;
  generator?: string;
  variants: {
    facebook: AiCopyVariantView;
    tiktok: AiCopyVariantView;
    zalo: AiCopyVariantView;
  };
}

interface WebhookPingResultView {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  signatureHeader: string;
  message?: string | null;
  error?: string | null;
}

interface SocialPostFormState {
  id: string | null;
  campaignId: string;
  platform: SocialPlatform;
  publishMode: SocialPublishMode;
  title: string;
  captionVi: string;
  hashtagsText: string;
  targetUrl: string;
  utmUrl: string;
  voucherCode: string;
  posterAssetId: string | null;
  posterImageUrl: string;
  mediaUrlsText: string;
  webhookTargetUrl: string;
  webhookSecret: string;
  scheduledAt: string;
}

const EMPTY_SOCIAL_FORM: SocialPostFormState = {
  id: null,
  campaignId: '',
  platform: SocialPlatform.FACEBOOK_PAGE,
  publishMode: SocialPublishMode.DOWNLOAD_KIT,
  title: '',
  captionVi: '',
  hashtagsText: '#TryVibeAtelier #ThoiTrangVietNam #QuietLuxury',
  targetUrl: `${STOREFRONT_BASE_URL}/bo-suu-tap`,
  utmUrl: '',
  voucherCode: '',
  posterAssetId: null,
  posterImageUrl: '',
  mediaUrlsText: '',
  webhookTargetUrl: '',
  webhookSecret: '',
  scheduledAt: '',
};

const PLATFORM_LABEL: Record<SocialPlatform, string> = {
  [SocialPlatform.FACEBOOK_PAGE]: 'Facebook Page',
  [SocialPlatform.TIKTOK]: 'TikTok',
  [SocialPlatform.INSTAGRAM]: 'Instagram',
  [SocialPlatform.ZALO_OA]: 'Zalo OA',
  [SocialPlatform.WEBHOOK_CUSTOM]: 'Webhook / n8n / Zapier',
};

const PUBLISH_MODE_LABEL: Record<SocialPublishMode, string> = {
  [SocialPublishMode.DOWNLOAD_KIT]: '1. Bộ Tải Về (Download Kit)',
  [SocialPublishMode.WEBHOOK_DISPATCH]: '2. Đẩy Webhook (n8n/Make/Zapier)',
  [SocialPublishMode.META_PAGE_DIRECT]: '3. Đăng Trực Tiếp Meta Page',
};

function resolveProductImageUrl(p: ProductSpuDto | null | undefined): string {
  if (!p) return '';
  const firstVariant = p.variants?.[0];
  return (
    firstVariant?.lookbookMainUrl ||
    firstVariant?.rackFrontUrl ||
    firstVariant?.tryonFlatPreviewUrl ||
    p.tryonFlatAssetUrl ||
    p.ogImageUrl ||
    ''
  );
}

export interface SocialPostKitStationPanelProps {
  products: readonly ProductSpuDto[];
  canWrite: boolean;
  darkMode: boolean;
  onNotify: (payload: EditorialSubPanelNotify) => void;
}

export function SocialPostKitStationPanel({
  products,
  canWrite,
  darkMode,
  onNotify,
}: SocialPostKitStationPanelProps) {
  const [posts, setPosts] = useState<AdminSocialPostRecord[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSelectOption[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [platformFilter, setPlatformFilter] = useState<'ALL' | SocialPlatform>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | SocialPostStatus>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Composer State
  const [form, setForm] = useState<SocialPostFormState>(EMPTY_SOCIAL_FORM);
  const [saving, setSaving] = useState(false);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // AI Copywriter State
  const [aiProductId, setAiProductId] = useState<string>('');
  const [aiOriginalPrice, setAiOriginalPrice] = useState('2890000');
  const [aiSalePrice, setAiSalePrice] = useState('2190000');
  const [aiTone, setAiTone] = useState<'QUIET_LUXURY' | 'URGENT_FLASH' | 'STORYTELLING'>(
    'QUIET_LUXURY',
  );
  const [aiLoading, setAiLoading] = useState(false);
  const [aiCopyResult, setAiCopyResult] = useState<AiCopyResponseView | null>(null);
  const [aiTab, setAiTab] = useState<'facebook' | 'tiktok' | 'zalo'>('facebook');

  // Promo Poster Generator State
  const [posterBadgeText, setPosterBadgeText] = useState('ƯU ĐÃI ĐỘC QUYỀN');
  const [posterImageSource, setPosterImageSource] = useState('');
  const [posterGenerating, setPosterGenerating] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);

  // Webhook Test Ping State
  const [pingingWebhook, setPingingWebhook] = useState(false);
  const [pingResult, setPingResult] = useState<WebhookPingResultView | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    const [postsRes, campsRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/marketing/social-posts?limit=200'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
    ]);
    if (postsRes.ok) {
      setPosts(extractList<AdminSocialPostRecord>(postsRes.data, ['items', 'posts', 'list']));
    }
    if (campsRes.ok) {
      const rawCamps = extractList<Record<string, unknown>>(campsRes.data, [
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

  useEffect(() => {
    if (!aiProductId && products.length > 0) {
      const first = products[0]!;
      setAiProductId(first.id);
      if (first.minPriceVnd) {
        setAiOriginalPrice(String(first.minPriceVnd));
        setAiSalePrice(String(Math.round(first.minPriceVnd * 0.85)));
      }
      const firstImg = resolveProductImageUrl(first);
      if (firstImg) {
        setPosterImageSource(firstImg);
      }
    }
  }, [products, aiProductId]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === aiProductId) ?? products[0] ?? null,
    [products, aiProductId],
  );
  const selectedCampaign = useMemo(
    () => campaigns.find((c) => c.id === form.campaignId) ?? null,
    [campaigns, form.campaignId],
  );

  const filteredPosts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return posts.filter((p) => {
      if (platformFilter !== 'ALL' && p.platform !== platformFilter) return false;
      if (statusFilter !== 'ALL' && p.status !== statusFilter) return false;
      if (q) {
        const hay = `${p.title ?? ''} ${p.captionVi} ${p.voucherCode ?? ''} ${p.externalPostId ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [posts, platformFilter, statusFilter, searchQuery]);

  const postsPag = usePagination(filteredPosts, {
    defaultPageSize: 10,
    resetDeps: [platformFilter, statusFilter, searchQuery],
  });

  // 1. AI Copywriter
  const handleGenerateAiCopy = async () => {
    const productName = selectedProduct?.name || form.title.trim() || 'Bộ sưu tập Lụa TryVibe';
    setAiLoading(true);
    const res = await adminFetch<AiCopyResponseView>(
      '/api/v1/admin/marketing/social-posts/generate-copy',
      {
        method: 'POST',
        timeoutMs: 25_000,
        body: JSON.stringify({
          campaignId: form.campaignId || null,
          campaignSlug: selectedCampaign?.slug || undefined,
          campaignName: selectedCampaign?.name || undefined,
          productName,
          originalPriceVnd: Number(aiOriginalPrice || 0) || undefined,
          salePriceVnd: Number(aiSalePrice || 0) || undefined,
          voucherCode: form.voucherCode.trim().toUpperCase() || null,
          targetUrl: form.targetUrl.trim() || `${STOREFRONT_BASE_URL}/bo-suu-tap`,
          tone: aiTone,
        }),
      },
    );
    setAiLoading(false);
    if (res.ok && res.data?.variants) {
      setAiCopyResult(res.data);
      setAiTab('facebook');
      onNotify({
        kind: 'success',
        title: 'AI SOẠN NỘI DUNG QUẢNG BÁ',
        message: 'Đã sinh 3 phiên bản tiếng Việt (Facebook Editorial / TikTok Hook 15s / Zalo ngắn) kèm link UTM.',
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'AI COPYWRITER THẤT BẠI',
        message: res.error?.message || 'Không thể sinh nội dung quảng bá từ hệ thống.',
      });
    }
  };

  const applyAiVariantToComposer = (tabKey: 'facebook' | 'tiktok' | 'zalo') => {
    if (!aiCopyResult) return;
    const variant = aiCopyResult.variants[tabKey];
    const nextPlatform =
      tabKey === 'facebook'
        ? SocialPlatform.FACEBOOK_PAGE
        : tabKey === 'tiktok'
          ? SocialPlatform.TIKTOK
          : SocialPlatform.ZALO_OA;
    setForm((prev) => ({
      ...prev,
      platform: nextPlatform,
      title: variant.title || variant.headlineVi || prev.title || 'Bài quảng bá TryVibe',
      captionVi: variant.captionVi,
      hashtagsText: (variant.hashtags ?? []).join(' '),
      utmUrl: variant.utmUrl || prev.utmUrl,
    }));
    onNotify({
      kind: 'info',
      title: 'ĐÃ ÁP DỤNG BẢN THẢO AI',
      message: `Đã đưa phiên bản ${tabKey.toUpperCase()} kèm UTM vào trình soạn thảo.`,
    });
  };

  // 2. Promo Poster Generator (Price Frame + ISO QR -> MinIO)
  const handleGeneratePromoPoster = async () => {
    const productName = selectedProduct?.name || form.title.trim() || 'Thiết kế TryVibe Atelier';
    const imageUrl =
      posterImageSource.trim() ||
      resolveProductImageUrl(selectedProduct) ||
      `${STOREFRONT_BASE_URL}/images/lookbook-default.webp`;
    setPosterGenerating(true);
    const res = await adminFetch<PromoPosterGenerateResult>(
      '/api/v1/admin/marketing/promo-poster',
      {
        method: 'POST',
        timeoutMs: 35_000,
        body: JSON.stringify({
          productName,
          imageUrl,
          originalPriceVnd: Math.max(0, Math.round(Number(aiOriginalPrice || 0))),
          salePriceVnd: Math.max(0, Math.round(Number(aiSalePrice || 0))),
          campaignTitle: selectedCampaign?.name || 'TryVibe Fashion Atelier',
          badgeText: posterBadgeText.trim() || 'ƯU ĐÃI ĐỘC QUYỀN',
          targetUrl:
            form.utmUrl.trim() ||
            form.targetUrl.trim() ||
            `${STOREFRONT_BASE_URL}/bo-suu-tap`,
          voucherCode: form.voucherCode.trim().toUpperCase() || null,
          campaignId: form.campaignId || null,
        }),
      },
    );
    setPosterGenerating(false);
    if (res.ok && res.data) {
      const posterUrl = res.data.publicUrl || res.data.url;
      setForm((prev) => ({
        ...prev,
        posterAssetId: res.data!.assetId,
        posterImageUrl: posterUrl,
      }));
      onNotify({
        kind: 'success',
        title: 'ĐÃ TẠO POSTER GIÁ + QR (MINIO)',
        message: 'Poster đóng khung giá & mã QR chuẩn ISO đã được lưu MinIO và gắn vào bài đăng.',
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẠO POSTER THẤT BẠI',
        message: res.error?.message || 'Không thể tạo Poster khuyến mãi từ Media Pipeline.',
      });
    }
  };

  // 3. Test Ping Webhook (HMAC)
  const handleTestWebhookPing = async () => {
    const target = form.webhookTargetUrl.trim();
    if (!target) {
      onNotify({
        kind: 'error',
        title: 'THIẾU WEBHOOK URL',
        message: 'Nhập địa chỉ Webhook (n8n / Make / Zapier) trước khi gửi thử.',
      });
      return;
    }
    setPingingWebhook(true);
    setPingResult(null);
    const started = performance.now();
    const res = await adminFetch<Record<string, unknown>>(
      '/api/v1/admin/marketing/social-posts/test-webhook',
      {
        method: 'POST',
        timeoutMs: 15_000,
        body: JSON.stringify({
          webhookTargetUrl: target,
          webhookSecret: form.webhookSecret.trim() || undefined,
          postId: form.id || undefined,
        }),
      },
    );
    const elapsedMs = Math.max(1, Math.round(performance.now() - started));
    setPingingWebhook(false);
    if (res.ok && res.data) {
      const d = res.data;
      setPingResult({
        ok: Boolean(d.ok),
        statusCode: typeof d.statusCode === 'number' ? d.statusCode : null,
        latencyMs: typeof d.latencyMs === 'number' ? d.latencyMs : elapsedMs,
        signatureHeader: String(d.signatureHeader ?? 'x-tryvibe-signature'),
        message: typeof d.message === 'string' ? d.message : null,
        error: typeof d.error === 'string' ? d.error : null,
      });
    } else {
      setPingResult({
        ok: false,
        statusCode: res.status || null,
        latencyMs: elapsedMs,
        signatureHeader: '—',
        error: res.error?.message || 'Gửi thử Webhook thất bại.',
      });
    }
  };

  const handleSaveSocialPost = async (
    event?: FormEvent<HTMLFormElement>,
  ): Promise<AdminSocialPostRecord | null> => {
    if (event) event.preventDefault();
    if (!canWrite) return null;
    if (!form.title.trim() || !form.captionVi.trim()) {
      onNotify({
        kind: 'error',
        title: 'THIẾU NỘI DUNG BÀI ĐĂNG',
        message: 'Vui lòng nhập Tiêu đề và Nội dung Caption tiếng Việt trước khi lưu.',
      });
      return null;
    }
    const hashtags = form.hashtagsText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mediaUrls = form.mediaUrlsText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const payload = {
      campaignId: form.campaignId || null,
      platform: form.platform,
      publishMode: form.publishMode,
      title: form.title.trim(),
      captionVi: form.captionVi.trim(),
      hashtags,
      mediaUrls,
      posterAssetId: form.posterAssetId || null,
      posterImageUrl: form.posterImageUrl.trim() || null,
      targetUrl: form.targetUrl.trim() || null,
      utmUrl: form.utmUrl.trim() || null,
      voucherCode: form.voucherCode.trim().toUpperCase() || null,
      webhookTargetUrl: form.webhookTargetUrl.trim() || null,
      webhookSecret: form.webhookSecret.trim() || undefined,
      scheduledAt: toIsoOrNull(form.scheduledAt),
    };

    setSaving(true);
    const isEdit = Boolean(form.id);
    const res = await adminFetch<AdminSocialPostRecord>(
      isEdit
        ? `/api/v1/admin/marketing/social-posts/${encodeURIComponent(form.id!)}`
        : '/api/v1/admin/marketing/social-posts',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setSaving(false);

    if (res.ok && res.data) {
      setForm((prev) => ({ ...prev, id: res.data!.id }));
      onNotify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT BÀI ĐĂNG MXH' : 'ĐÃ LƯU BẢN NHÁP MXH',
        message: `Đã lưu bài đăng "${form.title}" (${form.platform}).`,
      });
      await loadData();
      return res.data;
    }
    onNotify({
      kind: 'error',
      title: 'LƯU BÀI ĐĂNG THẤT BẠI',
      message: res.error?.message || 'Không thể lưu bài đăng MXH.',
    });
    return null;
  };

  const handlePublishMode = async (
    targetPost: AdminSocialPostRecord | null,
    mode: SocialPublishMode,
  ) => {
    if (!canWrite) return;
    let post = targetPost;
    if (!post) {
      post = await handleSaveSocialPost();
      if (!post) return;
    }

    setPublishingId(post.id);
    const res = await adminFetch<Record<string, unknown>>(
      `/api/v1/admin/marketing/social-posts/${encodeURIComponent(post.id)}/publish`,
      {
        method: 'POST',
        timeoutMs: 25_000,
        body: JSON.stringify({
          publishMode: mode,
          webhookTargetUrl:
            mode === SocialPublishMode.WEBHOOK_DISPATCH
              ? form.webhookTargetUrl.trim() || post.webhookTargetUrl || undefined
              : undefined,
          webhookSecret:
            mode === SocialPublishMode.WEBHOOK_DISPATCH
              ? form.webhookSecret.trim() || undefined
              : undefined,
        }),
      },
    );
    setPublishingId(null);

    if (res.ok && res.data) {
      const result = res.data;
      if (mode === SocialPublishMode.DOWNLOAD_KIT) {
        const kit = result.kit as Record<string, unknown> | undefined;
        const copyText =
          typeof kit?.copyReadyText === 'string'
            ? kit.copyReadyText
            : [
                post.captionVi,
                (post.hashtags ?? []).join(' '),
                post.utmUrl ? `👉 ${post.utmUrl}` : '',
              ]
                .filter(Boolean)
                .join('\n\n');
        try {
          await navigator.clipboard.writeText(copyText);
        } catch {
          // Clipboard fallback ignored
        }
        const downloadUrl =
          (typeof kit?.posterImageUrl === 'string' && kit.posterImageUrl) ||
          post.posterImageUrl ||
          post.posterUrl ||
          post.mediaUrls?.[0];
        if (downloadUrl) {
          const link = document.createElement('a');
          link.href = downloadUrl;
          link.download = `tryvibe-social-kit-${post.id.slice(0, 8)}.png`;
          link.target = '_blank';
          link.rel = 'noreferrer';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        }
        onNotify({
          kind: 'success',
          title: 'KIT_EXPORTED · ĐÃ SAO CHÉP & TẢI POSTER',
          message:
            'Đã sao chép Caption chuẩn UTM vào clipboard, kích hoạt tải Poster và đánh dấu KIT_EXPORTED.',
        });
      } else if (mode === SocialPublishMode.WEBHOOK_DISPATCH) {
        onNotify({
          kind: result.ok === false ? 'error' : 'success',
          title: 'PHÁT WEBHOOK ĐA NỀN TẢNG',
          message:
            result.ok === false
              ? String(result.error || 'Webhook trả về lỗi.')
              : `Đã phát Webhook thành công (chữ ký: ${String(result.signatureHeader ?? 'HMAC-SHA256')}).`,
        });
      } else {
        const isSb = Boolean(result.isSandbox ?? result.isSandboxMode);
        const extId = String(result.externalPostId ?? '—');
        onNotify({
          kind: 'success',
          title: isSb
            ? 'META_PAGE_DIRECT (SANDBOX ADAPTER)'
            : 'META_PAGE_DIRECT · ĐÃ ĐĂNG TRỰC TIẾP',
          message: `Đã xuất bản bài đăng lên Meta Page · ID: ${extId}.`,
        });
      }
      await loadData();
    } else {
      onNotify({
        kind: 'error',
        title: `XUẤT BẢN (${mode}) THẤT BẠI`,
        message: res.error?.message || 'Không thể thực hiện xuất bản bài đăng MXH.',
      });
    }
  };

  const handleDeletePost = async (post: AdminSocialPostRecord) => {
    if (!canWrite) return;
    setDeletingId(post.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/marketing/social-posts/${encodeURIComponent(post.id)}`,
      { method: 'DELETE' },
    );
    setDeletingId(null);
    if (res.ok) {
      if (form.id === post.id) setForm(EMPTY_SOCIAL_FORM);
      onNotify({
        kind: 'success',
        title: 'ĐÃ XÓA BÀI ĐĂNG MXH',
        message: `Đã xóa bài đăng "${post.title || post.id.slice(0, 8)}".`,
      });
      await loadData();
    } else {
      onNotify({
        kind: 'error',
        title: 'XÓA THẤT BẠI',
        message: res.error?.message || 'Không thể xóa bài đăng MXH.',
      });
    }
  };

  const loadPostIntoComposer = (post: AdminSocialPostRecord) => {
    setForm({
      id: post.id,
      campaignId: post.campaignId ?? '',
      platform: post.platform,
      publishMode: post.publishMode,
      title: post.title ?? '',
      captionVi: post.captionVi ?? '',
      hashtagsText: (post.hashtags ?? []).join(' '),
      targetUrl: post.targetUrl ?? `${STOREFRONT_BASE_URL}/bo-suu-tap`,
      utmUrl: post.utmUrl ?? '',
      voucherCode: post.voucherCode ?? '',
      posterAssetId: post.posterAssetId ?? null,
      posterImageUrl: post.posterImageUrl ?? post.posterUrl ?? '',
      mediaUrlsText: (post.mediaUrls ?? []).join('\n'),
      webhookTargetUrl: post.webhookTargetUrl ?? '',
      webhookSecret: '',
      scheduledAt: toLocalDtInput(post.scheduledAt),
    });
    setPingResult(null);
  };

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
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';

  return (
    <div data-testid="social-post-kit-panel" className="space-y-6">
      {/* Studio Composer + AI Copywriter + Promo Poster Generator */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Multi-Mode Social Post Station · AI Copywriter · Promo Poster + QR · Webhook HMAC
            </p>
            <h3 className="font-editorial mt-0.5 text-3xl">
              Trạm Đăng Bài Mạng Xã Hội Đa Chế Độ ({posts.length})
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              Soạn bài quảng bá 3 nền tảng (Facebook / TikTok / Zalo) bằng AI, tạo Poster khung giá
              + QR lưu MinIO và xuất bản linh hoạt theo 3 chế độ: <code>DOWNLOAD_KIT</code>,{' '}
              <code>WEBHOOK_DISPATCH</code>, <code>META_PAGE_DIRECT</code>.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                setForm(EMPTY_SOCIAL_FORM);
                setPingResult(null);
              }}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-xs"
            >
              + Bài mới
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-xs disabled:opacity-50"
            >
              Làm mới
            </button>
          </div>
        </div>

        {/* AI Copywriter & Promo Poster Bar */}
        <div className={`mt-5 space-y-4 rounded-2xl border p-4 ${subCardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
              Trợ lý AI Soạn Nội Dung &amp; Sinh Poster Giá + QR ISO
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="social-ai-copy-btn"
                disabled={aiLoading}
                onClick={() => void handleGenerateAiCopy()}
                className={`rounded-full px-4 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {aiLoading ? 'AI đang soạn...' : '✦ AI Soạn Nội Dung Quảng Bá'}
              </button>
              <button
                type="button"
                data-testid="social-promo-poster-btn"
                disabled={posterGenerating}
                onClick={() => void handleGeneratePromoPoster()}
                className="rounded-full border border-[#B08A4A] bg-[#B08A4A]/15 px-4 py-1.5 text-xs font-semibold text-[#8A672C] disabled:opacity-50 dark:text-[#EBCF8F]"
              >
                {posterGenerating ? 'Đang dựng Poster...' : '❖ Tạo Poster Đóng Khung Giá + QR'}
              </button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <label className="text-xs">
              <span className={mutedCls}>Sản phẩm trọng tâm</span>
              <select
                value={aiProductId}
                onChange={(e) => {
                  setAiProductId(e.target.value);
                  const prod = products.find((p) => p.id === e.target.value);
                  if (prod) {
                    if (prod.minPriceVnd) {
                      setAiOriginalPrice(String(prod.minPriceVnd));
                      setAiSalePrice(String(Math.round(prod.minPriceVnd * 0.85)));
                    }
                    const prodImg = resolveProductImageUrl(prod);
                    if (prodImg) setPosterImageSource(prodImg);
                    setForm((prev) => ({
                      ...prev,
                      targetUrl: `${STOREFRONT_BASE_URL}/san-pham/${prod.slug}`,
                    }));
                  }
                }}
                className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs ${inputCls}`}
              >
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs">
              <span className={mutedCls}>Giá gốc (₫)</span>
              <input
                type="number"
                min={0}
                value={aiOriginalPrice}
                onChange={(e) => setAiOriginalPrice(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="text-xs">
              <span className={mutedCls}>Giá ưu đãi (₫)</span>
              <input
                type="number"
                min={0}
                value={aiSalePrice}
                onChange={(e) => setAiSalePrice(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="text-xs">
              <span className={mutedCls}>Giọng văn AI</span>
              <select
                value={aiTone}
                onChange={(e) =>
                  setAiTone(
                    e.target.value as 'QUIET_LUXURY' | 'URGENT_FLASH' | 'STORYTELLING',
                  )
                }
                className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs ${inputCls}`}
              >
                <option value="QUIET_LUXURY">Quiet Luxury (Editorial)</option>
                <option value="URGENT_FLASH">Flash Sale Khẩn cấp</option>
                <option value="STORYTELLING">Kể chuyện Xưởng may</option>
              </select>
            </label>

            <label className="text-xs">
              <span className={mutedCls}>Nhãn góc Poster</span>
              <input
                type="text"
                value={posterBadgeText}
                onChange={(e) => setPosterBadgeText(e.target.value)}
                placeholder="FLASH SALE -20%"
                className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 text-xs ${inputCls}`}
              />
            </label>
          </div>

          {/* 3-Tab AI Copy Preview */}
          {aiCopyResult ? (
            <div className="rounded-2xl border border-[#B08A4A]/35 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ['facebook', 'Facebook Editorial'],
                      ['tiktok', 'TikTok Hook 15s'],
                      ['zalo', 'Zalo ngắn'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setAiTab(k)}
                      className={`rounded-full px-3 py-1 text-[11px] font-semibold ${
                        aiTab === k
                          ? darkMode
                            ? 'bg-[#EBCF8F] text-[#1C1410]'
                            : 'bg-[#1C1410] text-[#EBCF8F]'
                          : 'border border-[#B08A4A]/35'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  data-testid="social-ai-apply-btn"
                  onClick={() => applyAiVariantToComposer(aiTab)}
                  className="rounded-full bg-[#1E4B32] px-3.5 py-1 text-[11px] font-semibold text-white"
                >
                  ✓ Áp dụng bản này vào trình soạn thảo
                </button>
              </div>
              <div className="mt-3 space-y-1.5 text-xs">
                <p className="font-semibold">
                  {aiCopyResult.variants[aiTab].title ||
                    aiCopyResult.variants[aiTab].headlineVi}
                </p>
                <pre className="whitespace-pre-wrap rounded-xl bg-black/5 p-3 font-sans text-xs leading-relaxed dark:bg-black/30">
                  {aiCopyResult.variants[aiTab].captionVi}
                </pre>
                <p className={`break-all font-mono text-[10.5px] ${goldTextCls}`}>
                  UTM: {aiCopyResult.variants[aiTab].utmUrl}
                </p>
              </div>
            </div>
          ) : null}
        </div>

        {/* Main Social Post Form */}
        <form onSubmit={(e) => void handleSaveSocialPost(e)} className="mt-5 grid gap-5 lg:grid-cols-[1.35fr_0.9fr]">
          <div className="space-y-3.5">
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="text-xs">
                <span className={secondaryCls}>Chiến dịch gắn kết</span>
                <select
                  value={form.campaignId}
                  onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Độc lập —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Nền tảng (platform)</span>
                <select
                  value={form.platform}
                  onChange={(e) =>
                    setForm({ ...form, platform: e.target.value as SocialPlatform })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(SocialPlatform).map((pl) => (
                    <option key={pl} value={pl}>
                      {PLATFORM_LABEL[pl]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Mã Voucher đính kèm</span>
                <input
                  type="text"
                  value={form.voucherCode}
                  onChange={(e) =>
                    setForm({ ...form, voucherCode: e.target.value.toUpperCase() })
                  }
                  placeholder="VD: LINH10"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
                />
              </label>
            </div>

            <label className="block text-xs">
              <span className={secondaryCls}>Tiêu đề bài đăng *</span>
              <input
                type="text"
                required
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="VD: Ra mắt Bộ sưu tập Lụa Thu Đông 2026"
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={secondaryCls}>Nội dung Caption tiếng Việt *</span>
              <textarea
                rows={5}
                required
                value={form.captionVi}
                onChange={(e) => setForm({ ...form, captionVi: e.target.value })}
                placeholder="Nội dung bài đăng kèm ưu đãi và lời kêu gọi hành động..."
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Hashtags</span>
                <input
                  type="text"
                  value={form.hashtagsText}
                  onChange={(e) => setForm({ ...form, hashtagsText: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
              <label className="text-xs">
                <span className={secondaryCls}>Link UTM chuẩn</span>
                <input
                  type="text"
                  value={form.utmUrl}
                  onChange={(e) => setForm({ ...form, utmUrl: e.target.value })}
                  placeholder="https://...?utm_source=facebook..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            {/* Webhook Configuration + Test Ping + Schedule */}
            <div className={`space-y-3 rounded-2xl border p-4 ${subCardCls}`}>
              <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                Cấu hình Webhook HMAC &amp; Hẹn lịch Phát sóng
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs">
                  <span className={mutedCls}>Webhook URL (n8n / Make / Zapier)</span>
                  <input
                    type="url"
                    value={form.webhookTargetUrl}
                    onChange={(e) => setForm({ ...form, webhookTargetUrl: e.target.value })}
                    placeholder="https://hooks.n8n.cloud/..."
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={mutedCls}>Webhook Secret (ký HMAC-SHA256)</span>
                  <input
                    type="password"
                    value={form.webhookSecret}
                    onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })}
                    placeholder="whsec_..."
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={mutedCls}>Hẹn giờ phát tự động (scheduledAt · VN)</span>
                  <input
                    type="datetime-local"
                    value={form.scheduledAt}
                    onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })}
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <div className="flex items-end">
                  <button
                    type="button"
                    data-testid="social-test-webhook-btn"
                    disabled={pingingWebhook}
                    onClick={() => void handleTestWebhookPing()}
                    className="w-full rounded-full border border-[#B08A4A] px-4 py-2 text-xs font-semibold text-[#8A672C] hover:bg-[#B08A4A]/15 disabled:opacity-50 dark:text-[#EBCF8F]"
                  >
                    {pingingWebhook ? 'Đang gửi Test Ping...' : '⚡ Gửi thử (Test Ping HMAC)'}
                  </button>
                </div>
              </div>

              {pingResult ? (
                <div
                  data-testid="social-webhook-ping-result"
                  className={`rounded-xl border px-3.5 py-2.5 font-mono text-[11px] ${
                    pingResult.ok
                      ? 'border-emerald-500/45 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-rose-500/45 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  <p className="font-bold">
                    {pingResult.ok ? '✓ PING THÀNH CÔNG' : '✕ PING THẤT BẠI'} · HTTP{' '}
                    {pingResult.statusCode ?? 'N/A'} · {pingResult.latencyMs}ms
                  </p>
                  <p className="mt-0.5 truncate" title={pingResult.signatureHeader}>
                    Signature: {pingResult.signatureHeader}
                  </p>
                  {pingResult.error || pingResult.message ? (
                    <p className="mt-0.5">{pingResult.error || pingResult.message}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {/* Right Column: Poster Preview + 3 Publish Mode Buttons */}
          <div className="space-y-4">
            <div className={`rounded-2xl border p-4 ${subCardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                  Poster Đóng Khung Giá + QR (MinIO)
                </p>
                <label className="cursor-pointer rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 text-[10.5px]">
                  {uploadingMedia ? 'Đang tải...' : '↑ Tải ảnh tự chọn'}
                  <input
                    type="file"
                    accept="image/webp,image/png,image/jpeg"
                    disabled={uploadingMedia}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (!f) return;
                      setUploadingMedia(true);
                      const up = await uploadMediaFormData(f, MediaAssetType.EDITORIAL_PHOTO);
                      setUploadingMedia(false);
                      if (up.ok) {
                        setForm((prev) => ({
                          ...prev,
                          posterAssetId: up.assetId,
                          posterImageUrl: up.url,
                        }));
                      }
                    }}
                    className="hidden"
                  />
                </label>
              </div>
              <div className="mt-3 flex aspect-[4/5] w-full items-center justify-center overflow-hidden rounded-xl border border-[#B08A4A]/30 bg-[#16100C]">
                {form.posterImageUrl ? (
                  <img
                    src={form.posterImageUrl}
                    alt="Promo Poster Preview"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <p className="p-4 text-center text-xs text-[#EBCF8F]/70">
                    Nhấn &ldquo;Tạo Poster Đóng Khung Giá + QR&rdquo; ở trên để dựng Poster tự động
                    lưu MinIO.
                  </p>
                )}
              </div>
              {form.posterAssetId ? (
                <p className={`mt-2 truncate font-mono text-[10px] ${mutedCls}`}>
                  posterAssetId: {form.posterAssetId}
                </p>
              ) : null}
            </div>

            {canWrite ? (
              <div className={`space-y-2 rounded-2xl border p-4 ${subCardCls}`}>
                <p className={`text-xs font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                  Lưu &amp; 3 Chế Độ Xuất Bản Thực Tế
                </p>
                <button
                  type="submit"
                  disabled={saving}
                  className="w-full rounded-full border border-[#B08A4A] px-4 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  {saving
                    ? 'Đang lưu...'
                    : form.id
                      ? 'Lưu thay đổi bản thảo'
                      : 'Lưu bản thảo (DRAFT / SCHEDULED)'}
                </button>
                <button
                  type="button"
                  data-testid="social-publish-download-kit-btn"
                  disabled={Boolean(publishingId) || saving}
                  onClick={() => void handlePublishMode(null, SocialPublishMode.DOWNLOAD_KIT)}
                  className={`w-full rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-50 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  1. DOWNLOAD_KIT (Copy UTM + Tải Poster)
                </button>
                <button
                  type="button"
                  data-testid="social-publish-webhook-btn"
                  disabled={Boolean(publishingId) || saving}
                  onClick={() =>
                    void handlePublishMode(null, SocialPublishMode.WEBHOOK_DISPATCH)
                  }
                  className="w-full rounded-full bg-sky-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
                >
                  2. WEBHOOK_DISPATCH (Phát Webhook HMAC)
                </button>
                <button
                  type="button"
                  data-testid="social-publish-meta-direct-btn"
                  disabled={Boolean(publishingId) || saving}
                  onClick={() =>
                    void handlePublishMode(null, SocialPublishMode.META_PAGE_DIRECT)
                  }
                  className="w-full rounded-full bg-[#1E4B32] px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
                >
                  3. META_PAGE_DIRECT (Đăng Trực Tiếp / Sandbox)
                </button>
              </div>
            ) : null}
          </div>
        </form>
      </section>

      {/* Paginated Social Posts History Table */}
      <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
          <h4 className="font-editorial text-2xl">
            Lịch sử Bài đăng Mạng Xã Hội ({filteredPosts.length})
          </h4>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value as 'ALL' | SocialPlatform)}
              aria-label="Lọc theo nền tảng MXH"
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi nền tảng</option>
              {Object.values(SocialPlatform).map((pl) => (
                <option key={pl} value={pl}>
                  {PLATFORM_LABEL[pl]}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'ALL' | SocialPostStatus)}
              aria-label="Lọc theo trạng thái bài đăng"
              className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi trạng thái</option>
              {Object.values(SocialPostStatus).map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tiêu đề, caption..."
              className={`w-48 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        <div className="w-full overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
              <tr>
                <th className="px-5 py-3">Bài đăng &amp; Poster</th>
                <th className="whitespace-nowrap px-4 py-3">Nền tảng &amp; Chế độ</th>
                <th className="whitespace-nowrap px-4 py-3">Kết quả Xuất bản</th>
                <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {loading ? (
                <tr>
                  <td colSpan={5} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Đang tải lịch sử bài đăng MXH...
                  </td>
                </tr>
              ) : filteredPosts.length === 0 ? (
                <tr>
                  <td colSpan={5} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có bài đăng mạng xã hội nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                postsPag.paginatedItems.map((post) => {
                  const posterSrc = post.posterImageUrl || post.posterUrl;
                  const isSandbox = Boolean(post.isSandbox ?? post.isSandboxMode);
                  return (
                    <tr key={post.id}>
                      <td className="px-5 py-3.5 align-top">
                        <div className="flex items-start gap-3">
                          {posterSrc ? (
                            <img
                              src={posterSrc}
                              alt={post.title || 'Poster'}
                              className="h-12 w-10 shrink-0 rounded-lg border border-[#B08A4A]/30 object-cover"
                            />
                          ) : null}
                          <div className="min-w-0">
                            <p
                              className="max-w-[240px] truncate font-semibold"
                              title={post.title || 'Không tiêu đề'}
                            >
                              {post.title || 'Không tiêu đề'}
                            </p>
                            <p
                              className={`mt-0.5 max-w-[240px] truncate text-[11px] ${mutedCls}`}
                              title={post.captionVi}
                            >
                              {post.captionVi}
                            </p>
                            {post.voucherCode ? (
                              <span className="mt-1 inline-block rounded bg-[#B08A4A]/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                                Voucher: {post.voucherCode}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span className="inline-block rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 font-mono text-[10px]">
                          {PLATFORM_LABEL[post.platform] ?? post.platform}
                        </span>
                        <p className={`mt-1 font-mono text-[10px] ${mutedCls}`}>
                          {PUBLISH_MODE_LABEL[post.publishMode] ?? post.publishMode}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
                        {post.externalPostId ? (
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="max-w-[160px] truncate font-semibold"
                                title={post.externalPostId}
                              >
                                ID: {post.externalPostId}
                              </span>
                              {isSandbox ? (
                                <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-bold text-amber-600 dark:text-amber-300">
                                  SANDBOX
                                </span>
                              ) : null}
                            </div>
                            {post.externalPostUrl ? (
                              <a
                                href={post.externalPostUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="block max-w-[180px] truncate text-sky-600 underline dark:text-sky-300"
                              >
                                Mở bài đăng ↗
                              </a>
                            ) : null}
                          </div>
                        ) : post.scheduledAt ? (
                          <span className={mutedCls}>
                            Hẹn: {formatVnDateTime(post.scheduledAt)}
                          </span>
                        ) : (
                          <span className={mutedCls}>
                            {formatVnDateTime(post.publishedAt || post.createdAt)}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                            post.status === SocialPostStatus.PUBLISHED ||
                            post.status === SocialPostStatus.KIT_EXPORTED
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                              : post.status === SocialPostStatus.FAILED
                                ? 'border-rose-500/45 bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                : 'border-[#B08A4A]/40 text-[#B08A4A]'
                          }`}
                        >
                          {post.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => loadPostIntoComposer(post)}
                            className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px]"
                          >
                            Nạp vào Studio
                          </button>
                          {canWrite ? (
                            <>
                              <button
                                type="button"
                                disabled={publishingId === post.id}
                                onClick={() => void handlePublishMode(post, post.publishMode)}
                                className="whitespace-nowrap rounded-full bg-[#1E4B32] px-2.5 py-1 text-[10.5px] font-semibold text-white disabled:opacity-45"
                              >
                                {publishingId === post.id ? '...' : 'Xuất bản'}
                              </button>
                              <button
                                type="button"
                                disabled={deletingId === post.id}
                                onClick={() => void handleDeletePost(post)}
                                className="whitespace-nowrap rounded-full border border-[#8B2E2E]/45 px-2.5 py-1 text-[10.5px] text-[#8B2E2E] disabled:opacity-45 dark:text-rose-300"
                              >
                                Xóa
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
          page={postsPag.page}
          pageSize={postsPag.pageSize}
          totalItems={postsPag.totalItems}
          onPageChange={postsPag.setPage}
          onPageSizeChange={postsPag.setPageSize}
          pageSizeOptions={postsPag.pageSizeOptions}
          itemLabel="bài đăng MXH"
          loading={loading}
        />
      </section>
    </div>
  );
}
