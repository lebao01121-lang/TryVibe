'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  foldVietnamese,
  type OccasionLookbookDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch } from '@/lib/api-client';
import {
  FORMAT_VND,
  extractProductArray,
  getPrimaryVariantImage,
} from '@/lib/catalog-data';

export interface SearchOverlayProps {
  open: boolean;
  onClose: () => void;
}

interface OccasionMatch {
  slug: string;
  name: string;
  tagline: string;
}

const YAME_QUICK_CHIPS: ReadonlyArray<{
  readonly label: string;
  readonly query?: string;
  readonly href?: string;
}> = [
  { label: 'Áo Thun & Polo F1–F5', query: 'ao thun' },
  { label: 'Sơ Mi Chống Nhăn', query: 'ao so mi' },
  { label: 'Quần Jeans 29–36', query: 'quan jeans' },
  { label: 'Giày Dép Nam 39–45', query: 'giay' },
  { label: 'Nước Hoa EDP No.01–10', query: 'nuoc hoa' },
  { label: 'Balo · Ví RFID · Boxer', href: '/bo-suu-tap?category=phu-kien' },
];

export function SearchOverlay({ open, onClose }: SearchOverlayProps) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ProductSpuDto[]>([]);
  const [allOccasions, setAllOccasions] = useState<OccasionMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const resultsScrollRef = useRef<HTMLDivElement | null>(null);

  const resultsPagination = usePagination(results, {
    initialPageSize: 6,
    resetDeps: [query, open],
  });

  useScrollLock(open);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();

    let cancelled = false;
    void (async () => {
      const occRes = await apiFetch<
        OccasionLookbookDto[] | { items: OccasionLookbookDto[] }
      >('/bff/v1/storefront/occasions', { skipAuthRefresh: true });
      if (!cancelled && occRes.ok && occRes.data) {
        const list = Array.isArray(occRes.data)
          ? occRes.data
          : occRes.data.items ?? [];
        if (list.length > 0) {
          setAllOccasions(
            list.map((o) => ({
              slug: o.slug,
              name: o.name,
              tagline: o.tagline,
            })),
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setSearching(false);
      return;
    }

    setSearching(true);
    const timer = window.setTimeout(async () => {
      const res = await apiFetch<unknown>(
        `/bff/v1/storefront/products?q=${encodeURIComponent(trimmed)}&limit=24`,
        { skipAuthRefresh: true },
      );
      if (res.ok && res.data) {
        setResults(extractProductArray(res.data).slice(0, 24));
      } else {
        setResults([]);
      }
      setSearching(false);
    }, 200);

    return () => window.clearTimeout(timer);
  }, [query, open]);

  if (!open) return null;

  const foldedQuery = foldVietnamese(query.trim());
  const matchingOccasions = foldedQuery
    ? allOccasions.filter(
        (occ) =>
          foldVietnamese(occ.name).includes(foldedQuery) ||
          foldVietnamese(occ.tagline).includes(foldedQuery) ||
          occ.slug.includes(foldedQuery),
      )
    : [];

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = query.trim();
    onClose();
    router.push(
      trimmed ? `/bo-suu-tap?q=${encodeURIComponent(trimmed)}` : '/bo-suu-tap',
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Tìm kiếm trang phục TryVibe"
      data-lenis-prevent=""
      className="fixed inset-0 z-[115] flex items-start justify-center bg-black/50 px-4 pt-20"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-none border border-[#EEEEEE] bg-[#FFFFFF] text-[#202020]">
        <form
          onSubmit={handleSubmit}
          className="flex items-center gap-2 border-b border-[#EEEEEE] p-4 sm:px-5"
        >
          <div className="flex h-[45px] flex-1 items-center gap-2.5 rounded-none border border-[#202020]/50 bg-[#FFFFFF] px-3.5 focus-within:border-[#000000]">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#666666"
              strokeWidth="1.8"
              aria-hidden="true"
              className="shrink-0"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Tìm kiếm thiết kế, áo thun, sơ mi, quần... (Phím /)"
              className="min-w-0 flex-1 bg-transparent text-[14px] text-[#202020] placeholder-[#888888] outline-none"
            />
          </div>
          <button
            type="submit"
            className="h-[45px] shrink-0 cursor-pointer rounded-none bg-[#1C2024] px-5 text-[12px] font-medium uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
          >
            Tìm
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng tìm kiếm"
            className="flex h-[45px] w-[45px] shrink-0 cursor-pointer items-center justify-center rounded-none border border-[#EEEEEE] bg-[#F5F5F5] text-lg text-[#202020] transition-colors hover:border-[#000000]"
          >
            ×
          </button>
        </form>

        <div ref={resultsScrollRef} className="max-h-[440px] overflow-y-auto p-5">
          {!query.trim() ? (
            <div className="space-y-5 text-xs text-[#666666]">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.1em] text-[#000000]">
                  Danh mục tìm nhanh
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {YAME_QUICK_CHIPS.map((chip) =>
                    chip.href ? (
                      <Link
                        key={chip.label}
                        href={chip.href}
                        onClick={onClose}
                        className="rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3.5 py-1.5 text-xs font-medium text-[#202020] transition-colors hover:border-[#000000] hover:bg-[#000000] hover:text-[#FFFFFF]"
                      >
                        {chip.label}
                      </Link>
                    ) : (
                      <button
                        key={chip.label}
                        type="button"
                        onClick={() => setQuery(chip.query ?? chip.label)}
                        className="cursor-pointer rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3.5 py-1.5 text-xs font-medium text-[#202020] transition-colors hover:border-[#000000] hover:bg-[#000000] hover:text-[#FFFFFF]"
                      >
                        {chip.label}
                      </button>
                    ),
                  )}
                </div>
              </div>

              {allOccasions.length > 0 ? (
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-[0.1em] text-[#000000]">
                    Gợi ý theo nhu cầu mặc
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {allOccasions.slice(0, 6).map((occ) => (
                      <Link
                        key={occ.slug}
                        href={`/bo-suu-tap/${occ.slug}`}
                        onClick={onClose}
                        className="rounded-none border border-[#EEEEEE] bg-[#F5F5F5] px-3.5 py-1.5 text-xs font-medium text-[#202020] transition-colors hover:border-[#000000]"
                      >
                        {occ.name}
                      </Link>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : searching ? (
            <p className="py-8 text-center text-xs text-[#666666]">
              Đang tìm kiếm thiết kế phù hợp...
            </p>
          ) : (
            <div className="space-y-5">
              {matchingOccasions.length > 0 ? (
                <div>
                  <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.1em] text-[#000000]">
                    Bộ sưu tập phù hợp
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {matchingOccasions.map((occ) => (
                      <Link
                        key={occ.slug}
                        href={`/bo-suu-tap/${occ.slug}`}
                        onClick={onClose}
                        className="rounded-none border border-[#DDDDDD] bg-[#F5F5F5] px-3.5 py-2 text-xs text-[#202020] transition-colors hover:border-[#000000]"
                      >
                        <strong>{occ.name}</strong>
                        <span className="ml-2 text-[#666666]">→</span>
                      </Link>
                    ))}
                  </div>
                </div>
              ) : null}

              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[11px] font-bold uppercase tracking-[0.1em] text-[#000000]">
                    Sản phẩm phù hợp ({results.length})
                  </p>
                  {results.length > 0 ? (
                    <Link
                      href={`/bo-suu-tap?q=${encodeURIComponent(query.trim())}`}
                      onClick={onClose}
                      className="text-xs font-medium text-[#202020] underline underline-offset-4 hover:text-[#E60000]"
                    >
                      Xem tất cả kết quả →
                    </Link>
                  ) : null}
                </div>
                {results.length > 0 ? (
                  <>
                    <ul className="divide-y divide-[#EEEEEE]">
                      {resultsPagination.pageItems.map((item) => (
                        <li key={item.id}>
                          <Link
                            href={`/san-pham/${item.slug}`}
                            onClick={onClose}
                            className="flex items-center justify-between gap-4 rounded-none px-2 py-3 text-xs transition-colors hover:bg-[#F5F5F5]"
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <div className="aspect-[3/4] w-9 shrink-0 overflow-hidden rounded-none bg-[#F5F5F5]">
                                <img
                                  src={getPrimaryVariantImage(item, 0).lookbookUrl}
                                  alt={item.name}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              </div>
                              <div className="min-w-0">
                                <p
                                  title={item.name}
                                  className="truncate text-[13px] font-medium text-[#202020]"
                                >
                                  {item.name}
                                </p>
                                <p className="truncate text-[11px] text-[#888888]">
                                  {item.categoryName} · {item.fabricComposition}
                                </p>
                              </div>
                            </div>
                            <span className="shrink-0 whitespace-nowrap text-[13px] font-semibold tabular-nums text-[#111111]">
                              {FORMAT_VND(item.minPriceVnd)}
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                    <PaginationBar
                      page={resultsPagination.page}
                      totalPages={resultsPagination.totalPages}
                      totalItems={resultsPagination.totalItems}
                      pageSize={resultsPagination.pageSize}
                      pageSizeOptions={[6, 12, 24]}
                      onPageSizeChange={resultsPagination.setPageSize}
                      itemLabel="kết quả"
                      compact
                      ariaLabel="Phân trang kết quả tìm kiếm nhanh"
                      onPageChange={(nextPage) => {
                        resultsPagination.setPage(nextPage);
                        resultsScrollRef.current?.scrollTo({
                          top: 0,
                          behavior: 'smooth',
                        });
                      }}
                    />
                  </>
                ) : (
                  <p className="py-6 text-center text-xs text-[#666666]">
                    Không tìm thấy sản phẩm khớp từ khóa &ldquo;{query}&rdquo;.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
