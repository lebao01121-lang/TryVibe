'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  YAME_FREESHIP_THRESHOLD_VND,
  YAME_MIN_ONLINE_ORDER_VND,
  sortByNaturalSizeOrder,
  type CartDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  extractActiveFlashSales,
  getPrimaryVariantImage,
  isObsoleteDemoAssetUrl,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  buildSelectedSizeSpecsPresentation,
  getProductMeasurementKind,
} from '@/lib/product-size-specs';
import { loadCachedCartSnapshot, onCartUpdated } from '@/lib/storefront-actions';

export interface YaMeCartDrawerProps {
  open: boolean;
  onClose: () => void;
  quickProduct?: ProductSpuDto | null;
  onClearQuickProduct?: () => void;
  onCartChange?: (cart: CartDto | null) => void;
}

export function YaMeCartDrawer({
  open,
  onClose,
  quickProduct,
  onClearQuickProduct,
  onCartChange,
}: YaMeCartDrawerProps) {
  useScrollLock(open);

  const [cart, setCart] = useState<CartDto | null>(null);
  const [loadingCart, setLoadingCart] = useState(false);
  const [mutatingItemId, setMutatingItemId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [agreedTerms, setAgreedTerms] = useState(true);

  const [quickVariantIdx, setQuickVariantIdx] = useState(0);
  const [quickSkuId, setQuickSkuId] = useState('');
  const [addingQuick, setAddingQuick] = useState(false);
  const [hydratedQuickProduct, setHydratedQuickProduct] =
    useState<ProductSpuDto | null>(null);
  const [flashBySkuId, setFlashBySkuId] = useState(
    () => buildFlashSaleLookup([]).bySkuId,
  );
  const itemsScrollRef = useRef<HTMLDivElement | null>(null);

  const effectiveQuickProduct =
    quickProduct && hydratedQuickProduct?.id === quickProduct.id
      ? hydratedQuickProduct
      : quickProduct ?? null;

  useEffect(() => {
    if (!quickProduct) {
      setHydratedQuickProduct(null);
      return;
    }
    setQuickVariantIdx(0);
    const firstVar = quickProduct.variants[0];
    const sortedSkus = sortByNaturalSizeOrder(
      firstVar?.skus ?? [],
      (s) => s.sizeCode,
    );
    const firstSku = sortedSkus.find((s) => s.inStock) ?? sortedSkus[0];
    setQuickSkuId(firstSku?.id ?? '');

    const kind = getProductMeasurementKind(quickProduct);
    const hasSizeRows = Boolean(
      quickProduct.sizeChart?.rows?.length ||
        quickProduct.sizeMeasurementsOverride?.length,
    );
    if (hasSizeRows || kind === 'ACCESSORY' || !quickProduct.slug) {
      return;
    }

    let cancelled = false;
    void apiFetch<ProductSpuDto & { product?: ProductSpuDto }>(
      `/bff/v1/storefront/products/${encodeURIComponent(quickProduct.slug)}`,
      { skipAuthRefresh: true, timeoutMs: 4000 },
    ).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const fetched = res.data.product ?? res.data;
      if (fetched?.id === quickProduct.id) {
        setHydratedQuickProduct(fetched);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [quickProduct]);

  useEffect(() => {
    if (!open || !effectiveQuickProduct) return undefined;
    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/flash-sales/active', {
      skipAuthRefresh: true,
      timeoutMs: 4000,
    }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        setFlashBySkuId(
          buildFlashSaleLookup(extractActiveFlashSales(res.data)).bySkuId,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveQuickProduct]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    return onCartUpdated((nextCart) => {
      if (nextCart) setCart(nextCart);
    });
  }, []);

  const fetchActiveCart = useCallback(async () => {
    if (!getStoredSession()?.accessToken) {
      setCart(null);
      setLoadingCart(false);
      onClose();
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }
    setLoadingCart(true);
    setErrorMsg(null);
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart', {
      skipAuthRefresh: true,
    });
    setLoadingCart(false);

    if (res.ok && res.data) {
      setCart(res.data);
      onCartChange?.(res.data);
    } else if (res.status === 401) {
      setCart(null);
      onClose();
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
    } else if (!res.ok) {
      setErrorMsg(
        res.error?.message || 'Chưa thể tải giỏ hàng lúc này. Vui lòng thử lại.',
      );
    }
  }, [onCartChange, onClose]);

  useEffect(() => {
    if (open) {
      setErrorMsg(null);
      const cached = loadCachedCartSnapshot();
      if (cached && cached.items.length > 0) {
        setCart((prev) => prev ?? cached);
      }
      void fetchActiveCart();
    }
  }, [open, fetchActiveCart]);

  const handleQuickAdd = async () => {
    if (!effectiveQuickProduct) return;
    const variant =
      effectiveQuickProduct.variants[quickVariantIdx] ??
      effectiveQuickProduct.variants[0];
    const sortedSkus = sortByNaturalSizeOrder(
      variant?.skus ?? [],
      (s) => s.sizeCode,
    );
    const sku =
      sortedSkus.find((s) => s.id === quickSkuId) ??
      sortedSkus.find((s) => s.inStock) ??
      sortedSkus[0];
    if (!sku) {
      setErrorMsg('Vui lòng chọn size sản phẩm còn hàng.');
      return;
    }

    const flashItem = flashBySkuId.get(sku.id);
    const resolvedQuickUnitPriceVnd = Math.min(
      sku.salePriceVnd ?? effectiveQuickProduct.minPriceVnd,
      flashItem && flashItem.soldQty < flashItem.flashQuota
        ? flashItem.flashPriceVnd
        : Infinity,
    );

    if (!getStoredSession()?.accessToken) {
      onClose();
      requireStorefrontAuthForService({
        type: 'ADD_TO_CART',
        productId: effectiveQuickProduct.id,
        variantId: variant?.id,
        skuId: sku.id,
        sizeCode: sku.sizeCode,
        colorName: variant?.colorName,
        quantity: 1,
        unitPriceVnd: resolvedQuickUnitPriceVnd,
        productTitle: effectiveQuickProduct.name,
        thumbnailUrl:
          getPrimaryVariantImage(effectiveQuickProduct).lookbookUrl || undefined,
        openCartDrawer: true,
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }

    setAddingQuick(true);
    setErrorMsg(null);
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
      method: 'POST',
      body: JSON.stringify({
        skuId: sku.id,
        productId: effectiveQuickProduct.id,
        variantId: variant?.id,
        qty: 1,
        fromAiTryon: false,
      }),
    });
    setAddingQuick(false);

    if (res.ok && res.data) {
      setCart(res.data);
      onCartChange?.(res.data);
      onClearQuickProduct?.();
    } else {
      setErrorMsg(res.error?.message || 'Không thể thêm sản phẩm vào giỏ hàng.');
    }
  };

  const handleUpdateQty = async (itemId: string, nextQty: number) => {
    if (!getStoredSession()?.accessToken) {
      onClose();
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }
    setMutatingItemId(itemId);
    setErrorMsg(null);

    const res =
      nextQty <= 0
        ? await apiFetch<CartDto>(
            `/bff/v1/storefront/cart/items/${encodeURIComponent(itemId)}`,
            { method: 'DELETE' },
          )
        : await apiFetch<CartDto>(
            `/bff/v1/storefront/cart/items/${encodeURIComponent(itemId)}`,
            { method: 'PATCH', body: JSON.stringify({ qty: nextQty }) },
          );
    setMutatingItemId(null);

    if (res.ok && res.data) {
      setCart(res.data);
      onCartChange?.(res.data);
    } else {
      setErrorMsg(res.error?.message || 'Không thể cập nhật giỏ hàng.');
    }
  };

  const cartItems = useMemo(() => cart?.items ?? [], [cart?.items]);
  const cartPagination = usePagination(cartItems, {
    initialPageSize: 10,
    resetDeps: [open],
  });

  if (!open) return null;

  const activeQuickVariant = effectiveQuickProduct
    ? effectiveQuickProduct.variants[quickVariantIdx] ??
      effectiveQuickProduct.variants[0]
    : null;
  const sortedQuickSkus = activeQuickVariant
    ? sortByNaturalSizeOrder(activeQuickVariant.skus, (s) => s.sizeCode)
    : [];
  const activeQuickSku =
    sortedQuickSkus.find((s) => s.id === quickSkuId) ??
    sortedQuickSkus.find((s) => s.inStock) ??
    sortedQuickSkus[0] ??
    null;
  const quickFlash = activeQuickSku ? flashBySkuId.get(activeQuickSku.id) : undefined;
  const quickPriceVnd = Math.min(
    activeQuickSku?.salePriceVnd ?? effectiveQuickProduct?.minPriceVnd ?? 0,
    quickFlash && quickFlash.soldQty < quickFlash.flashQuota
      ? quickFlash.flashPriceVnd
      : Infinity,
  );
  const quickSizeSpecs = effectiveQuickProduct
    ? buildSelectedSizeSpecsPresentation(effectiveQuickProduct, {
        selectedSizeCode: activeQuickSku?.sizeCode ?? null,
      })
    : null;

  const estimatedTotalVnd =
    typeof cart?.totalVnd === 'number' ? cart.totalVnd : 0;
  const subtotalVnd =
    typeof cart?.subtotalVnd === 'number' ? cart.subtotalVnd : estimatedTotalVnd;
  const belowMinOrder =
    cartItems.length > 0 && subtotalVnd < YAME_MIN_ONLINE_ORDER_VND;
  const remainingMinVnd = Math.max(0, YAME_MIN_ONLINE_ORDER_VND - subtotalVnd);
  const reachedFreeship =
    cartItems.length > 0 && subtotalVnd >= YAME_FREESHIP_THRESHOLD_VND;
  const canCheckout =
    cartItems.length > 0 && !belowMinOrder && agreedTerms;

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-[119] bg-black/45"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="yameCartDrawerTitle"
        data-testid="yame-cart-drawer"
        data-lenis-prevent=""
        className="fixed top-0 right-0 z-[120] flex h-[100dvh] w-full max-w-[400px] flex-col rounded-none border-l border-[#EEEEEE] bg-[#FFFFFF] text-[#202020]"
      >
        <header className="flex items-center justify-between px-5 pt-5 pb-3.5">
          <h2
            id="yameCartDrawerTitle"
            className="text-[18px] font-medium tracking-tight text-[#000000]"
          >
            Giỏ hàng của bạn
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng giỏ hàng"
            data-testid="cart-drawer-close-btn"
            className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-none text-[22px] leading-none text-[#202020] transition-colors hover:bg-[#F5F5F5] hover:text-[#000000]"
          >
            ×
          </button>
        </header>

        <div className="flex items-center justify-between border-y border-[#EEEEEE] px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.08em] text-[#888888]">
          <span>Sản phẩm</span>
          <span>Tổng</span>
        </div>

        {/* YaMe 50.000₫ Minimum Order & 100% Nationwide Freeship Banner */}
        {cartItems.length > 0 ? (
          <div
            data-testid="cart-drawer-min-order-notice"
            className={`border-b px-5 py-2.5 text-[12px] ${
              belowMinOrder
                ? 'border-[#E60000]/25 bg-[#FEF2F2] text-[#C81E1E]'
                : 'border-[#15803D]/20 bg-[#15803D]/[0.06] text-[#15803D]'
            }`}
          >
            {belowMinOrder ? (
              <div className="space-y-1">
                <p className="font-medium leading-snug">
                  Đơn online tối thiểu{' '}
                  <strong className="tabular-nums">
                    {FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)}
                  </strong>
                  . Mua thêm{' '}
                  <strong className="tabular-nums">
                    {FORMAT_VND(remainingMinVnd)}
                  </strong>{' '}
                  để mở thanh toán &amp; nhận{' '}
                  <strong>100% Freeship toàn quốc</strong>.
                </p>
                <Link
                  href="/bo-suu-tap?priceBucket=lt50k"
                  onClick={onClose}
                  className="inline-block font-semibold underline underline-offset-2"
                >
                  + Chọn nhanh Tất vớ Combo / Nước hoa 8ml →
                </Link>
              </div>
            ) : reachedFreeship ? (
              <p className="font-medium">
                ✓ Đã mở khóa <strong>100% Miễn phí vận chuyển toàn quốc</strong> (đơn từ 50.000₫)
              </p>
            ) : null}
          </div>
        ) : null}

        {effectiveQuickProduct ? (
          <div className="space-y-3 border-b border-[#EEEEEE] bg-[#FCFCFC] px-5 py-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <div className="aspect-[3/4] w-[54px] shrink-0 overflow-hidden rounded-none bg-[#F5F5F5]">
                  <img
                    src={
                      getPrimaryVariantImage(
                        effectiveQuickProduct,
                        quickVariantIdx,
                      ).lookbookUrl
                    }
                    alt={effectiveQuickProduct.name}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0">
                  <p
                    title={effectiveQuickProduct.name}
                    className="line-clamp-2 text-[13px] font-medium text-[#202020]"
                  >
                    {effectiveQuickProduct.name}
                  </p>
                  <p className="mt-1 whitespace-nowrap text-[13px] font-semibold tabular-nums text-[#111111]">
                    {FORMAT_VND(quickPriceVnd)}
                  </p>
                </div>
              </div>
              {onClearQuickProduct ? (
                <button
                  type="button"
                  onClick={onClearQuickProduct}
                  aria-label="Đóng chọn nhanh"
                  className="shrink-0 text-xs text-[#666666] underline hover:text-[#000000]"
                >
                  Ẩn
                </button>
              ) : null}
            </div>

            {effectiveQuickProduct.variants.length > 1 ? (
              <div className="flex flex-wrap items-center gap-2">
                {effectiveQuickProduct.variants.map((variant, idx) => (
                  <button
                    key={variant.id}
                    type="button"
                    onClick={() => {
                      setQuickVariantIdx(idx);
                      const nextSorted = sortByNaturalSizeOrder(
                        variant.skus,
                        (s) => s.sizeCode,
                      );
                      const nextSku =
                        nextSorted.find((s) => s.inStock) ?? nextSorted[0];
                      setQuickSkuId(nextSku?.id ?? '');
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-[11px] transition-colors ${
                      idx === quickVariantIdx
                        ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : 'border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full border border-black/20"
                      style={{ backgroundColor: variant.colorHex }}
                    />
                    <span>{variant.colorName}</span>
                  </button>
                ))}
              </div>
            ) : null}

            <div
              role="radiogroup"
              aria-label="Chọn kích cỡ sản phẩm"
              className="flex flex-wrap items-center gap-1.5"
            >
              {sortedQuickSkus.map((sku) => {
                const selected = sku.id === activeQuickSku?.id;
                return (
                  <button
                    key={sku.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`quick-add-size-btn-${sku.sizeCode}`}
                    disabled={!sku.inStock}
                    onClick={() => setQuickSkuId(sku.id)}
                    className={`h-[32px] min-w-[42px] cursor-pointer rounded-none border px-2.5 text-[12px] font-medium transition-colors ${
                      selected
                        ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : !sku.inStock
                          ? 'cursor-not-allowed border-[#EEEEEE] bg-[#F5F5F5] text-[#888888] line-through'
                          : 'border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                    }`}
                  >
                    {sku.sizeCode}
                  </button>
                );
              })}
            </div>

            {quickSizeSpecs ? (
              <div
                data-testid="quick-add-size-specs-card"
                className="space-y-1.5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2.5 text-[11.5px] leading-snug text-[#202020]"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-[#111111]">
                    {quickSizeSpecs.titleVi}
                  </p>
                  <Link
                    href={`/san-pham/${encodeURIComponent(effectiveQuickProduct.slug)}`}
                    onClick={onClose}
                    data-testid="quick-add-full-pdp-link"
                    className="shrink-0 text-[11px] font-medium text-[#111111] underline underline-offset-2 hover:text-[#000000]"
                  >
                    Xem đầy đủ chi tiết &amp; bảng size →
                  </Link>
                </div>

                {quickSizeSpecs.primaryMetricsVi.length > 0 ? (
                  <p className="font-medium tabular-nums text-[#111111]">
                    {quickSizeSpecs.primaryMetricsVi.join(' · ')}
                  </p>
                ) : null}

                {quickSizeSpecs.bodyFitHintVi ? (
                  <p className="tabular-nums text-[#666666]">
                    {quickSizeSpecs.bodyFitHintVi}
                  </p>
                ) : null}

                {quickSizeSpecs.attributeItemsVi.length > 0 ? (
                  <p className="border-t border-[#EEEEEE] pt-1.5 text-[11px] text-[#666666]">
                    {quickSizeSpecs.attributeItemsVi.join(' · ')}
                  </p>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              disabled={addingQuick}
              onClick={() => void handleQuickAdd()}
              className="flex h-[40px] w-full cursor-pointer items-center justify-center rounded-none bg-[#1C2024] text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
            >
              {addingQuick ? 'Đang thêm...' : 'Thêm vào giỏ hàng'}
            </button>
          </div>
        ) : null}

        <div
          ref={itemsScrollRef}
          data-lenis-prevent=""
          className="flex-1 overflow-y-auto px-5 py-4"
        >
          {errorMsg ? (
            <p className="mb-3 rounded-none border border-[#E60000]/30 bg-[#E60000]/[0.05] px-3 py-2 text-[12px] text-[#E60000]">
              {errorMsg}
            </p>
          ) : null}

          {loadingCart && !cart ? (
            <p className="py-12 text-center text-[13px] text-[#666666]">
              Đang tải giỏ hàng của bạn...
            </p>
          ) : cartItems.length === 0 ? (
            <div className="py-14 text-center">
              <p className="text-[15px] font-medium text-[#202020]">
                Giỏ hàng của bạn đang trống
              </p>
              <p className="mt-1.5 text-[13px] text-[#666666]">
                Đơn từ 50.000₫ được Miễn phí vận chuyển 100% toàn quốc.
              </p>
              <Link
                href="/bo-suu-tap"
                onClick={onClose}
                className="mt-5 inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Khám phá Đồ Nam mới
              </Link>
            </div>
          ) : (
            <>
              <ul className="divide-y divide-[#EEEEEE]">
                {cartPagination.pageItems.map((item) => {
                  const busy = mutatingItemId === item.id;
                  return (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-3 py-4 first:pt-0"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <Link
                          href={`/san-pham/${item.slug}`}
                          onClick={onClose}
                          className="aspect-[3/4] w-[72px] shrink-0 overflow-hidden rounded-none bg-[#F5F5F5]"
                        >
                          {(() => {
                            const normalizedImg = normalizeMediaUrl(item.imageUrl);
                            const resolvedImg =
                              normalizedImg && !isObsoleteDemoAssetUrl(normalizedImg)
                                ? normalizedImg
                                : item.slug
                                  ? `/products/${item.slug}-1.webp`
                                  : '';
                            return resolvedImg ? (
                              <img
                                src={resolvedImg}
                                alt={item.productName}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div
                                className="h-full w-full"
                                style={{ backgroundColor: item.colorHex }}
                              />
                            );
                          })()}
                        </Link>

                        <div className="min-w-0 flex-1">
                          <Link
                            href={`/san-pham/${item.slug}`}
                            onClick={onClose}
                            title={item.productName}
                            className="line-clamp-2 text-[13px] font-medium leading-snug text-[#202020] hover:underline"
                          >
                            {item.productName}
                          </Link>
                          <p className="mt-1 whitespace-nowrap text-[13px] tabular-nums text-[#666666]">
                            {FORMAT_VND(item.unitPriceVnd)}
                          </p>
                          <p className="mt-0.5 text-[12px] text-[#666666]">
                            {item.colorName} · Size: {item.sizeCode}
                          </p>
                          {item.lowStockWarning ? (
                            <p className="mt-0.5 text-[11px] text-[#E60000]">
                              Chỉ còn {item.availableQty} sản phẩm
                            </p>
                          ) : null}

                          <div className="mt-2.5 flex items-center gap-2.5">
                            <div className="inline-flex h-[32px] items-center rounded-none border border-[#DDDDDD] bg-[#FFFFFF]">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void handleUpdateQty(item.id, item.qty - 1)
                                }
                                aria-label="Giảm số lượng"
                                className="flex h-full w-8 cursor-pointer items-center justify-center rounded-none text-[14px] text-[#202020] transition-colors hover:bg-[#F5F5F5] disabled:opacity-40"
                              >
                                −
                              </button>
                              <span className="min-w-[28px] text-center text-[12px] font-medium tabular-nums text-[#202020]">
                                {item.qty}
                              </span>
                              <button
                                type="button"
                                disabled={busy || item.qty >= item.availableQty}
                                onClick={() =>
                                  void handleUpdateQty(item.id, item.qty + 1)
                                }
                                aria-label="Tăng số lượng"
                                className="flex h-full w-8 cursor-pointer items-center justify-center rounded-none text-[14px] text-[#202020] transition-colors hover:bg-[#F5F5F5] disabled:opacity-40"
                              >
                                +
                              </button>
                            </div>

                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleUpdateQty(item.id, 0)}
                              aria-label={`Xóa ${item.productName}`}
                              title="Xóa sản phẩm"
                              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-none text-[#666666] transition-colors hover:text-[#E60000] disabled:opacity-40"
                            >
                              <svg
                                width="15"
                                height="15"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.7"
                                aria-hidden="true"
                              >
                                <path d="M3 6h18" />
                                <path d="M8 6V4h8v2" />
                                <path d="M6 6l1 14h10l1-14" />
                                <path d="M10 11v6M14 11v6" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="shrink-0 text-right">
                        <span className="whitespace-nowrap text-[13px] font-semibold tabular-nums text-[#111111]">
                          {FORMAT_VND(item.lineTotalVnd)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <PaginationBar
                page={cartPagination.page}
                totalPages={cartPagination.totalPages}
                totalItems={cartPagination.totalItems}
                pageSize={cartPagination.pageSize}
                pageSizeOptions={[5, 10, 20, 50]}
                itemLabel="sản phẩm"
                compact
                scrollTargetRef={itemsScrollRef}
                ariaLabel="Phân trang giỏ hàng"
                testId="drawer-cart-pagination"
                onPageChange={cartPagination.setPage}
                onPageSizeChange={cartPagination.setPageSize}
              />
            </>
          )}
        </div>

        <footer className="space-y-3 border-t border-[#EEEEEE] bg-[#FFFFFF] px-5 py-4">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[14px] font-medium text-[#202020]">
              Tổng số tiền ước tính
            </span>
            <strong className="whitespace-nowrap text-[17px] font-bold tabular-nums text-[#000000]">
              {FORMAT_VND(estimatedTotalVnd)} VND
            </strong>
          </div>

          <p className="text-[12px] text-[#666666]">
            Chiết khấu VIP 5–15% &amp; Ví ưu đãi áp dụng ở bước thanh toán.
          </p>

          <label className="flex cursor-pointer items-start gap-2.5 text-[12px] leading-snug text-[#666666]">
            <input
              type="checkbox"
              checked={agreedTerms}
              onChange={(event) => setAgreedTerms(event.target.checked)}
              data-testid="cart-drawer-consent-checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 rounded-none border-[#CCCCCC] accent-[#1C2024]"
            />
            <span>
              Tôi đồng ý với Điều khoản dịch vụ và Chính sách bảo mật của TryVibe.
            </span>
          </label>

          <Link
            href="/thanh-toan"
            onClick={(event) => {
              if (!canCheckout) {
                event.preventDefault();
                return;
              }
              onClose();
            }}
            aria-disabled={!canCheckout}
            data-testid="cart-drawer-checkout-btn"
            className={`flex h-[47px] w-full items-center justify-center rounded-none bg-[#1C2024] text-[14px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] ${
              !canCheckout ? 'pointer-events-none opacity-45' : ''
            }`}
          >
            {belowMinOrder
              ? `Đơn tối thiểu ${FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)}`
              : 'Thanh toán'}
          </Link>

          <Link
            href="/gio-hang"
            onClick={onClose}
            data-testid="cart-drawer-view-cart-link"
            className="block w-full py-1 text-center text-[13px] font-medium text-[#202020] underline underline-offset-4 transition-colors hover:text-[#000000]"
          >
            Xem giỏ hàng
          </Link>
        </footer>
      </aside>
    </>
  );
}
