'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import {
  BRAND_IDENTITY,
  TryOnMode,
  type CartDto,
  type ProductSpuDto,
  type StorefrontBootstrapDto,
} from '@atelier/contracts';
import { useMotionState } from '@atelier/motion-kit';
import { PwaInstallBanner } from '@/components/pwa/PwaInstallBanner';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import {
  OPEN_STYLIST_CHAT_EVENT,
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { extractProductArray } from '@/lib/catalog-data';
import {
  emitCartUpdated,
  onCartUpdated,
  onOpenQuickBag,
  onOpenVirtualTryOn,
  refreshCartCount,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';
import { YaMeCartDrawer } from './YaMeCartDrawer';

const StorefrontChatDrawer = dynamic(
  () =>
    import('@/components/chat/StorefrontChatDrawer').then(
      (m) => m.StorefrontChatDrawer,
    ),
  { ssr: false, loading: () => null },
);

const VirtualTryOnModal = dynamic(
  () =>
    import('@/features/virtual-tryon/VirtualTryOnModal').then(
      (m) => m.VirtualTryOnModal,
    ),
  { ssr: false, loading: () => null },
);

const FloatingTryOnPiP = dynamic(
  () =>
    import('@/features/virtual-tryon/FloatingTryOnPiP').then(
      (m) => m.FloatingTryOnPiP,
    ),
  { ssr: false, loading: () => null },
);

const HIDE_CHAT_FAB_ROUTES = [
  '/dang-nhap',
  '/dang-ky',
  '/quen-mat-khau',
  '/dat-lai-mat-khau',
  '/thanh-toan',
  '/phoi-do',
  '/offline',
] as const;

const SUPPRESS_AUTO_CART_DRAWER_ROUTES = [
  '/gio-hang',
  '/thanh-toan',
  '/dang-nhap',
  '/dang-ky',
  '/thu-do-ai',
] as const;

const SUPPRESS_PWA_BANNER_ROUTES = [
  '/don-hang',
  '/tra-cuu-don-hang',
  '/thanh-toan',
  '/bien-lai',
  '/gio-hang',
] as const;

const STUDIO_VIEWPORT_CHANGE_EVENT = 'tryvibe:studio-viewport-change';

export function StorefrontShellOverlays() {
  const pathname = usePathname();
  const hideChatFabOnRoute = Boolean(
    pathname &&
      HIDE_CHAT_FAB_ROUTES.some(
        (route) => pathname === route || pathname.startsWith(`${route}/`),
      ),
  );
  const suppressPwaOnRoute = Boolean(
    pathname &&
      SUPPRESS_PWA_BANNER_ROUTES.some(
        (route) => pathname === route || pathname.startsWith(`${route}/`),
      ),
  );
  const { introActive } = useMotionState();
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);

  const [bagOpen, setBagOpen] = useState(false);
  const [quickProduct, setQuickProduct] = useState<ProductSpuDto | null>(null);
  const lastKnownCartQtyRef = useRef<number | null>(null);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const [tryOnOpen, setTryOnOpen] = useState(false);
  const tryOnOpenRef = useRef(false);
  tryOnOpenRef.current = tryOnOpen;
  const [tryOnOpts, setTryOnOpts] = useState<OpenTryOnOptions>({
    mode: TryOnMode.SINGLE,
  });

  const [chatOpen, setChatOpen] = useState(false);
  const [chatEverOpened, setChatEverOpened] = useState(false);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [isOutfitStudioActive, setIsOutfitStudioActive] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return undefined;
    }
    const syncStudioActive = () => {
      setIsOutfitStudioActive(
        document.documentElement.dataset.studioActive === 'true',
      );
    };
    const handleStudioViewportChange = (event: Event) => {
      const detail = (event as CustomEvent<{ active?: boolean } | null>).detail;
      if (typeof detail?.active === 'boolean') {
        setIsOutfitStudioActive(detail.active);
        return;
      }
      syncStudioActive();
    };
    syncStudioActive();
    window.addEventListener(
      STUDIO_VIEWPORT_CHANGE_EVENT,
      handleStudioViewportChange,
    );
    return () => {
      window.removeEventListener(
        STUDIO_VIEWPORT_CHANGE_EVENT,
        handleStudioViewportChange,
      );
    };
  }, [pathname]);

  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) {
      setCameraActive(pathname?.startsWith('/thu-do-ai') ?? false);
      return undefined;
    }
    const syncCameraActive = () => {
      const bodyActive =
        document.body.dataset.cameraActive === 'true' ||
        document.body.classList.contains('camera-active');
      setCameraActive(bodyActive || Boolean(pathname?.startsWith('/thu-do-ai')));
    };
    syncCameraActive();
    const observer = new MutationObserver(syncCameraActive);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-camera-active', 'class'],
    });
    return () => observer.disconnect();
  }, [pathname]);

  // Seed initial cart qty quietly so subsequent add-to-cart increases can open the drawer
  useEffect(() => {
    if (!getStoredSession()?.accessToken) {
      lastKnownCartQtyRef.current = 0;
      return;
    }
    void apiFetch<CartDto>('/bff/v1/storefront/cart', {
      skipAuthRefresh: true,
      timeoutMs: 4000,
    }).then((res) => {
      if (res.ok && res.data && typeof res.data.totalQty === 'number') {
        if (lastKnownCartQtyRef.current === null) {
          lastKnownCartQtyRef.current = res.data.totalQty;
        }
      } else if (lastKnownCartQtyRef.current === null) {
        lastKnownCartQtyRef.current = 0;
      }
    });
  }, []);

  useEffect(() => {
    const offBag = onOpenQuickBag((detail) => {
      if (!getStoredSession()?.accessToken) {
        requireStorefrontAuthForService({
          type: 'OPEN_CART_DRAWER',
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }
      setQuickProduct(detail.quickProduct ?? null);
      setTryOnOpen(false);
      setChatOpen(false);
      setBagOpen(true);
    });

    const offCartUpdated = onCartUpdated((cart) => {
      const nextQty = typeof cart?.totalQty === 'number' ? cart.totalQty : 0;
      const prevQty = lastKnownCartQtyRef.current;
      lastKnownCartQtyRef.current = nextQty;

      const curPath = pathnameRef.current ?? '';
      const suppressed = SUPPRESS_AUTO_CART_DRAWER_ROUTES.some(
        (route) => curPath === route || curPath.startsWith(`${route}/`),
      );
      if (
        prevQty !== null &&
        nextQty > prevQty &&
        !suppressed &&
        !tryOnOpenRef.current &&
        Boolean(getStoredSession()?.accessToken)
      ) {
        setChatOpen(false);
        setBagOpen(true);
      }
    });

    const offTryOn = onOpenVirtualTryOn((opts) => {
      if (!getStoredSession()?.accessToken) {
        const firstOutfitWearable =
          opts.outfitTryOnPayload?.wearableGarments?.[0] ?? null;
        const primaryGarment =
          opts.onePiece ??
          opts.upper ??
          opts.lower ??
          opts.outerwear ??
          (firstOutfitWearable
            ? {
                productId: firstOutfitWearable.productId,
                skuId: firstOutfitWearable.skuId ?? undefined,
                productName: firstOutfitWearable.title,
                imageUrl: firstOutfitWearable.garmentImageUrl,
              }
            : null);
        const lineCtx = opts.lineContext ?? null;
        requireStorefrontAuthForService({
          type: 'OPEN_TRYON',
          productId: primaryGarment?.productId,
          variantId: primaryGarment?.variantId,
          skuId: primaryGarment?.skuId,
          garmentImageUrl: primaryGarment?.imageUrl ?? undefined,
          productTitle:
            lineCtx?.productLineName || primaryGarment?.productName,
          productLineId: lineCtx?.productLineId,
          productLineSlug: lineCtx?.productLineSlug,
          brandSlug: lineCtx?.brandSlug,
          productLineName: lineCtx?.productLineName,
          lineProductIds: lineCtx?.lineProductIds,
          mode: 'MODAL',
          tryOnOptions: opts as unknown as Record<string, unknown>,
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }
      const hasMultiOutfit =
        (opts.outfitTryOnPayload?.wearableGarments?.length ?? 0) >= 2;
      setTryOnOpts({
        mode:
          opts.mode ??
          (hasMultiOutfit ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE),
        upper: opts.upper ?? null,
        lower: opts.lower ?? null,
        onePiece: opts.onePiece ?? null,
        outerwear: opts.outerwear ?? null,
        accessory: opts.accessory ?? null,
        lineContext: opts.lineContext ?? null,
        outfitTryOnPayload: opts.outfitTryOnPayload ?? null,
      });
      setBagOpen(false);
      setChatOpen(false);
      setTryOnOpen(true);
    });

    const handleOpenStylistChat = (event: Event) => {
      const detail = (event as CustomEvent<{ initialPrompt?: string }>).detail;
      const initialPrompt =
        typeof detail?.initialPrompt === 'string' && detail.initialPrompt.trim().length > 0
          ? detail.initialPrompt.trim()
          : null;
      if (initialPrompt) setPendingChatPrompt(initialPrompt);
      setBagOpen(false);
      setTryOnOpen(false);
      setChatEverOpened(true);
      setChatOpen(true);
    };

    const unsubSession = subscribeSession(() => {
      if (!getStoredSession()?.accessToken) {
        lastKnownCartQtyRef.current = 0;
        setBagOpen(false);
        setTryOnOpen(false);
      }
    });

    window.addEventListener(OPEN_STYLIST_CHAT_EVENT, handleOpenStylistChat);
    return () => {
      offBag();
      offCartUpdated();
      offTryOn();
      unsubSession();
      window.removeEventListener(OPEN_STYLIST_CHAT_EVENT, handleOpenStylistChat);
    };
  }, []);

  useEffect(() => {
    if (catalogLoaded || (!tryOnOpen && !chatOpen)) return;

    let cancelled = false;
    void Promise.allSettled([
      apiFetch<StorefrontBootstrapDto>('/bff/v1/storefront/bootstrap?compact=1', {
        skipAuthRefresh: true,
        timeoutMs: 3500,
      }),
      apiFetch<unknown>('/bff/v1/storefront/products?limit=24', {
        skipAuthRefresh: true,
        timeoutMs: 3500,
      }),
    ])
      .then(([bootSettled, listSettled]) => {
        if (cancelled) return;
        const bootRes = bootSettled.status === 'fulfilled' ? bootSettled.value : null;
        const listRes = listSettled.status === 'fulfilled' ? listSettled.value : null;
        const listProducts = listRes?.ok ? extractProductArray(listRes.data) : [];
        if (listProducts.length > 0) {
          setProducts(listProducts);
        } else if (bootRes?.ok && bootRes.data?.featuredProducts?.length) {
          setProducts(bootRes.data.featuredProducts);
        }
        setCatalogLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setCatalogLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [tryOnOpen, chatOpen, catalogLoaded]);

  const handleCartChange = (cart: CartDto | null) => {
    if (cart) {
      lastKnownCartQtyRef.current = cart.totalQty;
      emitCartUpdated(cart);
    } else {
      refreshCartCount();
    }
  };

  const handleAddedFromTryOn = (cart?: CartDto | null) => {
    if (cart) {
      lastKnownCartQtyRef.current = cart.totalQty;
      emitCartUpdated(cart);
    } else {
      refreshCartCount();
    }
    setTryOnOpen(false);
    setQuickProduct(null);
    setBagOpen(true);
  };

  // Hide chat completely while YaMeCartDrawer (z-[120]) is open so nothing overlaps Thanh toán
  const chatHidden = bagOpen || tryOnOpen || cameraActive || introActive;
  const chatTriggerHidden = bagOpen || hideChatFabOnRoute || isOutfitStudioActive;

  return (
    <>
      <YaMeCartDrawer
        open={bagOpen}
        onClose={() => {
          setBagOpen(false);
          setQuickProduct(null);
        }}
        quickProduct={quickProduct}
        onClearQuickProduct={() => setQuickProduct(null)}
        onCartChange={handleCartChange}
      />

      {tryOnOpen ? (
        <VirtualTryOnModal
          open={tryOnOpen}
          onClose={() => setTryOnOpen(false)}
          onMinimizeToPip={() => setTryOnOpen(false)}
          initialMode={tryOnOpts.mode ?? TryOnMode.SINGLE}
          initialUpper={tryOnOpts.upper ?? null}
          initialLower={tryOnOpts.lower ?? null}
          initialOnePiece={tryOnOpts.onePiece ?? null}
          initialOuterwear={tryOnOpts.outerwear ?? null}
          lineContext={tryOnOpts.lineContext ?? null}
          outfitTryOnPayload={tryOnOpts.outfitTryOnPayload ?? null}
          products={products}
          onAddedToBag={handleAddedFromTryOn}
        />
      ) : null}

      <FloatingTryOnPiP
        hidden={
          bagOpen ||
          tryOnOpen ||
          introActive ||
          Boolean(pathname?.startsWith('/thu-do-ai'))
        }
        onExpandToModal={(opts) => {
          if (!getStoredSession()?.accessToken) {
            requireStorefrontAuthForService({
              type: 'OPEN_TRYON',
              mode: 'MODAL',
              tryOnOptions: opts as unknown as Record<string, unknown>,
              returnPath: getCurrentReturnPath(),
              createdAt: Date.now(),
            });
            return;
          }
          setTryOnOpts({
            mode: opts.mode ?? TryOnMode.SINGLE,
            upper: opts.upper ?? null,
            lower: opts.lower ?? null,
            onePiece: opts.onePiece ?? null,
            outerwear: opts.outerwear ?? null,
            accessory: opts.accessory ?? null,
            lineContext: opts.lineContext ?? null,
            outfitTryOnPayload: opts.outfitTryOnPayload ?? null,
          });
          setBagOpen(false);
          setChatOpen(false);
          setTryOnOpen(true);
        }}
      />

      {chatOpen || chatEverOpened ? (
        <StorefrontChatDrawer
          open={chatOpen}
          onOpenChange={(nextOpen) => {
            if (nextOpen) {
              setBagOpen(false);
              setChatEverOpened(true);
            }
            setChatOpen(nextOpen);
          }}
          hidden={chatHidden}
          hideTrigger={chatTriggerHidden}
          products={products}
          initialPrompt={pendingChatPrompt}
          onConsumeInitialPrompt={() => setPendingChatPrompt(null)}
        />
      ) : !chatHidden && !chatTriggerHidden ? (
        <button
          type="button"
          data-testid="storefront-chat-trigger"
          aria-label={`Mở ${BRAND_IDENTITY.aiAssistantName}`}
          aria-expanded={false}
          onClick={() => {
            setBagOpen(false);
            setChatEverOpened(true);
            setChatOpen(true);
          }}
          className="fixed right-3.5 bottom-[calc(70px+var(--safe-bottom,0px))] z-[89] inline-flex cursor-pointer items-center gap-2 rounded-none border border-white/15 bg-[#1C2024] px-3 py-2 text-[11px] font-medium text-[#FFFFFF] shadow-md transition-colors hover:bg-[#000000] sm:right-5 sm:gap-2.5 sm:px-4 sm:py-2.5 sm:text-xs min-[1025px]:right-6 min-[1025px]:bottom-6"
        >
          <svg
            className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            aria-hidden="true"
          >
            <path d="M12 3l1.9 5.3L19 10.2l-5.1 1.9L12 17.5l-1.9-5.4L5 10.2l5.1-1.9L12 3z" />
          </svg>
          <span className="text-[11px] font-medium tracking-wide text-[#FFFFFF] sm:text-[12px]">
            Tư vấn Thời trang
          </span>
        </button>
      ) : null}

      <PwaInstallBanner
        hidden={
          tryOnOpen ||
          cameraActive ||
          introActive ||
          bagOpen ||
          chatOpen ||
          hideChatFabOnRoute ||
          suppressPwaOnRoute ||
          isOutfitStudioActive
        }
      />
    </>
  );
}
