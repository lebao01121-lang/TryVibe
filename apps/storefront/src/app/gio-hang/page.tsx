'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  YAME_FREESHIP_THRESHOLD_VND,
  YAME_MIN_ONLINE_ORDER_VND,
  type CartDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  emitCartUpdated,
  loadCachedCartSnapshot,
  onCartUpdated,
} from '@/lib/storefront-actions';

const DEFAULT_FREESHIP_THRESHOLD_VND = YAME_FREESHIP_THRESHOLD_VND;

export default function CartPage() {
  const router = useRouter();
  const [cart, setCart] = useState<CartDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [agreedTerms, setAgreedTerms] = useState(true);
  const [termsError, setTermsError] = useState(false);
  const cartItemsRef = useRef<HTMLDivElement | null>(null);
  const loadingCartRef = useRef(false);
  const hasHydratedCartRef = useRef(false);
  const lastLoadedTokenRef = useRef<string | null>(null);

  const cartItems = useMemo(() => cart?.items ?? [], [cart?.items]);
  const cartPagination = usePagination(cartItems, {
    initialPageSize: 10,
  });

  const loadCart = useCallback(async () => {
    loadingCartRef.current = true;
    if (!hasHydratedCartRef.current) {
      setLoading(true);
    }
    setErrorMessage(null);
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart');
    loadingCartRef.current = false;
    setLoading(false);

    if (res.ok && res.data) {
      hasHydratedCartRef.current = true;
      lastLoadedTokenRef.current = getStoredSession()?.accessToken ?? null;
      setCart(res.data);
      emitCartUpdated(res.data);
    } else if (res.status === 401) {
      hasHydratedCartRef.current = false;
      lastLoadedTokenRef.current = null;
      setCart(null);
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: '/gio-hang',
        createdAt: Date.now(),
      });
    } else if (!hasHydratedCartRef.current) {
      setErrorMessage(
        res.error?.message || 'Chưa thể tải giỏ hàng của bạn lúc này.',
      );
    }
  }, []);

  useEffect(() => {
    const cached = loadCachedCartSnapshot();
    if (cached && cached.items.length > 0) {
      hasHydratedCartRef.current = true;
      setCart(cached);
      setLoading(false);
    }
    void loadCart();
    const unsubCart = onCartUpdated((nextCart) => {
      if (nextCart) {
        hasHydratedCartRef.current = true;
        setCart(nextCart);
        setLoading(false);
      }
    });
    const unsubSession = subscribeSession(() => {
      const nextToken = getStoredSession()?.accessToken ?? null;
      if (loadingCartRef.current) return;
      if (nextToken !== lastLoadedTokenRef.current) {
        void loadCart();
      }
    });
    return () => {
      unsubCart();
      unsubSession();
    };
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

  const hasBundleItems = useMemo(
    () => cartItems.some((item) => Boolean(item.bundleGroupId)),
    [cartItems],
  );

  const cartSubtotalVnd =
    typeof cart?.subtotalVnd === 'number' && Number.isFinite(cart.subtotalVnd)
      ? Math.max(0, cart.subtotalVnd)
      : 0;
  const belowMinOnlineOrder =
    Boolean(cart && cart.items.length > 0) &&
    cartSubtotalVnd < YAME_MIN_ONLINE_ORDER_VND;
  const missingToMinOrderVnd = Math.max(
    0,
    YAME_MIN_ONLINE_ORDER_VND - cartSubtotalVnd,
  );

  const handleProceedCheckout = () => {
    if (belowMinOnlineOrder) return;
    if (!agreedTerms) {
      setTermsError(true);
      return;
    }
    setTermsError(false);
    router.push('/thanh-toan');
  };

  return (
    <InnerPageFrame>
      <div className="w-full bg-[#FCFCFC] text-[#202020]">
        <div className="mx-auto max-w-[1200px] px-5 py-10 lg:px-[50px]">
          <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-[#E5E5E3] pb-5">
            <h1 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[30px] font-normal leading-tight text-[#000000] sm:text-[38px]">
              Giỏ hàng của bạn
            </h1>
            <Link
              href="/bo-suu-tap"
              className="text-[14px] text-[#202020] underline underline-offset-4 transition-colors hover:text-[#000000]"
            >
              Tiếp tục mua sắm
            </Link>
          </div>

          {loading ? (
            <div className="mt-8 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-12 text-center text-[14px] text-[#666660]">
              Đang tải giỏ hàng của bạn...
            </div>
          ) : errorMessage ? (
            <div className="mt-8 rounded-none border border-[#C81E1E]/35 bg-[#FFFFFF] p-6 text-[14px] text-[#C81E1E]">
              {errorMessage}
            </div>
          ) : !cart || cart.items.length === 0 ? (
            <div className="mt-8 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-6 py-14 text-center">
              <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] font-normal text-[#111111]">
                Giỏ hàng của bạn đang trống
              </p>
              <p className="mx-auto mt-2 max-w-md text-[14px] text-[#666660]">
                Khám phá thiết kế mới ra mắt, phối bộ trực tiếp trên người mẫu hoặc thử đồ 3D trước khi đặt mua.
              </p>
              <div className="mt-7 flex flex-wrap justify-center gap-3">
                <Link
                  href="/bo-suu-tap"
                  className="inline-flex h-[47px] items-center justify-center rounded-none bg-[#1C2024] px-8 text-[14px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Tiếp tục mua sắm
                </Link>
                <Link
                  href="/phoi-do"
                  className="inline-flex h-[47px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-6 text-[14px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  Phối đồ Studio
                </Link>
              </div>
            </div>
          ) : (
            <div className="mt-6 space-y-6">
              {/* Freeship & Combo Progress Strip */}
              {(() => {
                const threshold =
                  typeof cart.freeShipThresholdVnd === 'number' &&
                  Number.isFinite(cart.freeShipThresholdVnd) &&
                  cart.freeShipThresholdVnd > 0
                    ? cart.freeShipThresholdVnd
                    : DEFAULT_FREESHIP_THRESHOLD_VND;
                const subtotal =
                  typeof cart.subtotalVnd === 'number' &&
                  Number.isFinite(cart.subtotalVnd)
                    ? Math.max(0, cart.subtotalVnd)
                    : 0;
                const remaining =
                  typeof cart.remainingForFreeShipVnd === 'number' &&
                  Number.isFinite(cart.remainingForFreeShipVnd)
                    ? Math.max(0, cart.remainingForFreeShipVnd)
                    : Math.max(0, threshold - subtotal);
                const reachedFreeship = remaining === 0 && subtotal > 0;
                const pct = Math.max(
                  0,
                  Math.min(100, Math.round((subtotal / threshold) * 100)),
                );
                const hasComboSaving = cart.comboDiscountVnd > 0 || hasBundleItems;
                return (
                  <div
                    data-testid="retail-freeship-progress"
                    className={`rounded-none border p-4 transition-colors ${
                      reachedFreeship
                        ? 'border-[#15803D]/30 bg-[#FFFFFF]'
                        : 'border-[#E5E5E3] bg-[#F6F6F5]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                      <span
                        className={`font-medium ${
                          belowMinOnlineOrder
                            ? 'text-[#C81E1E]'
                            : reachedFreeship
                              ? 'text-[#15803D]'
                              : 'text-[#111111]'
                        }`}
                      >
                        {belowMinOnlineOrder
                          ? `Đơn hàng trực tuyến tối thiểu ${FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)} — mua thêm ${FORMAT_VND(missingToMinOrderVnd)} (gợi ý Tất Nam / Nước hoa EDP 8ml) để đặt hàng & nhận 100% Miễn phí giao hàng toàn quốc`
                          : reachedFreeship
                            ? '100% Miễn phí giao hàng tiêu chuẩn toàn quốc (đơn từ 50.000₫)'
                            : `Mua thêm ${FORMAT_VND(remaining)} để nhận 100% Miễn phí giao hàng tiêu chuẩn`}
                      </span>
                      <div className="flex items-center gap-2.5">
                        {hasComboSaving ? (
                          <span className="inline-flex items-center whitespace-nowrap rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[#15803D]">
                            {cart.comboDiscountVnd > 0
                              ? `Combo −${cart.comboDiscountPct}% · Tiết kiệm ${FORMAT_VND(cart.comboDiscountVnd)}`
                              : 'Đang áp dụng Combo Set'}
                          </span>
                        ) : null}
                        <span
                          className={`whitespace-nowrap text-[12px] font-semibold tabular-nums ${
                            reachedFreeship ? 'text-[#15803D]' : 'text-[#666660]'
                          }`}
                        >
                          {pct}%
                        </span>
                      </div>
                    </div>
                    <div className="mt-2.5 h-[3px] w-full overflow-hidden rounded-none bg-[#E5E5E3]">
                      <div
                        className={`h-full rounded-none transition-all duration-500 ${
                          reachedFreeship ? 'bg-[#15803D]' : 'bg-[#1C2024]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })()}

              {/* YaMe 3-Column Cart Table */}
              <div ref={cartItemsRef} className="scroll-mt-28 space-y-4">
                <div className="overflow-x-auto w-full border border-[#E5E5E3] bg-[#FFFFFF]">
                  <table className="w-full min-w-[640px] border-collapse text-left">
                    <thead>
                      <tr className="border-b border-[#E5E5E3] text-[11px] font-medium uppercase tracking-[0.12em] text-[#666660]">
                        <th scope="col" className="px-5 py-3.5 font-medium">
                          SẢN PHẨM
                        </th>
                        <th scope="col" className="px-5 py-3.5 font-medium whitespace-nowrap">
                          SỐ LƯỢNG
                        </th>
                        <th scope="col" className="px-5 py-3.5 text-right font-medium whitespace-nowrap">
                          TỔNG
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EEEEEE]">
                      {cartPagination.pageItems.map((item) => {
                        const imageSrc = normalizeMediaUrl(item.imageUrl);
                        return (
                        <tr
                          key={item.id}
                          data-testid="cart-page-item"
                          className="align-middle transition-colors hover:bg-[#FCFCFC]"
                        >
                          <td className="px-5 py-5">
                            <div className="flex items-start gap-4">
                              {imageSrc ? (
                                <Link
                                  href={`/san-pham/${item.slug}`}
                                  className="block aspect-[3/4] w-[84px] shrink-0 overflow-hidden rounded-none bg-[#F4F4F4]"
                                >
                                  <img
                                    src={imageSrc}
                                    alt={item.productName}
                                    className="h-full w-full object-cover"
                                  />
                                </Link>
                              ) : (
                                <div className="aspect-[3/4] w-[84px] shrink-0 rounded-none bg-[#F4F4F4]" />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Link
                                    href={`/san-pham/${item.slug}`}
                                    title={item.productName}
                                    className="max-w-[340px] truncate text-[14px] font-medium text-[#111111] hover:underline"
                                  >
                                    {item.productName}
                                  </Link>
                                  {item.bundleGroupId ? (
                                    <span className="shrink-0 whitespace-nowrap rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-[#15803D]">
                                      Combo Set
                                    </span>
                                  ) : null}
                                </div>
                                <p className="mt-1 whitespace-nowrap text-[13px] tabular-nums text-[#666660]">
                                  {FORMAT_VND(item.unitPriceVnd)}
                                </p>
                                <p className="mt-1 text-[13px] text-[#666660]">
                                  Màu: <span className="text-[#202020]">{item.colorName}</span> · Size:{' '}
                                  <span className="font-medium text-[#202020]">{item.sizeCode}</span>
                                </p>
                              </div>
                            </div>
                          </td>

                          <td className="px-5 py-5 whitespace-nowrap">
                            <div className="inline-flex items-center gap-3">
                              <div className="inline-flex h-[44px] w-[132px] items-center justify-between rounded-none border border-[#202020]/45 bg-[#FFFFFF]">
                                <button
                                  type="button"
                                  disabled={busyItemId === item.id}
                                  onClick={() => void handleUpdateQty(item.id, item.qty - 1)}
                                  aria-label={`Giảm số lượng ${item.productName}`}
                                  className="flex h-full w-10 cursor-pointer items-center justify-center rounded-none text-[16px] text-[#202020] transition-colors hover:bg-[#F6F6F5] disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  −
                                </button>
                                <span className="min-w-[32px] text-center text-[13px] font-medium whitespace-nowrap tabular-nums text-[#111111]">
                                  {item.qty}
                                </span>
                                <button
                                  type="button"
                                  disabled={busyItemId === item.id || item.qty >= item.availableQty}
                                  onClick={() => void handleUpdateQty(item.id, item.qty + 1)}
                                  aria-label={`Tăng số lượng ${item.productName}`}
                                  className="flex h-full w-10 cursor-pointer items-center justify-center rounded-none text-[16px] text-[#202020] transition-colors hover:bg-[#F6F6F5] disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  +
                                </button>
                              </div>
                              <button
                                type="button"
                                disabled={busyItemId === item.id}
                                onClick={() => void handleUpdateQty(item.id, 0)}
                                aria-label={`Xóa ${item.productName}`}
                                title="Xóa sản phẩm"
                                className="flex h-[44px] w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-none border border-transparent text-[#666660] transition-colors hover:border-[#C81E1E]/35 hover:text-[#C81E1E] disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <svg
                                  width="16"
                                  height="16"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.6"
                                  aria-hidden="true"
                                >
                                  <path d="M3 6h18" />
                                  <path d="M8 6V4h8v2" />
                                  <path d="M19 6l-1 14H6L5 6" />
                                  <path d="M10 11v6M14 11v6" />
                                </svg>
                              </button>
                            </div>
                          </td>

                          <td className="px-5 py-5 text-right text-[15px] font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                            {FORMAT_VND(item.lineTotalVnd)}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <PaginationBar
                  page={cartPagination.page}
                  totalPages={cartPagination.totalPages}
                  totalItems={cartPagination.totalItems}
                  pageSize={cartPagination.pageSize}
                  pageSizeOptions={[10, 20, 50]}
                  itemLabel="sản phẩm trong giỏ"
                  compact
                  scrollTargetRef={cartItemsRef}
                  ariaLabel="Phân trang giỏ hàng"
                  onPageChange={cartPagination.setPage}
                  onPageSizeChange={cartPagination.setPageSize}
                />
              </div>

              {/* Bottom Grid: Trust Commitments Left + YaMe Estimated Summary Right */}
              <div className="grid grid-cols-1 items-start gap-8 pt-2 lg:grid-cols-12">
                <div
                  data-testid="cart-trust-badges"
                  className="grid grid-cols-2 gap-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 text-[12px] text-[#666660] sm:grid-cols-4 lg:col-span-7"
                >
                  <div className="space-y-1">
                    <p className="font-semibold text-[#111111]">Miễn phí ship*</p>
                    <p>Hỗ trợ giao tiêu chuẩn toàn quốc</p>
                  </div>
                  <div className="space-y-1">
                    <p className="font-semibold text-[#111111]">Bảo hành 365 ngày</p>
                    <p>Sửa miễn phí đường may &amp; phụ liệu</p>
                  </div>
                  <div className="space-y-1">
                    <p className="font-semibold text-[#111111]">Đổi trả 14 ngày</p>
                    <p>Đổi size/mẫu linh hoạt tận nơi</p>
                  </div>
                  <div className="space-y-1">
                    <p className="font-semibold text-[#111111]">COD đồng kiểm</p>
                    <p>Kiểm tra hàng trước khi nhận</p>
                  </div>
                </div>

                <aside className="space-y-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 lg:col-span-5">
                  <div className="space-y-2 text-[13px] text-[#666660]">
                    <div className="flex items-center justify-between gap-2">
                      <span>Tổng số lượng</span>
                      <span className="font-medium whitespace-nowrap tabular-nums text-[#111111]">
                        {cart.totalQty} sản phẩm
                      </span>
                    </div>
                    {cart.comboDiscountVnd > 0 ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span>Tạm tính</span>
                          <span className="whitespace-nowrap tabular-nums text-[#111111]">
                            {FORMAT_VND(cart.subtotalVnd)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 font-medium text-[#15803D]">
                          <span>Ưu đãi Combo (−{cart.comboDiscountPct}%)</span>
                          <span className="whitespace-nowrap tabular-nums">
                            −{FORMAT_VND(cart.comboDiscountVnd)}
                          </span>
                        </div>
                      </>
                    ) : null}
                    <div className="flex items-baseline justify-between gap-3 border-t border-[#E5E5E3] pt-3 text-[#111111]">
                      <span className="text-[15px] font-medium">
                        Tổng số tiền ước tính
                      </span>
                      <span className="text-[20px] font-bold whitespace-nowrap tabular-nums text-[#111111]">
                        {FORMAT_VND(cart.totalVnd)}
                      </span>
                    </div>
                  </div>

                  <p className="text-[12px] leading-relaxed text-[#666660]">
                    Nhập mã giảm giá (nếu có) và tính phí vận chuyển ở bước thanh toán.
                  </p>

                  <label className="flex cursor-pointer items-start gap-2.5 text-[12px] leading-relaxed text-[#202020]">
                    <input
                      type="checkbox"
                      checked={agreedTerms}
                      onChange={(e) => {
                        setAgreedTerms(e.target.checked);
                        if (e.target.checked) setTermsError(false);
                      }}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded-none border border-[#202020] accent-[#1C2024]"
                    />
                    <span>
                      Tôi đồng ý với điều khoản mua hàng và chính sách bảo mật thông tin của TryVibe.
                    </span>
                  </label>

                  {termsError ? (
                    <p role="alert" className="text-[12px] font-medium text-[#C81E1E]">
                      Vui lòng chọn đồng ý điều khoản mua hàng trước khi thanh toán.
                    </p>
                  ) : null}

                  {belowMinOnlineOrder ? (
                    <div
                      role="alert"
                      data-testid="cart-min-order-guard"
                      className="rounded-none border border-[#C81E1E]/35 bg-[#FEF2F2] p-3 text-[12px] leading-relaxed text-[#C81E1E]"
                    >
                      Đơn trực tuyến cần đạt tối thiểu{' '}
                      <strong className="tabular-nums">
                        {FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)}
                      </strong>
                      . Mua thêm{' '}
                      <strong className="tabular-nums">
                        {FORMAT_VND(missingToMinOrderVnd)}
                      </strong>{' '}
                      để mở khóa thanh toán &amp; 100% Miễn phí ship.
                    </div>
                  ) : null}

                  <button
                    type="button"
                    disabled={belowMinOnlineOrder}
                    onClick={handleProceedCheckout}
                    className="flex h-[47px] w-full cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-6 text-[14px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {belowMinOnlineOrder
                      ? `Cần tối thiểu ${FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)}`
                      : 'Thanh toán'}
                  </button>
                </aside>
              </div>
            </div>
          )}
        </div>
      </div>
    </InnerPageFrame>
  );
}
