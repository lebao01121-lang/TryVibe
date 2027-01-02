'use client';

import {
  useCallback,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  LookbookCollectionType,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchText,
  buildStorefrontLiveUrl,
  getBffBaseUrl,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';

export interface EditorialPanelNotify {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface EditorialCollectionSummary {
  id: string;
  slug: string;
  name: string;
  collectionType: LookbookCollectionType;
  imageUrl: string;
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

// ============================================================================
// SEO 2.0 Metadata Editor Panel (Products & Collections)
// ============================================================================

export interface SeoMetadataEditorPanelProps {
  products: readonly ProductSpuDto[];
  collections: readonly EditorialCollectionSummary[];
  canWrite: boolean;
  darkMode: boolean;
  onNotify: (payload: EditorialPanelNotify) => void;
  onSaved: () => void;
}

type SeoTargetKind = 'PRODUCT' | 'OCCASION' | 'SEASON';

export function SeoMetadataEditorPanel({
  products,
  collections,
  canWrite,
  darkMode,
  onNotify,
  onSaved,
}: SeoMetadataEditorPanelProps) {
  const [kind, setKind] = useState<SeoTargetKind>('PRODUCT');
  const [searchQuery, setSearchQuery] = useState('');
  const [seoFilter, setSeoFilter] = useState<'ALL' | 'CONFIGURED' | 'DEFAULT'>(
    'ALL',
  );
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [seoTitle, setSeoTitle] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [ogImageUrl, setOgImageUrl] = useState('');
  const [saving, setSaving] = useState(false);

  const items = useMemo(() => {
    if (kind === 'PRODUCT') {
      return products.map((p) => {
        const raw = p as unknown as Record<string, unknown>;
        const firstVar = Array.isArray(p.variants) ? p.variants[0] : undefined;
        const rawThumb =
          firstVar?.lookbookMainUrl ||
          firstVar?.rackFrontUrl ||
          (typeof raw.lookbookMainUrl === 'string' ? raw.lookbookMainUrl : '') ||
          (typeof raw.thumbnailUrl === 'string' ? raw.thumbnailUrl : '') ||
          (typeof raw.ogImageUrl === 'string' ? raw.ogImageUrl : '');
        return {
          id: p.id,
          slug: p.slug,
          name: p.name,
          urlPath: `/san-pham/${p.slug}`,
          thumbUrl: rawThumb.trim()
            ? normalizeAdminMediaUrl(rawThumb.trim()) || rawThumb.trim()
            : '',
          seoTitle: typeof raw.seoTitle === 'string' ? raw.seoTitle : '',
          seoDescription:
            typeof raw.seoDescription === 'string' ? raw.seoDescription : '',
          ogImageUrl: typeof raw.ogImageUrl === 'string' ? raw.ogImageUrl : '',
          fallbackDesc: p.subtitle || p.description || '',
        };
      });
    }
    const targetType =
      kind === 'OCCASION'
        ? LookbookCollectionType.OCCASION
        : LookbookCollectionType.SEASONAL;
    return collections
      .filter((c) => c.collectionType === targetType)
      .map((c) => {
        const rawThumb = (c.ogImageUrl || c.imageUrl || '').trim();
        return {
          id: c.id,
          slug: c.slug,
          name: c.name,
          urlPath:
            kind === 'OCCASION'
              ? `/bo-suu-tap/${c.slug}`
              : `/bo-suu-tap?season=${c.slug}`,
          thumbUrl: rawThumb
            ? normalizeAdminMediaUrl(rawThumb) || rawThumb
            : '',
          seoTitle: c.seoTitle ?? '',
          seoDescription: c.seoDescription ?? '',
          ogImageUrl: c.ogImageUrl ?? c.imageUrl ?? '',
          fallbackDesc: `Khám phá bộ sưu tập ${c.name} tại TryVibe.`,
        };
      });
  }, [collections, kind, products]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((it) => {
      const hasCustomSeo = Boolean(
        it.seoTitle.trim() || it.seoDescription.trim() || it.ogImageUrl.trim(),
      );
      if (seoFilter === 'CONFIGURED' && !hasCustomSeo) return false;
      if (seoFilter === 'DEFAULT' && hasCustomSeo) return false;
      if (q) {
        const hay =
          `${it.name} ${it.urlPath} ${it.seoTitle} ${it.seoDescription}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, searchQuery, seoFilter]);

  const seoPag = usePagination(filteredItems, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [kind, searchQuery, seoFilter],
  });

  const editingItem = useMemo(
    () =>
      editingItemId
        ? (items.find((it) => it.id === editingItemId) ?? null)
        : null,
    [items, editingItemId],
  );

  const openSeoEditor = (item: (typeof items)[number]) => {
    setEditingItemId(item.id);
    setSeoTitle(item.seoTitle);
    setSeoDescription(item.seoDescription);
    setOgImageUrl(item.ogImageUrl);
  };

  const handleSaveSeo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingItem || !canWrite) return;
    setSaving(true);
    const endpoint =
      kind === 'PRODUCT'
        ? `/api/v1/admin/products/${encodeURIComponent(editingItem.id)}`
        : kind === 'OCCASION'
          ? `/api/v1/admin/occasions/${encodeURIComponent(editingItem.id)}`
          : `/api/v1/admin/seasons/${encodeURIComponent(editingItem.id)}`;

    const res = await adminFetch<unknown>(endpoint, {
      method: 'PATCH',
      body: JSON.stringify({
        seoTitle: seoTitle.trim() || null,
        seoDescription: seoDescription.trim() || null,
        ogImageUrl: ogImageUrl.trim() || null,
      }),
    });
    setSaving(false);

    if (res.ok) {
      const savedName = editingItem.name;
      setEditingItemId(null);
      onNotify({
        kind: 'success',
        title: 'ĐÃ LƯU THÔNG TIN TÌM KIẾM GOOGLE',
        message: `Đã lưu tiêu đề, mô tả tìm kiếm và ảnh chia sẻ cho "${savedName}".`,
      });
      onSaved();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message:
          res.error?.message ||
          'Không thể cập nhật tiêu đề và mô tả tìm kiếm Google.',
      });
    }
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  return (
    <section
      data-testid="editorial-seo-panel"
      className={`overflow-hidden rounded-2xl border ${cardCls}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
        <div>
          <h3 className="text-lg font-semibold tracking-tight">
            Quản lý Tiêu đề &amp; Mô tả Tìm kiếm Google
          </h3>
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Tối ưu tiêu đề tìm kiếm, đoạn mô tả tóm tắt và ảnh đại diện khi chia sẻ liên kết qua Facebook, Zalo hoặc TikTok.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['PRODUCT', `Sản phẩm (${products.length})`],
              [
                'OCCASION',
                `Dịp mặc (${collections.filter((c) => c.collectionType === LookbookCollectionType.OCCASION).length})`,
              ],
              [
                'SEASON',
                `Mùa Lookbook (${collections.filter((c) => c.collectionType === LookbookCollectionType.SEASONAL).length})`,
              ],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                setEditingItemId(null);
              }}
              className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                kind === k
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--adm-border)] px-5 py-3">
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Tìm theo tên mục, đường dẫn hoặc tiêu đề..."
          aria-label="Tìm mục cần chỉnh sửa SEO"
          className={`min-w-[220px] flex-1 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
        />
        <select
          aria-label="Lọc trạng thái cấu hình tìm kiếm"
          value={seoFilter}
          onChange={(e) =>
            setSeoFilter(e.target.value as 'ALL' | 'CONFIGURED' | 'DEFAULT')
          }
          className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
        >
          <option value="ALL">Tất cả mục ({items.length})</option>
          <option value="CONFIGURED">Đã tùy chỉnh tiêu đề riêng</option>
          <option value="DEFAULT">Đang dùng mẫu mặc định</option>
        </select>
      </div>

      {filteredItems.length === 0 ? (
        <p className={`py-8 text-center text-xs ${mutedCls}`}>
          Không có mục nào khớp điều kiện lọc hiện tại.
        </p>
      ) : (
        <>
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="whitespace-nowrap px-5 py-3">Tên mục</th>
                  <th className="whitespace-nowrap px-4 py-3">
                    Tiêu đề tìm kiếm Google
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">Mô tả tóm tắt</th>
                  <th className="whitespace-nowrap px-4 py-3">
                    Ảnh chia sẻ mạng xã hội
                  </th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">
                    Thao tác
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {seoPag.paginatedItems.map((item) => {
                  const effectiveTitle =
                    item.seoTitle.trim() || `${item.name} | TryVibe`;
                  const effectiveDesc =
                    item.seoDescription.trim() || item.fallbackDesc || '—';
                  const socialImg = item.ogImageUrl.trim()
                    ? normalizeAdminMediaUrl(item.ogImageUrl.trim()) ||
                      item.ogImageUrl.trim()
                    : item.thumbUrl;
                  const hasCustomSeo = Boolean(
                    item.seoTitle.trim() || item.seoDescription.trim(),
                  );

                  return (
                    <tr
                      key={item.id}
                      className="hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-3">
                          {item.thumbUrl ? (
                            <img
                              src={item.thumbUrl}
                              alt={item.name}
                              className="h-12 w-9 shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                            />
                          ) : (
                            <span className="flex h-12 w-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-[var(--adm-border-strong)] px-1 text-center text-[8.5px] leading-tight text-[var(--adm-text-muted)]">
                              Chưa ảnh
                            </span>
                          )}
                          <div className="min-w-0">
                            <p
                              title={item.name}
                              className="max-w-[220px] truncate font-semibold"
                            >
                              {item.name}
                            </p>
                            <p
                              title={item.urlPath}
                              className={`max-w-[220px] truncate font-mono text-[10.5px] ${mutedCls}`}
                            >
                              {item.urlPath}
                            </p>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <p
                          title={effectiveTitle}
                          className="max-w-[230px] truncate font-medium"
                        >
                          {effectiveTitle}
                        </p>
                        <span
                          className={`mt-0.5 inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${
                            hasCustomSeo
                              ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          {hasCustomSeo ? 'Đã tùy chỉnh' : 'Tự động từ tên mục'}
                        </span>
                      </td>

                      <td className="px-4 py-3">
                        <p
                          title={effectiveDesc}
                          className={`max-w-[260px] truncate text-[11.5px] ${mutedCls}`}
                        >
                          {effectiveDesc}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3">
                        {socialImg ? (
                          <div className="inline-flex items-center gap-2">
                            <img
                              src={socialImg}
                              alt={`Ảnh chia sẻ ${item.name}`}
                              className="h-9 w-14 shrink-0 rounded-md border border-[var(--adm-border)] object-cover"
                            />
                            <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                              {item.ogImageUrl.trim()
                                ? 'Ảnh riêng'
                                : 'Ảnh sản phẩm'}
                            </span>
                          </div>
                        ) : (
                          <span className={`text-[11px] ${mutedCls}`}>
                            Ảnh mặc định cửa hàng
                          </span>
                        )}
                      </td>

                      <td className="whitespace-nowrap px-5 py-3 text-right">
                        <button
                          type="button"
                          data-testid={`seo-edit-btn-${item.id}`}
                          onClick={() => openSeoEditor(item)}
                          className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-xs font-semibold hover:border-[var(--adm-text)]"
                        >
                          Chỉnh sửa SEO
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <PaginationBar
            page={seoPag.page}
            pageSize={seoPag.pageSize}
            totalItems={seoPag.totalItems}
            onPageChange={seoPag.setPage}
            onPageSizeChange={seoPag.setPageSize}
            pageSizeOptions={seoPag.pageSizeOptions}
            itemLabel="mục hiển thị"
          />
        </>
      )}

      {/* Slide-Over Drawer: Edit SEO Metadata + Live Google & Social Preview */}
      <AdminModalShell
        open={Boolean(editingItem)}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        ariaLabel="Chỉnh sửa Tiêu đề và Mô tả Tìm kiếm Google"
        title={
          editingItem
            ? `Chỉnh sửa SEO: ${editingItem.name}`
            : 'Chỉnh sửa Tiêu đề & Mô tả Google'
        }
        headerExtra={
          editingItem ? (
            <p className={`mt-0.5 font-mono text-[11px] ${mutedCls}`}>
              Đường dẫn trang bán hàng: {editingItem.urlPath}
            </p>
          ) : null
        }
        onClose={() => setEditingItemId(null)}
        onSubmit={handleSaveSeo}
        cancelLabel="Đóng"
        submitLabel={canWrite ? 'Lưu thông tin tìm kiếm' : undefined}
        submittingLabel="Đang lưu..."
        submitting={saving}
        submitTestId="seo-save-btn"
      >
        {editingItem ? (
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
            <div className="space-y-3.5">
              <label className="block">
                <div className="flex items-center justify-between">
                  <span className="font-semibold">
                    Tiêu đề hiển thị trên Google
                  </span>
                  <span
                    className={`font-mono text-[10px] tabular-nums ${
                      seoTitle.length > 65 ? 'text-amber-600' : mutedCls
                    }`}
                  >
                    {seoTitle.length}/60 ký tự khuyến nghị
                  </span>
                </div>
                <input
                  type="text"
                  maxLength={200}
                  disabled={!canWrite}
                  value={seoTitle}
                  onChange={(e) => setSeoTitle(e.target.value)}
                  placeholder={`${editingItem.name} | TryVibe`}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <div className="flex items-center justify-between">
                  <span className="font-semibold">
                    Mô tả tóm tắt trên Google
                  </span>
                  <span
                    className={`font-mono text-[10px] tabular-nums ${
                      seoDescription.length > 165 ? 'text-amber-600' : mutedCls
                    }`}
                  >
                    {seoDescription.length}/160 ký tự khuyến nghị
                  </span>
                </div>
                <textarea
                  rows={3}
                  maxLength={500}
                  disabled={!canWrite}
                  value={seoDescription}
                  onChange={(e) => setSeoDescription(e.target.value)}
                  placeholder={editingItem.fallbackDesc}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold">
                  Ảnh đại diện khi chia sẻ liên kết (tỷ lệ 1200×630)
                </span>
                <input
                  type="text"
                  disabled={!canWrite}
                  value={ogImageUrl}
                  onChange={(e) => setOgImageUrl(e.target.value)}
                  placeholder="/products/... hoặc https://..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>
            </div>

            {/* Live Google Search & Social Card Preview */}
            <div className="space-y-4 border-t border-[var(--adm-border)] pt-4">
              <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                <p className={`text-[11px] font-semibold ${goldTextCls}`}>
                  Xem trước kết quả tìm kiếm trên Google
                </p>
                <p className={`mt-2 font-mono text-[11px] ${mutedCls}`}>
                  {buildStorefrontLiveUrl(editingItem.urlPath)}
                </p>
                <p className="mt-1 text-base font-semibold text-sky-600 dark:text-sky-300">
                  {seoTitle.trim() || `${editingItem.name} | TryVibe`}
                </p>
                <p
                  className={`mt-1 line-clamp-2 text-xs leading-relaxed ${mutedCls}`}
                >
                  {seoDescription.trim() || editingItem.fallbackDesc}
                </p>
              </div>

              <div className={`overflow-hidden rounded-2xl border ${subCardCls}`}>
                <p
                  className={`border-b border-[var(--adm-border)] px-4 py-2 text-[11px] font-semibold ${goldTextCls}`}
                >
                  Xem trước thẻ chia sẻ (Facebook / Zalo / TikTok)
                </p>
                <div className="aspect-[1200/630] w-full bg-[var(--adm-surface-subtle)]">
                  {ogImageUrl.trim() || editingItem.thumbUrl ? (
                    <img
                      src={
                        normalizeAdminMediaUrl(
                          ogImageUrl.trim() || editingItem.thumbUrl,
                        ) ||
                        ogImageUrl.trim() ||
                        editingItem.thumbUrl
                      }
                      alt={`Ảnh chia sẻ ${editingItem.name}`}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div
                      className={`flex h-full items-center justify-center text-xs ${mutedCls}`}
                    >
                      Chưa chọn ảnh riêng — sẽ tự động dùng ảnh bìa của trang bán hàng
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </section>
  );
}

// ============================================================================
// Social Product Feeds Preview & Live Health Validation Panel
// ============================================================================

export interface SocialProductFeedsHealthPanelProps {
  darkMode: boolean;
  onNotify: (payload: EditorialPanelNotify) => void;
}

interface FeedCheckState {
  status: 'IDLE' | 'CHECKING' | 'HEALTHY' | 'ERROR';
  itemCount: number | null;
  summary: string;
  previewSnippet: string;
  checkedAt: string | null;
}

const INITIAL_FEED_STATE: FeedCheckState = {
  status: 'IDLE',
  itemCount: null,
  summary:
    'Chưa kiểm tra — nhấn "Kiểm tra nguồn cấp" để đối chiếu dữ liệu sản phẩm mới nhất.',
  previewSnippet: '',
  checkedAt: null,
};

export function SocialProductFeedsHealthPanel({
  darkMode,
  onNotify,
}: SocialProductFeedsHealthPanelProps) {
  const bffBase = useMemo(() => getBffBaseUrl(), []);
  const feedConfigs = useMemo(
    () =>
      [
        {
          key: 'google',
          name: 'Nguồn cấp Google Shopping',
          format: 'XML',
          path: '/bff/v1/storefront/feeds/google-shopping.xml',
          url: `${bffBase}/bff/v1/storefront/feeds/google-shopping.xml`,
          descVi:
            'Tự động đồng bộ tên sản phẩm, giá bán thực tế, giá khuyến mãi và tình trạng tồn kho lên Google Merchant Center.',
        },
        {
          key: 'meta',
          name: 'Nguồn cấp Danh mục Facebook & Instagram',
          format: 'CSV',
          path: '/bff/v1/storefront/feeds/meta-catalog.csv',
          url: `${bffBase}/bff/v1/storefront/feeds/meta-catalog.csv`,
          descVi:
            'Bảng danh mục sản phẩm chuẩn tiếng Việt dành cho quảng cáo động trên Facebook và Instagram.',
        },
        {
          key: 'tiktok',
          name: 'Nguồn cấp Danh mục TikTok Shop',
          format: 'Dữ liệu trực tuyến',
          path: '/bff/v1/storefront/feeds/tiktok-catalog.json',
          url: `${bffBase}/bff/v1/storefront/feeds/tiktok-catalog.json`,
          descVi:
            'Đồng bộ danh sách sản phẩm đang mở bán, đơn vị tiền tệ VND và số lượng tồn kho cho kênh TikTok.',
        },
      ] as const,
    [bffBase],
  );

  const [checks, setChecks] = useState<Record<string, FeedCheckState>>({
    google: INITIAL_FEED_STATE,
    meta: INITIAL_FEED_STATE,
    tiktok: INITIAL_FEED_STATE,
  });
  const [samplePreviewKey, setSamplePreviewKey] = useState<string | null>(null);

  const validateFeed = useCallback(
    async (key: 'google' | 'meta' | 'tiktok', path: string) => {
      setChecks((prev) => ({
        ...prev,
        [key]: {
          ...INITIAL_FEED_STATE,
          status: 'CHECKING',
          summary: 'Đang tải và đối chiếu dữ liệu sản phẩm...',
        },
      }));

      const res = await adminFetchText(path, { timeoutMs: 12000 });
      const nowLabel = new Intl.DateTimeFormat('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(new Date());

      if (!res.ok || !res.data) {
        setChecks((prev) => ({
          ...prev,
          [key]: {
            status: 'ERROR',
            itemCount: null,
            summary:
              res.error?.message ||
              `Chưa thể kết nối nguồn cấp (mã phản hồi ${res.status}).`,
            previewSnippet: '',
            checkedAt: nowLabel,
          },
        }));
        return;
      }

      const raw = res.data;
      try {
        if (key === 'google') {
          const hasRss =
            raw.includes('<rss') && raw.includes('base.google.com/ns/1.0');
          const matches = raw.match(/<item[\s>]/g);
          const count = matches ? matches.length : 0;
          setChecks((prev) => ({
            ...prev,
            google: {
              status: hasRss ? 'HEALTHY' : 'ERROR',
              itemCount: count,
              summary: hasRss
                ? `Hoạt động tốt · Đang đồng bộ ${count} sản phẩm mở bán.`
                : 'Dữ liệu nguồn cấp Google Shopping chưa đúng định dạng chuẩn.',
              previewSnippet: raw.slice(0, 800),
              checkedAt: nowLabel,
            },
          }));
        } else if (key === 'meta') {
          const lines = raw
            .replace(/^\uFEFF/, '')
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0);
          const header = (lines[0] ?? '').toLowerCase();
          const headerValid =
            header.includes('id') &&
            header.includes('title') &&
            header.includes('price');
          const rowCount = Math.max(0, lines.length - 1);
          setChecks((prev) => ({
            ...prev,
            meta: {
              status: headerValid ? 'HEALTHY' : 'ERROR',
              itemCount: rowCount,
              summary: headerValid
                ? `Hoạt động tốt · Đang đồng bộ ${rowCount} dòng sản phẩm mở bán.`
                : 'Thiếu cột tiêu chuẩn danh mục quảng cáo Facebook / Instagram.',
              previewSnippet: lines.slice(0, 8).join('\n'),
              checkedAt: nowLabel,
            },
          }));
        } else {
          const parsed = JSON.parse(raw) as {
            totalActiveProducts?: number;
            currency?: string;
            items?: unknown[];
          };
          const itemsArr = Array.isArray(parsed.items) ? parsed.items : [];
          const count =
            typeof parsed.totalActiveProducts === 'number'
              ? parsed.totalActiveProducts
              : itemsArr.length;
          setChecks((prev) => ({
            ...prev,
            tiktok: {
              status: 'HEALTHY',
              itemCount: count,
              summary: `Hoạt động tốt (${parsed.currency || 'VND'}) · Đang đồng bộ ${count} sản phẩm mở bán.`,
              previewSnippet: JSON.stringify(
                {
                  totalActiveProducts: count,
                  currency: parsed.currency || 'VND',
                  sampleItems: itemsArr.slice(0, 2),
                },
                null,
                2,
              ),
              checkedAt: nowLabel,
            },
          }));
        }
      } catch (err) {
        setChecks((prev) => ({
          ...prev,
          [key]: {
            status: 'ERROR',
            itemCount: null,
            summary:
              err instanceof Error
                ? `Không đọc được dữ liệu nguồn cấp: ${err.message}`
                : 'Dữ liệu nguồn cấp không hợp lệ.',
            previewSnippet: raw.slice(0, 400),
            checkedAt: nowLabel,
          },
        }));
      }
    },
    [],
  );

  const handleValidateAll = () => {
    feedConfigs.forEach((f) => {
      void validateFeed(f.key, f.path);
    });
  };

  const handleCopyUrl = async (url: string, label: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onNotify({
        kind: 'success',
        title: 'ĐÃ SAO CHÉP ĐƯỜNG DẪN NGUỒN CẤP',
        message: `Đã sao chép đường dẫn ${label} vào bộ nhớ tạm.`,
      });
    } catch {
      onNotify({ kind: 'info', title: label, message: url });
    }
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';

  const activeSampleFeed = samplePreviewKey
    ? (feedConfigs.find((f) => f.key === samplePreviewKey) ?? null)
    : null;
  const activeSampleState = samplePreviewKey
    ? (checks[samplePreviewKey] ?? null)
    : null;

  return (
    <section
      data-testid="editorial-feeds-panel"
      className={`rounded-2xl border p-5 ${cardCls}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
        <div>
          <h3 className="text-lg font-semibold tracking-tight">
            Đồng bộ Nguồn cấp Sản phẩm Quảng cáo
          </h3>
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Cung cấp đường dẫn danh mục sản phẩm tự động cập nhật giá ưu đãi và tồn kho cho Google Shopping, Facebook / Instagram và TikTok.
          </p>
        </div>
        <button
          type="button"
          data-testid="feeds-validate-all-btn"
          onClick={handleValidateAll}
          className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)]"
        >
          Kiểm tra cả 3 nguồn cấp
        </button>
      </div>

      <div className="mt-5 space-y-3.5">
        {feedConfigs.map((feed) => {
          const st = checks[feed.key] ?? INITIAL_FEED_STATE;
          return (
            <article
              key={feed.key}
              className={`rounded-2xl border p-4 ${subCardCls}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-bold text-[var(--adm-surface)]">
                      {feed.format}
                    </span>
                    <h4 className="font-semibold">{feed.name}</h4>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                        st.status === 'HEALTHY'
                          ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : st.status === 'ERROR'
                            ? 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                      }`}
                    >
                      {st.status === 'HEALTHY'
                        ? `Hoạt động tốt (${st.itemCount ?? 0} sản phẩm)`
                        : st.status === 'CHECKING'
                          ? 'Đang kiểm tra...'
                          : st.status === 'ERROR'
                            ? 'Cần kiểm tra lại'
                            : 'Sẵn sàng'}
                    </span>
                  </div>
                  <p className={`mt-1 text-xs ${mutedCls}`}>{feed.descVi}</p>
                  <p className={`mt-1.5 text-xs font-medium`}>
                    {st.summary}
                    {st.checkedAt ? ` · Kiểm tra lúc ${st.checkedAt}` : ''}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl(feed.url, feed.name)}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1.5 text-[11px] font-medium hover:border-[var(--adm-text)]"
                  >
                    Sao chép đường dẫn nguồn cấp
                  </button>
                  {st.previewSnippet ? (
                    <button
                      type="button"
                      onClick={() => setSamplePreviewKey(feed.key)}
                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1.5 text-[11px] font-medium hover:border-[var(--adm-text)]"
                    >
                      Xem dữ liệu mẫu
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void validateFeed(feed.key, feed.path)}
                    className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)]"
                  >
                    Kiểm tra nguồn cấp
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {/* Slide-Over Drawer: Sample Feed Data Preview */}
      <AdminModalShell
        open={Boolean(activeSampleFeed && activeSampleState?.previewSnippet)}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        ariaLabel="Dữ liệu mẫu nguồn cấp sản phẩm"
        title={
          activeSampleFeed
            ? `Dữ liệu mẫu: ${activeSampleFeed.name}`
            : 'Dữ liệu mẫu nguồn cấp'
        }
        onClose={() => setSamplePreviewKey(null)}
        cancelLabel="Đóng"
      >
        {activeSampleFeed && activeSampleState ? (
          <div className="flex-1 space-y-3 overflow-y-auto px-6 py-5 text-xs">
            <p className={mutedCls}>{activeSampleState.summary}</p>
            <pre className="max-h-[65vh] overflow-auto rounded-xl bg-[#111214] p-4 font-mono text-[11px] text-[#F4F4F5]">
              {activeSampleState.previewSnippet}
            </pre>
          </div>
        ) : null}
      </AdminModalShell>
    </section>
  );
}

export {
  EditorialArticlesPublisherPanel,
  type EditorialArticlesPublisherPanelProps,
} from './editorial/EditorialArticlesAndSocialPanels';
