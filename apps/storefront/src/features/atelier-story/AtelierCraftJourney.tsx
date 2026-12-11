'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  type AtelierStep,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  type ActiveFlashSaleEventView,
  type ActiveFlashSaleItemView,
} from '@/lib/catalog-data';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
  type OpenTryOnOptions,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';

export interface AtelierCraftJourneyProps {
  steps?: AtelierStep[];
  products?: ProductSpuDto[];
  flashSales?: ActiveFlashSaleEventView[];
}

interface ShoppingGuarantee {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly icon: ReactNode;
}

const STANDARD_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;

const SHOPPING_GUARANTEES: readonly ShoppingGuarantee[] = [
  {
    id: 'ready-stock',
    title: 'Sẵn kho đủ size XS–XL',
    description:
      'Hàng tuyển chọn sẵn kho, cập nhật tồn kho thật theo từng kích cỡ.',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 5a2 2 0 1 0-2-2" />
        <path d="M12 5v2l8 5.2a1.5 1.5 0 0 1-.8 2.8H4.8a1.5 1.5 0 0 1-.8-2.8L12 7Z" />
        <path d="M6 15v4h12v-4" />
      </svg>
    ),
  },
  {
    id: 'private-tryon',
    title: 'Thử đồ AI riêng tư',
    description:
      'Ướm thử trên dáng thật, hệ thống tự động xóa ảnh bảo mật sau 15 phút.',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3l1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7L5.5 9.5l4.6-1.8L12 3z" />
        <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
      </svg>
    ),
  },
  {
    id: 'freeship-cod',
    title: 'Freeship từ 2.000.000₫ & COD',
    description:
      'Miễn phí giao hàng tiêu chuẩn toàn quốc, kiểm tra hàng trước khi thanh toán.',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 7h11v10H3z" />
        <path d="M14 10h4l3 3v4h-7v-7Z" />
        <circle cx="7.5" cy="17.5" r="2" />
        <circle cx="17.5" cy="17.5" r="2" />
      </svg>
    ),
  },
  {
    id: 'free-exchange',
    title: 'Đổi size miễn phí 14 ngày',
    description:
      'Hỗ trợ đổi kích cỡ và đổi trả nhanh tận nhà tại Hà Nội, TP.HCM và toàn quốc.',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 12a9 9 0 0 1 15.3-6.3L21 8" />
        <path d="M21 3v5h-5" />
        <path d="M21 12a9 9 0 0 1-15.3 6.3L3 16" />
        <path d="M3 21v-5h5" />
      </svg>
    ),
  },
];

interface CuratedDealCard {
  product: ProductSpuDto;
  flashSale: ActiveFlashSaleItemView | null;
  displayPriceVnd: number;
  originalPriceVnd: number | null;
  discountPct: number | null;
  inStockSizes: Set<string>;
}

function inferTryOnSlot(
  product: ProductSpuDto,
): 'upper' | 'lower' | 'onePiece' | 'outerwear' {
  if (product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
    return 'onePiece';
  }
  if (product.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
    return 'lower';
  }

  const text = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`.toLowerCase();
  if (
    text.includes('dam-') ||
    text.includes('đầm') ||
    text.includes('vay-lien') ||
    text.includes('ao-dai') ||
    text.includes('áo dài')
  ) {
    return 'onePiece';
  }
  if (
    text.includes('quan-') ||
    text.includes('quần') ||
    text.includes('chan-vay') ||
    text.includes('chân váy')
  ) {
    return 'lower';
  }
  if (
    text.includes('ao-khoac') ||
    text.includes('áo khoác') ||
    text.includes('blazer') ||
    text.includes('trench') ||
    text.includes('tweed') ||
    text.includes('cardigan')
  ) {
    return 'outerwear';
  }
  return 'upper';
}

function computeProductPricing(
  product: ProductSpuDto,
  flashSale: ActiveFlashSaleItemView | null,
): {
  displayPriceVnd: number;
  originalPriceVnd: number | null;
  discountPct: number | null;
} {
  let lowestBase = Number.POSITIVE_INFINITY;
  let lowestSale = Number.POSITIVE_INFINITY;

  for (const variant of product.variants ?? []) {
    for (const sku of variant.skus ?? []) {
      if (sku.basePriceVnd > 0) {
        lowestBase = Math.min(lowestBase, sku.basePriceVnd);
      }
      const effectiveSkuPrice =
        typeof sku.salePriceVnd === 'number' && sku.salePriceVnd > 0
          ? sku.salePriceVnd
          : sku.basePriceVnd;
      if (effectiveSkuPrice > 0) {
        lowestSale = Math.min(lowestSale, effectiveSkuPrice);
      }
    }
  }

  const fallbackPrice =
    Number.isFinite(lowestSale) && lowestSale > 0
      ? lowestSale
      : product.minPriceVnd;
  const fallbackBase =
    Number.isFinite(lowestBase) && lowestBase > 0
      ? lowestBase
      : product.minPriceVnd;

  if (flashSale && flashSale.flashPriceVnd > 0) {
    const orig =
      flashSale.originalPriceVnd &&
      flashSale.originalPriceVnd > flashSale.flashPriceVnd
        ? flashSale.originalPriceVnd
        : fallbackBase > flashSale.flashPriceVnd
          ? fallbackBase
          : null;
    const pct =
      orig && orig > flashSale.flashPriceVnd
        ? Math.round(((orig - flashSale.flashPriceVnd) / orig) * 100)
        : null;
    return {
      displayPriceVnd: flashSale.flashPriceVnd,
      originalPriceVnd: orig,
      discountPct: pct,
    };
  }

  const original = fallbackBase > fallbackPrice ? fallbackBase : null;
  const discountPct =
    original && original > fallbackPrice
      ? Math.round(((original - fallbackPrice) / original) * 100)
      : null;

  return {
    displayPriceVnd: fallbackPrice,
    originalPriceVnd: original,
    discountPct,
  };
}

export function AtelierCraftJourney({
  products,
  flashSales = [],
}: AtelierCraftJourneyProps) {
  const [brokenImages, setBrokenImages] = useState<Set<string>>(
    () => new Set(),
  );

  const activeFlashEvent = useMemo(() => {
    const nowMs = Date.now();
    return (
      flashSales.find((ev) => {
        const endMs = Date.parse(ev.endsAt);
        return Number.isFinite(endMs) && endMs > nowMs;
      }) ?? null
    );
  }, [flashSales]);

  const curatedCards = useMemo<CuratedDealCard[]>(() => {
    const sourceProducts = products ?? [];
    if (sourceProducts.length === 0) return [];
    const lookup = buildFlashSaleLookup(flashSales);

    const enriched: CuratedDealCard[] = sourceProducts.map((product) => {
      const flashSale = findFlashSaleForProduct(product, lookup);
      const { displayPriceVnd, originalPriceVnd, discountPct } =
        computeProductPricing(product, flashSale);

      const inStockSizes = new Set<string>();
      for (const variant of product.variants ?? []) {
        for (const sku of variant.skus ?? []) {
          if (sku.inStock) {
            inStockSizes.add(sku.sizeCode.toUpperCase());
          }
        }
      }

      return {
        product,
        flashSale,
        displayPriceVnd,
        originalPriceVnd,
        discountPct,
        inStockSizes,
      };
    });

    // Prioritize active Flash Sale items first, then discounted items, then in-stock best-sellers
    const sorted = [...enriched].sort((a, b) => {
      const aFlash = a.flashSale ? 1 : 0;
      const bFlash = b.flashSale ? 1 : 0;
      if (bFlash !== aFlash) return bFlash - aFlash;

      const aDisc = a.discountPct ?? 0;
      const bDisc = b.discountPct ?? 0;
      if (bDisc !== aDisc) return bDisc - aDisc;

      const aStock = a.inStockSizes.size > 0 ? 1 : 0;
      const bStock = b.inStockSizes.size > 0 ? 1 : 0;
      if (bStock !== aStock) return bStock - aStock;

      return 0;
    });

    // Keep balanced 4-column desktop rows (8 cards when catalog >= 8, otherwise 4)
    const targetCount = sorted.length >= 8 ? 8 : Math.min(4, sorted.length);
    return sorted.slice(0, targetCount);
  }, [products, flashSales]);

  const handleTryOn = useCallback((product: ProductSpuDto) => {
    const firstVariant = product.variants[0];
    const firstSku =
      firstVariant?.skus.find((s) => s.inStock) ?? firstVariant?.skus[0];
    const { lookbookUrl, flatUrl } = getPrimaryVariantImage(product, 0);

    const garmentRef: TryOnGarmentRef = {
      productId: product.id,
      ...(firstVariant?.id ? { variantId: firstVariant.id } : {}),
      ...(firstSku?.id ? { skuId: firstSku.id } : {}),
      slug: product.slug,
      productName: product.name,
      imageUrl: flatUrl || lookbookUrl,
    };

    const slot = inferTryOnSlot(product);
    const opts: OpenTryOnOptions = {
      mode: TryOnMode.SINGLE,
      ...(slot === 'onePiece'
        ? { onePiece: garmentRef }
        : slot === 'lower'
          ? { lower: garmentRef }
          : slot === 'outerwear'
            ? { outerwear: garmentRef }
            : { upper: garmentRef }),
    };

    openVirtualTryOnModal(opts);
  }, []);

  return (
    <section
      className="atelier"
      id="atelier"
      data-nav-theme="dark"
      data-testid="home-deals-bestsellers-section"
      aria-labelledby="home-deals-bestsellers-heading"
    >
      <div className="relative z-10 mx-auto max-w-7xl">
        {/* Header & Flash Sale Strip */}
        <div className="flex flex-col gap-6 border-b border-[#EBCF8F]/20 pb-8 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <p className="eyebrow text-[#EBCF8F]">
              Ưu đãi &amp; Bán chạy · Sẵn kho giao nhanh
            </p>
            <h2
              id="home-deals-bestsellers-heading"
              className="h2 mt-2 text-[#FBF7EF]"
            >
              Ưu Đãi Nổi Bật &amp;
              <br />
              <em className="text-[#EBCF8F]">Thiết Kế Bán Chạy</em>
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-3.5">
            {activeFlashEvent ? (
              <FlashSaleCountdown
                endsAt={activeFlashEvent.endsAt}
                label={activeFlashEvent.title || 'Flash Sale'}
                variant="hero"
              />
            ) : (
              <div
                data-testid="optionb-ready-stock-banner"
                className="inline-flex items-center gap-2.5 rounded-2xl border border-[#EBCF8F]/30 bg-[#241A15]/90 px-4 py-3 text-xs tracking-[0.04em] text-[#FBF7EF]/90"
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full bg-[#EBCF8F]"
                  aria-hidden="true"
                />
                <span>
                  Sẵn kho XS–XL · Giao hỏa tốc 2H · Miễn phí đổi size 14 ngày
                </span>
              </div>
            )}

            <Link
              href="/khuyen-mai"
              data-testid="optionb-view-all-promos"
              className="inline-flex items-center gap-2 rounded-full border border-[#EBCF8F]/60 bg-[#EBCF8F] px-5 py-3 text-[11px] font-medium uppercase tracking-[0.18em] text-[#1C1410] transition-all duration-200 hover:-translate-y-0.5 hover:bg-[#FBF7EF]"
            >
              <span>Xem tất cả ưu đãi</span>
              <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>

        {/* Curated 4–8 Product Cards Grid (only render when live products exist) */}
        {curatedCards.length > 0 ? (
        <div
          data-testid="optionb-deals-grid"
          className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4"
        >
          {curatedCards.map((card, index) => {
            const {
              product,
              flashSale,
              displayPriceVnd,
              originalPriceVnd,
              discountPct,
              inStockSizes,
            } = card;
            const { lookbookUrl } = getPrimaryVariantImage(product, 0);
            const hasBrokenImg = brokenImages.has(product.id);
            const hasQuota =
              Boolean(flashSale) &&
              typeof flashSale?.flashQuota === 'number' &&
              flashSale.flashQuota > 0;
            const quotaSoldPct =
              hasQuota && flashSale
                ? Math.min(
                    100,
                    Math.round((flashSale.soldQty / flashSale.flashQuota) * 100),
                  )
                : 0;

            return (
              <article
                key={product.id}
                data-testid="optionb-product-card"
                className="group flex flex-col rounded-3xl border border-[#EBCF8F]/20 bg-[#241A15]/90 p-3 transition-all duration-300 hover:border-[#EBCF8F]/55 hover:bg-[#2A1E17] hover:shadow-[0_22px_54px_-26px_rgba(0,0,0,0.75)]"
              >
                {/* Portrait 3:4 Media Frame */}
                <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#1C1410]">
                  <Link
                    href={`/san-pham/${encodeURIComponent(product.slug)}`}
                    data-cursor="view"
                    data-cursor-label="XEM"
                    className="block h-full w-full"
                  >
                    {!hasBrokenImg && lookbookUrl ? (
                      <img
                        src={lookbookUrl}
                        alt={product.name}
                        width={600}
                        height={800}
                        loading="lazy"
                        decoding="async"
                        onError={() =>
                          setBrokenImages((prev) =>
                            new Set(prev).add(product.id),
                          )
                        }
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.04]"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#2A1E17] to-[#1C1410] px-4 text-center">
                        <span className="font-editorial text-4xl font-light italic text-[#EBCF8F]">
                          TryVibe
                        </span>
                        <span className="mt-1 text-[10px] uppercase tracking-[0.22em] text-[#FBF7EF]/60">
                          Ready-to-Wear
                        </span>
                      </div>
                    )}
                  </Link>

                  {/* Top-Left Deal / Bestseller Pill */}
                  <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 flex flex-wrap items-center gap-1.5">
                    {flashSale ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/60 bg-[#8B2E2E] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FBF7EF] shadow-sm">
                        <span>FLASH SALE</span>
                        {discountPct && discountPct > 0
                          ? ` -${discountPct}%`
                          : ''}
                      </span>
                    ) : discountPct && discountPct > 0 ? (
                      <span className="inline-flex items-center rounded-full border border-[#EBCF8F]/55 bg-[#1C1410]/90 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#EBCF8F] backdrop-blur-sm">
                        -{discountPct}%
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/85 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F] backdrop-blur-sm">
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-[#EBCF8F]"
                          aria-hidden="true"
                        />
                        {index < 4 ? 'BÁN CHẠY' : 'SẴN KHO'}
                      </span>
                    )}
                  </div>

                  {/* Top-Right Color Variant Swatches */}
                  {product.variants.length > 0 ? (
                    <div
                      className="pointer-events-none absolute top-2.5 right-2.5 z-10 flex items-center gap-1 rounded-full border border-[#EBCF8F]/25 bg-[#1C1410]/75 px-2 py-1 backdrop-blur-sm"
                      aria-hidden="true"
                    >
                      {product.variants.slice(0, 3).map((v) => (
                        <span
                          key={v.id}
                          className="h-2.5 w-2.5 rounded-full border border-[#FBF7EF]/45"
                          style={{ backgroundColor: v.colorHex || '#EBD9B4' }}
                        />
                      ))}
                    </div>
                  ) : null}

                  {/* Bottom Flash Quota Progress (if active) */}
                  {hasQuota && flashSale ? (
                    <div className="pointer-events-none absolute right-2.5 bottom-2.5 left-2.5 z-10 rounded-xl border border-[#EBCF8F]/30 bg-[#1C1410]/88 px-2.5 py-1.5 backdrop-blur-sm">
                      <div className="flex items-center justify-between text-[10px] text-[#FBF7EF]/85">
                        <span>
                          Đã bán {flashSale.soldQty}/{flashSale.flashQuota} suất
                        </span>
                        <span className="font-mono text-[#EBCF8F]">
                          {quotaSoldPct}%
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[#FBF7EF]/15">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-[#B08A4A] to-[#EBCF8F]"
                          style={{
                            width: `${Math.max(quotaSoldPct, flashSale.soldQty > 0 ? 10 : 4)}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* Card Copy & Actions */}
                <div className="mt-3.5 flex flex-1 flex-col justify-between px-1">
                  <div>
                    <p className="truncate text-[10px] uppercase tracking-[0.2em] text-[#EBCF8F]/75">
                      {product.categoryName || 'TryVibe Store'}
                    </p>
                    <Link
                      href={`/san-pham/${encodeURIComponent(product.slug)}`}
                      className="font-editorial mt-1 line-clamp-2 block text-xl leading-snug text-[#FBF7EF] transition-colors hover:text-[#EBCF8F]"
                    >
                      {product.name}
                    </Link>

                    {/* Price Row */}
                    <div className="mt-2 flex flex-wrap items-baseline gap-2">
                      <span className="font-editorial text-2xl font-medium text-[#EBCF8F]">
                        {FORMAT_VND(displayPriceVnd)}
                      </span>
                      {originalPriceVnd && originalPriceVnd > displayPriceVnd ? (
                        <span className="text-xs text-[#FBF7EF]/45 line-through">
                          {FORMAT_VND(originalPriceVnd)}
                        </span>
                      ) : null}
                    </div>

                    {/* Available Size Dots (XS–XL) */}
                    <div
                      className="mt-2.5 flex flex-wrap items-center gap-1"
                      aria-label="Kích cỡ sẵn kho"
                    >
                      {STANDARD_SIZES.map((sz) => {
                        const available = inStockSizes.has(sz);
                        return (
                          <span
                            key={`${product.id}-${sz}`}
                            className={`inline-flex h-5 min-w-[26px] items-center justify-center rounded-md border px-1 font-mono text-[10px] ${
                              available
                                ? 'border-[#EBCF8F]/35 bg-[#1C1410]/85 text-[#FBF7EF]/90'
                                : 'border-[#FBF7EF]/10 bg-transparent text-[#FBF7EF]/28 line-through'
                            }`}
                          >
                            {sz}
                          </span>
                        );
                      })}
                    </div>
                  </div>

                  {/* Quick Add + Virtual Try-On Buttons */}
                  <div className="mt-4 flex items-center gap-2 border-t border-[#EBCF8F]/15 pt-3">
                    <button
                      type="button"
                      data-testid="optionb-add-cart-btn"
                      onClick={() => openQuickBagDrawer(product)}
                      className="flex-1 cursor-pointer rounded-full bg-[#EBCF8F] px-3 py-2 text-[11px] font-semibold tracking-[0.06em] text-[#1C1410] transition-colors hover:bg-[#FBF7EF]"
                    >
                      + Thêm giỏ
                    </button>

                    <button
                      type="button"
                      data-testid="optionb-tryon-btn"
                      onClick={() => handleTryOn(product)}
                      className="cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-transparent px-3 py-2 text-[11px] font-medium tracking-[0.05em] text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F]/15"
                    >
                      ✦ Thử đồ AI
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
        ) : null}

        {/* 4 Shopping Guarantees Strip */}
        <div
          data-testid="optionb-guarantees-strip"
          className="mt-12 grid gap-4 border-t border-[#EBCF8F]/20 pt-10 sm:grid-cols-2 lg:grid-cols-4"
        >
          {SHOPPING_GUARANTEES.map((item) => (
            <div
              key={item.id}
              data-testid={`guarantee-card-${item.id}`}
              className="flex items-start gap-3.5 rounded-2xl border border-[#EBCF8F]/20 bg-[#241A15]/75 p-5 transition-colors hover:border-[#EBCF8F]/45"
            >
              <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#EBCF8F]/40 bg-[#1C1410] text-[#EBCF8F]">
                {item.icon}
              </span>
              <div className="min-w-0">
                <h3 className="font-editorial text-lg font-medium leading-snug text-[#FBF7EF]">
                  {item.title}
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-[#FBF7EF]/70">
                  {item.description}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
