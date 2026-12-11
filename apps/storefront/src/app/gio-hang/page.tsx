'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CartDto } from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { emitCartUpdated } from '@/lib/storefront-actions';

const DEFAULT_FREESHIP_THRESHOLD_VND = 2_000_000;

export default function CartPage() {
  const [cart, setCart] = useState<CartDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const cartItemsRef = useRef<HTMLDivElement | null>(null);
  const loadingCartRef = useRef(false);
  const lastLoadedTokenRef = useRef<string | null>(null);

  const cartItems = useMemo(() => cart?.items ?? [], [cart?.items]);
  const cartPagination = usePagination(cartItems, {
    initialPageSize: 10,
  });

  const loadCart = useCallback(async () => {
    loadingCartRef.current = true;
    setLoading(true);
    setErrorMessage(null);
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart');
    loadingCartRef.current = false;
    setLoading(false);

    if (res.ok && res.data) {
      lastLoadedTokenRef.current = getStoredSession()?.accessToken ?? null;
      setCart(res.data);
      emitCartUpdated(res.data);
    } else if (res.status === 401) {
      lastLoadedTokenRef.current = null;
      setCart(null);
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: '/gio-hang',
        createdAt: Date.now(),
      });
    } else {
      setErrorMessage(
        res.error?.message || 'Chưa thể tải giỏ hàng của bạn lúc này.',
      );
    }
  }, []);

  useEffect(() => {
    void loadCart();
    return subscribeSession(() => {
      const nextToken = getStoredSession()?.accessToken ?? null;
      if (loadingCartRef.current) return;
      if (nextToken !== lastLoadedTokenRef.current) {
        void loadCart();
      }
    });
  }, [loadCart]);

  const handleUpdateQty = async (itemId: string, nextQty: number) => {
    if (!getStoredSession()?.accessToken) return;
    setBusyItemId(itemId);
    const res =
      nextQty <= 0
        ? await apiFetch<CartDto>(
            `/bff/v1/storefront/cart/items/${encodeURIComponent(itemId)}`,
            { method: 'DELETE' },
          )
        : await apiFetch<CartDto>(
            `/bff/v1/storefront/cart/items/${encodeURIComponent(itemId)}`,
            {
              method: 'PATCH',
              body: JSON.stringify({ qty: nextQty }),
            },
          );
    setBusyItemId(null);
    if (res.ok && res.data) {
      setCart(res.data);
      emitCartUpdated(res.data);
    }
  };

  return (
    <InnerPageFrame>
      <div className="mx-auto max-w-4xl px-6 py-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="atelier-eyebrow text-[#8A672C]">Giỏ hàng thành viên</p>
            <h1 className="font-editorial mt-2 text-4xl font-light text-[#1C1410]">
              Giỏ hàng TryVibe
            </h1>
          </div>
          <Link
            href="/khuyen-mai"
            className="rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-4 py-2 text-xs font-medium text-[#8A672C] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
          >
            ✦ Xem ưu đãi &amp; Flash Sale →
          </Link>
        </div>

        {loading ? (
          <div className="mt-8 rounded-3xl border border-[#B08A4A]/25 bg-white/75 p-10 text-center text-sm text-[#7A6A5B]">
            Đang tải giỏ hàng của bạn...
          </div>
        ) : errorMessage ? (
          <div className="mt-8 rounded-3xl border border-[#8B2E2E]/30 bg-[#FFF5F4] p-6 text-sm text-[#8B2E2E]">
            {errorMessage}
          </div>
        ) : !cart || cart.items.length === 0 ? (
          <div className="mt-8 rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-10 text-center">
            <p className="font-editorial text-2xl text-[#1C1410]">
              Giỏ hàng của bạn đang trống
            </p>
            <p className="mt-2 text-xs text-[#7A6A5B]">
              Khám phá bộ sưu tập mới nhất và các chương trình ưu đãi đang mở
              tại TryVibe để thêm thiết kế yêu thích.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/bo-suu-tap"
                className="inline-block rounded-full bg-[#1C1410] px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                Khám phá bộ sưu tập
              </Link>
              <Link
                href="/khuyen-mai"
                className="inline-block rounded-full border border-[#8A672C] bg-white px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#8A672C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
              >
                Xem ưu đãi Flash Sale
              </Link>
            </div>
          </div>
        ) : (
          <div className="mt-8 space-y-6">
            {/* Freeship Threshold Progress Bar (2.000.000₫) */}
            {(() => {
              const threshold =
                cart.freeShipThresholdVnd ?? DEFAULT_FREESHIP_THRESHOLD_VND;
              const subtotal = cart.subtotalVnd ?? 0;
              const remaining =
                cart.remainingForFreeShipVnd ??
                Math.max(0, threshold - subtotal);
              const pct = Math.min(
                100,
                Math.round((subtotal / Math.max(1, threshold)) * 100),
              );
              return (
                <div
                  data-testid="cart-freeship-bar"
                  className="rounded-2xl border border-[#B08A4A]/30 bg-[#F4EBDA]/65 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#1C1410]">
                      {remaining === 0 && subtotal > 0
                        ? 'Chúc mừng! Bạn đạt Miễn phí giao hàng tiêu chuẩn'
                        : `Mua thêm ${FORMAT_VND(remaining)} để đạt Miễn phí giao hàng tiêu chuẩn (từ ${FORMAT_VND(threshold)})`}
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-[#8A672C]">
                      {pct}%
                    </span>
                  </div>
                  <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#E5D7BF]">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#8A672C] to-[#EBCF8F] transition-all duration-500"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })()}

            <div className="grid gap-8 lg:grid-cols-[1fr_320px]">
              <div ref={cartItemsRef} className="scroll-mt-28 space-y-4">
                {cartPagination.pageItems.map((item) => (
                  <div
                    key={item.id}
                    data-testid="cart-page-item"
                    className="flex flex-wrap items-center gap-4 rounded-2xl border border-[#B08A4A]/25 bg-white p-4 sm:flex-nowrap"
                  >
                    {item.imageUrl ? (
                      <img
                        src={item.imageUrl}
                        alt={item.productName}
                        className="h-24 w-20 shrink-0 rounded-xl object-cover"
                      />
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-[#1C1410]">
                        {item.productName}
                      </p>
                      <p className="mt-1 text-xs text-[#7A6A5B]">
                        {item.colorName} · Size {item.sizeCode}
                      </p>
                      <p className="mt-1 whitespace-nowrap text-sm font-semibold tabular-nums text-[#8A672C]">
                        {FORMAT_VND(item.unitPriceVnd)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={busyItemId === item.id}
                        onClick={() => void handleUpdateQty(item.id, item.qty - 1)}
                        className="h-8 w-8 rounded-full border border-[#B08A4A]/40 text-sm"
                      >
                        −
                      </button>
                      <span className="w-6 text-center font-mono text-xs font-medium tabular-nums">
                        {item.qty}
                      </span>
                      <button
                        type="button"
                        disabled={busyItemId === item.id}
                        onClick={() => void handleUpdateQty(item.id, item.qty + 1)}
                        className="h-8 w-8 rounded-full border border-[#B08A4A]/40 text-sm"
                      >
                        +
                      </button>
                    </div>
                  </div>
                ))}

                <PaginationBar
                  page={cartPagination.page}
                  totalPages={cartPagination.totalPages}
                  totalItems={cartPagination.totalItems}
                  pageSize={cartPagination.pageSize}
                  pageSizeOptions={[10, 20]}
                  itemLabel="thiết kế trong giỏ"
                  compact
                  scrollTargetRef={cartItemsRef}
                  ariaLabel="Phân trang giỏ hàng"
                  onPageChange={cartPagination.setPage}
                  onPageSizeChange={cartPagination.setPageSize}
                />
              </div>

              <aside className="h-fit space-y-4 rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-6">
                <h2 className="font-editorial text-2xl text-[#1C1410]">
                  Tạm tính đơn hàng
                </h2>
                <div className="space-y-2 text-xs text-[#5C4B41]">
                  <div className="flex justify-between">
                    <span>Số lượng thiết kế</span>
                    <span>{cart.totalQty}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Tạm tính</span>
                    <span>{FORMAT_VND(cart.subtotalVnd)}</span>
                  </div>
                  {cart.comboDiscountVnd > 0 ? (
                    <div className="flex justify-between text-[#8A672C]">
                      <span>Ưu đãi Combo</span>
                      <span>−{FORMAT_VND(cart.comboDiscountVnd)}</span>
                    </div>
                  ) : null}
                  <div className="flex justify-between border-t border-[#B08A4A]/25 pt-3 text-sm font-semibold text-[#1C1410]">
                    <span>Tổng thanh toán</span>
                    <span>{FORMAT_VND(cart.totalVnd)}</span>
                  </div>
                </div>
                <Link
                  href="/thanh-toan"
                  className="block w-full rounded-full bg-[#1C1410] py-3 text-center text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F]"
                >
                  Tiến hành thanh toán
                </Link>
                <Link
                  href="/khuyen-mai"
                  className="block w-full rounded-full border border-[#B08A4A]/40 bg-white py-2.5 text-center text-[11px] font-medium text-[#8A672C] transition-colors hover:border-[#8A672C] hover:text-[#1C1410]"
                >
                  Khám phá mã ưu đãi &amp; Flash Sale →
                </Link>
              </aside>
            </div>

            {/* Compact 4-Pillar Trust Badges */}
            <div
              data-testid="cart-trust-badges"
              className="grid grid-cols-2 gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-4 text-xs text-[#5C4B41] sm:grid-cols-4"
            >
              <div className="flex items-center gap-2">
                <span className="text-[#8A672C]" aria-hidden="true">✓</span>
                <span>Freeship từ 2.000.000₫</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[#8A672C]" aria-hidden="true">✓</span>
                <span>COD đồng kiểm</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[#8A672C]" aria-hidden="true">✓</span>
                <span>Đổi size 14 ngày</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[#8A672C]" aria-hidden="true">✓</span>
                <span>Chính hãng TryVibe</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </InnerPageFrame>
  );
}
