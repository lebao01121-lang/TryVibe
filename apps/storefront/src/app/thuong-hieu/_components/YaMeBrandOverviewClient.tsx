'use client';

import Link from 'next/link';
import { useMemo, useRef } from 'react';
import {
  BrandProductLineStatus,
  resolveCanonicalYaMeLineSlug,
  type StorefrontBrandOverviewDto,
} from '@atelier/contracts';
import { formatBrandTypeLabelVi } from '@/components/brand/brand-line-utils';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  resolveYaMeBrandCoverUrl,
  resolveYaMeProductLineBannerUrl,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';

export interface YaMeBrandOverviewClientProps {
  overview: StorefrontBrandOverviewDto;
}

export function YaMeBrandOverviewClient({
  overview,
}: YaMeBrandOverviewClientProps) {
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

  const linesPagination = usePagination(activeLines, {
    initialPageSize: 12,
    resetDeps: [brand.id],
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
    <div className="min-h-[65vh] bg-[#FCFCFC] text-[#202020]">
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        {/* Left-aligned Breadcrumb */}
        <nav
          aria-label="Đường dẫn thương hiệu"
          className="flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
        >
          <Link href="/" className="transition-colors hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <Link href="/bo-suu-tap" className="transition-colors hover:underline">
            Bộ sưu tập
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <span className="text-[#121212]">{brand.name}</span>
        </nav>

        {/* Sharp YaMe Brand Editorial Header */}
        <section
          data-testid="brand-overview-header"
          className="mt-4 overflow-hidden rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 lg:p-10"
        >
          <div className="grid items-center gap-8 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center rounded-none bg-[#000000] px-3 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#FFFFFF]">
                  {formatBrandTypeLabelVi(brand.brandType)}
                </span>
                {brand.originCountry ? (
                  <span className="rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-3 py-1 text-[12px] text-[#666666]">
                    Xuất xứ:{' '}
                    <strong className="font-medium text-[#202020]">
                      {brand.originCountry}
                    </strong>
                  </span>
                ) : null}
                {copyrightVerified ? (
                  <span
                    data-testid="brand-copyright-badge"
                    className="inline-flex items-center gap-1.5 rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-3 py-1 text-[12px] font-medium text-[#15803D]"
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
                {normalizeMediaUrl(brand.logoUrl) ? (
                  <img
                    src={normalizeMediaUrl(brand.logoUrl)!}
                    alt={`Logo ${brand.name}`}
                    className="h-14 w-14 shrink-0 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] object-contain p-2"
                  />
                ) : (
                  <div
                    aria-hidden="true"
                    className="flex h-14 w-14 shrink-0 items-center justify-center rounded-none bg-[#000000] text-lg font-semibold tracking-wider text-[#FFFFFF]"
                  >
                    {initials || 'TV'}
                  </div>
                )}
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666666]">
                    KHÔNG GIAN THƯƠNG HIỆU
                  </p>
                  <h1 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-tight font-normal text-[#000000] sm:text-[42px]">
                    {brand.name}
                  </h1>
                </div>
              </div>

              <p className="mt-4 max-w-2xl text-[14px] leading-relaxed text-[#666666]">
                {brand.storyVi ||
                  `Khám phá các dòng trang phục & phụ kiện Nam tối giản từ ${brand.name} — chuẩn phom F1–F5 (S–XXL), quần 29–36, giày 39–45 và hỗ trợ thử đồ 3D.`}
              </p>

              {/* Concise Monochrome KPI Strip */}
              <div className="mt-5 flex flex-wrap items-center gap-3">
                <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2.5">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                    Dòng thiết kế
                  </p>
                  <p className="mt-0.5 whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                    {activeLines.length}
                  </p>
                </div>
                {totalPublishedCount > 0 ? (
                  <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2.5">
                    <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                      Sản phẩm mở bán
                    </p>
                    <p className="mt-0.5 whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                      {totalPublishedCount}
                    </p>
                  </div>
                ) : null}
                {inStockCount > 0 ? (
                  <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2.5">
                    <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                      Sẵn kho giao ngay
                    </p>
                    <p className="mt-0.5 whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                      {inStockCount}
                    </p>
                  </div>
                ) : null}
                {tryonCount > 0 ? (
                  <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2.5">
                    <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                      Hỗ trợ Thử Đồ 3D
                    </p>
                    <p className="mt-0.5 whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                      {tryonCount}
                    </p>
                  </div>
                ) : null}
              </div>

              <div className="mt-6 flex flex-wrap items-center gap-3">
                <Link
                  href={`/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}`}
                  className="inline-flex h-[45px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Xem toàn bộ trong Bộ sưu tập →
                </Link>
              </div>
            </div>

            <div className="lg:col-span-5">
              <div className="overflow-hidden rounded-none bg-[#F5F5F5]">
                <img
                  src={resolveYaMeBrandCoverUrl(brand.coverImageUrl)}
                  alt={`Không gian thương hiệu ${brand.name}`}
                  className="aspect-[4/5] w-full object-cover"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Active Product Lines Grid ([12, 24, 48] Pagination) */}
        <section ref={linesGridRef} className="mt-10 scroll-mt-24">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#EEEEEE] pb-4">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                DÒNG THIẾT KẾ ĐANG MỞ BÁN
              </p>
              <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] leading-tight font-normal text-[#000000] sm:text-[32px]">
                Tuyển Tập {brand.name}
              </h2>
            </div>
            <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
              {activeLines.length.toLocaleString('vi-VN')} dòng sản phẩm
            </span>
          </div>

          {activeLines.length === 0 ? (
            <div className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center">
              <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
                Thương hiệu hiện chưa mở bán dòng sản phẩm nào
              </p>
              <p className="mt-2 text-[13px] text-[#666666]">
                Quý khách có thể khám phá thêm các bộ sưu tập quần áo mới nhất tại
                TryVibe Fashion Store.
              </p>
              <Link
                href="/bo-suu-tap"
                className="mt-5 inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Khám phá Bộ sưu tập
              </Link>
            </div>
          ) : (
            <>
              <div
                data-testid="brand-product-lines-grid"
                className="mt-6 grid gap-5 md:grid-cols-2 lg:grid-cols-3"
              >
                {linesPagination.pageItems.map((line) => {
                  const canonicalLineSlug =
                    resolveCanonicalYaMeLineSlug(line.slug) || line.slug;
                  const lineHref = `/thuong-hieu/${encodeURIComponent(brand.slug)}/${encodeURIComponent(canonicalLineSlug)}`;
                  const catalogHref = `/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}&dong=${encodeURIComponent(canonicalLineSlug)}`;

                  return (
                    <article
                      key={line.id}
                      data-testid={`brand-line-card-${line.slug}`}
                      className="group flex flex-col overflow-hidden rounded-none border border-[#E5E5E5] bg-[#FFFFFF] transition-colors hover:border-[#000000]"
                    >
                      <Link
                        href={lineHref}
                        className="relative block aspect-[16/10] overflow-hidden rounded-none bg-[#F5F5F5]"
                      >
                        <img
                          src={resolveYaMeProductLineBannerUrl(
                            line.slug,
                            line.heroBannerUrl,
                          )}
                          alt={line.nameVi}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.03]"
                        />

                        <div className="absolute top-2.5 left-2.5 flex flex-wrap gap-1.5">
                          {line.enable3dRack ? (
                            <span className="rounded-none bg-[#000000] px-2 py-0.5 text-[10px] font-medium uppercase text-[#FFFFFF]">
                              Sào đồ 3D
                            </span>
                          ) : null}
                          {typeof line.tryonProductCount === 'number' &&
                          line.tryonProductCount > 0 ? (
                            <span className="rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-2 py-0.5 text-[10px] font-medium uppercase text-[#202020]">
                              3D Try-On
                            </span>
                          ) : null}
                        </div>
                      </Link>

                      <div className="flex flex-1 flex-col justify-between p-5">
                        <div>
                          {line.signatureMaterial ? (
                            <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-[#888888]">
                              {line.signatureMaterial}
                            </p>
                          ) : null}
                          <Link
                            href={lineHref}
                            title={line.nameVi}
                            className="mt-1 line-clamp-2 block text-[17px] font-medium leading-snug text-[#000000] hover:underline"
                          >
                            {line.nameVi}
                          </Link>
                          {line.taglineVi ? (
                            <p className="mt-1.5 line-clamp-2 text-[13px] leading-relaxed text-[#666666]">
                              {line.taglineVi}
                            </p>
                          ) : null}
                        </div>

                        <div className="mt-4 border-t border-[#EEEEEE] pt-3.5">
                          <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#666666] tabular-nums">
                            {typeof line.publishedProductCount === 'number' ? (
                              <span className="font-medium text-[#202020]">
                                {line.publishedProductCount} sản phẩm
                              </span>
                            ) : null}
                            {typeof line.inStockProductCount === 'number' ? (
                              <span className="text-[#15803D]">
                                · {line.inStockProductCount} sẵn kho
                              </span>
                            ) : null}
                          </div>

                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <Link
                              href={lineHref}
                              className="inline-flex h-[40px] flex-1 items-center justify-center rounded-none bg-[#1C2024] px-3.5 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                            >
                              Khám phá dòng →
                            </Link>
                            <Link
                              href={catalogHref}
                              className="inline-flex h-[40px] items-center justify-center rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#202020] transition-colors hover:border-[#000000]"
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

              <PaginationBar
                page={linesPagination.page}
                totalPages={linesPagination.totalPages}
                totalItems={linesPagination.totalItems}
                pageSize={linesPagination.pageSize}
                pageSizeOptions={[12, 24, 48]}
                itemLabel="dòng sản phẩm"
                scrollTargetRef={linesGridRef}
                alwaysShow
                ariaLabel="Phân trang dòng sản phẩm của thương hiệu"
                testId="brand-lines-pagination"
                onPageChange={linesPagination.setPage}
                onPageSizeChange={linesPagination.setPageSize}
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
