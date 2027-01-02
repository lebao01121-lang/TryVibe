'use client';

import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import {
  OutfitSlot,
  TryOnGarmentCategory,
  TryOnMode,
  resolveYaMeTryOnCategory,
  type CartDto,
  type ProductSpuDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  refreshCartCount,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';
import { YAME_REAL_MENS_LOOKBOOK_PRESETS } from '@/features/outfit-studio/presets';

function TryOnStudioSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Đang khởi tạo Phòng Thử Đồ 3D"
      className="flex min-h-[calc(100svh-80px)] w-full flex-col overflow-hidden bg-[#FCFCFC] text-[#202020]"
    >
      <div className="flex h-16 shrink-0 items-center justify-between border-b border-[#EEEEEE] bg-[#FFFFFF] px-5">
        <div className="space-y-1">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
            PHÒNG THỬ ĐỒ 3D · VIRTUAL TRY-ON STUDIO
          </p>
          <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[22px] font-normal text-[#111111]">
            Ướm thử trực tiếp trên vóc dáng thật
          </p>
        </div>
        <div className="h-9 w-48 animate-pulse rounded-none border border-[#E5E5E3] bg-[#F4F4F4]" />
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 p-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(380px,0.9fr)]">
        <div className="flex flex-col items-center justify-center rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-8 text-center text-[#202020]">
          <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-none bg-[#1C2024] text-[14px] font-bold tracking-widest text-[#FFFFFF]">
            TV
          </div>
          <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[26px] font-normal text-[#111111]">
            Đang chuẩn bị Phòng Thử Đồ 3D...
          </p>
          <p className="mt-2 max-w-sm text-[13px] leading-relaxed text-[#666666]">
            Khởi tạo Gương Camera Thông Minh, ánh sáng Studio và bảo mật tự động xóa ảnh sau 15 phút.
          </p>
          <div className="mt-5 h-[3px] w-48 overflow-hidden rounded-none bg-[#E5E5E3]">
            <div className="h-full w-1/2 animate-pulse rounded-none bg-[#1C2024]" />
          </div>
        </div>

        <div className="flex flex-col gap-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
          <div className="h-10 w-full animate-pulse rounded-none bg-[#F4F4F4]" />
          <div className="grid flex-1 grid-cols-3 gap-2.5">
            {YAME_REAL_MENS_LOOKBOOK_PRESETS.slice(0, 3).map((preset) => (
              <div
                key={preset.code}
                className="aspect-[3/4] overflow-hidden rounded-none border border-[#EEEEEE] bg-[#F4F4F4]"
              >
                <img
                  src={preset.primaryGarmentUrl}
                  alt={preset.labelVi}
                  className="h-full w-full object-cover opacity-75"
                />
              </div>
            ))}
          </div>
          <div className="h-[47px] w-full animate-pulse rounded-none bg-[#1C2024]/20" />
        </div>
      </div>
    </div>
  );
}

const VirtualTryOnModal = dynamic(
  () =>
    import('@/features/virtual-tryon/VirtualTryOnModal').then(
      (m) => m.VirtualTryOnModal,
    ),
  {
    ssr: false,
    loading: () => <TryOnStudioSkeleton />,
  },
);

export interface TryOnPageClientProps {
  products: ProductSpuDto[];
  initialSlug?: string | null;
  initialVariantId?: string | null;
  initialLineContext?: TryOnLineContext | null;
}

type TryOnCatalogProduct = ProductSpuDto & { outfitSlot?: OutfitSlot | null };

function isOuterwearProduct(product: TryOnCatalogProduct | null): boolean {
  if (!product) return false;
  if (product.outfitSlot === OutfitSlot.OUTERWEAR) return true;
  if (product.outfitSlot === OutfitSlot.TOP) return false;
  const text = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`.toLowerCase();
  return (
    text.includes('blazer') ||
    text.includes('trench') ||
    text.includes('jacket') ||
    text.includes('coat') ||
    text.includes('ao-khoac') ||
    text.includes('áo khoác') ||
    text.includes('măng tô') ||
    text.includes('mang-to') ||
    text.includes('cardigan') ||
    text.includes('gile') ||
    text.includes('outerwear')
  );
}

export function TryOnPageClient({
  products,
  initialSlug = null,
  initialVariantId = null,
  initialLineContext = null,
}: TryOnPageClientProps) {
  const router = useRouter();
  const effectiveProducts = products
    .filter((p) => {
      if (p.tryonGarmentCategory === TryOnGarmentCategory.NONE) return false;
      if (
        p.tryonGarmentCategory === TryOnGarmentCategory.UPPER ||
        p.tryonGarmentCategory === TryOnGarmentCategory.LOWER ||
        p.tryonGarmentCategory === TryOnGarmentCategory.OVERALL
      ) {
        return true;
      }
      return (
        resolveYaMeTryOnCategory(
          `${p.categorySlug ?? ''} ${p.categoryName ?? ''} ${p.slug} ${p.name}`,
        ) !== TryOnGarmentCategory.NONE
      );
    })
    .map((p) => ({
      ...p,
      variants: p.variants.map((v, idx) => {
        const fallbackPrimary =
          idx === 0
            ? `/products/${p.slug}-1.webp`
            : `/products/${p.slug}-v${idx + 1}-1.webp`;
        return v.lookbookMainUrl
          ? v
          : { ...v, lookbookMainUrl: fallbackPrimary };
      }),
    }));

  const lineIdSet = new Set(initialLineContext?.lineProductIds ?? []);
  const firstLineProduct =
    initialLineContext && lineIdSet.size > 0
      ? (effectiveProducts.find(
          (p) => lineIdSet.has(p.id) && p.isTryonEnabled,
        ) ?? effectiveProducts.find((p) => lineIdSet.has(p.id)))
      : null;

  const matchedProduct =
    (initialSlug
      ? effectiveProducts.find((p) => p.slug === initialSlug)
      : null) ??
    firstLineProduct ??
    effectiveProducts.find((p) => p.isTryonEnabled) ??
    effectiveProducts[0] ??
    null;

  const matchedVariant =
    (initialVariantId
      ? matchedProduct?.variants.find((v) => v.id === initialVariantId)
      : null) ?? matchedProduct?.variants[0];

  const initialRef: TryOnGarmentRef | null = matchedProduct
    ? {
        productId: matchedProduct.id,
        variantId: matchedVariant?.id,
        skuId:
          matchedVariant?.skus.find((s) => s.inStock)?.id ??
          matchedVariant?.skus[0]?.id,
        slug: matchedProduct.slug,
      }
    : null;

  const isOnePiece =
    matchedProduct?.tryonGarmentCategory === TryOnGarmentCategory.OVERALL;
  const isLower =
    matchedProduct?.tryonGarmentCategory === TryOnGarmentCategory.LOWER;
  const isOuterwear =
    !isOnePiece && !isLower && isOuterwearProduct(matchedProduct);

  const handleClose = useCallback(() => {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      router.back();
    } else {
      router.push('/');
    }
  }, [router]);

  const handleAddedToBag = useCallback((cart?: CartDto | null) => {
    if (cart) {
      emitCartUpdated(cart);
    } else {
      refreshCartCount();
    }
    openQuickBagDrawer(null);
  }, []);

  return (
    <VirtualTryOnModal
      open
      embedded
      onClose={handleClose}
      products={effectiveProducts}
      initialMode={TryOnMode.SINGLE}
      initialUpper={!isOnePiece && !isLower && !isOuterwear ? initialRef : null}
      initialLower={isLower ? initialRef : null}
      initialOnePiece={isOnePiece ? initialRef : null}
      initialOuterwear={isOuterwear ? initialRef : null}
      lineContext={initialLineContext}
      onAddedToBag={handleAddedToBag}
    />
  );
}
