'use client';

import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import type { ProductSpuDto } from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { usePagination } from '@/hooks/usePagination';
import {
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  resolveYaMeCampaignBannerUrl,
  type ActiveFlashSaleEventView,
  type StorefrontCampaignView,
} from '@/lib/catalog-data';
import { openQuickBagDrawer } from '@/lib/storefront-actions';
import {
  CAMPAIGN_TYPE_LABELS_VI,
  triggerSingleProductTryOn,
} from './YaMePromotionsClient';

export interface YaMeCampaignDetailClientProps {
  campaign: StorefrontCampaignView;
  products: ProductSpuDto[];
  flashSales: ActiveFlashSaleEventView[];
}

export function YaMeCampaignDetailClient({
  campaign,
  products,
  flashSales,
}: YaMeCampaignDetailClientProps) {
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [sortBy, setSortBy] = useState<'default' | 'price_asc' | 'price_desc'>(
    'default',
  );
  const productsSectionRef = useRef<HTMLElement | null>(null);

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );

  const dynamicCategories = useMemo(() => {
    const map = new Map<string, { slug: string; name: string; count: number }>();
    for (const p of products) {
      if (!p.categorySlug) continue;
      const prev = map.get(p.categorySlug);
      map.set(p.categorySlug, {
        slug: p.categorySlug,
        name: p.categoryName || p.categorySlug,
        count: (prev?.count ?? 0) + 1,
      });
    }
    return Array.from(map.values());
  }, [products]);

  const visibleProducts = useMemo(() => {
    const base = selectedCategory
      ? products.filter((p) => p.categorySlug === selectedCategory)
      : products;
    if (sortBy === 'price_asc') {
      return [...base].sort((a, b) => a.minPriceVnd - b.minPriceVnd);
    }
    if (sortBy === 'price_desc') {
      return [...base].sort((a, b) => b.minPriceVnd - a.minPriceVnd);
    }
    return base;
  }, [products, selectedCategory, sortBy]);

  const pagination = usePagination(visibleProducts, {
    initialPageSize: 12,
    resetDeps: [selectedCategory, sortBy],
  });

  const heroImage = resolveYaMeCampaignBannerUrl(campaign);
  const campaignKind = campaign.type || campaign.campaignType || 'SEASONAL_DROP';

  return (
    <div className="min-h-[65vh] bg-[#FCFCFC] text-[#202020]">
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        {/* Left-aligned Breadcrumb */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
        >
          <Link href="/" className="transition-colors hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <Link href="/khuyen-mai" className="transition-colors hover:underline">
            Khuyến mãi
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <span className="text-[#121212]">{campaign.name}</span>
        </nav>

        {/* Sharp YaMe 2-Column Campaign Hero */}
        <section
          data-testid="campaign-detail-hero"
          className="mt-4 overflow-hidden rounded-none border border-[#E5E5E5] bg-[#FFFFFF]"
        >
          <div className="grid items-stretch lg:grid-cols-12">
            <div className="flex flex-col justify-center p-6 sm:p-10 lg:col-span-7">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-none bg-[#000000] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.08em] text-[#FFFFFF]">
                  {CAMPAIGN_TYPE_LABELS_VI[campaignKind] ?? campaignKind}
                </span>
              </div>

              <h1 className="mt-3 font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-tight font-normal text-[#000000] sm:text-[42px]">
                {campaign.name}
              </h1>

              {campaign.subtitle || campaign.description ? (
                <p className="mt-3 max-w-xl text-[14px] leading-relaxed text-[#666666]">
                  {campaign.description || campaign.subtitle}
                </p>
              ) : null}

              {campaign.endsAt ? (
                <div className="mt-5">
                  <FlashSaleCountdown
                    endsAt={campaign.endsAt}
                    label="Thời gian còn lại"
                    variant="hero"
                  />
                </div>
              ) : null}

              <div className="mt-6 flex flex-wrap gap-3">
                <a
                  href="#campaign-products"
                  className="inline-flex h-[45px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  {campaign.ctaLabel || 'Xem sản phẩm ưu đãi'} ({products.length})
                </a>
                <Link
                  href="/thu-do-ai"
                  className="inline-flex h-[45px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-6 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  Phòng Thử Đồ 3D
                </Link>
              </div>
            </div>

            <div className="relative aspect-[16/11] w-full overflow-hidden bg-[#F4F4F4] lg:col-span-5 lg:aspect-auto lg:min-h-[340px]">
              <img
                src={heroImage}
                alt={campaign.name}
                className="h-full w-full object-cover"
              />
            </div>
          </div>
        </section>

        {/* Horizontal Filter Tabs & Sort Bar */}
        <section
          id="campaign-products"
          ref={productsSectionRef}
          className="mt-8 scroll-mt-24"
        >
          <div className="flex flex-wrap items-center justify-between gap-4 border-y border-[#EEEEEE] py-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedCategory('')}
                className={`h-8 cursor-pointer rounded-none px-3.5 text-[12px] font-medium transition-colors tabular-nums ${
                  selectedCategory === ''
                    ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                    : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                }`}
              >
                Tất cả ({products.length})
              </button>
              {dynamicCategories.map((cat) => (
                <button
                  key={cat.slug}
                  type="button"
                  onClick={() => setSelectedCategory(cat.slug)}
                  className={`h-8 cursor-pointer rounded-none px-3.5 text-[12px] font-medium transition-colors tabular-nums ${
                    selectedCategory === cat.slug
                      ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                      : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                  }`}
                >
                  {cat.name} ({cat.count})
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-[13px] text-[#202020]">
                <span className="text-[#666666]">Sắp xếp theo:</span>
                <select
                  aria-label="Sắp xếp sản phẩm chiến dịch"
                  value={sortBy}
                  onChange={(e) =>
                    setSortBy(
                      e.target.value as 'default' | 'price_asc' | 'price_desc',
                    )
                  }
                  className="cursor-pointer rounded-none border-0 border-b border-[#202020]/30 bg-transparent py-1.5 pr-4 text-[13px] text-[#202020] outline-none focus:border-[#000000]"
                >
                  <option value="default">Nổi bật nhất</option>
                  <option value="price_asc">Giá: Thấp → Cao</option>
                  <option value="price_desc">Giá: Cao → Thấp</option>
                </select>
              </label>

              <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
                {visibleProducts.length.toLocaleString('vi-VN')} sản phẩm
              </span>
            </div>
          </div>

          {visibleProducts.length === 0 ? (
            <div className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center">
              <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
                Chưa có sản phẩm trong phân mục này
              </p>
              <Link
                href="/bo-suu-tap"
                className="mt-4 inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Khám phá toàn bộ Bộ sưu tập
              </Link>
            </div>
          ) : (
            <>
              <div className="mt-7 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
                {pagination.pageItems.map((product) => {
                  const flashItem = findFlashSaleForProduct(product, flashLookup);
                  return (
                    <RetailProductCard
                      key={product.id}
                      product={product}
                      flashItem={flashItem}
                      showFlashCountdown={Boolean(flashItem)}
                      onQuickAdd={(p) => openQuickBagDrawer(p)}
                      onQuickTryOn={(p, vIdx) =>
                        triggerSingleProductTryOn(p, vIdx)
                      }
                    />
                  );
                })}
              </div>

              <PaginationBar
                page={pagination.page}
                totalPages={pagination.totalPages}
                totalItems={pagination.totalItems}
                pageSize={pagination.pageSize}
                pageSizeOptions={[12, 24, 48]}
                itemLabel="sản phẩm"
                scrollTargetRef={productsSectionRef}
                alwaysShow
                ariaLabel={`Phân trang ${campaign.name}`}
                testId="campaign-products-pagination"
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
