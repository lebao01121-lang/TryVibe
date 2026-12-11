'use client';

import Link from 'next/link';
import { useMemo, useRef } from 'react';
import {
  BrandProductLineStatus,
  type StorefrontBrandOverviewDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { formatBrandTypeLabelVi } from './brand-line-utils';

export interface BrandOverviewClientProps {
  overview: StorefrontBrandOverviewDto;
}

export function BrandOverviewClient({ overview }: BrandOverviewClientProps) {
  const { brand, copyrightVerified, copyrightBadgeLabelVi, stats } = overview;
  const linesGridRef = useRef<HTMLElement | null>(null);

  const activeLines = useMemo(() => {
    const list = (overview.lines ?? []).filter(
      (line) => line.status === BrandProductLineStatus.ACTIVE,
    );
    return [...list].sort(
      (a, b) =>
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        a.nameVi.localeCompare(b.nameVi, 'vi'),
    );
  }, [overview.lines]);

  // Paginate whenever there are > 8 product lines (strict compliance with TryVibe pagination rule)
  const linesPagination = usePagination(activeLines, {
    initialPageSize: 8,
  });

  const totalPublishedCount =
    stats?.totalPublished ??
    brand.publishedProductCount ??
    activeLines.reduce((acc, l) => acc + (l.publishedProductCount ?? 0), 0);
  const inStockCount =
    stats?.inStockCount ??
    activeLines.reduce((acc, l) => acc + (l.inStockProductCount ?? 0), 0);
  const tryonCount =
    stats?.tryonEnabledCount ??
    activeLines.reduce((acc, l) => acc + (l.tryonProductCount ?? 0), 0);

  const initials = brand.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <div className="mx-auto max-w-7xl px-6 py-10 lg:px-10">
      {/* Breadcrumb */}
      <nav
        aria-label="Đường dẫn thương hiệu"
        className="flex flex-wrap items-center gap-2 text-xs text-[#7A6A5B]"
      >
        <Link href="/" className="transition-colors hover:text-[#1C1410]">
          Trang chủ
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href="/bo-suu-tap"
          className="transition-colors hover:text-[#1C1410]"
        >
          Bộ sưu tập
        </Link>
        <span aria-hidden="true">/</span>
        <span className="font-medium text-[#1C1410]">{brand.name}</span>
      </nav>

      {/* Editorial Brand Header */}
      <section
        data-testid="brand-overview-header"
        className="mt-6 overflow-hidden rounded-[32px] border border-[#B08A4A]/30 bg-gradient-to-br from-[#FFFDF8] via-[#FBF7EF] to-[#F4EBDA]/80 p-7 shadow-[0_24px_60px_-34px_rgba(28,20,16,0.28)] lg:p-10"
      >
        <div className="grid items-center gap-8 lg:grid-cols-[minmax(0,1.25fr)_minmax(280px,0.75fr)]">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#B08A4A]/40 bg-[#1C1410] px-3.5 py-1 text-[10px] font-medium uppercase tracking-[0.2em] text-[#EBCF8F]">
                {formatBrandTypeLabelVi(brand.brandType)}
              </span>
              {brand.originCountry ? (
                <span className="rounded-full border border-[#B08A4A]/35 bg-white/80 px-3 py-1 text-[11px] text-[#5C4B41]">
                  Xuất xứ: <strong className="font-medium text-[#1C1410]">{brand.originCountry}</strong>
                </span>
              ) : null}
              {copyrightVerified ? (
                <span
                  data-testid="brand-copyright-badge"
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#8A672C]/40 bg-[#F4EBDA] px-3 py-1 text-[11px] font-medium text-[#8A672C]"
                >
                  <span aria-hidden="true">✓</span>
                  <span>
                    {copyrightBadgeLabelVi ||
                      'Xác thực chính hãng · Bản quyền hợp lệ'}
                  </span>
                </span>
              ) : null}
            </div>

            <div className="mt-5 flex items-center gap-4">
              {brand.logoUrl ? (
                <img
                  src={brand.logoUrl}
                  alt={`Logo ${brand.name}`}
                  className="h-14 w-14 shrink-0 rounded-2xl border border-[#B08A4A]/30 bg-white object-contain p-2 shadow-xs"
                />
              ) : (
                <div
                  aria-hidden="true"
                  className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-[#B08A4A]/40 bg-[#1C1410] font-editorial text-xl tracking-wider text-[#EBCF8F]"
                >
                  {initials || 'TV'}
                </div>
              )}
              <div>
                <p className="atelier-eyebrow text-[#8A672C]">
                  Không gian Thương hiệu · Brand Vitrine
                </p>
                <h1 className="font-editorial mt-1 text-4xl font-light leading-tight text-[#1C1410] sm:text-5xl">
                  {brand.name}
                </h1>
              </div>
            </div>

            {brand.storyVi ? (
              <p className="mt-5 max-w-2xl text-sm leading-relaxed text-[#5C4B41]">
                {brand.storyVi}
              </p>
            ) : (
              <p className="mt-5 max-w-2xl text-sm leading-relaxed text-[#5C4B41]">
                Khám phá các dòng sản phẩm tuyển chọn chuẩn phom dáng Việt từ{' '}
                {brand.name}, sẵn kho theo kích cỡ và hỗ trợ ướm thử bằng AI.
              </p>
            )}

            {/* KPI Strip */}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2.5">
                <p className="text-[10px] uppercase tracking-[0.16em] text-[#8A672C]">
                  Dòng sản phẩm
                </p>
                <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                  {activeLines.length}
                </p>
              </div>
              {totalPublishedCount > 0 ? (
                <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2.5">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-[#8A672C]">
                    Thiết kế mở bán
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                    {totalPublishedCount}
                  </p>
                </div>
              ) : null}
              {inStockCount > 0 ? (
                <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2.5">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-[#8A672C]">
                    Sẵn kho giao ngay
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                    {inStockCount}
                  </p>
                </div>
              ) : null}
              {tryonCount > 0 ? (
                <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2.5">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-[#8A672C]">
                    Hỗ trợ Thử đồ AI
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                    {tryonCount}
                  </p>
                </div>
              ) : null}
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-3">
              <Link
                href={`/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}`}
                className="inline-flex items-center gap-2 rounded-full bg-[#1C1410] px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F] transition-colors hover:bg-[#2B2019]"
              >
                Xem toàn bộ trong Bộ sưu tập →
              </Link>
            </div>
          </div>

          {brand.coverImageUrl ? (
            <div className="overflow-hidden rounded-[26px] border border-[#B08A4A]/30 bg-[#F4EBDA]">
              <img
                src={brand.coverImageUrl}
                alt={`Không gian thương hiệu ${brand.name}`}
                className="aspect-[4/5] w-full object-cover"
              />
            </div>
          ) : (
            <div className="flex aspect-[4/3] flex-col items-center justify-center rounded-[26px] border border-[#B08A4A]/30 bg-gradient-to-b from-[#1C1410] to-[#2B2019] p-8 text-center text-[#EBCF8F]">
              <span className="font-editorial text-5xl tracking-[0.14em]">
                {initials || 'TV'}
              </span>
              <p className="mt-3 text-[11px] uppercase tracking-[0.24em] text-[#EBCF8F]/75">
                {brand.name}
              </p>
              <p className="mt-2 max-w-xs text-xs text-[#FBF7EF]/70">
                Quiet Luxury · Chuẩn phom dáng Việt · Thử đồ AI riêng tư
              </p>
            </div>
          )}
        </div>
      </section>

      {/* Active Product Lines Grid */}
      <section ref={linesGridRef} className="mt-12">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#B08A4A]/25 pb-5">
          <div>
            <p className="atelier-eyebrow text-[#8A672C]">
              Dòng sản phẩm đang mở bán
            </p>
            <h2 className="font-editorial mt-1.5 text-3xl font-light text-[#1C1410] sm:text-4xl">
              Tuyển tập {brand.name}
            </h2>
          </div>
          <span className="rounded-full border border-[#B08A4A]/35 bg-[#F4EBDA] px-4 py-1.5 font-mono text-xs tabular-nums text-[#8A672C]">
            {activeLines.length} dòng sản phẩm
          </span>
        </div>

        {activeLines.length === 0 ? (
          <div className="mt-8 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/50 p-10 text-center">
            <p className="font-editorial text-2xl text-[#1C1410]">
              Thương hiệu hiện chưa mở bán dòng sản phẩm nào
            </p>
            <p className="mt-2 text-xs text-[#7A6A5B]">
              Quý khách có thể khám phá thêm các bộ sưu tập tuyển chọn khác tại
              TryVibe.
            </p>
            <Link
              href="/bo-suu-tap"
              className="mt-5 inline-block rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
            >
              Khám phá Bộ sưu tập
            </Link>
          </div>
        ) : (
          <>
            <div
              data-testid="brand-product-lines-grid"
              className="mt-8 grid gap-6 md:grid-cols-2 lg:grid-cols-3"
            >
              {linesPagination.pageItems.map((line) => {
                const lineHref = `/thuong-hieu/${encodeURIComponent(brand.slug)}/${encodeURIComponent(line.slug)}`;
                const catalogHref = `/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}&dong=${encodeURIComponent(line.slug)}`;

                return (
                  <article
                    key={line.id}
                    data-testid={`brand-line-card-${line.slug}`}
                    className="group flex flex-col overflow-hidden rounded-3xl border border-[#B08A4A]/28 bg-[#FFFDF9] p-4 transition-all duration-300 hover:border-[#8A672C] hover:shadow-[0_18px_40px_-24px_rgba(28,20,16,0.35)]"
                  >
                    <Link
                      href={lineHref}
                      className="relative block aspect-[16/10] overflow-hidden rounded-2xl bg-[#F4EBDA]"
                    >
                      {line.heroBannerUrl ? (
                        <img
                          src={line.heroBannerUrl}
                          alt={line.nameVi}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06]"
                        />
                      ) : (
                        <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#2B2019] via-[#1C1410] to-[#3B2B20] p-6 text-center">
                          <span className="text-[10px] uppercase tracking-[0.22em] text-[#EBCF8F]/75">
                            {brand.name}
                          </span>
                          <span className="font-editorial mt-2 text-2xl font-light text-[#EBCF8F]">
                            {line.nameVi}
                          </span>
                        </div>
                      )}

                      <div className="absolute top-3 left-3 flex flex-wrap gap-1.5">
                        {line.enable3dRack ? (
                          <span className="rounded-full border border-[#EBCF8F]/50 bg-[#1C1410]/88 px-2.5 py-0.5 text-[10px] font-medium tracking-[0.12em] text-[#EBCF8F] backdrop-blur-sm">
                            Sào đồ 3D
                          </span>
                        ) : null}
                        {typeof line.tryonProductCount === 'number' &&
                        line.tryonProductCount > 0 ? (
                          <span className="rounded-full bg-[#FBF7EF]/92 px-2.5 py-0.5 text-[10px] font-medium text-[#8A672C]">
                            ✦ Thử đồ AI
                          </span>
                        ) : null}
                      </div>
                    </Link>

                    <div className="mt-4 flex flex-1 flex-col justify-between px-1">
                      <div>
                        {line.signatureMaterial ? (
                          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-[#8A672C]">
                            {line.signatureMaterial}
                          </p>
                        ) : null}
                        <Link
                          href={lineHref}
                          className="font-editorial mt-1 block text-2xl font-light leading-snug text-[#1C1410] transition-colors hover:text-[#8A672C]"
                        >
                          {line.nameVi}
                        </Link>
                        {line.taglineVi ? (
                          <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-[#6E5C4E]">
                            {line.taglineVi}
                          </p>
                        ) : null}
                      </div>

                      <div className="mt-4 border-t border-[#B08A4A]/18 pt-3.5">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#7A6A5B]">
                          {typeof line.publishedProductCount === 'number' ? (
                            <span className="font-mono tabular-nums text-[#1C1410]">
                              {line.publishedProductCount} thiết kế
                            </span>
                          ) : null}
                          {typeof line.inStockProductCount === 'number' ? (
                            <span className="font-mono tabular-nums text-[#8A672C]">
                              · {line.inStockProductCount} sẵn kho
                            </span>
                          ) : null}
                        </div>

                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <Link
                            href={lineHref}
                            className="inline-flex flex-1 items-center justify-center rounded-full bg-[#1C1410] px-4 py-2 text-[11px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-colors hover:bg-[#2B2019]"
                          >
                            Khám phá dòng →
                          </Link>
                          <Link
                            href={catalogHref}
                            className="inline-flex items-center justify-center rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-3.5 py-2 text-[11px] font-medium text-[#5C4B41] transition-colors hover:border-[#8A672C] hover:text-[#1C1410]"
                          >
                            Lọc BST
                          </Link>
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {activeLines.length > 8 ? (
              <PaginationBar
                page={linesPagination.page}
                totalPages={linesPagination.totalPages}
                totalItems={linesPagination.totalItems}
                pageSize={linesPagination.pageSize}
                pageSizeOptions={[8, 12, 24]}
                itemLabel="dòng sản phẩm"
                scrollTargetRef={linesGridRef}
                alwaysShow
                ariaLabel="Phân trang dòng sản phẩm của thương hiệu"
                testId="brand-lines-pagination"
                onPageChange={linesPagination.setPage}
                onPageSizeChange={linesPagination.setPageSize}
              />
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
