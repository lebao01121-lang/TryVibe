import type { CartDto, OrderDTO } from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  refreshCartCount,
} from '@/lib/storefront-actions';

interface ReorderResponseShape {
  cart?: CartDto | null;
  addedCount?: number;
  items?: Array<{
    skuId: string;
    productId?: string;
    variantId?: string;
    qty?: number;
    available?: boolean;
  }>;
  unavailableItems?: Array<{
    skuId?: string;
    productName?: string;
    sizeCode?: string;
    reason?: string;
  }>;
  totalQty?: number;
}

/**
 * Executes 1-Click Reorder (`POST /bff/v1/customers/me/orders/:code/reorder`),
 * ensures items are synchronized into the active shopping cart, and opens QuickBagDrawer.
 */
export async function executeOneClickReorder(
  orderCode: string,
  fallbackOrderItems?: OrderDTO['items'],
): Promise<{ ok: boolean; message: string }> {
  const session = getStoredSession();

  if (!session?.accessToken) {
    if (fallbackOrderItems && fallbackOrderItems.length > 0) {
      const first = fallbackOrderItems[0]!;
      requireStorefrontAuthForService(
        fallbackOrderItems.length === 1
          ? {
              type: 'ADD_TO_CART',
              productId: first.productId,
              skuId: first.skuId,
              sizeCode: first.sizeCode ?? undefined,
              quantity: Math.max(1, first.qty),
              productTitle: first.productName ?? `Đơn hàng #${orderCode}`,
              openCartDrawer: true,
              returnPath: getCurrentReturnPath(),
              createdAt: Date.now(),
            }
          : {
              type: 'ADD_OUTFIT_BUNDLE',
              items: fallbackOrderItems.map((item) => ({
                skuId: item.skuId,
                productId: item.productId,
                qty: Math.max(1, item.qty),
                fromAiTryon: false,
              })),
              productTitle: `Mua lại đơn hàng #${orderCode}`,
              openCartDrawer: true,
              returnPath: getCurrentReturnPath(),
              createdAt: Date.now(),
            },
      );
    } else {
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
    }
    return {
      ok: false,
      message: 'Vui lòng đăng nhập tài khoản TryVibe để sử dụng tính năng Mua lại.',
    };
  }

  if (session?.accessToken) {
    const res = await apiFetch<ReorderResponseShape>(
      `/bff/v1/customers/me/orders/${encodeURIComponent(orderCode)}/reorder`,
      {
        method: 'POST',
        timeoutMs: 12_000,
      },
    );

    if (res.ok && res.data) {
      const payload = res.data;
      const unavailable = Array.isArray(payload.unavailableItems)
        ? payload.unavailableItems
        : [];

      // Case A: BFF already mutated cart and returned CartDto directly or nested in `.cart`
      if (payload.cart && typeof payload.cart.totalQty === 'number') {
        emitCartUpdated(payload.cart);
        const msg =
          unavailable.length > 0
            ? `Đã thêm lại các thiết kế còn hàng từ đơn #${orderCode} (${unavailable.length} mẫu tạm hết hàng).`
            : `Đã thêm lại toàn bộ thiết kế từ đơn #${orderCode} vào giỏ hàng!`;
        showAtelierToast(msg, unavailable.length > 0 ? 'warning' : 'success');
        openQuickBagDrawer(null);
        return { ok: true, message: msg };
      }

      if (typeof payload.totalQty === 'number' && !Array.isArray(payload.unavailableItems)) {
        emitCartUpdated(payload as unknown as CartDto);
        const msg = `Đã thêm lại sản phẩm từ đơn #${orderCode} vào giỏ hàng!`;
        showAtelierToast(msg, 'success');
        openQuickBagDrawer(null);
        return { ok: true, message: msg };
      }

      // Case B: Service returned reorder item list -> push available items into active cart
      const toAdd = Array.isArray(payload.items)
        ? payload.items.filter((it) => it && it.skuId && it.available !== false)
        : [];

      let lastCart: CartDto | null = null;
      let addedCount = 0;

      for (const item of toAdd) {
        const addRes = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
          method: 'POST',
          body: JSON.stringify({
            skuId: item.skuId,
            ...(item.productId ? { productId: item.productId } : {}),
            ...(item.variantId ? { variantId: item.variantId } : {}),
            qty: Math.max(1, item.qty ?? 1),
            fromAiTryon: false,
          }),
        });
        if (addRes.ok && addRes.data) {
          lastCart = addRes.data;
          addedCount += 1;
        }
      }

      if (lastCart) {
        emitCartUpdated(lastCart);
      } else {
        refreshCartCount();
      }

      if (addedCount > 0 || (payload.addedCount ?? 0) > 0) {
        const msg =
          unavailable.length > 0
            ? `Đã thêm ${addedCount || payload.addedCount} sản phẩm từ đơn #${orderCode} vào giỏ (${unavailable.length} mẫu tạm hết hàng).`
            : `Đã thêm lại thiết kế từ đơn #${orderCode} vào giỏ hàng!`;
        showAtelierToast(msg, unavailable.length > 0 ? 'warning' : 'success');
        openQuickBagDrawer(null);
        return { ok: true, message: msg };
      }

      if (unavailable.length > 0) {
        const msg = `Các thiết kế trong đơn #${orderCode} hiện đang tạm hết hàng tại xưởng.`;
        showAtelierToast(msg, 'warning');
        return { ok: false, message: msg };
      }
    }
  }

  const failMsg =
    'Không thể thêm lại sản phẩm từ đơn hàng này. Vui lòng thử lại sau.';
  showAtelierToast(failMsg, 'error');
  return { ok: false, message: failMsg };
}
