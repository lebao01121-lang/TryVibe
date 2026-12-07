'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  TryOnMode,
  type CartDto,
  type PackagingOptionDto,
  type ProductSpuDto,
  type StorefrontBootstrapDto,
} from '@atelier/contracts';
import { useMotionState } from '@atelier/motion-kit';
import { StorefrontChatDrawer } from '@/components/chat/StorefrontChatDrawer';
import { QuickBagDrawer } from '@/features/drawer-bag/QuickBagDrawer';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import {
  OPEN_STYLIST_CHAT_EVENT,
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { extractProductArray } from '@/lib/catalog-data';
import {
  emitCartUpdated,
  onOpenQuickBag,
  onOpenVirtualTryOn,
  refreshCartCount,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';

const VirtualTryOnModal = dynamic(
  () =>
    import('@/features/virtual-tryon/VirtualTryOnModal').then(
      (m) => m.VirtualTryOnModal,
    ),
  {
    ssr: false,
    loading: () => null,
  },
);

const FloatingTryOnPiP = dynamic(
  () =>
    import('@/features/virtual-tryon/FloatingTryOnPiP').then(
      (m) => m.FloatingTryOnPiP,
    ),
  {
    ssr: false,
    loading: () => null,
  },
);

const HIDE_CHAT_FAB_ROUTES = [
  '/dang-nhap',
  '/dang-ky',
  '/quen-mat-khau',
  '/dat-lai-mat-khau',
  '/thanh-toan',
] as const;

export function StorefrontShellOverlays() {
  const pathname = usePathname();
  const hideChatFabOnRoute = Boolean(
    pathname &&
      HIDE_CHAT_FAB_ROUTES.some(
        (route) => pathname === route || pathname.startsWith(`${route}/`),
      ),
  );
  const { introActive } = useMotionState();
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [packagingOptions, setPackagingOptions] = useState<PackagingOptionDto[]>(
    [],
  );
  const [catalogLoaded, setCatalogLoaded] = useState(false);

  // Global QuickBagDrawer state
  const [bagOpen, setBagOpen] = useState(false);
  const [quickProduct, setQuickProduct] = useState<ProductSpuDto | null>(null);

  // Global VirtualTryOnModal state
  const [tryOnOpen, setTryOnOpen] = useState(false);
  const [tryOnOpts, setTryOnOpts] = useState<OpenTryOnOptions>({
    mode: TryOnMode.SINGLE,
  });

  // Global Customer Stylist Chat Drawer state + Camera Active guard
  const [chatOpen, setChatOpen] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) {
      setCameraActive(pathname?.startsWith('/thu-do-ai') ?? false);
      return undefined;
    }

    const syncCameraActive = () => {
      const bodyActive =
        document.body.dataset.cameraActive === 'true' ||
        document.body.classList.contains('camera-active');
      const isTryOnRoute = Boolean(pathname?.startsWith('/thu-do-ai'));
      setCameraActive(bodyActive || isTryOnRoute);
    };

    syncCameraActive();

    const observer = new MutationObserver(syncCameraActive);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-camera-active', 'class'],
    });

    return () => {
      observer.disconnect();
    };
  }, [pathname]);

  // Subscribe to global custom events from SiteHeader, PDP, OutfitStudio, etc.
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

    const offTryOn = onOpenVirtualTryOn((opts) => {
      if (!getStoredSession()?.accessToken) {
        const primaryGarment =
          opts.onePiece ?? opts.upper ?? opts.lower ?? opts.outerwear ?? null;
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
      setTryOnOpts({
        mode: opts.mode ?? TryOnMode.SINGLE,
        upper: opts.upper ?? null,
        lower: opts.lower ?? null,
        onePiece: opts.onePiece ?? null,
        outerwear: opts.outerwear ?? null,
        accessory: opts.accessory ?? null,
        lineContext: opts.lineContext ?? null,
      });
      setBagOpen(false);
      setChatOpen(false);
      setTryOnOpen(true);
    });

    const handleOpenStylistChat = () => {
      if (!getStoredSession()?.accessToken) {
        requireStorefrontAuthForService({
          type: 'OPEN_STYLIST_CHAT',
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }
      setBagOpen(false);
      setTryOnOpen(false);
      setChatOpen(true);
    };

    const unsubSession = subscribeSession(() => {
      if (!getStoredSession()?.accessToken) {
        setBagOpen(false);
        setTryOnOpen(false);
        setChatOpen(false);
      }
    });

    window.addEventListener(OPEN_STYLIST_CHAT_EVENT, handleOpenStylistChat);

    return () => {
      offBag();
      offTryOn();
      unsubSession();
      window.removeEventListener(OPEN_STYLIST_CHAT_EVENT, handleOpenStylistChat);
    };
  }, []);

  // Hydrate live BFF products & packaging options on demand when overlays open
  useEffect(() => {
    if (catalogLoaded || (!bagOpen && !tryOnOpen && !chatOpen)) return;

    let cancelled = false;
    void Promise.allSettled([
      apiFetch<StorefrontBootstrapDto>('/bff/v1/storefront/bootstrap', {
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

        if (bootRes?.ok && bootRes.data?.packagingOptions?.length) {
          setPackagingOptions(bootRes.data.packagingOptions);
        }
        const listProducts = listRes?.ok ? extractProductArray(listRes.data) : [];
        if (listProducts.length > 0) {
          setProducts(listProducts);
        } else if (bootRes?.ok && bootRes.data?.featuredProducts?.length) {
          setProducts(bootRes.data.featuredProducts);
        }
        setCatalogLoaded(true);
      })
      .catch(() => {
        if (!cancelled) {
          setCatalogLoaded(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bagOpen, tryOnOpen, chatOpen, catalogLoaded]);

  const handleCartChange = (cart: CartDto | null) => {
    if (cart) {
      emitCartUpdated(cart);
    } else {
      refreshCartCount();
    }
  };

  const handleAddedFromTryOn = (cart?: CartDto | null) => {
    if (cart) {
      emitCartUpdated(cart);
    } else {
      refreshCartCount();
    }
    setTryOnOpen(false);
    setQuickProduct(null);
    setBagOpen(true);
  };

  return (
    <>
      <QuickBagDrawer
        open={bagOpen}
        onClose={() => {
          setBagOpen(false);
          setQuickProduct(null);
        }}
        quickProduct={quickProduct}
        packagingOptions={packagingOptions}
        catalogProducts={products}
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
          products={products}
          onAddedToBag={handleAddedFromTryOn}
        />
      ) : null}

      <FloatingTryOnPiP
        hidden={tryOnOpen || introActive || Boolean(pathname?.startsWith('/thu-do-ai'))}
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
          });
          setBagOpen(false);
          setChatOpen(false);
          setTryOnOpen(true);
        }}
      />

      <StorefrontChatDrawer
        open={chatOpen}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            if (!getStoredSession()?.accessToken) {
              requireStorefrontAuthForService({
                type: 'OPEN_STYLIST_CHAT',
                returnPath: getCurrentReturnPath(),
                createdAt: Date.now(),
              });
              return;
            }
            setBagOpen(false);
          }
          setChatOpen(nextOpen);
        }}
        hidden={tryOnOpen || cameraActive || introActive}
        hideTrigger={hideChatFabOnRoute}
        products={products}
      />
    </>
  );
}
