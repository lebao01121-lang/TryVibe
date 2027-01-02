'use client';

import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  TryOnMode,
  type CartDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { invalidateWishlistCache } from '@/components/WishlistButton';
import {
  apiFetch,
  getStoredSession,
  hasStorefrontSessionHint,
  restoreSessionFromRefreshCookie,
  subscribeSession,
  syncStorefrontSessionSilently,
} from '@/lib/api-client';
import {
  AUTH_GATE_OPEN_EVENT,
  GUEST_DWELL_STORAGE_KEY,
  advanceActiveDwellState,
  applySoftOnceExtension,
  clearGuestDwellState,
  clearGuestGateCookie,
  clearPendingServiceIntent,
  consumePendingServiceIntent,
  createInitialGuestDwellState,
  dispatchModelStylingReplayReady,
  dispatchOpenStylistChat,
  getAuthGateMode,
  getEffectiveLimitSec,
  getGuestBrowseLimitSec,
  hasCsrfSessionHintCookie,
  hasGuestGateCookie,
  isAuthGateWhitelistedPath,
  isModelStylingPendingIntent,
  isSearchOrSocialCrawler,
  normalizePathname,
  purgeLegacyGuestCartStorage,
  readGuestDwellState,
  readModelStylingDraftSnapshot,
  readPendingServiceIntent,
  sanitizeCallbackPath,
  saveModelStylingDraftSnapshot,
  savePendingServiceIntent,
  setGuestGateCookie,
  writeGuestDwellState,
  type AuthGateMode,
  type AuthGateOpenRequestDetail,
  type AuthGateTriggerReason,
  type GuestDwellState,
  type ModelStylingReplayReadyDetail,
  type ModelStylingSnapshot,
  type PendingServiceIntent,
} from '@/lib/auth-gate';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  openVirtualTryOnModal,
  requestCartCountRefresh,
  type TryOnLaunchOptions,
} from '@/lib/storefront-actions';
import { AtelierAuthGateModal } from './AtelierAuthGateModal';

export interface StorefrontAuthGateContextValue {
  isAuthenticated: boolean;
  authResolved: boolean;
  elapsedSec: number;
  limitSec: number;
  gateMode: AuthGateMode;
  gateOpen: boolean;
  gateReason: AuthGateTriggerReason;
  hardLocked: boolean;
  pendingIntent: PendingServiceIntent | null;
  requireAuthForService: <T = void>(
    intent: PendingServiceIntent,
    callbackIfAuthenticated?: () => T,
  ) => T | false;
  openServiceAuthGate: (intent: PendingServiceIntent) => void;
  closeAuthGate: () => void;
  registerModelStylingSnapshotProvider: (
    provider: () => ModelStylingSnapshot | null,
  ) => () => void;
  registerModelStylingReplayHandler: (
    handler: (detail: ModelStylingReplayReadyDetail) => void,
  ) => () => void;
}

const StorefrontAuthGateContext =
  createContext<StorefrontAuthGateContextValue | null>(null);

export function useStorefrontAuthGate(): StorefrontAuthGateContextValue {
  const ctx = useContext(StorefrontAuthGateContext);
  if (!ctx) {
    throw new Error(
      'useStorefrontAuthGate must be used within <StorefrontAuthGateProvider>',
    );
  }
  return ctx;
}

export interface StorefrontAuthGateProviderProps {
  children: ReactNode;
}

const INTERACTION_THROTTLE_MS = 1000;

export function StorefrontAuthGateProvider({
  children,
}: StorefrontAuthGateProviderProps) {
  const pathname = usePathname() || '/';
  const router = useRouter();

  const baseLimitSec = useMemo(() => getGuestBrowseLimitSec(), []);
  const gateMode = useMemo(() => getAuthGateMode(), []);
  const isWhitelisted = useMemo(
    () => isAuthGateWhitelistedPath(pathname),
    [pathname],
  );

  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [authResolved, setAuthResolved] = useState<boolean>(false);
  const [dwellState, setDwellState] = useState<GuestDwellState>(() =>
    createInitialGuestDwellState(),
  );
  const [serviceGateOpen, setServiceGateOpen] = useState<boolean>(false);
  const [activePendingIntent, setActivePendingIntent] =
    useState<PendingServiceIntent | null>(null);

  const lastInteractionMsRef = useRef<number>(Date.now());
  const lastInteractionRecordMsRef = useRef<number>(0);
  const replayingIntentRef = useRef<boolean>(false);
  const isCrawlerRef = useRef<boolean>(false);
  const modelStylingSnapshotProviderRef = useRef<
    (() => ModelStylingSnapshot | null) | null
  >(null);
  const modelStylingReplayHandlerRef = useRef<
    ((detail: ModelStylingReplayReadyDetail) => void) | null
  >(null);
  const prevDwellLockActiveRef = useRef<boolean>(false);

  const registerModelStylingSnapshotProvider = useCallback(
    (provider: () => ModelStylingSnapshot | null) => {
      modelStylingSnapshotProviderRef.current = provider;
      return () => {
        if (modelStylingSnapshotProviderRef.current === provider) {
          modelStylingSnapshotProviderRef.current = null;
        }
      };
    },
    [],
  );

  const registerModelStylingReplayHandler = useCallback(
    (handler: (detail: ModelStylingReplayReadyDetail) => void) => {
      modelStylingReplayHandlerRef.current = handler;
      return () => {
        if (modelStylingReplayHandlerRef.current === handler) {
          modelStylingReplayHandlerRef.current = null;
        }
      };
    },
    [],
  );

  const captureModelStylingDraftForDwellLock = useCallback(() => {
    const provider = modelStylingSnapshotProviderRef.current;
    if (!provider) return;
    try {
      const snapshot = provider();
      if (!snapshot) return;
      const hasSlots = Object.keys(snapshot.slots).length > 0;
      if (hasSlots || snapshot.activeStudioModelId) {
        saveModelStylingDraftSnapshot(snapshot);
      }
    } catch {
      // Never allow snapshot serialization issues to break auth gate locking
    }
  }, []);

  // Sync auth state on mount + perform silent refresh once if refresh/CSRF hint cookie exists
  useEffect(() => {
    let active = true;
    if (typeof navigator !== 'undefined') {
      isCrawlerRef.current = isSearchOrSocialCrawler(navigator.userAgent);
    }

    const syncFromStorage = () => {
      const session = getStoredSession();
      const authed = Boolean(session?.accessToken);
      setIsAuthenticated(authed);
      if (authed) {
        clearGuestDwellState();
        setServiceGateOpen(false);
      } else {
        purgeLegacyGuestCartStorage();
      }
      return authed;
    };

    const alreadyAuthed = syncFromStorage();
    if (alreadyAuthed) {
      setAuthResolved(true);
    } else if (hasStorefrontSessionHint() || hasCsrfSessionHintCookie()) {
      void restoreSessionFromRefreshCookie().then((refreshed) => {
        if (!active) return;
        const authed = Boolean(refreshed?.accessToken);
        setIsAuthenticated(authed);
        if (authed) {
          clearGuestDwellState();
          setServiceGateOpen(false);
        } else {
          purgeLegacyGuestCartStorage();
        }
        setAuthResolved(true);
      });
    } else {
      setAuthResolved(true);
    }

    const unsub = subscribeSession(() => {
      syncFromStorage();
      setAuthResolved(true);
    });

    return () => {
      active = false;
      unsub();
    };
  }, []);

  // Realtime Socket.io `auth:permissions_updated` + focus/visibility silent role sync for logged-in Storefront sessions
  useEffect(() => {
    if (!isAuthenticated || typeof window === 'undefined') return undefined;

    let disposed = false;
    let lastFocusSyncMs = 0;
    let activeSocket: { disconnect: () => void } | null = null;

    void import('@/lib/realtime')
      .then(({ createStorefrontSocket }) => {
        if (disposed || !getStoredSession()?.accessToken) return;
        activeSocket = createStorefrontSocket({
          reconnectionAttempts: 5,
          timeout: 6000,
        });
      })
      .catch(() => {
        // Realtime socket is opportunistic; focus/403 recovery remains active
      });

    const syncOnTabReturn = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      const now = Date.now();
      if (now - lastFocusSyncMs < 4000) return;
      lastFocusSyncMs = now;
      if (getStoredSession()?.accessToken) {
        void syncStorefrontSessionSilently();
      }
    };

    window.addEventListener('focus', syncOnTabReturn);
    document.addEventListener('visibilitychange', syncOnTabReturn);

    return () => {
      disposed = true;
      activeSocket?.disconnect();
      window.removeEventListener('focus', syncOnTabReturn);
      document.removeEventListener('visibilitychange', syncOnTabReturn);
    };
  }, [isAuthenticated]);

  // Hydrate dwell state from localStorage + tv_guest_gate cookie (anti-F5 bypass)
  useEffect(() => {
    if (!authResolved) return;
    if (isAuthenticated) {
      clearGuestDwellState();
      setDwellState(createInitialGuestDwellState());
      return;
    }

    const now = Date.now();
    const existing = readGuestDwellState(now) ?? createInitialGuestDwellState(now);
    const cookieLocked = hasGuestGateCookie();
    const effectiveLimit = getEffectiveLimitSec(baseLimitSec, existing, gateMode);

    let hydrated = existing;
    if (cookieLocked && !existing.gateTriggered) {
      hydrated = {
        ...existing,
        elapsedSec: Math.max(existing.elapsedSec, effectiveLimit),
        gateTriggered: true,
      };
    } else if (existing.elapsedSec >= effectiveLimit && !existing.gateTriggered) {
      hydrated = {
        ...existing,
        gateTriggered: true,
      };
    }

    if (hydrated.gateTriggered) {
      setGuestGateCookie();
    }
    writeGuestDwellState(hydrated);
    setDwellState(hydrated);
  }, [authResolved, isAuthenticated, baseLimitSec, gateMode]);

  // Multi-tab real-time sync via localStorage `storage` event
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== GUEST_DWELL_STORAGE_KEY) return;
      if (getStoredSession()?.accessToken) return;

      if (!event.newValue) {
        setDwellState(createInitialGuestDwellState());
        return;
      }

      const synced = readGuestDwellState(Date.now());
      if (synced) {
        if (synced.gateTriggered) {
          setGuestGateCookie();
        }
        setDwellState(synced);
      }
    };

    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  // Throttled user interaction listeners for Active Dwell Time (30s active window)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    lastInteractionMsRef.current = Date.now();

    const recordInteraction = () => {
      const now = Date.now();
      if (now - lastInteractionRecordMsRef.current < INTERACTION_THROTTLE_MS) {
        return;
      }
      lastInteractionRecordMsRef.current = now;
      lastInteractionMsRef.current = now;
    };

    const passiveOpts: AddEventListenerOptions = { passive: true };
    window.addEventListener('pointermove', recordInteraction, passiveOpts);
    window.addEventListener('scroll', recordInteraction, passiveOpts);
    window.addEventListener('keydown', recordInteraction, passiveOpts);
    window.addEventListener('touchstart', recordInteraction, passiveOpts);
    window.addEventListener('click', recordInteraction, passiveOpts);

    return () => {
      window.removeEventListener('pointermove', recordInteraction);
      window.removeEventListener('scroll', recordInteraction);
      window.removeEventListener('keydown', recordInteraction);
      window.removeEventListener('touchstart', recordInteraction);
      window.removeEventListener('click', recordInteraction);
    };
  }, []);

  // 1-second Active Dwell Time ticker (recursive setTimeout with clean unmount)
  useEffect(() => {
    if (
      !authResolved ||
      isAuthenticated ||
      isWhitelisted ||
      isCrawlerRef.current ||
      typeof window === 'undefined'
    ) {
      return undefined;
    }

    let cancelled = false;
    let timerId: number | null = null;

    const tick = () => {
      if (cancelled) return;
      if (getStoredSession()?.accessToken) {
        clearGuestDwellState();
        return;
      }

      const now = Date.now();
      const isVisible =
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible';

      setDwellState((prev) => {
        // Merge with latest localStorage snapshot so multi-tab advances never regress
        const stored = readGuestDwellState(now);
        const baseline =
          stored && stored.elapsedSec > prev.elapsedSec ? stored : prev;

        const { nextState, changed } = advanceActiveDwellState({
          state: baseline,
          nowMs: now,
          lastInteractionMs: lastInteractionMsRef.current,
          isVisible,
          isAuthenticated: false,
          isWhitelisted,
          baseLimitSec,
          mode: gateMode,
          stepSec: 1,
        });

        if (changed) {
          writeGuestDwellState(nextState);
          if (nextState.gateTriggered) {
            if (!baseline.gateTriggered) {
              captureModelStylingDraftForDwellLock();
            }
            setGuestGateCookie();
          }
          return nextState;
        }
        return baseline !== prev ? baseline : prev;
      });

      if (!cancelled) {
        timerId = window.setTimeout(tick, 1000);
      }
    };

    timerId = window.setTimeout(tick, 1000);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    authResolved,
    isAuthenticated,
    isWhitelisted,
    baseLimitSec,
    gateMode,
    captureModelStylingDraftForDwellLock,
  ]);

  // Listen for imperative service-lock requests from any storefront button/helper
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleGateRequest = (event: Event) => {
      if (getStoredSession()?.accessToken) {
        return;
      }
      const detail = (event as CustomEvent<AuthGateOpenRequestDetail>).detail;
      if (!detail) return;
      if (detail.intent) {
        setActivePendingIntent(detail.intent);
      } else {
        setActivePendingIntent(readPendingServiceIntent());
      }
      setServiceGateOpen(true);
    };

    window.addEventListener(AUTH_GATE_OPEN_EVENT, handleGateRequest);
    return () =>
      window.removeEventListener(AUTH_GATE_OPEN_EVENT, handleGateRequest);
  }, []);

  // Idempotent replay engine for PendingServiceIntent after Login / Register / OAuth
  const replayPendingIntent = useCallback(async () => {
    if (replayingIntentRef.current) return;
    const session = getStoredSession();
    if (!session?.accessToken) return;

    const nowMs = Date.now();
    const peeked = readPendingServiceIntent(nowMs);
    if (!peeked) {
      const dwellDraft = readModelStylingDraftSnapshot(nowMs);
      if (dwellDraft) {
        const draftDetail: ModelStylingReplayReadyDetail = {
          source: 'DWELL_DRAFT',
        };
        modelStylingReplayHandlerRef.current?.(draftDetail);
        dispatchModelStylingReplayReady(draftDetail);
      }
      return;
    }

    // Hand off the 4 Model Styling intents to UnifiedModelStylingWorkspace via single-use token
    if (isModelStylingPendingIntent(peeked)) {
      setActivePendingIntent(null);
      setServiceGateOpen(false);
      const safeReturnPath = sanitizeCallbackPath(peeked.returnPath, '/phoi-do');
      const targetPathname = normalizePathname(safeReturnPath);
      const currentPathname = normalizePathname(pathname);
      if (targetPathname !== currentPathname) {
        router.push(safeReturnPath);
        return;
      }

      const replayDetail: ModelStylingReplayReadyDetail = {
        intentToken: peeked.intentToken,
        type: peeked.type,
        source: 'INTENT',
      };
      modelStylingReplayHandlerRef.current?.(replayDetail);
      dispatchModelStylingReplayReady(replayDetail);
      return;
    }

    const intent = consumePendingServiceIntent(nowMs);
    if (!intent || isModelStylingPendingIntent(intent)) return;

    replayingIntentRef.current = true;
    setActivePendingIntent(null);
    setServiceGateOpen(false);

    try {
      switch (intent.type) {
        case 'ADD_TO_CART': {
          const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
            method: 'POST',
            body: JSON.stringify({
              skuId: intent.skuId,
              productId: intent.productId,
              ...(intent.variantId ? { variantId: intent.variantId } : {}),
              qty: intent.quantity,
              ...(intent.slot ? { slot: intent.slot } : {}),
              fromAiTryon: Boolean(intent.fromAiTryon),
            }),
          });
          if (res.ok && res.data) {
            emitCartUpdated(res.data);
            requestCartCountRefresh();
            showAtelierToast(
              intent.productTitle
                ? `Đã thêm "${intent.productTitle}"${intent.sizeCode ? ` (Size ${intent.sizeCode})` : ''} vào giỏ hàng.`
                : 'Đã thêm sản phẩm vào giỏ hàng của bạn.',
              'success',
            );
            if (intent.openCartDrawer) {
              openQuickBagDrawer(null);
            }
          } else {
            showAtelierToast(
              res.error?.message ||
                'Không thể tự động thêm sản phẩm vào giỏ. Vui lòng thử lại.',
              'error',
            );
          }
          break;
        }

        case 'ADD_OUTFIT_BUNDLE': {
          const res = await apiFetch<CartDto>(
            '/bff/v1/storefront/cart/outfit-bundle',
            {
              method: 'POST',
              body: JSON.stringify({
                items: intent.items,
                ...(intent.packagingOptionId !== undefined
                  ? { packagingOptionId: intent.packagingOptionId }
                  : {}),
                ...(intent.giftNote ? { giftNote: intent.giftNote } : {}),
              }),
            },
          );
          if (res.ok && res.data) {
            emitCartUpdated(res.data);
            requestCartCountRefresh();
            showAtelierToast(
              `Đã thêm bộ phối (${intent.items.length} thiết kế) vào giỏ hàng.`,
              'success',
            );
            if (intent.openCartDrawer) {
              openQuickBagDrawer(null);
            }
          } else {
            showAtelierToast(
              res.error?.message || 'Không thể thêm bộ phối vào giỏ hàng.',
              'error',
            );
          }
          break;
        }

        case 'BUY_NOW': {
          const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
            method: 'POST',
            body: JSON.stringify({
              skuId: intent.skuId,
              productId: intent.productId,
              ...(intent.variantId ? { variantId: intent.variantId } : {}),
              qty: intent.quantity,
              ...(intent.slot ? { slot: intent.slot } : {}),
              fromAiTryon: false,
            }),
          });
          if (res.ok && res.data) {
            emitCartUpdated(res.data);
            requestCartCountRefresh();
            showAtelierToast(
              'Đã thêm sản phẩm — đang chuyển tới trang thanh toán an toàn.',
              'success',
            );
            router.push(
              sanitizeCallbackPath(intent.returnPath, '/thanh-toan'),
            );
          } else {
            showAtelierToast(
              res.error?.message || 'Không thể xử lý Mua ngay. Vui lòng thử lại.',
              'error',
            );
          }
          break;
        }

        case 'OPEN_TRYON': {
          if (intent.mode === 'PAGE') {
            if (intent.productLineSlug) {
              router.push(
                `/thu-do-ai?dong=${encodeURIComponent(intent.productLineSlug)}`,
              );
            } else {
              router.push(
                sanitizeCallbackPath(intent.returnPath, '/thu-do-ai'),
              );
            }
          } else {
            const rawOpts = (intent.tryOnOptions ?? {}) as Partial<TryOnLaunchOptions>;
            const reconstructedLineContext: TryOnLineContext | null =
              rawOpts.lineContext ??
              (intent.productLineId && intent.productLineName
                ? {
                    productLineId: intent.productLineId,
                    ...(intent.productLineSlug
                      ? { productLineSlug: intent.productLineSlug }
                      : {}),
                    ...(intent.brandSlug ? { brandSlug: intent.brandSlug } : {}),
                    productLineName: intent.productLineName,
                    lineProductIds: intent.lineProductIds ?? [],
                  }
                : null);

            openVirtualTryOnModal({
              mode: rawOpts.mode ?? TryOnMode.SINGLE,
              upper: rawOpts.upper ?? null,
              lower: rawOpts.lower ?? null,
              onePiece: rawOpts.onePiece ?? null,
              outerwear: rawOpts.outerwear ?? null,
              accessory: rawOpts.accessory ?? null,
              ...(reconstructedLineContext
                ? { lineContext: reconstructedLineContext }
                : {}),
            });
          }
          break;
        }

        case 'OPEN_OUTFIT_BUILDER': {
          const target = sanitizeCallbackPath(intent.returnPath, '/phoi-do');
          router.push(target);
          break;
        }

        case 'TOGGLE_WISHLIST': {
          const res = await apiFetch<unknown>('/bff/v1/customers/me/wishlist', {
            method: 'POST',
            body: JSON.stringify({
              productId: intent.productId,
              ...(intent.preferredSkuId
                ? { preferredSkuId: intent.preferredSkuId }
                : {}),
              ...(intent.variantId ? { variantId: intent.variantId } : {}),
              ...(typeof intent.priceVnd === 'number' && intent.priceVnd >= 0
                ? { priceAtSaveVnd: Math.round(intent.priceVnd) }
                : {}),
            }),
          });
          if (res.ok) {
            invalidateWishlistCache();
            showAtelierToast(
              intent.productTitle
                ? `Đã lưu "${intent.productTitle}" vào danh sách Yêu thích.`
                : 'Đã lưu thiết kế vào danh sách Yêu thích.',
              'success',
            );
          } else {
            showAtelierToast(
              res.error?.message || 'Chưa thể lưu thiết kế vào Yêu thích.',
              'error',
            );
          }
          break;
        }

        case 'OPEN_STYLIST_CHAT': {
          dispatchOpenStylistChat(intent.initialPrompt);
          break;
        }

        case 'OPEN_CART_DRAWER': {
          requestCartCountRefresh();
          openQuickBagDrawer(null);
          break;
        }

        default:
          break;
      }
    } finally {
      replayingIntentRef.current = false;
    }
  }, [pathname, router]);

  // Trigger PendingIntent replay automatically whenever user becomes authenticated
  // (works for in-modal login/register, /dang-nhap, /dang-ky, AND Google/GitHub OAuth return)
  useEffect(() => {
    if (!isAuthenticated || isWhitelisted) return;
    void replayPendingIntent();
  }, [isAuthenticated, isWhitelisted, pathname, replayPendingIntent]);

  const openServiceAuthGate = useCallback((intent: PendingServiceIntent) => {
    if (getStoredSession()?.accessToken) {
      return;
    }
    purgeLegacyGuestCartStorage();
    const saved = savePendingServiceIntent(intent);
    setActivePendingIntent(saved);
    setServiceGateOpen(true);
  }, []);

  const requireAuthForService = useCallback(
    <T = void,>(
      intent: PendingServiceIntent,
      callbackIfAuthenticated?: () => T,
    ): T | false => {
      if (getStoredSession()?.accessToken) {
        return callbackIfAuthenticated
          ? callbackIfAuthenticated()
          : (undefined as T);
      }
      openServiceAuthGate(intent);
      return false;
    },
    [openServiceAuthGate],
  );

  const effectiveLimitSec = getEffectiveLimitSec(
    baseLimitSec,
    dwellState,
    gateMode,
  );
  const dwellLockActive =
    authResolved &&
    !isAuthenticated &&
    !isWhitelisted &&
    !isCrawlerRef.current &&
    (dwellState.gateTriggered || dwellState.elapsedSec >= effectiveLimitSec);

  // Capture current Model Styling stage snapshot whenever DWELL_TIMEOUT lock activates
  useEffect(() => {
    if (dwellLockActive && !prevDwellLockActiveRef.current) {
      captureModelStylingDraftForDwellLock();
    }
    prevDwellLockActiveRef.current = dwellLockActive;
  }, [dwellLockActive, captureModelStylingDraftForDwellLock]);

  const gateOpen = !isAuthenticated && !isWhitelisted && (dwellLockActive || serviceGateOpen);
  const gateReason: AuthGateTriggerReason = dwellLockActive
    ? 'DWELL_TIMEOUT'
    : 'SERVICE_ACTION';
  const canSoftExtendOnce =
    dwellLockActive && gateMode === 'SOFT_ONCE' && !dwellState.softExtendedOnce;
  const hardLocked = dwellLockActive;

  const closeAuthGate = useCallback(() => {
    if (dwellLockActive) {
      return;
    }
    setServiceGateOpen(false);
    setActivePendingIntent(null);
    clearPendingServiceIntent();
  }, [dwellLockActive]);

  const handleSoftExtendOnce = useCallback(() => {
    if (!canSoftExtendOnce) return;
    clearGuestGateCookie();
    setDwellState((prev) => {
      const next = applySoftOnceExtension(prev, gateMode);
      writeGuestDwellState(next);
      return next;
    });
  }, [canSoftExtendOnce, gateMode]);

  const handleModalAuthSuccess = useCallback(() => {
    clearGuestDwellState();
    setIsAuthenticated(true);
    setServiceGateOpen(false);
    requestCartCountRefresh();
    void replayPendingIntent();
  }, [replayPendingIntent]);

  const contextValue = useMemo<StorefrontAuthGateContextValue>(
    () => ({
      isAuthenticated,
      authResolved,
      elapsedSec: dwellState.elapsedSec,
      limitSec: effectiveLimitSec,
      gateMode,
      gateOpen,
      gateReason,
      hardLocked,
      pendingIntent: activePendingIntent,
      requireAuthForService,
      openServiceAuthGate,
      closeAuthGate,
      registerModelStylingSnapshotProvider,
      registerModelStylingReplayHandler,
    }),
    [
      isAuthenticated,
      authResolved,
      dwellState.elapsedSec,
      effectiveLimitSec,
      gateMode,
      gateOpen,
      gateReason,
      hardLocked,
      activePendingIntent,
      requireAuthForService,
      openServiceAuthGate,
      closeAuthGate,
      registerModelStylingSnapshotProvider,
      registerModelStylingReplayHandler,
    ],
  );

  return (
    <StorefrontAuthGateContext.Provider value={contextValue}>
      {children}
      <AtelierAuthGateModal
        open={gateOpen}
        reason={gateReason}
        mode={gateMode}
        hardLocked={hardLocked}
        canSoftExtendOnce={canSoftExtendOnce}
        pendingIntent={activePendingIntent}
        elapsedSec={dwellState.elapsedSec}
        limitSec={effectiveLimitSec}
        onClose={hardLocked ? undefined : closeAuthGate}
        onSoftExtendOnce={canSoftExtendOnce ? handleSoftExtendOnce : undefined}
        onAuthSuccess={handleModalAuthSuccess}
      />
    </StorefrontAuthGateContext.Provider>
  );
}
