'use client';

import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  resolveYaMeTryOnCategory,
  type HomeStageResponse,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { SafeAtelierImage } from '@/components/SafeAtelierImage';
import { DualZoneSlidingShowcase } from '@/features/home/DualZoneSlidingShowcase';
import { usePagination } from '@/hooks/usePagination';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  isObsoleteDemoAssetUrl,
  matchesYaMePriceBucket,
  resolveYaMeCampaignBannerUrl,
  type ActiveFlashSaleEventView,
  type StorefrontCampaignView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';

export const CAMPAIGN_TYPE_LABELS_VI: Record<string, string> = {
  SEASONAL_DROP: 'Mở Bán Mới -20%',
  FLASH_SALE: 'Flash Sale Giới Hạn',
  CLEARANCE: 'Outlet -30%..-63%',
  KOL_COLLAB: 'Thiết Kế Hợp Tác',
  VIP_PRIVATE: 'Đặc Quyền VIP 5–15%',
};

type DealModeTab = 'all' | 'launch20' | 'flash' | 'outlet' | 'combo';

const DEAL_TABS: ReadonlyArray<{ id: DealModeTab; label: string }> = [
  { id: 'all', label: 'Tất cả Deal' },
  { id: 'launch20', label: 'Mới Mở Bán -20%' },
  { id: 'flash', label: 'Flash Sale' },
  { id: 'outlet', label: 'Outlet -30%..-63%' },
  { id: 'combo', label: 'Combo 3/5' },
];

const PROMO_SHOWCASE_CARDS: ReadonlyArray<{
  readonly tab: DealModeTab;
  readonly tag: string;
  readonly title: string;
  readonly subtitle: string;
  readonly imageUrl: string;
}> = [
  {
    tab: 'launch20',
    tag: '7 NGÀY ĐẦU RA MẮT',
    title: 'Mới Mở Bán Giảm -20%',
    subtitle: 'Áo thun, sơ mi, quần & phụ kiện mới lên kệ · Giá neo ...7.000₫',
    imageUrl: '/campaigns/promo-mo-ban-20.webp',
  },
  {
    tab: 'flash',
    tag: 'ĐẾM NGƯỢC KHUNG GIỜ',
    title: 'Flash Sale Giới Hạn Suất',
    subtitle: 'Săn giá sốc theo khung giờ · Freeship 100% toàn quốc từ 50K',
    imageUrl: '/campaigns/promo-flash-sale.webp',
  },
  {
    tab: 'outlet',
    tag: 'XẢ KHO CUỐI MÙA',
    title: 'Outlet Sale -30% .. -63%',
    subtitle: 'Đổi size trong 14 ngày trên cùng mã/màu · Bảo hành 365 ngày',
    imageUrl: '/campaigns/promo-outlet-sale.webp',
  },
];

const PRICE_BUCKET_PILLS = [
  { id: '', label: 'Tất cả mức giá' },
  { id: 'lt50k', label: '< 50.000₫' },
  { id: '50k-100k', label: '50–100K' },
  { id: '100k-200k', label: '100–200K' },
  { id: '200k-400k', label: '200–400K' },
] as const;

export function triggerSingleProductTryOn(
  product: ProductSpuDto,
  variantIndex = 0,
): void {
  const probe = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`;
  const cat =
    product.tryonGarmentCategory === TryOnGarmentCategory.NONE
      ? TryOnGarmentCategory.NONE
      : resolveYaMeTryOnCategory(probe);
  if (cat === TryOnGarmentCategory.NONE) return;

  const chosenVar = product.variants[variantIndex] ?? product.variants[0];
  const firstSku = chosenVar?.skus.find((s) => s.inStock) ?? chosenVar?.skus[0];
  const ref = {
    productId: product.id,
    variantId: chosenVar?.id,
    skuId: firstSku?.id,
    slug: product.slug,
    productName: product.name,
    garmentCategory: cat,
  };
  if (cat === TryOnGarmentCategory.OVERALL) {
    openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: ref });
  } else if (cat === TryOnGarmentCategory.LOWER) {
    openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: ref });
  } else {
    openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: ref });
  }
}

function getProductDiscountPct(
  product: ProductSpuDto,
  flashPriceVnd?: number,
): number {
  const firstSku = product.variants[0]?.skus[0];
  const base =
    (product as ProductSpuDto & { msrpPriceVnd?: number }).msrpPriceVnd ??
    firstSku?.basePriceVnd ??
    product.minPriceVnd;
  const active = flashPriceVnd ?? firstSku?.salePriceVnd ?? product.minPriceVnd;
  return base > active && base > 0
    ? Math.round(((base - active) / base) * 100)
    : 0;
}

function isComboPackProduct(product: ProductSpuDto): boolean {
  const packQty = (product as ProductSpuDto & { packQty?: number }).packQty;
  if (typeof packQty === 'number' && packQty >= 3) return true;
  return /\b(combo[-_\s]?[35]|boxer|tat|vớ)\b/i.test(
    `${product.slug} ${product.name}`,
  );
}

export interface YaMePromotionsClientProps {
  initialHomeStage?: HomeStageResponse | null;
  campaigns: StorefrontCampaignView[];
  flashSales: ActiveFlashSaleEventView[];
  featuredProducts: ProductSpuDto[];
}

interface FlashSaleEventBlockProps {
  event: ActiveFlashSaleEventView;
  productById: Map<string, ProductSpuDto>;
  productBySlug: Map<string, ProductSpuDto>;
  productBySkuId: Map<string, ProductSpuDto>;
}

function FlashSaleEventBlock({
  event,
  productById,
  productBySlug,
  productBySkuId,
}: FlashSaleEventBlockProps) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  const itemsPagination = usePagination(event.items, {
    initialPageSize: 12,
    resetDeps: [event.id],
  });

  return (
    <div
      ref={blockRef}
      className="scroll-mt-24 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#EEEEEE] pb-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#E60000]">
            Flash Sale · Suất giới hạn
          </p>
          <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[26px] leading-tight font-normal text-[#000000] sm:text-[32px]">
            {event.title}
          </h2>
        </div>
        <FlashSaleCountdown endsAt={event.endsAt} label="Flash Sale" variant="hero" />
      </div>

      {event.items.length > 0 ? (
        <>
          <div className="mt-6 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
            {itemsPagination.pageItems.map((item, idx) => {
              const matchedProduct =
                (item.productId ? productById.get(item.productId) : undefined) ??
                (item.productSlug ? productBySlug.get(item.productSlug) : undefined) ??
                (item.skuId ? productBySkuId.get(item.skuId) : undefined) ??
                null;
              const soldOut = item.flashQuota > 0 && item.soldQty >= item.flashQuota;

              if (matchedProduct) {
                return (
                  <RetailProductCard
                    key={`${event.id}-${item.skuId || idx}`}
                    product={matchedProduct}
                    flashItem={item}
                    showFlashCountdown
                    inStockOverride={!soldOut}
                    outOfStockBadgeText="Hết suất"
                    onQuickAdd={(p) => openQuickBagDrawer(p)}
                    onQuickTryOn={(p, vIdx) => triggerSingleProductTryOn(p, vIdx)}
                    quickAddDisabled={soldOut}
                    quickAddLabel={soldOut ? 'Hết suất' : '+ Thêm giỏ'}
                  />
                );
              }

              const displayName =
                item.productName ||
                `Thiết kế Flash Sale #${itemsPagination.startItem + idx}`;
              const targetSlug = item.productSlug;
              const originalPrice = item.originalPriceVnd;

              const normalizedItemImg = normalizeMediaUrl(item.imageUrl);
              const resolvedFlashImg =
                normalizedItemImg && !isObsoleteDemoAssetUrl(normalizedItemImg)
                  ? normalizedItemImg
                  : targetSlug
                    ? `/products/${targetSlug}-1.webp`
                    : '/campaigns/promo-flash-sale.webp';

              return (
                <article
                  key={`${event.id}-${item.skuId || idx}`}
                  className="group flex flex-col rounded-none border-0 bg-transparent"
                >
                  <div className="relative aspect-[3/4] overflow-hidden rounded-none bg-[#F5F5F5]">
                    {targetSlug ? (
                      <Link
                        href={`/san-pham/${encodeURIComponent(targetSlug)}`}
                        className="block h-full w-full"
                      >
                        <img
                          src={resolvedFlashImg}
                          alt={displayName}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                        />
                      </Link>
                    ) : (
                      <img
                        src={resolvedFlashImg}
                        alt={displayName}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    )}
                    <span className="absolute top-2 left-2 rounded-none bg-[#000000] px-2 py-1 text-[10px] font-medium uppercase text-[#FFFFFF]">
                      FLASH SALE
                    </span>
                  </div>

                  <div className="flex flex-1 flex-col pt-3">
                    <FlashSaleCountdown
                      endsAt={item.endsAt}
                      flashQuota={item.flashQuota}
                      soldQty={item.soldQty}
                      flashPriceVnd={item.flashPriceVnd}
                      originalPriceVnd={originalPrice}
                      variant="compact"
                    />
                    {targetSlug ? (
                      <Link
                        href={`/san-pham/${encodeURIComponent(targetSlug)}`}
                        title={displayName}
                        className="mt-2 line-clamp-2 block text-[13px] leading-[1.4] text-[#202020] hover:underline"
                      >
                        {displayName}
                      </Link>
                    ) : (
                      <h3
                        title={displayName}
                        className="mt-2 line-clamp-2 text-[13px] leading-[1.4] text-[#202020]"
                      >
                        {displayName}
                      </h3>
                    )}
                    <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap tabular-nums">
                      {originalPrice && originalPrice > item.flashPriceVnd ? (
                        <span className="text-[12px] text-[#888888] line-through">
                          {FORMAT_VND(originalPrice)}
                        </span>
                      ) : null}
                      <span className="text-[14px] font-semibold text-[#C81E1E]">
                        {FORMAT_VND(item.flashPriceVnd)}
                      </span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          <PaginationBar
            page={itemsPagination.page}
            totalPages={itemsPagination.totalPages}
            totalItems={itemsPagination.totalItems}
            pageSize={itemsPagination.pageSize}
            pageSizeOptions={[12, 24, 48]}
            itemLabel="suất Flash Sale"
            scrollTargetRef={blockRef}
            ariaLabel={`Phân trang ${event.title}`}
            onPageChange={itemsPagination.setPage}
            onPageSizeChange={itemsPagination.setPageSize}
          />
        </>
      ) : (
        <p className="mt-4 text-[13px] text-[#666666]">
          Các thiết kế ưu đãi trong khung giờ này đang được cập nhật.
        </p>
      )}
    </div>
  );
}

export function YaMePromotionsClient({
  initialHomeStage = null,
  campaigns,
  flashSales,
  featuredProducts,
}: YaMePromotionsClientProps) {
  const campaignsSectionRef = useRef<HTMLElement | null>(null);
  const featuredSectionRef = useRef<HTMLElement | null>(null);

  const [dealTab, setDealTab] = useState<DealModeTab>('all');
  const [priceBucket, setPriceBucket] = useState<string>('');

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );

  const filteredDealProducts = useMemo(() => {
    return featuredProducts.filter((p) => {
      const flash = findFlashSaleForProduct(p, flashLookup);
      const effectivePrice = flash?.flashPriceVnd ?? p.minPriceVnd;
      if (priceBucket && !matchesYaMePriceBucket(effectivePrice, priceBucket)) {
        return false;
      }
      if (dealTab === 'all') return true;
      const pct = getProductDiscountPct(p, flash?.flashPriceVnd);
      if (dealTab === 'flash') return Boolean(flash || p.flashSale);
      if (dealTab === 'outlet') return pct >= 30;
      if (dealTab === 'combo') return isComboPackProduct(p);
      return (
        Boolean((p as { isNewLaunchTrial?: boolean }).isNewLaunchTrial) ||
        (pct >= 15 && pct < 30)
      );
    });
  }, [dealTab, featuredProducts, flashLookup, priceBucket]);

  const campaignsPagination = usePagination(campaigns, { initialPageSize: 12 });
  const featuredPagination = usePagination(filteredDealProducts, {
    initialPageSize: 12,
    resetDeps: [dealTab, priceBucket],
  });

  const { productById, productBySlug, productBySkuId } = useMemo(() => {
    const byId = new Map<string, ProductSpuDto>();
    const bySlug = new Map<string, ProductSpuDto>();
    const bySku = new Map<string, ProductSpuDto>();
    for (const p of featuredProducts) {
      byId.set(p.id, p);
      bySlug.set(p.slug, p);
      for (const v of p.variants ?? []) {
        for (const s of v.skus ?? []) bySku.set(s.id, p);
      }
    }
    return { productById: byId, productBySlug: bySlug, productBySkuId: bySku };
  }, [featuredProducts]);

  return (
    <div className="min-h-[65vh] bg-[#FCFCFC] text-[#202020]">
      <DualZoneSlidingShowcase
        initialStage={initialHomeStage}
        campaigns={campaigns}
        flashSales={flashSales}
        products={featuredProducts}
        surface="promotions"
      />

      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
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
          <span className="text-[#121212]">Khuyến mãi · Mở Bán -20% &amp; Outlet</span>
        </nav>

        <header className="mt-2 border-b border-[#EEEEEE] pb-7">
          <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
            <div className="max-w-2xl">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#E60000]">
                MỞ BÁN MỚI -20% · FLASH SALE · OUTLET -30%..-63% · FREESHIP TỪ 50.000Đ
              </p>
              <h1 className="mt-2 font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-tight font-normal text-[#000000] sm:text-[42px]">
                Trung Tâm Ưu Đãi &amp; Săn Giá Tốt Đồ Nam
              </h1>
              <p className="mt-2.5 text-[14px] leading-relaxed text-[#666666]">
                Giá gốc minh bạch ...7.000₫, giảm ngay -20% trong 7 ngày đầu mở bán,
                xả kho Outlet cuối mùa tới -63% và Combo 3/5 tiết kiệm. Lưu ý: hàng giảm
                sâu từ 20% không cộng dồn thêm chiết khấu VIP 5–15% và áp dụng đổi size trên
                cùng mã/màu trong 14 ngày.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href="/vip"
                className="inline-flex h-[44px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Mở Ví Ưu Đãi VIP
              </Link>
              <Link
                href="/bo-suu-tap"
                className="inline-flex h-[44px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-6 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Tất cả Đồ Nam
              </Link>
            </div>
          </div>
        </header>

        {/* 3-Card Real Campaign Visual Banner Strip */}
        <section
          aria-label="Ba chương trình ưu đãi chủ lực"
          className="mt-7 grid grid-cols-1 gap-4 md:grid-cols-3"
        >
          {PROMO_SHOWCASE_CARDS.map((card) => {
            const active = dealTab === card.tab;
            return (
              <button
                key={card.tab}
                type="button"
                onClick={() => setDealTab(card.tab)}
                className={`group relative block aspect-[16/10] w-full cursor-pointer overflow-hidden rounded-none border text-left transition-colors ${
                  active ? 'border-[#000000]' : 'border-[#E5E5E5] hover:border-[#000000]'
                }`}
              >
                <SafeAtelierImage
                  src={card.imageUrl}
                  alt={card.title}
                  loading="eager"
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/25 to-transparent" />
                <div className="absolute inset-x-0 bottom-0 p-4 text-[#FFFFFF]">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FBB118]">
                    {card.tag}
                  </p>
                  <p className="mt-0.5 text-[16px] font-semibold">{card.title}</p>
                  <p className="mt-0.5 line-clamp-1 text-[11.5px] text-white/85">
                    {card.subtitle}
                  </p>
                </div>
              </button>
            );
          })}
        </section>

        {/* Live Flash Sale Events */}
        {(dealTab === 'all' || dealTab === 'flash') && flashSales.length > 0 ? (
          <section
            data-testid="live-flash-sale-showcase"
            className="mt-8 space-y-6"
          >
            {flashSales.map((event) => (
              <FlashSaleEventBlock
                key={event.id}
                event={event}
                productById={productById}
                productBySlug={productBySlug}
                productBySkuId={productBySkuId}
              />
            ))}
          </section>
        ) : null}

        {/* Deal Mode Tabs + 1-Click YaMe Price-Bucket Filter Bar */}
        <section
          ref={featuredSectionRef}
          data-testid="yame-promotions-deal-hub"
          className="mt-10 scroll-mt-24"
        >
          <div className="flex flex-col gap-4 border-b border-[#EEEEEE] pb-5">
            <div
              role="tablist"
              aria-label="Chế độ ưu đãi đồ nam"
              className="flex flex-wrap items-center gap-2"
            >
              {DEAL_TABS.map((tab) => {
                const active = dealTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setDealTab(tab.id)}
                    className={`h-[38px] cursor-pointer rounded-none px-4 text-[12px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap transition-colors ${
                      active
                        ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div
              data-testid="yame-price-bucket-pills"
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-medium uppercase tracking-[0.06em] text-[#666666]">
                  Mức giá:
                </span>
                {PRICE_BUCKET_PILLS.map((pill) => {
                  const selected = priceBucket === pill.id;
                  return (
                    <button
                      key={pill.id || 'all'}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        setPriceBucket((prev) =>
                          prev === pill.id ? '' : pill.id,
                        )
                      }
                      className={`h-[32px] cursor-pointer rounded-none border px-3 text-[12px] font-medium whitespace-nowrap tabular-nums transition-colors ${
                        selected
                          ? 'border-[#E60000] bg-[#E60000] text-[#FFFFFF]'
                          : 'border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                      }`}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>

              <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
                {filteredDealProducts.length.toLocaleString('vi-VN')} sản phẩm
              </span>
            </div>
          </div>

          {filteredDealProducts.length > 0 ? (
            <>
              <div className="mt-7 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3">
                {featuredPagination.pageItems.map((product) => {
                  const flashItem = findFlashSaleForProduct(product, flashLookup);
                  const badge =
                    dealTab === 'launch20'
                      ? 'MỚI -20%'
                      : isComboPackProduct(product)
                        ? 'COMBO'
                        : null;
                  return (
                    <RetailProductCard
                      key={product.id}
                      product={product}
                      badgeLabel={badge}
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
                page={featuredPagination.page}
                totalPages={featuredPagination.totalPages}
                totalItems={featuredPagination.totalItems}
                pageSize={featuredPagination.pageSize}
                pageSizeOptions={[12, 24, 48]}
                itemLabel="sản phẩm"
                scrollTargetRef={featuredSectionRef}
                alwaysShow
                ariaLabel="Phân trang thiết kế ưu đãi đồ nam"
                onPageChange={featuredPagination.setPage}
                onPageSizeChange={featuredPagination.setPageSize}
              />
            </>
          ) : (
            <div className="mt-7 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center">
              <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
                Chưa có sản phẩm khớp phân khúc ưu đãi này
              </p>
              <p className="mt-2 text-[13px] text-[#666666]">
                Thử chuyển sang tất cả mức giá hoặc xem trọn bộ sưu tập Nam đang giảm mặc định -5%.
              </p>
              <button
                type="button"
                onClick={() => {
                  setDealTab('all');
                  setPriceBucket('');
                }}
                className="mt-5 inline-flex h-[42px] cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Xem tất cả Deal đang mở
              </button>
            </div>
          )}
        </section>

        {/* Active Campaigns Grid */}
        <section
          ref={campaignsSectionRef}
          data-testid="active-campaigns-section"
          className="mt-12 scroll-mt-24"
        >
          <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#EEEEEE] pb-4">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                CHIẾN DỊCH ĐANG MỞ
              </p>
              <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] leading-tight font-normal text-[#000000] sm:text-[32px]">
                Bộ Sưu Tập &amp; Chương Trình Ưu Đãi Nam
              </h2>
            </div>
            <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
              {campaigns.length.toLocaleString('vi-VN')} chiến dịch
            </span>
          </div>

          {campaigns.length > 0 ? (
            <>
              <div className="mt-6 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
                {campaignsPagination.pageItems.map((camp) => {
                  const heroImg = resolveYaMeCampaignBannerUrl(camp);
                  const campaignKind =
                    camp.type || camp.campaignType || 'SEASONAL_DROP';
                  return (
                    <article
                      key={camp.id}
                      data-testid={`campaign-card-${camp.slug}`}
                      className="group flex flex-col rounded-none border border-[#E5E5E5] bg-[#FFFFFF] transition-colors hover:border-[#000000]"
                    >
                      <Link
                        href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                        className="relative aspect-[16/10] overflow-hidden rounded-none bg-[#F5F5F5]"
                      >
                        <img
                          src={heroImg}
                          alt={camp.name}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                        />
                        <span className="absolute top-2.5 left-2.5 rounded-none bg-[#000000] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.06em] text-[#FFFFFF]">
                          {CAMPAIGN_TYPE_LABELS_VI[campaignKind] ?? campaignKind}
                        </span>
                      </Link>

                      <div className="flex flex-1 flex-col justify-between p-5">
                        <div>
                          <Link
                            href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                            title={camp.name}
                            className="line-clamp-2 block text-[17px] font-medium text-[#000000] hover:underline"
                          >
                            {camp.name}
                          </Link>
                          {camp.subtitle || camp.description ? (
                            <p className="mt-1.5 line-clamp-2 text-[13px] leading-relaxed text-[#666666]">
                              {camp.subtitle || camp.description}
                            </p>
                          ) : null}

                          {camp.endsAt ? (
                            <div className="mt-3.5">
                              <FlashSaleCountdown
                                endsAt={camp.endsAt}
                                label="Kết thúc sau"
                                variant="compact"
                              />
                            </div>
                          ) : null}
                        </div>

                        <div className="mt-4 flex items-center justify-between border-t border-[#EEEEEE] pt-3.5">
                          <span className="text-[12px] text-[#666666] tabular-nums">
                            {camp.targetCategorySlugs &&
                            camp.targetCategorySlugs.length > 0
                              ? `${camp.targetCategorySlugs.length} nhóm hàng áp dụng`
                              : 'Áp dụng toàn cửa hàng'}
                          </span>
                          <Link
                            href={`/khuyen-mai/${encodeURIComponent(camp.slug)}`}
                            className="rounded-none bg-[#1C2024] px-3.5 py-2 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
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
                pageSizeOptions={[12, 24, 48]}
                itemLabel="chiến dịch"
                scrollTargetRef={campaignsSectionRef}
                ariaLabel="Phân trang chiến dịch ưu đãi"
                onPageChange={campaignsPagination.setPage}
                onPageSizeChange={campaignsPagination.setPageSize}
              />
            </>
          ) : (
            <div className="mt-6 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-8 text-center text-[13px] text-[#666666]">
              Các chiến dịch theo mùa sẽ tự động xuất hiện tại đây ngay khi lên lịch mở bán.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
