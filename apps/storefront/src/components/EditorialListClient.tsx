'use client';

import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import type { EditorialArticle } from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { normalizeMediaUrl } from '@/lib/media-url';

export interface EditorialListClientProps {
  initialArticles: EditorialArticle[];
}

type EditorialFilterMode = 'ALL' | 'SHOPPABLE' | 'VIDEO';
type EditorialSortMode = 'NEWEST' | 'MOST_PRODUCTS' | 'TITLE_ASC';

function countArticleProducts(article: EditorialArticle): number {
  const ids = new Set<string>(article.embeddedProductIds ?? []);
  for (const prod of article.embeddedProducts ?? []) {
    if (prod.productId) ids.add(prod.productId);
  }
  for (const hs of article.hotspots ?? []) {
    if (hs.productId) ids.add(hs.productId);
  }
  for (const block of article.blocks ?? []) {
    for (const pid of block.productIds ?? []) ids.add(pid);
    for (const hs of block.hotspots ?? []) {
      if (hs.productId) ids.add(hs.productId);
    }
  }
  return ids.size;
}

function countArticleHotspots(article: EditorialArticle): number {
  let count = article.hotspots?.length ?? 0;
  for (const block of article.blocks ?? []) {
    count += block.hotspots?.length ?? 0;
  }
  return count;
}

function hasArticleVideo(article: EditorialArticle): boolean {
  if (article.coverVideoUrl?.trim()) return true;
  return (article.blocks ?? []).some(
    (block) =>
      block.type === 'VIDEO_EMBED' && Boolean(block.videoUrl?.trim()),
  );
}

function formatPublishedDate(article: EditorialArticle): string {
  const raw = article.publishedAt || article.publishAt || article.createdAt;
  if (!raw) return 'Mới xuất bản';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return 'Mới xuất bản';
  return d.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

export function EditorialListClient({
  initialArticles,
}: EditorialListClientProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<EditorialFilterMode>('ALL');
  const [sortBy, setSortBy] = useState<EditorialSortMode>('NEWEST');
  const gridTopRef = useRef<HTMLDivElement | null>(null);

  const filteredArticles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = initialArticles.filter((article) => {
      if (filterMode === 'SHOPPABLE') {
        if (
          countArticleHotspots(article) === 0 &&
          countArticleProducts(article) === 0
        ) {
          return false;
        }
      } else if (filterMode === 'VIDEO') {
        if (!hasArticleVideo(article)) return false;
      }

      if (!q) return true;
      const haystack = [
        article.title,
        article.summary ?? '',
        article.slug,
        ...(article.blocks ?? []).map((b) => `${b.headingVi ?? ''} ${b.bodyVi ?? ''}`),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });

    const sorted = [...list];
    if (sortBy === 'MOST_PRODUCTS') {
      sorted.sort((a, b) => countArticleProducts(b) - countArticleProducts(a));
    } else if (sortBy === 'TITLE_ASC') {
      sorted.sort((a, b) => a.title.localeCompare(b.title, 'vi'));
    } else {
      sorted.sort((a, b) => {
        const ta = Date.parse(a.publishedAt || a.createdAt || '') || 0;
        const tb = Date.parse(b.publishedAt || b.createdAt || '') || 0;
        return tb - ta;
      });
    }
    return sorted;
  }, [filterMode, initialArticles, searchQuery, sortBy]);

  const {
    page,
    pageSize,
    totalItems,
    totalPages,
    pageItems,
    setPage,
    setPageSize,
  } = usePagination(filteredArticles, {
    initialPageSize: 12,
    resetDeps: [searchQuery, filterMode, sortBy],
  });

  return (
    <div
      data-testid="editorial-list-page"
      className="mx-auto max-w-7xl bg-[#FFFFFF] px-6 py-8 text-[#111111] lg:px-10"
    >
      {/* Breadcrumb */}
      <nav aria-label="Breadcrumb" className="mb-5 text-xs text-[#666660]">
        <Link href="/" className="transition-colors hover:text-[#111111]">
          Trang chủ
        </Link>{' '}
        / <span className="font-medium text-[#111111]">Mặc Sao Cho Đúng Gu</span>
      </nav>

      {/* Minimalist Retail Style Guide Hero */}
      <section className="rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] px-6 py-8 sm:px-10 sm:py-11">
        <div className="max-w-3xl">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
            TryVibe Style Guide · Cẩm Nang Phối Đồ &amp; Chất Liệu
          </p>
          <h1 className="mt-2 text-3xl font-semibold leading-tight tracking-tight text-[#111111] sm:text-5xl">
            Mặc Sao Cho Đúng Gu · Cẩm Nang Phối Đồ &amp; Chất Liệu
          </h1>
          <p className="mt-3.5 max-w-2xl text-sm leading-relaxed text-[#666660]">
            Công thức phối đồ thực dụng theo từng Gu, phân tích chất liệu mặc
            bền – mặc mềm – không lỗi mốt. Chạm điểm ghim [1] [2] trực tiếp
            trên ảnh để chọn size, bấm Thử 3D hoặc xem sản phẩm ngay trong lúc
            đọc.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link
              href="/bo-suu-tap"
              className="rounded-full bg-[#111111] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#2A2A28]"
            >
              Khám phá Bộ sưu tập
            </Link>
            <Link
              href="/thu-do-ai"
              className="rounded-full border border-[#111111] bg-[#FFFFFF] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
            >
              Phòng Thử Đồ 3D
            </Link>
          </div>
        </div>
      </section>

      {/* Search, Filter & Sort Toolbar */}
      <section className="mt-6 rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-4 sm:p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <input
              type="search"
              data-testid="editorial-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm công thức phối đồ, chất liệu, phom dáng..."
              aria-label="Tìm kiếm cẩm nang phối đồ và chất liệu"
              className="min-w-[220px] flex-1 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-xs text-[#111111] placeholder:text-[#666660] outline-none transition-colors focus:border-[#111111]"
            />

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'ALL', label: 'Tất cả' },
                  { id: 'SHOPPABLE', label: 'Mua tại chỗ' },
                  { id: 'VIDEO', label: 'Có Video' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterMode(tab.id)}
                  className={`cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    filterMode === tab.id
                      ? 'border border-[#111111] bg-[#111111] text-[#FFFFFF]'
                      : 'border border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="editorial-sort" className="sr-only">
              Sắp xếp bài viết
            </label>
            <select
              id="editorial-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as EditorialSortMode)}
              className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#111111] outline-none transition-colors focus:border-[#111111]"
            >
              <option value="NEWEST">Mới xuất bản nhất</option>
              <option value="MOST_PRODUCTS">Nhiều sản phẩm nhất</option>
              <option value="TITLE_ASC">Tiêu đề A → Z</option>
            </select>
          </div>
        </div>
      </section>

      <div ref={gridTopRef} className="scroll-mt-28" />

      {/* Articles Grid */}
      {pageItems.length === 0 ? (
        <div
          data-testid="editorial-empty-state"
          className="mt-8 rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-12 text-center"
        >
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
            Mặc Sao Cho Đúng Gu · TryVibe
          </p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-[#111111]">
            {initialArticles.length === 0
              ? 'Cẩm nang phối đồ mới đang được cập nhật'
              : 'Không tìm thấy bài viết phù hợp bộ lọc'}
          </h2>
          <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-[#666660]">
            {initialArticles.length === 0
              ? 'Khám phá ngay Bộ sưu tập sẵn kho hoặc các sản phẩm mặc bền tại TryVibe.'
              : 'Thử xóa từ khóa tìm kiếm hoặc chuyển sang chế độ xem Tất cả.'}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            {searchQuery || filterMode !== 'ALL' ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setFilterMode('ALL');
                }}
                className="cursor-pointer rounded-full bg-[#111111] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#2A2A28]"
              >
                Đặt lại bộ lọc
              </button>
            ) : null}
            <Link
              href="/bo-suu-tap"
              className="rounded-full border border-[#111111] bg-[#FFFFFF] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
            >
              Xem Bộ sưu tập
            </Link>
          </div>
        </div>
      ) : (
        <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {pageItems.map((article) => {
            const coverSrc = normalizeMediaUrl(article.coverImageUrl);
            const hotspotCount = countArticleHotspots(article);
            const productCount = countArticleProducts(article);
            const videoFlag = hasArticleVideo(article);

            return (
              <article
                key={article.id}
                data-testid={`editorial-card-${article.slug}`}
                className="group flex flex-col overflow-hidden rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] transition-colors hover:border-[#111111]"
              >
                <Link
                  href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                  className="relative aspect-[4/3] w-full overflow-hidden bg-[#F6F6F5]"
                >
                  {coverSrc ? (
                    <img
                      src={coverSrc}
                      alt={article.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.04]"
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center bg-[#F6F6F5]">
                      <span className="text-2xl font-semibold tracking-[0.2em] text-[#111111]">
                        TRYVIBE
                      </span>
                      <span className="mt-1 text-[10px] font-medium uppercase tracking-[0.18em] text-[#666660]">
                        Style Guide
                      </span>
                    </div>
                  )}
                  <div className="absolute top-3 left-3 flex flex-wrap gap-1.5">
                    {hotspotCount > 0 ? (
                      <span className="rounded-full bg-[#111111] px-2.5 py-1 font-mono text-[10px] font-semibold text-[#FFFFFF] whitespace-nowrap tabular-nums">
                        [{hotspotCount}] điểm ghim
                      </span>
                    ) : null}
                    {videoFlag ? (
                      <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF]/95 px-2.5 py-1 text-[10px] font-semibold text-[#111111] whitespace-nowrap">
                        Video
                      </span>
                    ) : null}
                  </div>
                  <div className="absolute right-3 bottom-3">
                    <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF]/95 px-2.5 py-1 font-mono text-[10px] text-[#111111] whitespace-nowrap tabular-nums">
                      {formatPublishedDate(article)}
                    </span>
                  </div>
                </Link>

                <div className="flex flex-1 flex-col justify-between bg-[#F6F6F5]/45 p-5">
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-[#666660]">
                      Cẩm nang phối đồ
                      {productCount > 0
                        ? ` · ${productCount} sản phẩm`
                        : ''}
                    </p>
                    <Link
                      href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                      title={article.title}
                      className="mt-1.5 block line-clamp-2 text-lg font-semibold leading-snug tracking-tight text-[#111111] transition-colors group-hover:underline"
                    >
                      {article.title}
                    </Link>
                    {article.summary ? (
                      <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-[#666660]">
                        {article.summary}
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-5 flex items-center justify-between border-t border-[#E5E5E3] pt-3.5">
                    <Link
                      href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                      className="text-xs font-semibold uppercase tracking-[0.12em] text-[#111111] transition-opacity hover:opacity-70"
                    >
                      Đọc &amp; mua tại chỗ →
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Standard PaginationBar ([12, 24, 48]) */}
      <PaginationBar
        page={page}
        totalPages={totalPages}
        totalItems={totalItems}
        pageSize={pageSize}
        pageSizeOptions={[12, 24, 48]}
        itemLabel="bài viết"
        alwaysShow={totalItems > 0}
        scrollTargetRef={gridTopRef}
        ariaLabel="Phân trang Cẩm nang Mặc Sao Cho Đúng Gu"
        testId="editorial-list-pagination"
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />
    </div>
  );
}
