'use client';

import Link from 'next/link';
import { useMemo, useRef } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { WishlistButton } from '@/components/WishlistButton';
import { usePagination } from '@/hooks/usePagination';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  type ActiveFlashSaleEventView,
  type StorefrontCampaignView,
} from '@/lib/catalog-data';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';

export interface CampaignsShowcaseClientProps {
  campaigns: StorefrontCampaignView[];
  flashSales: ActiveFlashSaleEventView[];
  featuredProducts: ProductSpuDto[];
}

const CAMPAIGN_TYPE_LABELS_VI: Record<string, string> = {
  SEASONAL_DROP: 'Bộ Sưu Tập Mùa',
  FLASH_SALE: 'Flash Sale Giới Hạn',
  CLEARANCE: 'Ưu Đãi Lưu Kho',
  KOL_COLLAB: 'Hợp Tác Nghệ Sĩ & KOL',
  VIP_PRIVATE: 'Đặc Quyền Khách VIP',
};

interface FlashSaleEventBlockProps {
  event: ActiveFlashSaleEventView;
  productById: Map<string, ProductSpuDto>;
  productBySlug: Map<string, ProductSpuDto>;
  productBySkuId: Map<string, ProductSpuDto>;
  onQuickAdd: (product: ProductSpuDto) => void;
  onTryOn: (product: ProductSpuDto) => void;
}

function FlashSaleEventBlock({
  event,
  productById,
  productBySlug,
  productBySkuId,
  onQuickAdd,
  onTryOn,
}: FlashSaleEventBlockProps) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  const itemsPagination = usePagination(event.items, {
    initialPageSize: 8,
    resetDeps: [event.id],
  });

  return (
    <div
      ref={blockRef}
      className="scroll-mt-28 rounded-[28px] border border-[#B08A4A]/40 bg-[#F4EBDA]/65 p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#B08A4A]/25 pb-5">
        <div>
          <p className="atelier-eyebrow text-[#8A672C]">
            Đang diễn ra · Suất giới hạn
          </p>
          <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410] sm:text-4xl">
            {event.title}
          </h2>
        </div>
        <FlashSaleCountdown
          endsAt={event.endsAt}
          label="Flash Sale"
          variant="hero"
        />
      </div>

      {event.items.length > 0 ? (
        <>
          <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {itemsPagination.pageItems.map((item, idx) => {
              const matchedProduct =
                (item.productId ? productById.get(item.productId) : undefined) ??
                (item.productSlug
                  ? productBySlug.get(item.productSlug)
                  : undefined) ??
                (item.skuId ? productBySkuId.get(item.skuId) : undefined) ??
                null;

              const displayImg =
                item.imageUrl ||
                (matchedProduct
                  ? getPrimaryVariantImage(matchedProduct, 0).lookbookUrl
                  : '') ||
                null;
              const displayName =
                matchedProduct?.name ||
                item.productName ||
                `Thiết kế Flash Sale #${itemsPagination.startItem + idx}`;
              const targetSlug = matchedProduct?.slug || item.productSlug;
              const originalPrice =
                item.originalPriceVnd ?? matchedProduct?.minPriceVnd;

              return (
                <article
                  key={`${event.id}-${item.skuId || idx}`}
                  className="group flex flex-col justify-between rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-3.5 transition-all hover:border-[#8A672C] hover:shadow-lg"
                >
                  <div>
                    <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                      {targetSlug ? (
                        <Link
                          href={`/san-pham/${encodeURIComponent(targetSlug)}`}
                          className="block h-full w-full"
                        >
                          {displayImg ? (
                            <img
                              src={displayImg}
                              alt={displayName}
                              loading="lazy"
                              className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center bg-gradient-to-b from-[#F4EBDA] to-[#EAE0CC] font-editorial text-3xl font-light tracking-[0.2em] text-[#8A672C]">
                              T&amp;V
                            </div>
                          )}
                        </Link>
                      ) : displayImg ? (
                        <img
                          src={displayImg}
                          alt={displayName}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-gradient-to-b from-[#F4EBDA] to-[#EAE0CC] font-editorial text-3xl font-light tracking-[0.2em] text-[#8A672C]">
                          T&amp;V
                        </div>
                      )}
                      {matchedProduct ? (
                        <div className="absolute top-3 right-3 z-10">
                          <WishlistButton
                            productId={matchedProduct.id}
                            productName={matchedProduct.name}
                            priceVnd={item.flashPriceVnd}
                          />
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-3">
                      <FlashSaleCountdown
                        endsAt={item.endsAt}
                        flashQuota={item.flashQuota}
                        soldQty={item.soldQty}
                        flashPriceVnd={item.flashPriceVnd}
                        originalPriceVnd={originalPrice}
                        variant="compact"
                      />
                    </div>

                    <div className="mt-3 px-1">
                      {targetSlug ? (
                        <Link
                          href={`/san-pham/${encodeURIComponent(targetSlug)}`}
                          className="font-editorial block text-xl leading-snug text-[#1C1410] hover:text-[#8A672C]"
                        >
                          {displayName}
                        </Link>
                      ) : (
                        <h3 className="font-editorial text-xl leading-snug text-[#1C1410]">
                          {displayName}
                        </h3>
                      )}
                      <div className="mt-1.5 flex items-baseline gap-2 tabular-nums">
                        <span className="font-editorial whitespace-nowrap text-2xl font-medium text-[#8A672C]">
                          {FORMAT_VND(item.flashPriceVnd)}
                        </span>
                        {originalPrice && originalPrice > item.flashPriceVnd ? (
                          <span className="whitespace-nowrap text-xs text-[#7A6A5B] line-through">
                            {FORMAT_VND(originalPrice)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {matchedProduct ? (
                    <div className="mt-3.5 flex gap-2 px-1">
                      <button
                        type="button"
                        disabled={
                          item.flashQuota > 0 && item.soldQty >= item.flashQuota
                        }
                        onClick={() => onQuickAdd(matchedProduct)}
                        className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-45"
                      >
                        {item.flashQuota > 0 && item.soldQty >= item.flashQuota
                          ? 'Hết suất'
                          : '+ Thêm giỏ'}
                      </button>
                      {matchedProduct.isTryonEnabled ? (
                        <button
                          type="button"
                          onClick={() => onTryOn(matchedProduct)}
                          className="rounded-full border border-[#8A672C]/50 bg-white px-3 py-2 text-[10.5px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                        >
                          ✦ Thử AI
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
          <PaginationBar
            page={itemsPagination.page}
            totalPages={itemsPagination.totalPages}
            totalItems={itemsPagination.totalItems}
            pageSize={itemsPagination.pageSize}
            pageSizeOptions={[8, 12, 24]}
            itemLabel="suất Flash Sale"
            scrollTargetRef={blockRef}
            ariaLabel={`Phân trang ${event.title}`}
            onPageChange={itemsPagination.setPage}
            onPageSizeChange={itemsPagination.setPageSize}
          />
        </>
      ) : (
        <p className="mt-4 text-xs text-[#6B5B4C]">
          Các thiết kế ưu đãi cho phiên Flash Sale này đang được đồng bộ.
        </p>
      )}
    </div>
  );
}

export function CampaignsShowcaseClient({
  campaigns,
  flashSales,
  featuredProducts,
}: CampaignsShowcaseClientProps) {
  const campaignsSectionRef = useRef<HTMLElement | null>(null);
  const featuredSectionRef = useRef<HTMLElement | null>(null);

  const campaignsPagination = usePagination(campaigns, {
    initialPageSize: 6,
  });
  const featuredPagination = usePagination(featuredProducts, {
    initialPageSize: 8,
  });

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );

  const productById = useMemo(
    () => new Map(featuredProducts.map((p) => [p.id, p])),
    [featuredProducts],
  );
  const productBySlug = useMemo(
    () => new Map(featuredProducts.map((p) => [p.slug, p])),
    [featuredProducts],
  );
  const productBySkuId = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of featuredProducts) {
      for (const v of p.variants ?? []) {
        for (const s of v.skus ?? []) {
          map.set(s.id, p);
        }
      }
    }
    return map;
  }, [featuredProducts]);

  const handleQuickAdd = (product: ProductSpuDto) => {
    openQuickBagDrawer(product);
  };

  const handleTryOn = (product: ProductSpuDto) => {
    const firstVar = product.variants[0];
    const firstSku = firstVar?.skus.find((s) => s.inStock) ?? firstVar?.skus[0];
    const ref = {
      productId: product.id,
      variantId: firstVar?.id,
      skuId: firstSku?.id,
      slug: product.slug,
      productName: product.name,
    };
    if (product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: ref });
    } else if (product.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: ref });
    } else {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: ref });
    }
  };

  return (
    <div className="mx-auto max-w-7xl px-6 py-10 lg:px-10">
      {/* Editorial Hero Header */}
      <header className="rounded-[32px] border border-[#B08A4A]/35 bg-[#1C1410] p-8 text-[#FBF7EF] shadow-xl sm:p-12">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-2xl">
            <p className="atelier-eyebrow text-[#EBCF8F]">
              Chiến dịch &amp; Đặc quyền TryVibe
            </p>
            <h1 className="font-editorial mt-2 text-4xl font-light text-[#FBF7EF] sm:text-6xl">
              Ưu đãi Mùa &amp; Khung giờ Flash Sale
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[#FBF7EF]/75">
              Khám phá các đợt phát hành giới hạn, suất Flash Sale theo thời gian
              thực và đặc quyền xếp chồng mã ưu đãi tại TryVibe Fashion Store.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/bo-suu-tap"
              className="rounded-full bg-[#B08A4A] px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
            >
              Xem toàn bộ BST
            </Link>
            <Link
              href="/phoi-do"
              className="rounded-full border border-[#EBCF8F]/45 px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F]/10"
            >
              Phối Combo −10%
            </Link>
          </div>
        </div>
      </header>

      {/* LIVE FLASH SALE SHOWCASE */}
      {flashSales.length > 0 ? (
        <section
          data-testid="live-flash-sale-showcase"
          className="mt-12 space-y-8"
        >
          {flashSales.map((event) => (
            <FlashSaleEventBlock
              key={event.id}
              event={event}
              productById={productById}
              productBySlug={productBySlug}
              productBySkuId={productBySkuId}
              onQuickAdd={handleQuickAdd}
              onTryOn={handleTryOn}
            />
          ))}
        </section>
      ) : null}

      {/* ACTIVE CAMPAIGNS GRID */}
      <section
        ref={campaignsSectionRef}
        data-testid="active-campaigns-section"
        className="mt-12 scroll-mt-28"
      >
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#B08A4A]/25 pb-4">
          <div>
            <p className="atelier-eyebrow text-[#8A672C]">Chiến dịch đang mở</p>
            <h2 className="font-editorial mt-1 text-4xl font-light text-[#1C1410]">
              Bộ sưu tập &amp; Chương trình Ưu đãi
            </h2>
          </div>
          <span className="rounded-full border border-[#B08A4A]/35 bg-[#F4EBDA] px-3.5 py-1 text-xs text-[#8A672C]">
            {campaigns.length} chiến dịch đang hoạt động
          </span>
        </div>

        {campaigns.length > 0 ? (
          <>
          <div className="mt-7 grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {campaignsPagination.pageItems.map((camp) => {
              const heroImg =
                camp.heroBannerUrl ||
                camp.heroImageUrl ||
                camp.bannerImageUrl ||
                null;
              const campaignKind = camp.type || camp.campaignType || 'SEASONAL_DROP';
              return (
                <article
                  key={camp.id}
                  data-testid={`campaign-card-${camp.slug}`}
                  className="group flex flex-col overflow-hidden rounded-[28px] border border-[#B08A4A]/30 bg-white shadow-sm transition-all hover:border-[#8A672C] hover:shadow-xl"
                >
                  <Link
                    href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                    className="relative aspect-[16/10] overflow-hidden bg-[#1C1410]"
                  >
                    {heroImg ? (
                      <img
                        src={heroImg}
                        alt={camp.name}
                        loading="lazy"
                        className="h-full w-full object-cover opacity-90 transition-transform duration-700 group-hover:scale-105"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center bg-[radial-gradient(circle_at_50%_35%,rgba(235,207,143,0.22),rgba(28,20,16,0.96)_72%)]">
                        <span className="font-editorial text-4xl font-light tracking-[0.22em] text-[#EBCF8F]/75">
                          T&amp;V
                        </span>
                      </div>
                    )}
                    <span className="absolute top-3 left-3 rounded-full bg-[#1C1410]/85 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-[#EBCF8F] backdrop-blur-sm">
                      {CAMPAIGN_TYPE_LABELS_VI[campaignKind] ?? campaignKind}
                    </span>
                  </Link>

                  <div className="flex flex-1 flex-col justify-between p-6">
                    <div>
                      <Link
                        href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                        className="font-editorial block text-3xl font-light text-[#1C1410] transition-colors group-hover:text-[#8A672C]"
                      >
                        {camp.name}
                      </Link>
                      {camp.subtitle || camp.description ? (
                        <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[#6B5B4C]">
                          {camp.subtitle || camp.description}
                        </p>
                      ) : null}

                      {camp.endsAt ? (
                        <div className="mt-4">
                          <FlashSaleCountdown
                            endsAt={camp.endsAt}
                            label="Kết thúc sau"
                            variant="compact"
                          />
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-5 flex items-center justify-between border-t border-[#B08A4A]/15 pt-4">
                      <span className="text-[11px] text-[#7A6A5B]">
                        {camp.targetCategorySlugs && camp.targetCategorySlugs.length > 0
                          ? `${camp.targetCategorySlugs.length} danh mục áp dụng`
                          : 'Áp dụng toàn cửa hàng'}
                      </span>
                      <Link
                        href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                        className="rounded-full bg-[#1C1410] px-4 py-2 text-[10.5px] font-medium uppercase tracking-[0.16em] text-[#EBCF8F] transition-opacity hover:opacity-90"
                      >
                        {camp.ctaLabel || 'Xem chi tiết'} →
                      </Link>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          <PaginationBar
            page={campaignsPagination.page}
            totalPages={campaignsPagination.totalPages}
            totalItems={campaignsPagination.totalItems}
            pageSize={campaignsPagination.pageSize}
            pageSizeOptions={[6, 12, 18]}
            itemLabel="chiến dịch"
            scrollTargetRef={campaignsSectionRef}
            ariaLabel="Phân trang chiến dịch ưu đãi"
            onPageChange={campaignsPagination.setPage}
            onPageSizeChange={campaignsPagination.setPageSize}
          />
          </>
        ) : (
          <div className="mt-8 rounded-3xl border border-dashed border-[#B08A4A]/40 bg-[#F4EBDA]/45 p-10 text-center">
            <p className="font-editorial text-3xl text-[#1C1410]">
              Đang chuẩn bị chiến dịch ưu đãi mới tại TryVibe
            </p>
            <p className="mt-2 text-xs text-[#6B5B4C]">
              Trong lúc chờ đợt Flash Sale kế tiếp, hãy khám phá bộ sưu tập mới nhất
              hoặc phối trọn bộ Outfit để nhận ưu đãi Combo tự động −5% / −10%.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/bo-suu-tap"
                className="rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                Khám phá Bộ sưu tập
              </Link>
              <Link
                href="/phoi-do"
                className="rounded-full border border-[#8A672C] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#8A672C]"
              >
                Mở Phòng Phối Đồ
              </Link>
            </div>
          </div>
        )}
      </section>

      {/* FEATURED SELECTION WITH LIVE FLASH OVERLAYS */}
      {featuredProducts.length > 0 ? (
        <section ref={featuredSectionRef} className="mt-14 scroll-mt-28">
          <div className="flex items-end justify-between gap-3 border-b border-[#B08A4A]/25 pb-4">
            <div>
              <p className="atelier-eyebrow text-[#8A672C]">Gợi ý từ Stylist</p>
              <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410]">
                Thiết kế nổi bật áp dụng ưu đãi
              </h2>
            </div>
            <Link
              href="/bo-suu-tap"
              className="text-xs font-medium uppercase tracking-[0.16em] text-[#8A672C] underline underline-offset-4"
            >
              Xem tất cả →
            </Link>
          </div>

          <div className="mt-6 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {featuredPagination.pageItems.map((product) => {
              const { lookbookUrl } = getPrimaryVariantImage(product, 0);
              const flashItem = findFlashSaleForProduct(product, flashLookup);
              return (
                <article
                  key={product.id}
                  className="group flex flex-col rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-3.5 transition-all hover:border-[#8A672C] hover:shadow-lg"
                >
                  <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                    <Link
                      href={`/san-pham/${encodeURIComponent(product.slug)}`}
                      className="block h-full w-full"
                    >
                      <img
                        src={lookbookUrl}
                        alt={product.name}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                      />
                    </Link>
                    <div className="absolute top-3 right-3 z-10">
                      <WishlistButton
                        productId={product.id}
                        productName={product.name}
                        priceVnd={flashItem?.flashPriceVnd ?? product.minPriceVnd}
                      />
                    </div>
                  </div>

                  {flashItem ? (
                    <div className="mt-2.5">
                      <FlashSaleCountdown
                        endsAt={flashItem.endsAt}
                        flashQuota={flashItem.flashQuota}
                        soldQty={flashItem.soldQty}
                        flashPriceVnd={flashItem.flashPriceVnd}
                        originalPriceVnd={product.minPriceVnd}
                        variant="compact"
                      />
                    </div>
                  ) : null}

                  <div className="mt-3 flex flex-1 flex-col justify-between px-1">
                    <div>
                      <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                        {product.categoryName}
                      </p>
                      <Link
                        href={`/san-pham/${encodeURIComponent(product.slug)}`}
                        className="font-editorial mt-1 block text-xl leading-snug text-[#1C1410] hover:text-[#8A672C]"
                      >
                        {product.name}
                      </Link>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-[#B08A4A]/15 pt-2.5">
                      <span className="font-editorial text-xl text-[#8A672C]">
                        {FORMAT_VND(flashItem?.flashPriceVnd ?? product.minPriceVnd)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleQuickAdd(product)}
                        className="cursor-pointer rounded-full bg-[#1C1410] px-3 py-1 text-[10px] uppercase tracking-[0.14em] text-[#EBCF8F] transition-opacity hover:opacity-90"
                      >
                        + Thêm giỏ
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          <PaginationBar
            page={featuredPagination.page}
            totalPages={featuredPagination.totalPages}
            totalItems={featuredPagination.totalItems}
            pageSize={featuredPagination.pageSize}
            pageSizeOptions={[8, 12, 24]}
            itemLabel="thiết kế nổi bật"
            scrollTargetRef={featuredSectionRef}
            ariaLabel="Phân trang thiết kế nổi bật ưu đãi"
            onPageChange={featuredPagination.setPage}
            onPageSizeChange={featuredPagination.setPageSize}
          />
        </section>
      ) : null}
    </div>
  );
}
