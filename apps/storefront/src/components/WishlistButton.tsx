'use client';

import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import {
  apiFetch,
  getStoredSession,
  subscribeSession,
} from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { emitPixelEvent } from '@/lib/attribution';

interface WishlistRecord {
  productId?: string;
  product_id?: string;
  product?: { id?: string };
}

let cachedToken: string | null = null;
let wishlistIds = new Set<string>();
let inFlightLoad: Promise<void> | null = null;
const wishlistListeners = new Set<() => void>();

function notifyWishlistListeners(): void {
  wishlistListeners.forEach((fn) => fn());
}

function extractWishlistIds(payload: unknown): string[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? ((payload as { items?: unknown[]; wishlist?: unknown[] }).items ??
        (payload as { wishlist?: unknown[] }).wishlist ??
        [])
      : [];
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const row of list) {
    const rec = row as WishlistRecord;
    const pid = rec?.productId || rec?.product_id || rec?.product?.id;
    if (typeof pid === 'string' && pid.trim()) {
      ids.push(pid.trim());
    }
  }
  return ids;
}

export function invalidateWishlistCache(): void {
  cachedToken = null;
  wishlistIds = new Set<string>();
  inFlightLoad = null;
  notifyWishlistListeners();
}

export async function ensureWishlistLoaded(): Promise<void> {
  const session = getStoredSession();
  const token = session?.accessToken ?? null;
  if (!token) {
    if (cachedToken !== null || wishlistIds.size > 0) {
      cachedToken = null;
      wishlistIds = new Set<string>();
      notifyWishlistListeners();
    }
    return;
  }

  if (cachedToken === token) {
    return;
  }

  if (inFlightLoad) {
    return inFlightLoad;
  }

  inFlightLoad = (async () => {
    try {
      const res = await apiFetch<unknown>('/bff/v1/customers/me/wishlist', {
        timeoutMs: 5000,
      });
      if (res.ok && res.data) {
        cachedToken = token;
        wishlistIds = new Set(extractWishlistIds(res.data));
        notifyWishlistListeners();
      }
    } finally {
      inFlightLoad = null;
    }
  })();

  return inFlightLoad;
}

export function useWishlistIds(): Set<string> {
  const [, setVersion] = useState(0);

  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    wishlistListeners.add(bump);
    void ensureWishlistLoaded();

    const unsubSession = subscribeSession(() => {
      const token = getStoredSession()?.accessToken ?? null;
      if (!token) {
        invalidateWishlistCache();
      } else if (token !== cachedToken) {
        void ensureWishlistLoaded();
      }
    });

    return () => {
      wishlistListeners.delete(bump);
      unsubSession();
    };
  }, []);

  return wishlistIds;
}

export interface WishlistButtonProps {
  productId: string;
  preferredSkuId?: string;
  variantId?: string;
  productName?: string;
  priceVnd?: number;
  variant?: 'icon' | 'pill';
  className?: string;
  onGuestClick?: () => void;
}

export function WishlistButton({
  productId,
  preferredSkuId,
  variantId,
  productName,
  priceVnd,
  variant = 'icon',
  className = '',
  onGuestClick,
}: WishlistButtonProps) {
  const savedSet = useWishlistIds();
  const isSaved = savedSet.has(productId);
  const [busy, setBusy] = useState(false);

  const handleClick = useCallback(
    async (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();

      if (busy) return;
      const session = getStoredSession();
      if (!session?.accessToken) {
        requireStorefrontAuthForService({
          type: 'TOGGLE_WISHLIST',
          productId,
          ...(preferredSkuId ? { preferredSkuId } : {}),
          ...(variantId ? { variantId } : {}),
          ...(productName ? { productTitle: productName } : {}),
          ...(typeof priceVnd === 'number' && priceVnd >= 0
            ? { priceVnd: Math.round(priceVnd) }
            : {}),
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        onGuestClick?.();
        return;
      }

      setBusy(true);

      if (isSaved) {
        const res = await apiFetch<unknown>(
          `/bff/v1/customers/me/wishlist/${encodeURIComponent(productId)}`,
          { method: 'DELETE' },
        );
        if (res.ok) {
          const next = new Set(wishlistIds);
          next.delete(productId);
          wishlistIds = next;
          notifyWishlistListeners();
          showAtelierToast(
            productName
              ? `Đã bỏ "${productName}" khỏi danh sách Yêu thích.`
              : 'Đã bỏ khỏi danh sách Yêu thích.',
            'gold',
          );
        } else {
          showAtelierToast(
            res.error?.message || 'Chưa thể cập nhật danh sách Yêu thích.',
            'error',
          );
        }
      } else {
        const res = await apiFetch<unknown>('/bff/v1/customers/me/wishlist', {
          method: 'POST',
          body: JSON.stringify({
            productId,
            ...(preferredSkuId ? { preferredSkuId } : {}),
            ...(variantId ? { variantId } : {}),
            ...(typeof priceVnd === 'number' && priceVnd >= 0
              ? { priceAtSaveVnd: Math.round(priceVnd) }
              : {}),
          }),
        });
        if (res.ok) {
          const next = new Set(wishlistIds);
          next.add(productId);
          wishlistIds = next;
          notifyWishlistListeners();
          showAtelierToast(
            productName
              ? `Đã lưu "${productName}" vào Yêu thích.`
              : 'Đã lưu thiết kế vào danh sách Yêu thích.',
            'success',
          );
          void emitPixelEvent({
            eventName: 'AddToWishlist',
            productIds: [productId],
            ...(typeof priceVnd === 'number' ? { valueVnd: priceVnd } : {}),
          });
        } else {
          showAtelierToast(
            res.error?.message || 'Chưa thể lưu vào danh sách Yêu thích.',
            'error',
          );
        }
      }

      setBusy(false);
    },
    [busy, isSaved, onGuestClick, preferredSkuId, priceVnd, productId, productName, variantId],
  );

  const heartSvg = (
    <svg
      width={variant === 'icon' ? 15 : 16}
      height={variant === 'icon' ? 15 : 16}
      viewBox="0 0 24 24"
      fill={isSaved ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19.5 12.572 12 20l-7.5-7.428A5 5 0 1 1 12 6.006a5 5 0 1 1 7.5 6.566Z" />
    </svg>
  );

  if (variant === 'pill') {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={(e) => void handleClick(e)}
        aria-pressed={isSaved}
        aria-label={isSaved ? 'Bỏ khỏi danh sách Yêu thích' : 'Lưu vào danh sách Yêu thích'}
        data-testid="pdp-wishlist-btn"
        className={`inline-flex items-center justify-center gap-2 rounded-full border px-4 py-2.5 text-xs font-medium transition-colors disabled:opacity-50 ${
          isSaved
            ? 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]'
            : 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#1C1410] hover:border-[#8A672C]'
        } ${className}`}
      >
        {heartSvg}
        <span>{isSaved ? 'Đã Yêu thích' : 'Yêu thích'}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={busy}
      onClick={(e) => void handleClick(e)}
      aria-pressed={isSaved}
      aria-label={
        isSaved
          ? `Bỏ ${productName || 'sản phẩm'} khỏi Yêu thích`
          : `Lưu ${productName || 'sản phẩm'} vào Yêu thích`
      }
      title={isSaved ? 'Đã lưu Yêu thích' : 'Lưu Yêu thích'}
      data-testid={`wishlist-heart-${productId}`}
      className={`inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border backdrop-blur-sm transition-all disabled:opacity-50 ${
        isSaved
          ? 'border-[#8B2E2E]/40 bg-[#FFF5F4]/95 text-[#8B2E2E] shadow-sm'
          : 'border-[#B08A4A]/45 bg-[#FBF7EF]/90 text-[#1C1410] hover:border-[#1C1410] hover:bg-white'
      } ${className}`}
    >
      {heartSvg}
    </button>
  );
}
