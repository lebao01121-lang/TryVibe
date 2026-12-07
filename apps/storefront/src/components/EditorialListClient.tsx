'use client';

import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import type { EditorialArticle } from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';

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
      className="mx-auto max-w-7xl px-6 py-10 lg:px-10"
    >
      {/* Breadcrumb */}
      <nav aria-label="Breadcrumb" className="mb-5 text-xs text-[#7A6A5B]">
        <Link href="/" className="hover:text-[#8A672C]">
          Trang chủ
        </Link>{' '}
        / <span className="text-[#1C1410]">Lookbook &amp; Cảm hứng</span>
      </nav>

      {/* Editorial Magazine Hero Banner */}
      <section className="relative overflow-hidden rounded-[32px] border border-[#B08A4A]/35 bg-[#1C1410] px-7 py-10 text-[#FBF7EF] shadow-xl sm:px-12 sm:py-14">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -right-24 h-72 w-72 rounded-full bg-[#B08A4A]/20 blur-3xl"
        />
        <div className="relative z-10 max-w-3xl">
          <p className="atelier-eyebrow text-[#EBCF8F]">
            TryVibe Editorial · Shoppable Lookbook &amp; Câu Chuyện Phong Cách
          </p>
          <h1 className="font-editorial mt-2 text-4xl font-light leading-tight text-[#FBF7EF] sm:text-6xl">
            Cảm hứng &amp; Lookbook Mua Sắm Tại Chỗ
          </h1>
          <p className="mt-4 max-w-2xl text-sm leading-relaxed text-[#FBF7EF]/80">
            Khám phá những câu chuyện chất liệu lụa tơ tằm Bảo Lộc, linen hữu cơ
            và cẩm nang phối đồ Quiet Luxury. Chạm trực tiếp vào điểm ghim
            Hotspot trên từng bức ảnh để chọn size, ướm thử AI hoặc thêm vào giỏ
            ngay trong lúc đọc.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link
              href="/bo-suu-tap"
              className="rounded-full bg-[#B08A4A] px-6 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
            >
              Khám phá Bộ sưu tập
            </Link>
            <Link
              href="/thu-do-ai"
              className="rounded-full border border-[#EBCF8F]/50 px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F]/10"
            >
              ✦ Phòng Thử Đồ AI
            </Link>
          </div>
        </div>
      </section>

      {/* Search, Filter & Sort Toolbar */}
      <section className="mt-8 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/55 p-4 sm:p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <input
              type="search"
              data-testid="editorial-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm bài Lookbook, xu hướng mùa, chất liệu..."
              className="min-w-[220px] flex-1 rounded-full border border-[#B08A4A]/35 bg-white px-4 py-2 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
            />

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'ALL', label: 'Tất cả' },
                  { id: 'SHOPPABLE', label: '✦ Mua tại chỗ' },
                  { id: 'VIDEO', label: '▶ Có Video' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterMode(tab.id)}
                  className={`cursor-pointer rounded-full px-3.5 py-1.5 text-xs transition-colors ${
                    filterMode === tab.id
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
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
              className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-2 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
            >
              <option value="NEWEST">Mới xuất bản nhất</option>
              <option value="MOST_PRODUCTS">Nhiều thiết kế nhất</option>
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
          className="mt-10 rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-12 text-center"
        >
          <p className="atelier-eyebrow text-[#8A672C]">TryVibe Editorial</p>
          <h2 className="font-editorial mt-2 text-3xl font-light text-[#1C1410]">
            {initialArticles.length === 0
              ? 'Những ấn phẩm Lookbook mới đang được hoàn thiện'
              : 'Không tìm thấy bài viết phù hợp bộ lọc'}
          </h2>
          <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-[#7A6A5B]">
            {initialArticles.length === 0
              ? 'Khám phá ngay Bộ sưu tập sẵn kho hoặc các chiến dịch ưu đãi đang diễn ra tại TryVibe.'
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
                className="cursor-pointer rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.16em] text-[#EBCF8F]"
              >
                Đặt lại bộ lọc
              </button>
            ) : null}
            <Link
              href="/bo-suu-tap"
              className="rounded-full border border-[#8A672C] px-6 py-2.5 text-xs uppercase tracking-[0.16em] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
            >
              Xem Bộ sưu tập
            </Link>
          </div>
        </div>
      ) : (
        <div className="mt-8 grid gap-7 sm:grid-cols-2 lg:grid-cols-3">
          {pageItems.map((article) => {
            const coverSrc = article.coverImageUrl?.trim() || null;
            const hotspotCount = countArticleHotspots(article);
            const productCount = countArticleProducts(article);
            const videoFlag = hasArticleVideo(article);

            return (
              <article
                key={article.id}
                data-testid={`editorial-card-${article.slug}`}
                className="group flex flex-col overflow-hidden rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] transition-all hover:border-[#8A672C] hover:shadow-lg"
              >
                <Link
                  href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                  className="relative aspect-[4/3] w-full overflow-hidden bg-[#F4EBDA]"
                >
                  {coverSrc ? (
                    <img
                      src={coverSrc}
                      alt={article.title}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.05]"
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center bg-[radial-gradient(circle_at_50%_35%,rgba(176,138,74,0.22),#1C1410_80%)]">
                      <span className="font-editorial text-4xl font-light tracking-[0.22em] text-[#EBCF8F]/75">
                        T&amp;V
                      </span>
                      <span className="mt-1.5 text-[10px] uppercase tracking-[0.24em] text-[#EBD9B4]/60">
                        TryVibe Editorial
                      </span>
                    </div>
                  )}
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#1C1410]/55 via-transparent to-transparent" />
                  <div className="absolute top-3 left-3 flex flex-wrap gap-1.5">
                    {hotspotCount > 0 ? (
                      <span className="rounded-full bg-[#1C1410]/85 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] backdrop-blur-sm">
                        ✦ {hotspotCount} điểm ghim
                      </span>
                    ) : null}
                    {videoFlag ? (
                      <span className="rounded-full bg-[#B08A4A]/90 px-2.5 py-1 text-[10px] font-semibold text-[#1C1410]">
                        ▶ Video
                      </span>
                    ) : null}
                  </div>
                  <div className="absolute right-3 bottom-3">
                    <span className="rounded-full bg-[#FBF7EF]/92 px-2.5 py-1 font-mono text-[10px] text-[#1C1410] tabular-nums">
                      {formatPublishedDate(article)}
                    </span>
                  </div>
                </Link>

                <div className="flex flex-1 flex-col justify-between p-5">
                  <div>
                    <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-[#8A672C]">
                      TryVibe Journal
                      {productCount > 0
                        ? ` · ${productCount} thiết kế mua ngay`
                        : ''}
                    </p>
                    <Link
                      href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                      className="font-editorial mt-1.5 block text-2xl leading-snug text-[#1C1410] transition-colors group-hover:text-[#8A672C]"
                    >
                      {article.title}
                    </Link>
                    {article.summary ? (
                      <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-[#6B5B4C]">
                        {article.summary}
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-5 flex items-center justify-between border-t border-[#B08A4A]/18 pt-3.5">
                    <Link
                      href={`/cam-hung/${encodeURIComponent(article.slug)}`}
                      className="text-xs font-medium uppercase tracking-[0.14em] text-[#8A672C] transition-colors hover:text-[#1C1410]"
                    >
                      Đọc &amp; Mua tại chỗ →
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Standard PaginationBar ([12, 24]) */}
      <PaginationBar
        page={page}
        totalPages={totalPages}
        totalItems={totalItems}
        pageSize={pageSize}
        pageSizeOptions={[12, 24]}
        itemLabel="bài viết"
        alwaysShow={totalItems > 0}
        scrollTargetRef={gridTopRef}
        ariaLabel="Phân trang bài viết Lookbook & Cảm hứng"
        testId="editorial-list-pagination"
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />
    </div>
  );
}
