'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { WishlistButton } from '@/components/WishlistButton';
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

const CAMPAIGN_KIND_LABELS_VI: Record<string, string> = {
  SEASONAL_DROP: 'Bộ Sưu Tập Mùa',
  FLASH_SALE: 'Flash Sale Giới Hạn',
  CLEARANCE: 'Ưu Đãi Lưu Kho',
  KOL_COLLAB: 'Hợp Tác Nghệ Sĩ & KOL',
  VIP_PRIVATE: 'Đặc Quyền Khách VIP',
};

export interface CampaignDetailClientProps {
  campaign: StorefrontCampaignView;
  products: ProductSpuDto[];
  flashSales: ActiveFlashSaleEventView[];
}

export function CampaignDetailClient({
  campaign,
  products,
  flashSales,
}: CampaignDetailClientProps) {
  const [selectedCategory, setSelectedCategory] = useState<string>('');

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
    if (!selectedCategory) return products;
    return products.filter((p) => p.categorySlug === selectedCategory);
  }, [products, selectedCategory]);

  const handleAddToCart = (product: ProductSpuDto) => {
    openQuickBagDrawer(product);
  };

  const handleOpenTryOn = (product: ProductSpuDto) => {
    const variant = product.variants[0];
    const sku = variant?.skus.find((s) => s.inStock) ?? variant?.skus[0];
    const ref = {
      productId: product.id,
      variantId: variant?.id,
      skuId: sku?.id,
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

  const heroImage =
    campaign.heroBannerUrl ||
    campaign.heroImageUrl ||
    campaign.bannerImageUrl ||
    null;
  const campaignKind = campaign.type || campaign.campaignType || 'SEASONAL_DROP';

  return (
    <div className="mx-auto max-w-7xl px-6 py-10 lg:px-10">
      <nav aria-label="Breadcrumb" className="mb-5 text-xs text-[#7A6A5B]">
        <Link href="/" className="hover:text-[#8A672C]">
          Trang chủ
        </Link>{' '}
        /{' '}
        <Link href="/khuyen-mai" className="hover:text-[#8A672C]">
          Ưu đãi &amp; Chiến dịch
        </Link>{' '}
        / <span className="text-[#1C1410]">{campaign.name}</span>
      </nav>

      {/* Campaign Hero */}
      <section
        data-testid="campaign-detail-hero"
        className="relative overflow-hidden rounded-[32px] border border-[#B08A4A]/40 bg-[#1C1410] text-[#FBF7EF] shadow-xl"
      >
        <div className="grid items-center gap-8 lg:grid-cols-[1.2fr_0.8fr]">
          <div className="p-8 sm:p-12">
            <p className="atelier-eyebrow text-[#EBCF8F]">
              Chiến dịch TryVibe ·{' '}
              {CAMPAIGN_KIND_LABELS_VI[campaignKind] ?? campaignKind}
            </p>
            <h1 className="font-editorial mt-2 text-4xl font-light text-[#FBF7EF] sm:text-6xl">
              {campaign.name}
            </h1>
            {campaign.subtitle || campaign.description ? (
              <p className="mt-4 max-w-xl text-sm leading-relaxed text-[#FBF7EF]/80">
                {campaign.description || campaign.subtitle}
              </p>
            ) : null}

            {campaign.endsAt ? (
              <div className="mt-6">
                <FlashSaleCountdown
                  endsAt={campaign.endsAt}
                  label="Thời gian còn lại"
                  variant="hero"
                />
              </div>
            ) : null}

            <div className="mt-7 flex flex-wrap gap-3">
              <a
                href="#campaign-products"
                className="rounded-full bg-[#B08A4A] px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
              >
                {campaign.ctaLabel || 'Khám phá thiết kế'} ({products.length})
              </a>
              <Link
                href="/thu-do-ai"
                className="rounded-full border border-[#EBCF8F]/45 px-6 py-3 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F]/10"
              >
                ✦ Phòng Thử Đồ AI
              </Link>
            </div>
          </div>

          <div className="relative h-72 w-full overflow-hidden lg:h-full lg:min-h-[380px]">
            {heroImage ? (
              <img
                src={heroImage}
                alt={campaign.name}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center bg-[radial-gradient(circle_at_60%_40%,rgba(235,207,143,0.22),rgba(28,20,16,0.96)_72%)]">
                <span className="font-editorial text-5xl font-light tracking-[0.22em] text-[#EBCF8F]/70">
                  T&amp;V
                </span>
                <span className="mt-2 text-[10px] uppercase tracking-[0.3em] text-[#EBD9B4]/55">
                  TryVibe Campaign
                </span>
              </div>
            )}
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-[#1C1410] via-transparent to-transparent lg:via-[#1C1410]/20" />
          </div>
        </div>
      </section>

      {/* Dynamic Category Filter Bar */}
      <section id="campaign-products" className="mt-10 scroll-mt-28">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#B08A4A]/25 pb-4">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSelectedCategory('')}
              className={`rounded-full px-4 py-1.5 text-xs transition-colors ${selectedCategory === ''
                ? 'bg-[#1C1410] text-[#EBCF8F]'
                : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                }`}
            >
              Tất cả ({products.length})
            </button>
            {dynamicCategories.map((cat) => (
              <button
                key={cat.slug}
                type="button"
                onClick={() => setSelectedCategory(cat.slug)}
                className={`rounded-full px-4 py-1.5 text-xs transition-colors ${selectedCategory === cat.slug
                  ? 'bg-[#1C1410] text-[#EBCF8F]'
                  : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                  }`}
              >
                {cat.name} ({cat.count})
              </button>
            ))}
          </div>

          <Link
            href="/bo-suu-tap"
            className="text-xs text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
          >
            Xem toàn bộ danh mục →
          </Link>
        </div>

        {/* Filtered Products Grid */}
        {visibleProducts.length === 0 ? (
          <div className="mt-8 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/45 p-10 text-center">
            <p className="font-editorial text-3xl text-[#1C1410]">
              Chưa có thiết kế trong phân mục này
            </p>
            <Link
              href="/bo-suu-tap"
              className="mt-4 inline-block rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.16em] text-[#EBCF8F]"
            >
              Khám phá Bộ sưu tập TryVibe
            </Link>
          </div>
        ) : (
          <div className="mt-7 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {visibleProducts.map((product) => {
              // Always keep primary lookbook image with smooth hover zoom (no flatUrl swap)
              const { lookbookUrl } = getPrimaryVariantImage(product, 0);
              const firstVariant = product.variants[0];
              const hoverGalleryUrl =
                firstVariant?.lookbookGalleryUrls?.find(
                  (url) => typeof url === 'string' && url.trim().length > 0 && url !== lookbookUrl,
                ) ?? null;
              const flashItem = findFlashSaleForProduct(product, flashLookup);
              const displayPrice = flashItem?.flashPriceVnd ?? product.minPriceVnd;

              return (
                <article
                  key={product.id}
                  className="group flex flex-col justify-between rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-3.5 transition-all hover:border-[#8A672C] hover:shadow-lg"
                >
                  <div>
                    <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                      <Link
                        href={`/san-pham/${encodeURIComponent(product.slug)}`}
                        className="block h-full w-full"
                      >
                        <img
                          src={lookbookUrl}
                          alt={product.name}
                          loading="lazy"
                          className={
                            hoverGalleryUrl
                              ? 'h-full w-full object-cover transition-all duration-500 group-hover:scale-[1.03] group-hover:opacity-0'
                              : 'h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06]'
                          }
                        />
                        {hoverGalleryUrl ? (
                          <img
                            src={hoverGalleryUrl}
                            alt={`${product.name} — góc chụp chi tiết`}
                            loading="lazy"
                            className="absolute inset-0 h-full w-full object-cover opacity-0 transition-all duration-500 group-hover:scale-[1.03] group-hover:opacity-100"
                          />
                        ) : null}
                      </Link>
                      <div className="absolute top-3 right-3 z-10">
                        <WishlistButton
                          productId={product.id}
                          productName={product.name}
                          priceVnd={displayPrice}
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

                    <div className="mt-3 px-1">
                      <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                        {product.categoryName}
                      </p>
                      <Link
                        href={`/san-pham/${encodeURIComponent(product.slug)}`}
                        className="font-editorial mt-1 block text-xl leading-snug text-[#1C1410] hover:text-[#8A672C]"
                      >
                        {product.name}
                      </Link>
                      <div className="mt-1.5 flex items-baseline gap-2">
                        <span className="font-editorial text-2xl text-[#8A672C]">
                          {FORMAT_VND(displayPrice)}
                        </span>
                        {flashItem && flashItem.flashPriceVnd < product.minPriceVnd ? (
                          <span className="text-xs text-[#7A6A5B] line-through">
                            {FORMAT_VND(product.minPriceVnd)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex gap-2 border-t border-[#B08A4A]/15 pt-3">
                    <button
                      type="button"
                      onClick={() => handleAddToCart(product)}
                      className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-opacity hover:opacity-90"
                    >
                      + Thêm giỏ
                    </button>
                    {product.isTryonEnabled ? (
                      <button
                        type="button"
                        onClick={() => handleOpenTryOn(product)}
                        className="rounded-full border border-[#8A672C]/50 bg-white px-3 py-2 text-[10.5px] font-medium text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                      >
                        ✦ Thử AI
                      </button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
