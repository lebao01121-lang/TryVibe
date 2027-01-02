'use client';

import Link from 'next/link';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  foldVietnamese,
  resolveYaMeTryOnCategory,
  type ProductSpuDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { usePagination } from '@/hooks/usePagination';
import {
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  productMatchesCategorySlug,
  type ActiveFlashSaleEventView,
} from '@/lib/catalog-data';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';

export interface HomeRetailShowcaseShelvesProps {
  products: ProductSpuDto[];
  flashSales?: ActiveFlashSaleEventView[];
  lookbookSplitSlot?: ReactNode;
}

type CategoryTabId =
  | 'all'
  | 'tops'
  | 'shirts_outer'
  | 'bottoms'
  | 'fragrance_acc';

const CATEGORY_TABS: readonly {
  readonly id: CategoryTabId;
  readonly label: string;
}[] = [
  { id: 'all', label: 'Tất cả Đồ Nam' },
  { id: 'tops', label: 'Áo Thun & Polo' },
  { id: 'shirts_outer', label: 'Sơ Mi & Áo Khoác' },
  { id: 'bottoms', label: 'Quần Jeans & Quần Dài' },
  { id: 'fragrance_acc', label: 'Nước Hoa EDP & Phụ Kiện Nam' },
];

const EDITORIAL_TAGS = [
  { label: 'Phom F1–F5', href: '/bo-suu-tap?fitCode=F3_REGULAR' },
  { label: 'Mở Bán -20%', href: '/khuyen-mai' },
  { label: 'Thẻ VIP 5–15%', href: '/vip' },
  { label: 'Phối Đồ 3D', href: '/phoi-do' },
] as const;

const SPLIT_TAB_FEATURES: Readonly<
  Record<CategoryTabId, { photoUrl: string; title: string; copy: string }>
> = {
  all: {
    photoUrl: '/campaigns/split-tops.webp',
    title: 'Áo Thun Coolmax & Polo Bông Ai Cập',
    copy: 'Mặt vải thoáng khí, bo cổ chống bai dão qua 50 lần giặt, hoàn thiện đủ 5 phom Nam F1–F5 kèm bảo hành đường may 365 ngày.',
  },
  tops: {
    photoUrl: '/campaigns/split-tops.webp',
    title: 'Áo Thun Coolmax, Polo & Henley Nam',
    copy: 'Sợi Cotton Compact & Coolmax làm mát nhanh, đủ phom F1 Athletic đến F5 Boxy/Baggy (S–XXL) và chiết khấu VIP 5%–15%.',
  },
  shirts_outer: {
    photoUrl: '/campaigns/split-shirts-outer.webp',
    title: 'Sơ Mi Oxford, Linen & Áo Khoác Trượt Nước',
    copy: 'Sơ mi dài tay The CEO đứng cổ, sơ mi cổ Cuban thoáng mát và áo khoác gió/bomber đa thời tiết bảo hành 365 ngày.',
  },
  bottoms: {
    photoUrl: '/campaigns/split-bottoms.webp',
    title: 'Quần Jeans Selvedge, Quần Tây & Cargo 29–36',
    copy: 'Đo chuẩn vòng lưng Nam giới Việt từ size 29 đến 36, khóa YKK bền bỉ, co giãn 4 chiều thoải mái cả ngày dài.',
  },
  fragrance_acc: {
    photoUrl: '/campaigns/split-fragrance-accessories.webp',
    title: 'Nước Hoa EDP, Giày Dép 39–45 & Phụ Kiện',
    copy: 'Nước hoa Nam EDP No.01–No.10 (8ml/50ml), giày Loafer/Sneaker & dép EVA, balo chống thấm, ví da RFID và Combo Boxer/Tất.',
  },
};

const COLLECTION_PAGE_SIZE_OPTIONS = [12, 24, 48] as const;

function matchesCategoryTab(product: ProductSpuDto, tabId: CategoryTabId): boolean {
  if (tabId === 'all') return true;
  if (tabId === 'fragrance_acc') {
    if (productMatchesCategorySlug(product, 'phu-kien')) return true;
  } else if (tabId === 'bottoms') {
    if (productMatchesCategorySlug(product, 'quan')) return true;
  } else if (tabId === 'shirts_outer') {
    if (
      productMatchesCategorySlug(product, 'ao-so-mi') ||
      productMatchesCategorySlug(product, 'ao-khoac')
    ) {
      return true;
    }
  } else if (productMatchesCategorySlug(product, 'ao-thun')) {
    return true;
  }
  const probe = foldVietnamese(
    `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`,
  );
  if (tabId === 'fragrance_acc') {
    return /\b(nuoc-hoa|nuoc hoa|edp|perfume|giay|dep|loafer|sneaker|balo|tui|vi-da|vi |that-lung|non|tat|vo|boxer|phu-kien|combo)\b/.test(
      probe,
    );
  }
  if (tabId === 'bottoms') {
    return /\b(quan|jeans|denim|kaki|chinos|trouser|jogger|cargo|short)\b/.test(probe) &&
      !/\b(boxer|lot)\b/.test(probe);
  }
  if (tabId === 'shirts_outer') {
    return /\b(so-mi|so mi|oxford|ao-khoac|khoac|blazer|bomber|hoodie|sweater|cardigan|jacket|trench)\b/.test(
      probe,
    );
  }
  return (
    /\b(ao-thun|ao thun|polo|henley|tank|ba-lo|det-kim|tee)\b/.test(probe) ||
    (/\bao\b/.test(probe) && !/\b(so-mi|khoac|blazer|bomber|hoodie)\b/.test(probe))
  );
}

function buildQuickTryOnOptions(
  product: ProductSpuDto,
  variantIndex: number,
): OpenTryOnOptions | null {
  const probe = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`;
  const cat =
    product.tryonGarmentCategory === TryOnGarmentCategory.NONE
      ? TryOnGarmentCategory.NONE
      : resolveYaMeTryOnCategory(probe);
  if (cat === TryOnGarmentCategory.NONE) return null;

  const variant = product.variants[variantIndex] ?? product.variants[0];
  const sku = variant?.skus.find((s) => s.inStock) ?? variant?.skus[0];
  const { lookbookUrl, flatUrl } = getPrimaryVariantImage(product, variantIndex);
  const garment = {
    productId: product.id,
    ...(variant?.id ? { variantId: variant.id } : {}),
    ...(sku?.id ? { skuId: sku.id } : {}),
    slug: product.slug,
    productName: product.name,
    imageUrl: flatUrl || lookbookUrl,
    garmentCategory: cat,
  };
  if (cat === TryOnGarmentCategory.OVERALL) return { mode: TryOnMode.SINGLE, onePiece: garment };
  if (cat === TryOnGarmentCategory.LOWER) return { mode: TryOnMode.SINGLE, lower: garment };
  if (/\b(ao-khoac|khoac|blazer|bomber|hoodie|trench|cardigan|jacket)\b/i.test(foldVietnamese(probe))) {
    return { mode: TryOnMode.SINGLE, outerwear: garment };
  }
  return { mode: TryOnMode.SINGLE, upper: garment };
}

export function HomeRetailShowcaseShelves({
  products,
  flashSales = [],
  lookbookSplitSlot = null,
}: HomeRetailShowcaseShelvesProps) {
  const showcaseRef = useRef<HTMLElement | null>(null);
  const [activeTab, setActiveTab] = useState<CategoryTabId>('all');

  const flashLookup = useMemo(() => buildFlashSaleLookup(flashSales), [flashSales]);
  const topNewDesigns = useMemo(() => products.slice(0, 8), [products]);

  const tabProducts = useMemo(
    () => products.filter((product) => matchesCategoryTab(product, activeTab)),
    [products, activeTab],
  );

  const fragranceAndAccessoryProducts = useMemo(
    () =>
      products
        .filter((product) => matchesCategoryTab(product, 'fragrance_acc'))
        .slice(0, 4),
    [products],
  );

  const collectionPagination = usePagination(tabProducts, {
    initialPageSize: 12,
    resetDeps: [activeTab],
  });

  const handleQuickAdd = useCallback(
    (product: ProductSpuDto) => openQuickBagDrawer(product),
    [],
  );
  const handleQuickTryOn = useCallback(
    (product: ProductSpuDto, variantIndex: number) => {
      const opts = buildQuickTryOnOptions(product, variantIndex);
      if (opts) openVirtualTryOnModal(opts);
    },
    [],
  );

  if (products.length === 0) {
    return lookbookSplitSlot ? <>{lookbookSplitSlot}</> : null;
  }

  const activeSplitFeature = SPLIT_TAB_FEATURES[activeTab];

  return (
    <div
      data-testid="yame-home-retail-shelves"
      data-nav-theme="light"
      className="bg-[#FCFCFC] text-[#202020]"
    >
      {/* Section 2: New Arrivals (THIẾT KẾ VỪA RA MẮT · MỞ BÁN -20%) */}
      <section aria-labelledby="home-new-arrivals-heading">
        <div className="mx-auto flex max-w-[1400px] flex-col justify-between gap-3 border-b border-[#EEEEEE] px-5 pt-14 pb-6 sm:flex-row sm:items-end">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#E60000]">
              TUẦN ĐẦU MỞ BÁN GIẢM NGAY -20% · GIÁ NEO ...7.000Đ
            </p>
            <h2
              id="home-new-arrivals-heading"
              className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-[1.15] font-normal text-[#000000] sm:text-[44px]"
            >
              {'THIẾT KẾ VỪA RA MẮT'.normalize('NFC')}
            </h2>
          </div>
          <div className="flex flex-wrap items-baseline gap-4 sm:justify-end">
            <span className="text-[15px] text-[#666666]">
              Phom chuẩn Nam F1–F5 · Freeship toàn quốc từ 50.000₫
            </span>
            <Link
              href="/bo-suu-tap?sort=newest"
              className="text-[13px] font-medium uppercase tracking-[0.06em] text-[#202020] underline underline-offset-4 whitespace-nowrap transition-colors hover:text-[#000000]"
            >
              XEM TẤT CẢ
            </Link>
          </div>
        </div>

        <div className="mx-auto max-w-[1400px] px-5 pt-7">
          <div className="grid grid-cols-2 gap-[15px] lg:grid-cols-4">
            {topNewDesigns.map((product) => (
              <RetailProductCard
                key={product.id}
                product={product}
                badgeLabel="MỚI"
                flashItem={findFlashSaleForProduct(product, flashLookup)}
                onQuickAdd={handleQuickAdd}
                onQuickTryOn={handleQuickTryOn}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Section 3: Editorial Lookbook Split */}
      {lookbookSplitSlot}

      {/* Section 3B: Dedicated NƯỚC HOA NAM EDP & PHỤ KIỆN NAM Split Highlight */}
      <section
        data-testid="yame-mens-fragrance-accessories-split"
        aria-labelledby="home-fragrance-acc-heading"
        className="mx-auto max-w-[1400px] px-5 pt-14"
      >
        <div className="grid grid-cols-1 gap-5 border border-[#EEEEEE] bg-[#FFFFFF] p-6 lg:grid-cols-12 lg:p-8">
          <div className="flex flex-col justify-between lg:col-span-5">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666666]">
                NƯỚC HOA EDP NO.01–NO.10 · GIÀY 39–45 · COMBO BOXER &amp; TẤT VỚ
              </p>
              <h2
                id="home-fragrance-acc-heading"
                className="mt-2 font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] leading-[1.18] font-normal text-[#000000] sm:text-[34px]"
              >
                {'NƯỚC HOA & PHỤ KIỆN NAM HOÀN THIỆN BỘ PHỐI'.normalize('NFC')}
              </h2>
              <p className="mt-3 text-[14px] leading-relaxed text-[#454A4C]">
                Từ Nước hoa Nam Eau De Parfum lưu hương 8–12 giờ (bản bỏ túi 8ml &amp; chai 50ml), Giày Loafer/Sneaker &amp; Dép đế trấu (size 39–45), Balo/Ví da chống quét RFID đến Combo 3 Boxer &amp; Combo 3/5 Tất vớ khử mùi giúp nâng giá trị giỏ hàng và mở khóa 100% Freeship ngay từ 50.000₫.
              </p>
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-2.5">
              <Link
                href="/bo-suu-tap?category=nuoc-hoa"
                className="inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-5 text-[12px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Nước Hoa EDP →
              </Link>
              <Link
                href="/bo-suu-tap?category=giay-dep"
                className="inline-flex h-[42px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[12px] font-medium uppercase tracking-[0.06em] text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Giày &amp; Dép 39–45
              </Link>
              <Link
                href="/bo-suu-tap?category=phu-kien"
                className="inline-flex h-[42px] items-center justify-center rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-4 text-[12px] font-medium uppercase tracking-[0.06em] text-[#202020] transition-colors hover:border-[#000000]"
              >
                Balo · Ví · Boxer · Tất
              </Link>
            </div>
          </div>

          <div className="lg:col-span-7">
            {fragranceAndAccessoryProducts.length > 0 ? (
              <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
                {fragranceAndAccessoryProducts.map((product) => (
                  <RetailProductCard
                    key={product.id}
                    product={product}
                    flashItem={findFlashSaleForProduct(product, flashLookup)}
                    onQuickAdd={handleQuickAdd}
                  />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {[
                  {
                    tag: '8ML · 50ML EDP',
                    title: 'Nước Hoa Nam No.01–No.10',
                    desc: 'Hương gỗ tuyết tùng, cam bergamot & hổ phách nam tính.',
                    href: '/bo-suu-tap?category=nuoc-hoa',
                  },
                  {
                    tag: 'SIZE 39–45 & 40-41..44-45',
                    title: 'Giày Loafer, Sneaker & Dép',
                    desc: 'Đế êm nhẹ, đo chiều dài bàn chân chuẩn xác từng mm.',
                    href: '/bo-suu-tap?category=giay-dep',
                  },
                  {
                    tag: 'COMBO 3 · COMBO 5',
                    title: 'Balo, Ví RFID, Boxer & Tất',
                    desc: 'Combo tiết kiệm AOV, mở khóa Freeship toàn quốc từ 50K.',
                    href: '/bo-suu-tap?category=phu-kien',
                  },
                ].map((card) => (
                  <Link
                    key={card.title}
                    href={card.href}
                    className="flex flex-col justify-between rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-5 transition-colors hover:border-[#000000]"
                  >
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-[#666666]">
                        {card.tag}
                      </p>
                      <h3 className="mt-2 text-[15px] font-semibold text-[#111111]">
                        {card.title}
                      </h3>
                      <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#666666]">
                        {card.desc}
                      </p>
                    </div>
                    <span className="mt-4 text-[12px] font-medium text-[#202020] underline underline-offset-4">
                      Khám phá ngay →
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Section 4: Asymmetric Category Split Showcase & Tabbed Men's Collection Grid with PaginationBar */}
      <section
        ref={showcaseRef}
        data-testid="yame-asymmetric-category-showcase"
        aria-labelledby="home-category-split-heading"
        className="mx-auto max-w-[1400px] px-5 pt-16 pb-4"
      >
        <div className="flex flex-col justify-between gap-3 border-b border-[#EEEEEE] pb-5 sm:flex-row sm:items-end">
          <h2
            id="home-category-split-heading"
            className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-[1.2] font-normal text-[#000000]"
          >
            {'TỦ ĐỒ NAM THIẾT YẾU THEO NHÓM HÀNG'.normalize('NFC')}
          </h2>
          <Link
            href="/bo-suu-tap"
            className="text-[13px] font-medium uppercase tracking-[0.06em] text-[#202020] underline underline-offset-4 whitespace-nowrap transition-colors hover:text-[#000000]"
          >
            XEM TẤT CẢ
          </Link>
        </div>

        <div
          role="tablist"
          aria-label="Lọc bộ sưu tập nam theo nhóm hàng"
          className="mt-6 flex flex-wrap items-center gap-2"
        >
          {CATEGORY_TABS.map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setActiveTab(tab.id)}
                className={`cursor-pointer rounded-none px-4 py-2 text-[12px] font-medium uppercase tracking-[0.06em] whitespace-nowrap transition-colors ${
                  isSelected
                    ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                    : 'border border-[#DDDDDD] bg-transparent text-[#202020] hover:border-[#000000]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="mt-8 flex flex-col gap-[30px] lg:flex-row lg:items-start">
          <aside
            aria-label="Điểm nhấn chất liệu và hệ phom F1–F5"
            className="w-full rounded-none border border-[#EEEEEE] bg-[#FFFFFF] lg:w-[26%] lg:shrink-0"
          >
            <div className="relative aspect-[3/4] w-full overflow-hidden rounded-none bg-[#F4F4F4]">
              <img
                src={activeSplitFeature.photoUrl}
                alt={activeSplitFeature.title}
                width={540}
                height={720}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover object-top"
              />
            </div>

            <div className="p-5">
              <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#666666]">
                Hệ phom Nam F1–F5 &amp; Hậu mãi
              </p>
              <h3 className="mt-1.5 font-[family-name:var(--yame-serif,Georgia,serif)] text-[22px] leading-[1.25] font-normal text-[#000000]">
                {activeSplitFeature.title}
              </h3>
              <p className="mt-2 text-[13px] leading-[1.6] text-[#454A4C]">
                {activeSplitFeature.copy}
              </p>

              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                {EDITORIAL_TAGS.map((tag) => (
                  <Link
                    key={tag.label}
                    href={tag.href}
                    className="rounded-none border border-[#DDDDDD] px-2.5 py-1 text-[11px] font-medium text-[#202020] whitespace-nowrap transition-colors hover:border-[#000000] hover:bg-[#000000] hover:text-[#FFFFFF]"
                  >
                    {tag.label}
                  </Link>
                ))}
              </div>
            </div>
          </aside>

          <div className="min-w-0 lg:flex-1">
            {collectionPagination.pageItems.length > 0 ? (
              <>
                <div className="grid grid-cols-2 gap-[15px] lg:grid-cols-4">
                  {collectionPagination.pageItems.map((product) => (
                    <RetailProductCard
                      key={product.id}
                      product={product}
                      flashItem={findFlashSaleForProduct(product, flashLookup)}
                      onQuickAdd={handleQuickAdd}
                      onQuickTryOn={handleQuickTryOn}
                    />
                  ))}
                </div>

                <PaginationBar
                  page={collectionPagination.page}
                  totalPages={collectionPagination.totalPages}
                  totalItems={collectionPagination.totalItems}
                  pageSize={collectionPagination.pageSize}
                  onPageChange={collectionPagination.setPage}
                  onPageSizeChange={collectionPagination.setPageSize}
                  pageSizeOptions={COLLECTION_PAGE_SIZE_OPTIONS}
                  itemLabel="sản phẩm"
                  scrollTargetRef={showcaseRef}
                  tone="light"
                  alwaysShow
                  ariaLabel="Phân trang tủ đồ nam thiết yếu theo nhóm hàng"
                  testId="home-collection-tabs-pagination"
                />
              </>
            ) : (
              <div className="rounded-none border border-[#EEEEEE] bg-[#FFFFFF] px-6 py-12 text-center">
                <p className="text-[14px] text-[#666666]">
                  Nhóm hàng này đang được bổ sung thêm thiết kế mới trên kệ trang chủ.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('all')}
                  className="mt-4 cursor-pointer rounded-none border border-[#1C2024] bg-[#1C2024] px-5 py-2.5 text-[12px] font-medium uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Xem tất cả thiết kế Nam
                </button>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
