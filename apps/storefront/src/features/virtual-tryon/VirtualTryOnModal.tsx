'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  HTTP_HEADERS,
  OutfitSlot,
  TryOnGarmentCategory,
  TryOnMode,
  TryOnProviderTier,
  requiresFullBodyFraming,
  type AddOutfitBundleResponseDto,
  type CartDto,
  type CatalogSuggestionItem,
  type ParsedGarmentLayer,
  type ProductSpuDto,
  type StorefrontBrandLineDetailDto,
  type TryOnLineContext,
  type TryOnMultiLayerScanResponse,
  type TryOnVisionInspectResponse,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
  applyCameraActiveState,
  useCameraGpuGuard,
  useMotionState,
  useScrollLock,
} from '@atelier/motion-kit';
import {
  BODY_PROFILE_UPDATED_EVENT,
  isCanonicalSizeCode,
  loadSharedBodyProfile,
  mapProfileFitToApiFit,
  saveSharedBodyProfile,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import {
  saveStudioSizeProfile,
  type StudioSizeProfile,
} from '@/features/outfit-studio/SizeGuideModal';
import { apiFetch, clearStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import { normalizeMediaUrl } from '@/lib/media-url';
import { createStorefrontSocket } from '@/lib/realtime';
import {
  emitCartUpdated,
  loadActiveStudioOutfitSnapshot,
  openQuickBagDrawer,
  refreshCartCount,
  type ActiveStudioOutfitSnapshot,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';
import { BeforeAfterSlider } from './BeforeAfterSlider';
import { CameraGarmentScannerOverlay } from './CameraGarmentScannerOverlay';
import { CompactCompareBar, type SavedTryOnLook } from './CompactCompareBar';
import { DepthMotionVideoPlayer } from './DepthMotionVideoPlayer';
import {
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
  isCustomGarmentProductId,
} from './lib/outfitCollage';
import { LiveVideoMirrorSlot } from './LiveVideoMirrorSlot';
import { Garment3DPreviewVeil } from './Garment3DPreviewVeil';
import {
  buildBundleRequestFromTryOnModal,
  buildSequentialP1TryOnSteps,
  formatSequentialP1ProgressTrailVi,
  synthesizeProductFromOutfitWearable,
  type OutfitTryOnPayload,
  type SequentialP1TryOnStep,
} from './outfit-tryon-bridge';
import { PhotoUploadGate } from './PhotoUploadGate';
import {
  AiStylistVisionCritiqueOverlay,
  ServerPresignedVtonStagePanel,
} from './ServerPresignedVtonStagePanel';
import { SmartMirrorCamera } from './SmartMirrorCamera';
import { useServerPresignedVtonSession } from './useServerPresignedVtonSession';
import {
  LIGHTING_PRESET_CSS_FILTER,
  TRYON_SESSION_TTL_MS,
  computeSha256Hex,
  computeTryOnCacheKey,
  fetchTryOnDepthMap,
  inspectTryOnVision,
  mapMultiLayerScanToGarmentPayloads,
  parseTryVibeGarmentDragData,
  pipMirrorStore,
  prepareVisionDataUrlFromCustomInput,
  prepareVisionDataUrlFromImageSource,
  requestOfflineMotionReel,
  scanMultiLayerGarmentSet,
  sessionPersonStore,
  synthesizeTryOn,
  type GarmentSleeveStyle,
  type LightingPresetId,
  type MotionReelPreset,
  type MotionReelResponse,
  type NormalizedGarmentBounds,
  type SessionPersonFrame,
  type SessionPersonStoreChangeReason,
  type TryOnDepthMapResponse,
  type TryOnDragGarmentPayload,
  type TryOnGarmentSlot,
  type TryOnSynthesisGarmentInput,
  type TryOnSynthesisResult,
} from './vton';
import {
  INSTANT_CACHE_BADGE,
  TryOnSynthesisError,
  fetchTryOnCapabilities,
  getCachedTryOnCapabilities,
  getTryOnBffReachability,
  isAbortError,
  markTryOnBffReachability,
  resolveTryOnErrorStatusBadge,
  shouldRenderTryOnErrorGuidance,
  type StorefrontTryOnCapabilities,
  type TryOnBffReachability,
} from './vton/tryOnSynthesisClient';
import type {
  TryOnSynthesisMode,
  TryOnSynthesisProgress,
} from './vton/types';
import {
  BODY_FIT_PREF_VN,
  CANONICAL_SIZES,
  INPUT_TABS,
  MAX_SAVED_LOOKS,
  MOTION_REEL_PRESETS,
  SERVER_VTON_DEFAULT_TTL_SEC,
  SLOT_LABELS,
  SLOT_ORDER,
  buildActiveGarmentSpec,
  buildSynthesisVisionHints,
  classifySynthesisError,
  dataUrlToUint8Array,
  formatMmSsCountdown,
  formatProviderBadge,
  hasDistinctExternalStaticVtonEngine,
  inferGarmentSlot,
  isAccessoryProduct,
  isSameActiveSlots,
  mapSlotToOutfitSlot,
  nextDeterministicClientId,
  resolveCapabilitiesBadgeInfo,
  resolveGarmentCategoryForSpec,
  resolveMotionReelClothType,
  resolveProductFromRef,
  resolveVariantIdxFromRef,
  serializeGarmentRef,
  synthesizeCustomGarmentProduct,
  synthesizeProductFromCartItem,
  waitWithSignalTimeout,
  type ActiveGarmentSpec,
  type ActiveSlots,
  type InputTabId,
  type SynthesisErrorState,
  type TryOnEngineMode,
  type WardrobeSourceTab,
} from './vton/virtual-tryon-modal-helpers';
import { WardrobeDrawerPanel } from './WardrobeDrawerPanel';

export type { TryOnGarmentRef };

export interface VirtualTryOnModalProps {
  open: boolean;
  onClose?: () => void;
  onMinimizeToPip?: () => void;
  initialMode?: TryOnMode;
  initialUpper?: TryOnGarmentRef | ProductSpuDto | null;
  initialLower?: TryOnGarmentRef | ProductSpuDto | null;
  initialOnePiece?: TryOnGarmentRef | ProductSpuDto | null;
  initialOuterwear?: TryOnGarmentRef | ProductSpuDto | null;
  lineContext?: TryOnLineContext | null;
  outfitTryOnPayload?: OutfitTryOnPayload | null;
  products: ProductSpuDto[];
  onAddedToBag?: (cart?: CartDto) => void;
  embedded?: boolean;
}

function getGuestHeader(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const guestId = getOrCreateGuestSessionId();
  return guestId ? { [HTTP_HEADERS.GUEST_SESSION_ID]: guestId } : {};
}

function createTryOnSocket() {
  return createStorefrontSocket({
    transports: ['websocket', 'polling'],
    timeout: 6000,
    reconnectionAttempts: 2,
  });
}

export function VirtualTryOnModal({
  open,
  onClose,
  onMinimizeToPip,
  initialMode,
  initialUpper,
  initialLower,
  initialOnePiece,
  initialOuterwear,
  lineContext = null,
  outfitTryOnPayload = null,
  products,
  onAddedToBag,
  embedded = false,
}: VirtualTryOnModalProps) {
  const isActive = open || Boolean(embedded);

  // Strict GPU & Scroll Protection while studio is active
  useMotionState();
  useCameraGpuGuard(isActive);
  useScrollLock(isActive);

  // Client portal mount guard
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  // Embedded `/thu-do-ai` QuickBagDrawer z-index handshake (`#order.on` has z-85)
  const [quickBagDrawerOpen, setQuickBagDrawerOpen] = useState(false);
  useEffect(() => {
    if (!embedded || typeof document === 'undefined') {
      setQuickBagDrawerOpen(false);
      return undefined;
    }

    const syncDrawerState = () => {
      const drawer = document.getElementById('order');
      setQuickBagDrawerOpen(Boolean(drawer?.classList.contains('on')));
    };

    syncDrawerState();

    const observer = new MutationObserver(syncDrawerState);
    const drawer = document.getElementById('order');
    if (drawer) {
      observer.observe(drawer, {
        attributes: true,
        attributeFilter: ['class'],
      });
    } else {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    }

    return () => {
      observer.disconnect();
    };
  }, [embedded]);

  // Ensure `document.body.dataset.cameraActive` cleans up cleanly on unmount/close
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined;
    if (isActive) {
      applyCameraActiveState(true);
      document.body.dataset.cameraActive = 'true';
    } else {
      applyCameraActiveState(false);
      delete document.body.dataset.cameraActive;
    }
    return () => {
      if (typeof document !== 'undefined' && document.body) {
        applyCameraActiveState(false);
        delete document.body.dataset.cameraActive;
      }
    };
  }, [isActive]);

  // Product Line Full-Line Try-On context state & auto-enrichment
  const [lineFilterDismissed, setLineFilterDismissed] = useState(false);
  const [lineFetchedProducts, setLineFetchedProducts] = useState<ProductSpuDto[]>([]);

  const lineContextKey = lineContext
    ? `${lineContext.productLineId}:${lineContext.productLineSlug ?? ''}:${lineContext.brandSlug ?? ''}:${(lineContext.lineProductIds ?? []).join(',')}`
    : '';

  useEffect(() => {
    if (!isActive || !lineContext) {
      setLineFilterDismissed(false);
      if (!lineContext) {
        setLineFetchedProducts([]);
      }
      return;
    }
    setLineFilterDismissed(false);
    setWardrobeSource('catalog');
    setSlotFilter('ALL');
  }, [isActive, lineContext, lineContextKey]);

  useEffect(() => {
    if (
      !isActive ||
      !lineContext ||
      !lineContext.brandSlug ||
      !lineContext.productLineSlug
    ) {
      return undefined;
    }

    const existingIds = new Set(products.map((p) => p.id));
    const expectedIds = (lineContext.lineProductIds ?? []).filter(
      (id) => id.trim().length > 0,
    );
    const allAlreadyLoaded =
      expectedIds.length > 0 && expectedIds.every((id) => existingIds.has(id));
    if (allAlreadyLoaded) {
      return undefined;
    }

    let cancelled = false;
    void apiFetch<StorefrontBrandLineDetailDto>(
      `/bff/v1/storefront/brands/${encodeURIComponent(lineContext.brandSlug)}/lines/${encodeURIComponent(lineContext.productLineSlug)}`,
      {
        skipAuthRefresh: true,
        timeoutMs: 4000,
      },
    ).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const incoming = [
        ...(Array.isArray(res.data.tryonProducts) ? res.data.tryonProducts : []),
        ...(Array.isArray(res.data.products) ? res.data.products : []),
      ];
      if (incoming.length === 0) return;
      const deduped: ProductSpuDto[] = [];
      const seen = new Set<string>();
      for (const item of incoming) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        deduped.push(item);
      }
      setLineFetchedProducts(deduped);
    });

    return () => {
      cancelled = true;
    };
  }, [isActive, lineContext, lineContextKey, products]);

  // Live catalog products + Product Line enrichment
  const allProducts = useMemo(() => {
    const merged: ProductSpuDto[] = [];
    const seen = new Set<string>();
    for (const p of lineFetchedProducts) {
      if (p?.id && !seen.has(p.id)) {
        seen.add(p.id);
        merged.push(p);
      }
    }
    for (const p of products) {
      if (p?.id && !seen.has(p.id)) {
        seen.add(p.id);
        merged.push(p);
      }
    }
    const wearable = merged.filter(
      (p) =>
        !isAccessoryProduct(p) &&
        p.tryonGarmentCategory !== TryOnGarmentCategory.NONE,
    );
    return wearable.length > 0 ? wearable : merged;
  }, [lineFetchedProducts, products]);

  const lineProductIdOrder = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const rawId of lineContext?.lineProductIds ?? []) {
      const clean = rawId.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    }
    for (const prod of lineFetchedProducts) {
      if (prod.id && !seen.has(prod.id)) {
        seen.add(prod.id);
        ids.push(prod.id);
      }
    }
    return ids;
  }, [lineContext?.lineProductIds, lineFetchedProducts]);

  const lineIdRankMap = useMemo(
    () => new Map(lineProductIdOrder.map((id, idx) => [id, idx])),
    [lineProductIdOrder],
  );

  const lineScopedProducts = useMemo(() => {
    if (!lineContext) return [] as ProductSpuDto[];
    const matched = allProducts.filter(
      (p) =>
        lineIdRankMap.has(p.id) ||
        (Boolean(lineContext.productLineId) &&
          p.productLineId === lineContext.productLineId) ||
        (Boolean(lineContext.productLineSlug) &&
          p.productLineSlug === lineContext.productLineSlug),
    );
    return matched.sort((a, b) => {
      const ra = lineIdRankMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = lineIdRankMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return Number(b.isTryonEnabled) - Number(a.isTryonEnabled);
    });
  }, [allProducts, lineContext, lineIdRankMap]);

  const isLineFilterActive = Boolean(
    lineContext && !lineFilterDismissed && lineScopedProducts.length > 0,
  );

  const orderedCatalogProducts = useMemo(() => {
    if (lineScopedProducts.length === 0) return allProducts;
    const scopedIds = new Set(lineScopedProducts.map((p) => p.id));
    return [
      ...lineScopedProducts,
      ...allProducts.filter((p) => !scopedIds.has(p.id)),
    ];
  }, [allProducts, lineScopedProducts]);

  const productById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of allProducts) {
      map.set(p.id, p);
    }
    return map;
  }, [allProducts]);

  // Engine Mode Switch: Default to Generative Static HD (`ar_mirror` · 0đ RTX 3050 Ti)
  // unless expanding from an active Cloud WebRTC Live Video PiP session.
  const [engineMode, setEngineMode] = useState<TryOnEngineMode>(() => {
    const pipSnap = pipMirrorStore.getSnapshot();
    if (pipSnap.mode === 'live_webrtc') {
      return 'live_webrtc';
    }
    return 'ar_mirror';
  });
  const [modalScannerOpen, setModalScannerOpen] = useState(false);
  const [customGarmentMetaMap, setCustomGarmentMetaMap] = useState<
    Record<
      string,
      {
        garmentRgbaDataUrl?: string;
        garmentStudioDataUrl?: string;
        sleeveStyle?: GarmentSleeveStyle;
        garmentBounds?: NormalizedGarmentBounds;
      }
    >
  >({});
  const userPickedEngineRef = useRef(false);

  // Live Zero-Trust Generative VTON Capabilities (`GET /bff/v1/storefront/tryon/capabilities`)
  const [capabilities, setCapabilities] =
    useState<StorefrontTryOnCapabilities | null>(() =>
      getCachedTryOnCapabilities(),
    );
  const [bffReachability, setBffReachability] =
    useState<TryOnBffReachability>(() => getTryOnBffReachability());

  const [privacyConsent, setPrivacyConsent] = useState(false);
  const serverPrivacyConsent = privacyConsent;
  const setServerPrivacyConsent = setPrivacyConsent;

  // Multi-Garment Outfit Try-On P1 Bridge state (wearable steps + companion accessories)
  const outfitTryOnSteps = useMemo<SequentialP1TryOnStep[]>(
    () =>
      outfitTryOnPayload
        ? buildSequentialP1TryOnSteps(outfitTryOnPayload.wearableGarments)
        : [],
    [outfitTryOnPayload],
  );
  const outfitCompanionAccessories = useMemo(
    () => outfitTryOnPayload?.companionAccessories ?? [],
    [outfitTryOnPayload],
  );
  const hasMultiGarmentPayload = Boolean(
    outfitTryOnPayload &&
      (outfitTryOnSteps.length > 0 || outfitCompanionAccessories.length > 0),
  );
  const outfitPayloadKey = useMemo(() => {
    if (!outfitTryOnPayload) return '';
    const wearKey = outfitTryOnSteps
      .map(
        (step) =>
          `${step.outfitSlot}:${step.garment.productId}:${step.garment.skuId ?? ''}:${step.garment.sizeCode ?? ''}`,
      )
      .join('|');
    const accKey = outfitCompanionAccessories
      .map((acc) => `${acc.productId}:${acc.skuId ?? ''}:${acc.availableQty}`)
      .join('|');
    return `${outfitTryOnPayload.comboHash ?? ''}::${wearKey}::${accKey}`;
  }, [outfitCompanionAccessories, outfitTryOnPayload, outfitTryOnSteps]);

  const [outfitTryOnRunMode, setOutfitTryOnRunMode] = useState<
    'full_outfit' | 'single_item'
  >('full_outfit');
  const [activeSingleOutfitProductId, setActiveSingleOutfitProductId] =
    useState<string | null>(null);
  const [selectedAccessoriesMap, setSelectedAccessoriesMap] = useState<
    Record<string, boolean>
  >({});
  const [addingFullOutfitBundle, setAddingFullOutfitBundle] = useState(false);

  const outfitSyntheticProducts = useMemo<ProductSpuDto[]>(() => {
    if (!outfitTryOnPayload || outfitTryOnSteps.length === 0) return [];
    const list: ProductSpuDto[] = [];
    for (const step of outfitTryOnSteps) {
      if (!productById.has(step.garment.productId)) {
        list.push(
          synthesizeProductFromOutfitWearable(
            step.garment,
            outfitTryOnPayload.studioModelGender,
          ),
        );
      }
    }
    return list;
  }, [outfitTryOnPayload, outfitTryOnSteps, productById]);

  // Input Mode & Locked Session Person Frame ("Chụp 1 Lần — Mặc Thử Cả Tủ Đồ")
  const [inputTab, setInputTab] = useState<InputTabId>('camera');
  const [personFrame, setPersonFrame] = useState<SessionPersonFrame | null>(null);
  const personFrameRef = useRef<SessionPersonFrame | null>(null);
  personFrameRef.current = personFrame;
  const [remainingSeconds, setRemainingSeconds] = useState<number>(900);
  const [lightingPreset, setLightingPreset] =
    useState<LightingPresetId>('atelier');

  // Synthesis pipeline state
  const [synthesizing, setSynthesizing] = useState(false);
  const [scanStepIndex, setScanStepIndex] = useState(0);
  const [synthesisProgress, setSynthesisProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [synthesisError, setSynthesisError] =
    useState<SynthesisErrorState | null>(null);
  const [synthesisResult, setSynthesisResult] =
    useState<TryOnSynthesisResult | null>(null);
  const [synthesisRetryNonce, setSynthesisRetryNonce] = useState(0);
  const [stageDragOver, setStageDragOver] = useState(false);
  const synthesisReqIdRef = useRef(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);

  // Qwen3.5-VL Multimodal Vision State (Portrait Preflight, Custom Garment Tag, Multi-Layer Set, AI Stylist Critique)
  const [portraitVisionLoading, setPortraitVisionLoading] = useState(false);
  const [portraitVisionResult, setPortraitVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [portraitVisionDismissed, setPortraitVisionDismissed] = useState(false);
  const portraitVisionAbortRef = useRef<AbortController | null>(null);
  const portraitVisionResultRef = useRef<TryOnVisionInspectResponse | null>(null);
  portraitVisionResultRef.current = portraitVisionResult;
  const portraitVisionPromiseRef = useRef<{
    key: string;
    promise: Promise<TryOnVisionInspectResponse | null>;
    settled: boolean;
  } | null>(null);

  const [garmentVisionLoading, setGarmentVisionLoading] = useState(false);
  const [garmentVisionResult, setGarmentVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [garmentVisionDismissed, setGarmentVisionDismissed] = useState(false);
  const garmentVisionAbortRef = useRef<AbortController | null>(null);
  const garmentVisionResultRef = useRef<TryOnVisionInspectResponse | null>(null);
  garmentVisionResultRef.current = garmentVisionResult;
  const garmentVisionPromiseRef = useRef<Promise<TryOnVisionInspectResponse | null> | null>(
    null,
  );
  const [multiLayerVisionNotice, setMultiLayerVisionNotice] = useState<{
    layerCount: number;
    labels: string[];
    aiProvider?: 'ollama_vision' | 'heuristic_fallback';
  } | null>(null);

  const [stylistVisionLoading, setStylistVisionLoading] = useState(false);
  const [stylistVisionResult, setStylistVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [stylistVisionOpen, setStylistVisionOpen] = useState(false);
  const stylistVisionAbortRef = useRef<AbortController | null>(null);

  // Stage 2A Offline 3D Depth 60 FPS / 2.5D & Stage 2B Cloud Neural I2V Motion State (Zero-PII RAM-only)
  const [motionPreset, setMotionPreset] =
    useState<MotionReelPreset>('editorial_sway');
  const [motionEngineMode, setMotionEngineMode] = useState<
    'offline_2_5d' | 'cloud_i2v'
  >('offline_2_5d');
  const [motionReel, setMotionReel] = useState<MotionReelResponse | null>(null);
  const [depthMapData, setDepthMapData] = useState<TryOnDepthMapResponse | null>(
    null,
  );
  const [motionReelLoading, setMotionReelLoading] = useState(false);
  const [motionReelError, setMotionReelError] = useState<string | null>(null);
  const [motionViewMode, setMotionViewMode] = useState<'still' | 'motion'>(
    'still',
  );
  const motionReelAbortRef = useRef<AbortController | null>(null);

  const clearMotionReelState = useCallback(() => {
    if (motionReelAbortRef.current) {
      motionReelAbortRef.current.abort();
      motionReelAbortRef.current = null;
    }
    setMotionReelLoading(false);
    setMotionReelError(null);
    setMotionReel(null);
    setDepthMapData(null);
    setMotionViewMode('still');
  }, []);

  // Wardrobe & Garment Selection State
  const [tryOnMode, setTryOnMode] = useState<TryOnMode>(
    initialMode ??
      (initialUpper && (initialLower || initialOuterwear)
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE),
  );
  const [activeSlots, setActiveSlots] = useState<ActiveSlots>({});
  const [focusedSlot, setFocusedSlot] = useState<TryOnGarmentSlot>('upper');
  const [wardrobeSource, setWardrobeSource] =
    useState<WardrobeSourceTab>('catalog');
  const [slotFilter, setSlotFilter] = useState<'ALL' | TryOnGarmentSlot>('ALL');
  const [customGarmentProducts, setCustomGarmentProducts] = useState<
    ProductSpuDto[]
  >([]);
  const customGarmentProductsRef = useRef(customGarmentProducts);
  customGarmentProductsRef.current = customGarmentProducts;
  const stageCustomGarmentInputRef = useRef<HTMLInputElement | null>(null);

  // Hydrated Cart & Active Studio Outfit Snapshots
  const [cartSnapshot, setCartSnapshot] = useState<CartDto | null>(null);
  const [studioSnapshot, setStudioSnapshot] =
    useState<ActiveStudioOutfitSnapshot | null>(null);

  // Honest Body Profile (`atelier_body_profile_v1`) & Live Size Recommendation
  const [bodyProfile, setBodyProfile] = useState<SharedBodyProfileV1 | null>(
    null,
  );
  const [sizeRecommendation, setSizeRecommendation] =
    useState<ExtendedSizeRecommendResponse | null>(null);
  const [sizeRecLoading, setSizeRecLoading] = useState(false);
  const [selectedSizeCode, setSelectedSizeCode] = useState<string>('L');
  const [showMeasureEditor, setShowMeasureEditor] = useState(false);
  const [showFitVisualizer, setShowFitVisualizer] = useState(false);
  const [editShowOptional3, setEditShowOptional3] = useState(false);
  const [editHeightCm, setEditHeightCm] = useState(172);
  const [editWeightKg, setEditWeightKg] = useState(66);
  const [editBustCm, setEditBustCm] = useState('');
  const [editWaistCm, setEditWaistCm] = useState('');
  const [editHipCm, setEditHipCm] = useState('');
  const [editFitPref, setEditFitPref] =
    useState<BodyProfileFitPreference>('TRUE_TO_SIZE');

  // Compact Left-Bottom Saved Looks Comparison Bar (Max 3 — synced RAM-only with pipMirrorStore, 15-min TTL)
  const [savedLooks, setSavedLooks] = useState<SavedTryOnLook[]>(() =>
    pipMirrorStore.getSnapshot().savedLooks,
  );
  const [viewingSavedLook, setViewingSavedLook] =
    useState<SavedTryOnLook | null>(null);

  useEffect(() => {
    setSavedLooks(pipMirrorStore.getSnapshot().savedLooks);
    return pipMirrorStore.subscribe((nextSnap) => {
      setSavedLooks(nextSnap.savedLooks);
      setViewingSavedLook((curr) =>
        curr && !nextSnap.savedLooks.some((item) => item.id === curr.id)
          ? null
          : curr,
      );
    });
  }, []);

  // Checkout Conversion CTA state
  const [addingToCart, setAddingToCart] = useState(false);
  const [cartNotice, setCartNotice] = useState<string | null>(null);

  // Subscribe to 15-minute auto-purge session store & countdown timer (recursive setTimeout, 0 setInterval)
  useEffect(() => {
    if (!isActive) return undefined;

    const currentLive = sessionPersonStore.getFrame();
    if (currentLive) {
      personFrameRef.current = currentLive;
    }

    const syncFromStore = (reason: SessionPersonStoreChangeReason) => {
      const live = sessionPersonStore.getFrame();
      if (!live) {
        const hadFrame = personFrameRef.current !== null;
        personFrameRef.current = null;
        setPersonFrame(null);
        setSynthesisResult(null);
        setRemainingSeconds(0);
        if (hadFrame && reason === 'expired') {
          showAtelierToast(
            'Ảnh phiên đã tự động xóa sau 15 phút để bảo vệ quyền riêng tư của bạn.',
            'gold',
          );
        }
      } else {
        personFrameRef.current = live;
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
      }
    };

    const unsub = sessionPersonStore.subscribe(syncFromStore);
    let cancelled = false;
    let timerId: number | null = null;
    const tickCountdown = () => {
      if (cancelled) return;
      const live = sessionPersonStore.getFrame();
      if (live) {
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
      }
      timerId = window.setTimeout(tickCountdown, 1000);
    };
    timerId = window.setTimeout(tickCountdown, 1000);

    return () => {
      cancelled = true;
      unsub();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [isActive]);

  // Hydrate shared body profile (`atelier_body_profile_v1`), studio outfit snapshot & cart on open
  useEffect(() => {
    if (!isActive) return undefined;

    const applyProfile = (saved: SharedBodyProfileV1 | null) => {
      setBodyProfile(saved);
      if (saved) {
        if (saved.recommendedSize) {
          setSelectedSizeCode(saved.recommendedSize);
        }
        setEditHeightCm(saved.heightCm);
        setEditWeightKg(saved.weightKg);
        setEditBustCm(saved.bustCm ? String(saved.bustCm) : '');
        setEditWaistCm(saved.waistCm ? String(saved.waistCm) : '');
        setEditHipCm(saved.hipCm ? String(saved.hipCm) : '');
        setEditFitPref(saved.fitPreference);
      } else {
        setSizeRecommendation(null);
        setShowFitVisualizer(false);
      }
    };

    applyProfile(loadSharedBodyProfile());

    const onProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      applyProfile(detail ?? loadSharedBodyProfile());
    };
    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);

    setStudioSnapshot(loadActiveStudioOutfitSnapshot());

    let cancelled = false;
    void apiFetch<CartDto>('/bff/v1/cart', {
      headers: getGuestHeader(),
      timeoutMs: 3500,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.data) {
        setCartSnapshot(res.data);
      }
    });

    return () => {
      cancelled = true;
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
    };
  }, [isActive]);

  // Stabilize initial garment refs so unmemoized parent object literals never reset slots or re-fire synthesis
  const initialRefsRef = useRef({
    initialUpper,
    initialLower,
    initialOnePiece,
    initialOuterwear,
  });
  initialRefsRef.current = {
    initialUpper,
    initialLower,
    initialOnePiece,
    initialOuterwear,
  };
  const initialUpperKey = serializeGarmentRef(initialUpper);
  const initialLowerKey = serializeGarmentRef(initialLower);
  const initialOnePieceKey = serializeGarmentRef(initialOnePiece);
  const initialOuterwearKey = serializeGarmentRef(initialOuterwear);

  // Synchronize Multi-Garment OutfitTryOnPayload (Chặng 5.2 P1 Sequential Queue + Companion Accessories)
  useEffect(() => {
    if (!isActive || !outfitTryOnPayload || !outfitPayloadKey) return;

    const nextAccessoryMap: Record<string, boolean> = {};
    for (const acc of outfitCompanionAccessories) {
      nextAccessoryMap[acc.productId] = acc.availableQty > 0 && acc.checkedForCart;
    }
    setSelectedAccessoriesMap(nextAccessoryMap);
    setOutfitTryOnRunMode('full_outfit');
    setActiveSingleOutfitProductId(null);

    if (outfitTryOnSteps.length === 0) return;

    const nextSlots: ActiveSlots = {};
    for (const step of outfitTryOnSteps) {
      const matched = productById.get(step.garment.productId);
      let variantIdx = 0;
      if (matched && step.garment.colorName) {
        const byColor = matched.variants.findIndex(
          (v) =>
            v.colorName.trim().toLowerCase() ===
            step.garment.colorName?.trim().toLowerCase(),
        );
        if (byColor >= 0) variantIdx = byColor;
      }
      nextSlots[step.tryOnSlot] = {
        productId: step.garment.productId,
        variantIdx,
      };
    }

    const firstStep = outfitTryOnSteps[0];
    if (firstStep) {
      setFocusedSlot(firstStep.tryOnSlot);
      if (
        firstStep.garment.sizeCode &&
        isCanonicalSizeCode(firstStep.garment.sizeCode)
      ) {
        setSelectedSizeCode(firstStep.garment.sizeCode);
      }
    }
    setTryOnMode(
      outfitTryOnSteps.length >= 2
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE,
    );
    setEngineMode((prev) => (prev === 'live_webrtc' ? 'ar_mirror' : prev));
    setActiveSlots((prev) =>
      isSameActiveSlots(prev, nextSlots) ? prev : nextSlots,
    );
    setCartNotice(null);
  }, [
    isActive,
    outfitCompanionAccessories,
    outfitPayloadKey,
    outfitTryOnPayload,
    outfitTryOnSteps,
    productById,
  ]);

  // Synchronize initial garment selections on open / props update
  useEffect(() => {
    if (!isActive || allProducts.length === 0) return;
    if (outfitTryOnPayload && outfitTryOnSteps.length > 0) return;

    const {
      initialUpper: curUpper,
      initialLower: curLower,
      initialOnePiece: curOnePiece,
      initialOuterwear: curOuterwear,
    } = initialRefsRef.current;

    const currentCustom = customGarmentProductsRef.current;
    const lookupPool =
      currentCustom.length > 0
        ? [...currentCustom, ...allProducts]
        : allProducts;

    const resolveOrSynthesizeCustom = (
      ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
      fallbackSlot: TryOnGarmentSlot,
    ): ProductSpuDto | null => {
      const resolved = resolveProductFromRef(ref, lookupPool);
      if (resolved) return resolved;
      if (
        ref &&
        !('variants' in ref) &&
        ref.productId &&
        isCustomGarmentProductId(ref.productId) &&
        ref.imageUrl
      ) {
        const custom = synthesizeCustomGarmentProduct({
          productId: ref.productId,
          variantId: ref.variantId,
          slug: ref.slug,
          name: ref.productName ?? 'Ảnh trang phục tùy chọn',
          imageUrl: ref.imageUrl,
          slot: fallbackSlot,
        });
        setCustomGarmentProducts((prev) =>
          prev.some((p) => p.id === custom.id) ? prev : [custom, ...prev],
        );
        return custom;
      }
      return null;
    };

    const initUp = initialUpperKey
      ? resolveOrSynthesizeCustom(curUpper, 'upper')
      : null;
    const initLow = initialLowerKey
      ? resolveOrSynthesizeCustom(curLower, 'lower')
      : null;
    const initOne = initialOnePieceKey
      ? resolveOrSynthesizeCustom(curOnePiece, 'onePiece')
      : null;
    const initOut = initialOuterwearKey
      ? resolveOrSynthesizeCustom(curOuterwear, 'outerwear')
      : null;

    const nextSlots: ActiveSlots = {};
    if (initOne) {
      nextSlots.onePiece = {
        productId: initOne.id,
        variantIdx: resolveVariantIdxFromRef(curOnePiece, initOne),
      };
    } else {
      if (initUp) {
        const inferred = inferGarmentSlot(initUp);
        const targetSlot: TryOnGarmentSlot =
          inferred === 'onePiece'
            ? 'onePiece'
            : inferred === 'lower' && !initLow
              ? 'lower'
              : inferred === 'outerwear' && !initOut
                ? 'outerwear'
                : 'upper';
        nextSlots[targetSlot] = {
          productId: initUp.id,
          variantIdx: resolveVariantIdxFromRef(curUpper, initUp),
        };
      }
      if (initLow) {
        nextSlots.lower = {
          productId: initLow.id,
          variantIdx: resolveVariantIdxFromRef(curLower, initLow),
        };
      }
    }

    if (initOut) {
      nextSlots.outerwear = {
        productId: initOut.id,
        variantIdx: resolveVariantIdxFromRef(curOuterwear, initOut),
      };
    }

    const slotKeys = Object.keys(nextSlots) as TryOnGarmentSlot[];
    if (slotKeys.length === 0) {
      const preferredLineDefault =
        lineScopedProducts.find((p) => p.isTryonEnabled) ??
        lineScopedProducts[0] ??
        null;
      const defaultProduct =
        preferredLineDefault ??
        allProducts.find((p) => p.variants.length > 1) ??
        allProducts[0]!;
      const defaultSlot = inferGarmentSlot(defaultProduct);
      nextSlots[defaultSlot] = { productId: defaultProduct.id, variantIdx: 0 };
      setFocusedSlot(defaultSlot);
      setTryOnMode(initialMode ?? TryOnMode.SINGLE);
    } else {
      setFocusedSlot(slotKeys[0]!);
      if (initialMode) {
        setTryOnMode(initialMode);
      } else {
        setTryOnMode(
          slotKeys.length >= 2 ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE,
        );
      }
    }

    setActiveSlots((prev) =>
      isSameActiveSlots(prev, nextSlots) ? prev : nextSlots,
    );
    setCartNotice(null);
  }, [
    allProducts,
    initialLowerKey,
    initialMode,
    initialOnePieceKey,
    initialOuterwearKey,
    initialUpperKey,
    isActive,
    lineContextKey,
    lineScopedProducts,
    outfitTryOnPayload,
    outfitTryOnSteps.length,
  ]);

  // Escape key closes measurement/fit popover first, then studio
  useEffect(() => {
    if (!isActive || !onClose) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (showMeasureEditor || showFitVisualizer) {
        setShowMeasureEditor(false);
        setShowFitVisualizer(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, onClose, showFitVisualizer, showMeasureEditor]);

  // Build Wardrobe Source Collections: Cart, Studio, Catalog
  const cartProducts = useMemo<ProductSpuDto[]>(() => {
    const items = cartSnapshot?.items ?? [];
    const seen = new Set<string>();
    const list: ProductSpuDto[] = [];
    for (const item of items) {
      if (seen.has(item.productId)) continue;
      seen.add(item.productId);
      const matched =
        productById.get(item.productId) ??
        allProducts.find((p) => p.slug === item.slug);
      if (matched) {
        if (!isAccessoryProduct(matched)) list.push(matched);
      } else if (
        item.slot === OutfitSlot.TOP ||
        item.slot === OutfitSlot.BOTTOM ||
        item.slot === OutfitSlot.ONE_PIECE ||
        item.slot === OutfitSlot.OUTERWEAR
      ) {
        list.push(synthesizeProductFromCartItem(item));
      }
    }
    return list;
  }, [allProducts, cartSnapshot, productById]);

  const studioProducts = useMemo<ProductSpuDto[]>(() => {
    const seen = new Set<string>();
    const list: ProductSpuDto[] = [];

    const addRef = (
      ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
    ) => {
      const resolved = resolveProductFromRef(ref, allProducts);
      if (resolved && !seen.has(resolved.id) && !isAccessoryProduct(resolved)) {
        seen.add(resolved.id);
        list.push(resolved);
      }
    };

    if (initialOnePieceKey) addRef(initialRefsRef.current.initialOnePiece);
    if (initialUpperKey) addRef(initialRefsRef.current.initialUpper);
    if (initialLowerKey) addRef(initialRefsRef.current.initialLower);
    if (initialOuterwearKey) addRef(initialRefsRef.current.initialOuterwear);

    if (studioSnapshot?.slots) {
      for (const entry of Object.values(studioSnapshot.slots)) {
        if (!entry) continue;
        const resolved =
          productById.get(entry.productId) ??
          allProducts.find((p) => p.slug === entry.slug);
        if (
          resolved &&
          !seen.has(resolved.id) &&
          !isAccessoryProduct(resolved)
        ) {
          seen.add(resolved.id);
          list.push(resolved);
        }
      }
    }

    return list;
  }, [
    allProducts,
    initialLowerKey,
    initialOnePieceKey,
    initialOuterwearKey,
    initialUpperKey,
    productById,
    studioSnapshot,
  ]);

  const extendedProductById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>(productById);
    for (const p of outfitSyntheticProducts) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    for (const p of customGarmentProducts) {
      map.set(p.id, p);
    }
    for (const p of cartProducts) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    for (const p of studioProducts) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return map;
  }, [
    cartProducts,
    customGarmentProducts,
    outfitSyntheticProducts,
    productById,
    studioProducts,
  ]);

  const displayedWardrobeProducts = useMemo(() => {
    const catalogPool = isLineFilterActive
      ? lineScopedProducts
      : orderedCatalogProducts;
    const base =
      wardrobeSource === 'cart'
        ? cartProducts
        : wardrobeSource === 'studio'
          ? studioProducts
          : [...customGarmentProducts, ...catalogPool];
    if (wardrobeSource !== 'catalog' || slotFilter === 'ALL') {
      return base;
    }
    return base.filter((p) => inferGarmentSlot(p) === slotFilter);
  }, [
    cartProducts,
    customGarmentProducts,
    isLineFilterActive,
    lineScopedProducts,
    orderedCatalogProducts,
    slotFilter,
    studioProducts,
    wardrobeSource,
  ]);

  const activeGarmentSpecs = useMemo<ActiveGarmentSpec[]>(() => {
    const specs: ActiveGarmentSpec[] = [];
    for (const slot of SLOT_ORDER) {
      const sel = activeSlots[slot];
      if (!sel) continue;
      const product = extendedProductById.get(sel.productId);
      if (!product) continue;
      specs.push(
        buildActiveGarmentSpec(slot, product, sel.variantIdx, selectedSizeCode),
      );
    }
    return specs;
  }, [activeSlots, extendedProductById, selectedSizeCode]);

  const synthesisGarments = useMemo<TryOnSynthesisGarmentInput[]>(() => {
    const list: TryOnSynthesisGarmentInput[] = [];
    const orderedModalSlots: readonly TryOnGarmentSlot[] = [
      'onePiece',
      'upper',
      'lower',
      'outerwear',
    ];
    for (const slot of orderedModalSlots) {
      const sel = activeSlots[slot];
      if (!sel) continue;
      const product = extendedProductById.get(sel.productId);
      if (!product) continue;
      const spec = buildActiveGarmentSpec(slot, product, sel.variantIdx, 'M');
      const variant = product.variants[spec.variantIdx] ?? product.variants[0];
      const customMeta = customGarmentMetaMap[spec.productId];
      const inlineRgba = customMeta?.garmentRgbaDataUrl?.startsWith('data:image/')
        ? customMeta.garmentRgbaDataUrl
        : undefined;
      const resolvedImageUrl =
        variant?.tryonFlatPreviewUrl ||
        product.tryonFlatAssetUrl ||
        spec.garmentImageUrl;
      const resolvedStudio =
        customMeta?.garmentStudioDataUrl ||
        variant?.studioLayerUrl ||
        spec.garmentImageUrl;

      list.push({
        productId: spec.productId,
        variantId: spec.variantId,
        slot: spec.slot,
        garmentCategory: resolveGarmentCategoryForSpec(spec),
        name: spec.name,
        garmentImageUrl: resolvedImageUrl,
        model3dUrl: product.model3dUrl ?? null,
        ...(inlineRgba ? { garmentRgbaDataUrl: inlineRgba } : {}),
        ...(resolvedStudio ? { garmentStudioDataUrl: resolvedStudio } : {}),
        ...(customMeta?.sleeveStyle
          ? { sleeveStyle: customMeta.sleeveStyle }
          : {}),
        ...(customMeta?.garmentBounds
          ? { garmentBounds: customMeta.garmentBounds }
          : {}),
        colorHex: spec.colorHex,
        colorName: spec.colorName,
      });
    }
    return list;
  }, [activeSlots, customGarmentMetaMap, extendedProductById]);

  const synthesisGarmentsKey = useMemo(
    () =>
      synthesisGarments
        .map(
          (g) =>
            `${g.slot}:${g.productId}:${g.variantId}:${g.garmentImageUrl}:${g.garmentCategory ?? ''}:${g.model3dUrl ?? ''}`,
        )
        .join('|'),
    [synthesisGarments],
  );
  const synthesisGarmentsRef = useRef(synthesisGarments);
  synthesisGarmentsRef.current = synthesisGarments;

  const activeGarmentCategory = useMemo<TryOnGarmentCategory>(() => {
    if (
      synthesisGarments.some(
        (g) => g.garmentCategory === TryOnGarmentCategory.OVERALL,
      )
    ) {
      return TryOnGarmentCategory.OVERALL;
    }
    if (
      synthesisGarments.some(
        (g) => g.garmentCategory === TryOnGarmentCategory.LOWER,
      )
    ) {
      return TryOnGarmentCategory.LOWER;
    }
    return TryOnGarmentCategory.UPPER;
  }, [synthesisGarments]);

  const needsFullBodyFraming = useMemo(
    () => requiresFullBodyFraming(activeGarmentCategory),
    [activeGarmentCategory],
  );

  const activeProductIds = useMemo(
    () => new Set(activeGarmentSpecs.map((spec) => spec.productId)),
    [activeGarmentSpecs],
  );

  const focusedSpec = useMemo(() => {
    return (
      activeGarmentSpecs.find((s) => s.slot === focusedSlot) ??
      activeGarmentSpecs[0] ??
      null
    );
  }, [activeGarmentSpecs, focusedSlot]);

  const totalOutfitPriceVnd = useMemo(
    () => activeGarmentSpecs.reduce((sum, spec) => sum + spec.priceVnd, 0),
    [activeGarmentSpecs],
  );

  const selectedGarmentsPip = useMemo(
    () =>
      activeGarmentSpecs.map((spec) => ({
        productId: spec.productId,
        name: spec.name,
        imageUrl: spec.garmentImageUrl,
        colorName: spec.colorName,
      })),
    [activeGarmentSpecs],
  );

  const activeGarmentSummaryText = useMemo(
    () =>
      activeGarmentSpecs
        .map((spec) => `${spec.name} · ${spec.colorName}`)
        .join(' + '),
    [activeGarmentSpecs],
  );

  const {
    serverQuota,
    serverQuotaLoading,
    serverPortrait,
    serverFileError,
    setServerFileError,
    serverRunning,
    serverProgress,
    serverResult,
    setServerResult,
    serverErrorBanner,
    setServerErrorBanner,
    serverPurgeSeconds,
    serverPurgedNotice,
    serverFileInputRef,
    cleanupServerVtonTransport,
    resetServerVtonSession,
    fetchServerVtonQuota,
    handleServerVtonSelectFile,
    handleServerVtonImportCurrentFrame,
    handleCancelServerVton,
    handleRunServerVton,
  } = useServerPresignedVtonSession({
    isActive,
    serverPrivacyConsent,
    personFrame,
    activeGarmentSpecs,
    synthesisGarments,
    tryOnMode,
    lightingPreset,
    activeGarmentCategory,
    needsFullBodyFraming,
    outfitTryOnRunMode,
    outfitTryOnSteps,
    priorityClass: 'P1_PRIVATE_USER_TRYON',
    getGuestHeader,
    createTryOnSocket,
    setBffReachability,
    setViewingSavedLook,
    portraitVisionPromiseRef,
    portraitVisionAbortRef,
    portraitVisionResultRef,
    setPortraitVisionLoading,
    garmentVisionAbortRef,
    garmentVisionPromiseRef,
    garmentVisionResultRef,
    setGarmentVisionLoading,
  });

  // Hydrate Zero-Trust Generative VTON capabilities & daily free quota once on modal open
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    void fetchTryOnCapabilities(getGuestHeader()).then((caps) => {
      if (cancelled) return;
      const reachability = getTryOnBffReachability();
      setCapabilities(caps);
      setBffReachability(reachability);
      if (
        !userPickedEngineRef.current &&
        caps.streamVtonAvailable === true &&
        !hasMultiGarmentPayload
      ) {
        setEngineMode('live_webrtc');
      }
      if (reachability !== 'offline') {
        void fetchServerVtonQuota(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isActive, fetchServerVtonQuota, hasMultiGarmentPayload]);

  // Clear session frame, revoke session consent & abort any in-flight synthesis when studio closes
  useEffect(() => {
    if (!isActive) {
      userPickedEngineRef.current = false;
      const pipActive = pipMirrorStore.getSnapshot().isMinimized;
      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      if (portraitVisionAbortRef.current) {
        portraitVisionAbortRef.current.abort();
        portraitVisionAbortRef.current = null;
      }
      if (garmentVisionAbortRef.current) {
        garmentVisionAbortRef.current.abort();
        garmentVisionAbortRef.current = null;
      }
      if (stylistVisionAbortRef.current) {
        stylistVisionAbortRef.current.abort();
        stylistVisionAbortRef.current = null;
      }
      clearMotionReelState();
      resetServerVtonSession();
      if (!pipActive) {
        sessionPersonStore.clearFrame(true);
        setPrivacyConsent(false);
        setPersonFrame(null);
        setCustomGarmentProducts([]);
      }
      setPortraitVisionLoading(false);
      setPortraitVisionResult(null);
      setPortraitVisionDismissed(false);
      portraitVisionPromiseRef.current = null;
      setGarmentVisionLoading(false);
      setGarmentVisionResult(null);
      setGarmentVisionDismissed(false);
      garmentVisionPromiseRef.current = null;
      setMultiLayerVisionNotice(null);
      setStylistVisionLoading(false);
      setStylistVisionResult(null);
      setStylistVisionOpen(false);
      setSynthesizing(false);
      setSynthesisProgress(null);
      setSynthesisError(null);
      setSynthesisResult(null);
      setViewingSavedLook(null);
      setShowMeasureEditor(false);
      setShowFitVisualizer(false);
    } else {
      const liveFrame = sessionPersonStore.getFrame();
      const pipSnap = pipMirrorStore.getSnapshot();
      if (
        pipSnap.activeGarment &&
        isCustomGarmentProductId(pipSnap.activeGarment.productId) &&
        pipSnap.activeGarment.imageUrl
      ) {
        const customProd = synthesizeCustomGarmentProduct(pipSnap.activeGarment);
        setCustomGarmentProducts((prev) =>
          prev.some((p) => p.id === customProd.id)
            ? prev
            : [customProd, ...prev],
        );
      }
      if (liveFrame && liveFrame.source !== 'preset') {
        setPersonFrame((prev) => prev ?? liveFrame);
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
        if (pipSnap.privacyConsent) {
          setPrivacyConsent(true);
        }
        if (liveFrame.source === 'upload') {
          setInputTab('upload');
        } else {
          setInputTab('camera');
        }
      }
    }
    return () => {
      cleanupServerVtonTransport();
    };
  }, [cleanupServerVtonTransport, clearMotionReelState, isActive, resetServerVtonSession]);

  // Fetch live crowd-calibrated size recommendation ONLY when user has saved `atelier_body_profile_v1`
  useEffect(() => {
    if (
      !isActive ||
      !bodyProfile ||
      !focusedSpec?.product ||
      isCustomGarmentProductId(focusedSpec.product.id)
    ) {
      return undefined;
    }
    let cancelled = false;
    setSizeRecLoading(true);

    const payload: Record<string, unknown> = {
      productId: focusedSpec.product.id,
      productSlug: focusedSpec.product.slug,
      slug: focusedSpec.product.slug,
      heightCm: bodyProfile.heightCm,
      weightKg: bodyProfile.weightKg,
      fitPreference: bodyProfile.fitPreference,
    };
    if (bodyProfile.bustCm && bodyProfile.bustCm >= 50) {
      payload.bustCm = bodyProfile.bustCm;
    }
    if (bodyProfile.waistCm && bodyProfile.waistCm >= 40) {
      payload.waistCm = bodyProfile.waistCm;
    }
    if (bodyProfile.hipCm && bodyProfile.hipCm >= 50) {
      payload.hipCm = bodyProfile.hipCm;
    }

    void apiFetch<ExtendedSizeRecommendResponse>(
      '/bff/v1/storefront/size-recommend',
      {
        method: 'POST',
        skipAuthRefresh: true,
        timeoutMs: 4500,
        body: JSON.stringify(payload),
      },
    ).then((res) => {
      if (cancelled) return;
      setSizeRecLoading(false);
      if (res.ok && res.data) {
        setSizeRecommendation(res.data);
        if (isCanonicalSizeCode(res.data.recommendedSize)) {
          setSelectedSizeCode(res.data.recommendedSize);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [bodyProfile, focusedSpec?.product, isActive]);

  const recommendedSizeLabel: CanonicalSizeCode | null =
    sizeRecommendation && isCanonicalSizeCode(sizeRecommendation.recommendedSize)
      ? sizeRecommendation.recommendedSize
      : bodyProfile?.recommendedSize ?? null;
  const recommendedFitLabel = bodyProfile
    ? BODY_FIT_PREF_VN[bodyProfile.fitPreference]
    : null;

  // Determine whether current tab shows Result View (<BeforeAfterSlider />) or Input Gate
  const isShowingResultStage = Boolean(
    personFrame &&
      ((inputTab === 'camera' && personFrame.source === 'camera') ||
        (inputTab === 'upload' && personFrame.source === 'upload')),
  );

  // Lock a newly captured / uploaded SessionPersonFrame
  const commitSessionPersonFrame = useCallback((frame: SessionPersonFrame) => {
    const stored = sessionPersonStore.setFrame(frame);
    setPersonFrame(stored);
    setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
    setViewingSavedLook(null);
  }, []);

  // Switch between Camera Mirror and Photo Upload cleanly
  const handleSwitchInputTab = useCallback((nextTab: InputTabId) => {
    setInputTab(nextTab);
    setViewingSavedLook(null);
  }, []);

  const isOutfitMode =
    tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && synthesisGarments.length >= 2;
  const synthesisMode: TryOnSynthesisMode = isOutfitMode ? 'OUTFIT' : 'SINGLE';

  // Cancel active Stage 2 synthesis cleanly without clearing the locked SessionPersonFrame
  const handleCancelSynthesis = useCallback(() => {
    const controller = activeAbortControllerRef.current;
    activeAbortControllerRef.current = null;
    synthesisReqIdRef.current += 1;
    if (controller) {
      controller.abort();
    }
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    showAtelierToast(
      'Đã hủy tác vụ ướm thử AI — ảnh dáng của bạn vẫn được giữ nguyên.',
      'gold',
    );
  }, []);

  // Vision Feature 1: Auto Portrait Preflight (non-preset user portraits with explicit privacyConsent)
  // Key strictly on portrait hash ONLY (never on `needsFullBodyFraming` or `activeGarmentCategory`),
  // so switching to an OVERALL dress never re-triggers Ollama qwen3.5:4b right as CatVTON starts.
  // Full-body framing warnings are evaluated locally from the cached `isFullBodyVisible` field.
  // Declared BEFORE Stage 2 synthesis effect so `portraitVisionPromiseRef` is ready in the same commit!
  const needsFullBodyFramingRef = useRef(needsFullBodyFraming);
  needsFullBodyFramingRef.current = needsFullBodyFraming;
  const activeGarmentCategoryRef = useRef(activeGarmentCategory);
  activeGarmentCategoryRef.current = activeGarmentCategory;

  const serverPortraitHash = serverPortrait?.sha256Hash ?? null;
  const serverPortraitPreviewUrl = serverPortrait?.previewDataUrl ?? null;
  const personFrameHash = personFrame?.frameHash ?? null;
  const personFrameDataUrl = personFrame?.dataUrl ?? null;
  const personFrameSource = personFrame?.source ?? null;

  const activePortraitVisionTarget = useMemo(() => {
    if (!isActive || !privacyConsent) return null;
    if (engineMode === 'server_vton') {
      if (!serverPortraitPreviewUrl || !serverPortraitHash) return null;
      return {
        key: `server:${serverPortraitHash}`,
        imageSource: serverPortraitPreviewUrl,
      };
    }
    if (!personFrameDataUrl || !personFrameHash || personFrameSource === 'preset') {
      return null;
    }
    return {
      key: `frame:${personFrameHash}`,
      imageSource: personFrameDataUrl,
    };
  }, [
    engineMode,
    isActive,
    personFrameDataUrl,
    personFrameHash,
    personFrameSource,
    privacyConsent,
    serverPortraitHash,
    serverPortraitPreviewUrl,
  ]);
  const activePortraitVisionKeyRef = useRef<string | null>(null);
  activePortraitVisionKeyRef.current = activePortraitVisionTarget?.key ?? null;

  useEffect(() => {
    if (portraitVisionAbortRef.current) {
      portraitVisionAbortRef.current.abort();
      portraitVisionAbortRef.current = null;
    }

    if (!activePortraitVisionTarget) {
      portraitVisionPromiseRef.current = null;
      setPortraitVisionLoading(false);
      setPortraitVisionResult(null);
      setPortraitVisionDismissed(false);
      return undefined;
    }

    const controller = new AbortController();
    portraitVisionAbortRef.current = controller;
    setPortraitVisionDismissed(false);
    setPortraitVisionLoading(true);
    setPortraitVisionResult(null);

    const entry: {
      key: string;
      promise: Promise<TryOnVisionInspectResponse | null>;
      settled: boolean;
    } = {
      key: activePortraitVisionTarget.key,
      promise: Promise.resolve(null),
      settled: false,
    };

    const runPromise = (async (): Promise<TryOnVisionInspectResponse | null> => {
      try {
        const prepared = await prepareVisionDataUrlFromImageSource(
          activePortraitVisionTarget.imageSource,
          640,
        );
        if (controller.signal.aborted || !prepared) {
          return null;
        }
        const res = await inspectTryOnVision(
          {
            task: 'PORTRAIT_PREFLIGHT',
            imageDataUrl: prepared,
            privacyConsent: true,
            requiresFullBody: needsFullBodyFramingRef.current,
            targetCategory: activeGarmentCategoryRef.current,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return null;
        const resolved = res?.portraitCheck ? res : null;
        portraitVisionResultRef.current = resolved;
        setPortraitVisionResult(resolved);
        return resolved;
      } finally {
        entry.settled = true;
        if (portraitVisionAbortRef.current === controller) {
          portraitVisionAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setPortraitVisionLoading(false);
        }
      }
    })();

    entry.promise = runPromise;
    portraitVisionPromiseRef.current = entry;

    return () => {
      controller.abort();
      if (portraitVisionAbortRef.current === controller) {
        portraitVisionAbortRef.current = null;
      }
    };
  }, [activePortraitVisionTarget]);

  // Trigger Zero-Trust Generative VTON synthesis ONLY after explicit 15-min privacyConsent === true
  // NOTE: Lighting preset changes and size changes (XS/S/M/L/XL) NEVER re-trigger redundant GPU synthesis.
  // Failed requests stop cleanly on error until the user changes garment/frame or clicks "Thử lại ngay".
  useEffect(() => {
    const currentGarments = synthesisGarmentsRef.current;
    if (
      !isActive ||
      engineMode !== 'ar_mirror' ||
      !isShowingResultStage ||
      !personFrame ||
      !privacyConsent ||
      currentGarments.length === 0 ||
      !synthesisGarmentsKey
    ) {
      return undefined;
    }

    const reqId = synthesisReqIdRef.current + 1;
    synthesisReqIdRef.current = reqId;
    const controller = new AbortController();
    activeAbortControllerRef.current = controller;
    let cancelled = false;
    const expectedStepTotal =
      synthesisMode === 'OUTFIT' ? Math.max(1, currentGarments.length) : 1;

    void (async () => {
      const cacheKey = await computeTryOnCacheKey(
        personFrame.frameHash,
        currentGarments,
        'atelier',
        'fast',
      );
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      const cachedHit = sessionPersonStore.getCachedResult(cacheKey);
      if (cachedHit) {
        // Instant < 150ms SHA-256 cache hit — NO optical blur veil flash!
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        setSynthesizing(false);
        setSynthesisProgress(null);
        setSynthesisError(null);
        setSynthesisResult({
          ...cachedHit,
          cacheKey,
          cacheHit: true,
          providerBadge: INSTANT_CACHE_BADGE,
        });
        return;
      }

      // Cache miss -> display 4-beat Anywear OpticalBlurVeil with live Socket.io progress
      setSynthesisError(null);
      setScanStepIndex(0);
      const firstSequentialLabel =
        outfitTryOnRunMode === 'full_outfit' && outfitTryOnSteps.length > 0
          ? outfitTryOnSteps[0]?.stageLabelVi
          : undefined;
      setSynthesisProgress({
        status: 'QUEUED',
        progressPct: 12,
        stageLabel:
          firstSequentialLabel || 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
        stepCurrent: 1,
        stepTotal: expectedStepTotal,
      });
      setSynthesizing(true);

      // Coordinate VRAM handoff & harvest PORTRAIT_PREFLIGHT / GARMENT_ANALYZE visionHints cleanly before CatVTON.
      // Actively abort any lingering Ollama vision preflight after brief wait so qwen3.5:4b (2.47 GB VRAM)
      // NEVER competes with CatVTON inside the 4 GB GPU budget.
      let freshPortraitVision: TryOnVisionInspectResponse | null =
        portraitVisionResultRef.current;
      const expectedPortraitKey = activePortraitVisionKeyRef.current;
      const activePortraitEntry = portraitVisionPromiseRef.current;
      if (
        expectedPortraitKey &&
        activePortraitEntry &&
        activePortraitEntry.key === expectedPortraitKey &&
        !activePortraitEntry.settled
      ) {
        const awaitedPortrait = await waitWithSignalTimeout(
          activePortraitEntry.promise,
          4_500,
          controller.signal,
        );
        if (awaitedPortrait) {
          freshPortraitVision = awaitedPortrait;
        }
        if (
          !cancelled &&
          synthesisReqIdRef.current === reqId &&
          !activePortraitEntry.settled
        ) {
          portraitVisionAbortRef.current?.abort();
          portraitVisionAbortRef.current = null;
          if (portraitVisionPromiseRef.current === activePortraitEntry) {
            portraitVisionPromiseRef.current = null;
          }
          setPortraitVisionLoading(false);
        }
      } else if (
        !cancelled &&
        synthesisReqIdRef.current === reqId &&
        portraitVisionAbortRef.current
      ) {
        portraitVisionAbortRef.current.abort();
        portraitVisionAbortRef.current = null;
        portraitVisionPromiseRef.current = null;
        setPortraitVisionLoading(false);
      }
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      let freshGarmentVision: TryOnVisionInspectResponse | null =
        garmentVisionResultRef.current;
      if (
        garmentVisionPromiseRef.current &&
        currentGarments.some((g) => isCustomGarmentProductId(g.productId))
      ) {
        const awaitedGarment = await waitWithSignalTimeout(
          garmentVisionPromiseRef.current,
          2_500,
          controller.signal,
        );
        if (awaitedGarment) {
          freshGarmentVision = awaitedGarment;
        }
      }
      if (
        !cancelled &&
        synthesisReqIdRef.current === reqId &&
        garmentVisionAbortRef.current
      ) {
        garmentVisionAbortRef.current.abort();
        garmentVisionAbortRef.current = null;
        garmentVisionPromiseRef.current = null;
        setGarmentVisionLoading(false);
      }
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      const latestGarments = synthesisGarmentsRef.current.length > 0
        ? synthesisGarmentsRef.current
        : currentGarments;
      const resolvedVisionHints = buildSynthesisVisionHints(
        freshPortraitVision ?? portraitVisionResultRef.current,
        freshGarmentVision ?? garmentVisionResultRef.current,
        latestGarments,
      );

      try {
        const result = await synthesizeTryOn({
          personFrame,
          garments: latestGarments,
          lightingPreset: 'atelier',
          privacyConsent: true,
          garmentCategory: activeGarmentCategory,
          requiresFullBodyFraming: needsFullBodyFraming,
          mode: synthesisMode,
          qualityMode: 'fast',
          ...(resolvedVisionHints ? { visionHints: resolvedVisionHints } : {}),
          signal: controller.signal,
          onStageChange: (stageIdx) => {
            if (!cancelled && synthesisReqIdRef.current === reqId) {
              setScanStepIndex(stageIdx);
            }
          },
          onProgress: (update) => {
            if (!cancelled && synthesisReqIdRef.current === reqId) {
              const stepIdx = Math.max(
                0,
                Math.min(
                  outfitTryOnSteps.length - 1,
                  (update.stepCurrent ?? 1) - 1,
                ),
              );
              const mappedStepLabel =
                outfitTryOnRunMode === 'full_outfit' &&
                outfitTryOnSteps.length > 0
                  ? outfitTryOnSteps[stepIdx]?.stageLabelVi
                  : undefined;
              const liveStepLabel =
                mappedStepLabel && update.stageLabel?.includes('bước ')
                  ? `${mappedStepLabel} · ${update.stageLabel}`
                  : mappedStepLabel;
              setSynthesisProgress(
                liveStepLabel
                  ? {
                      ...update,
                      stageLabel: liveStepLabel,
                      stepTotal: outfitTryOnSteps.length,
                    }
                  : update,
              );
            }
          },
        });

        if (!cancelled && synthesisReqIdRef.current === reqId) {
          if (activeAbortControllerRef.current === controller) {
            activeAbortControllerRef.current = null;
          }
          setBffReachability('online');
          setSynthesisResult(result);
          setSynthesisProgress(null);
          setSynthesisError(null);
          setSynthesizing(false);
          void fetchServerVtonQuota(true);
          void fetchTryOnCapabilities(getGuestHeader(), { force: true }).then(
            (caps) => {
              if (!cancelled) {
                setCapabilities(caps);
                setBffReachability(getTryOnBffReachability());
              }
            },
          );
        }
      } catch (err) {
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        if (!cancelled && synthesisReqIdRef.current === reqId) {
          setSynthesizing(false);
          setSynthesisProgress(null);
          if (!isAbortError(err)) {
            // Strict P0-3: clear stale AI result so we NEVER display an old image or fake slider on error!
            setSynthesisResult(null);
            const classified = classifySynthesisError(err);
            setSynthesisError(classified);
            showAtelierToast(classified.message, 'warning');
            if (classified.isNetworkUnreachable) {
              markTryOnBffReachability('offline');
              setBffReachability('offline');
              // Do NOT fire doomed `/quota` or `/capabilities` requests when BFF is unreachable!
            } else {
              markTryOnBffReachability('online');
              setBffReachability('online');
              void fetchServerVtonQuota(true);
              if (classified.isLocalWorkerOffline) {
                void fetchTryOnCapabilities(getGuestHeader(), {
                  force: true,
                }).then((caps) => {
                  if (!cancelled) {
                    setCapabilities(caps);
                    setBffReachability(getTryOnBffReachability());
                  }
                });
              }
            }
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (activeAbortControllerRef.current === controller) {
        activeAbortControllerRef.current = null;
      }
      controller.abort();
    };
  }, [
    activeGarmentCategory,
    engineMode,
    fetchServerVtonQuota,
    isActive,
    isShowingResultStage,
    needsFullBodyFraming,
    outfitTryOnRunMode,
    outfitTryOnSteps,
    personFrame,
    privacyConsent,
    synthesisGarmentsKey,
    synthesisMode,
    synthesisRetryNonce,
  ]);

  // Mode & Wardrobe selection handlers (NEVER clear locked SessionPersonFrame!)
  const handleSwitchTryOnMode = useCallback(
    (nextMode: TryOnMode) => {
      setTryOnMode(nextMode);
      setViewingSavedLook(null);
      if (nextMode === TryOnMode.SINGLE) {
        const keep = focusedSpec ?? activeGarmentSpecs[0];
        if (keep) {
          setActiveSlots({
            [keep.slot]: {
              productId: keep.productId,
              variantIdx: keep.variantIdx,
            },
          });
          setFocusedSlot(keep.slot);
        }
        return;
      }

      setActiveSlots((prev) => {
        const next: ActiveSlots = { ...prev };
        const keys = Object.keys(next) as TryOnGarmentSlot[];
        if (keys.length >= 2) return next;

        const hasOnePiece = Boolean(next.onePiece);
        const hasUpper = Boolean(next.upper);
        const hasLower = Boolean(next.lower);
        const hasOuterwear = Boolean(next.outerwear);

        const findBySlot = (slot: TryOnGarmentSlot) =>
          allProducts.find((p) => inferGarmentSlot(p) === slot);

        if (hasOnePiece && !hasOuterwear) {
          const outer = findBySlot('outerwear');
          if (outer) next.outerwear = { productId: outer.id, variantIdx: 0 };
        } else if ((hasUpper || hasOuterwear) && !hasLower && !hasOnePiece) {
          const lower = findBySlot('lower');
          if (lower) next.lower = { productId: lower.id, variantIdx: 0 };
          if (!hasUpper && hasOuterwear) {
            const upper = findBySlot('upper');
            if (upper) next.upper = { productId: upper.id, variantIdx: 0 };
          }
        } else if (hasLower && !hasUpper && !hasOuterwear) {
          const upper = findBySlot('upper') ?? findBySlot('outerwear');
          if (upper) {
            next[inferGarmentSlot(upper)] = {
              productId: upper.id,
              variantIdx: 0,
            };
          }
        } else if (keys.length === 0) {
          const upper = findBySlot('upper') ?? allProducts[0];
          const lower = findBySlot('lower');
          if (upper) {
            next[inferGarmentSlot(upper)] = {
              productId: upper.id,
              variantIdx: 0,
            };
          }
          if (lower) next.lower = { productId: lower.id, variantIdx: 0 };
        }
        return next;
      });
    },
    [activeGarmentSpecs, allProducts, focusedSpec],
  );

  const handleWearProduct = useCallback(
    (product: ProductSpuDto) => {
      const slot = inferGarmentSlot(product);
      setCartNotice(null);
      setViewingSavedLook(null);
      if (!isCustomGarmentProductId(product.id)) {
        setGarmentVisionResult(null);
        garmentVisionResultRef.current = null;
        setMultiLayerVisionNotice(null);
      }

      if (tryOnMode === TryOnMode.SINGLE) {
        setActiveSlots({
          [slot]: { productId: product.id, variantIdx: 0 },
        });
        setFocusedSlot(slot);
        return;
      }

      setActiveSlots((prev) => {
        const next: ActiveSlots = { ...prev };
        for (const k of SLOT_ORDER) {
          if (k !== slot && next[k]?.productId === product.id) {
            delete next[k];
          }
        }
        if (slot === 'onePiece') {
          delete next.upper;
          delete next.lower;
          next.onePiece = { productId: product.id, variantIdx: 0 };
        } else if (slot === 'upper' || slot === 'lower') {
          delete next.onePiece;
          next[slot] = { productId: product.id, variantIdx: 0 };
        } else {
          next.outerwear = { productId: product.id, variantIdx: 0 };
        }
        return next;
      });
      setFocusedSlot(slot);
    },
    [tryOnMode],
  );

  const handleApplyEntireStudioOutfit = useCallback(() => {
    if (studioProducts.length === 0) return;
    const next: ActiveSlots = {};
    for (const product of studioProducts) {
      const slot = inferGarmentSlot(product);
      if (slot === 'onePiece') {
        delete next.upper;
        delete next.lower;
        next.onePiece = { productId: product.id, variantIdx: 0 };
      } else if (slot === 'upper' || slot === 'lower') {
        if (!next.onePiece) {
          next[slot] = { productId: product.id, variantIdx: 0 };
        }
      } else {
        next.outerwear = { productId: product.id, variantIdx: 0 };
      }
    }
    const keys = Object.keys(next) as TryOnGarmentSlot[];
    if (keys.length === 0) return;
    setActiveSlots(next);
    setFocusedSlot(keys[0]!);
    setViewingSavedLook(null);
    setTryOnMode(
      keys.length >= 2 ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE,
    );
  }, [studioProducts]);

  const handleRemoveSlot = useCallback(
    (slot: TryOnGarmentSlot) => {
      if (activeGarmentSpecs.length <= 1) return;
      setViewingSavedLook(null);
      setActiveSlots((prev) => {
        const next = { ...prev };
        delete next[slot];
        return next;
      });
      if (focusedSlot === slot) {
        const remaining = activeGarmentSpecs.find((s) => s.slot !== slot);
        if (remaining) setFocusedSlot(remaining.slot);
      }
    },
    [activeGarmentSpecs, focusedSlot],
  );

  const handleSelectColorSwatch = useCallback(
    (variantIdx: number) => {
      if (!focusedSpec) return;
      setViewingSavedLook(null);
      setActiveSlots((prev) => ({
        ...prev,
        [focusedSpec.slot]: {
          productId: focusedSpec.productId,
          variantIdx,
        },
      }));
    },
    [focusedSpec],
  );

  const handleSaveMeasurementsInline = useCallback(async () => {
    const parsedBust =
      editBustCm && Number(editBustCm) >= 50 ? Number(editBustCm) : undefined;
    const parsedWaist =
      editWaistCm && Number(editWaistCm) >= 40 ? Number(editWaistCm) : undefined;
    const parsedHip =
      editHipCm && Number(editHipCm) >= 50 ? Number(editHipCm) : undefined;

    setSizeRecLoading(true);
    let recSize: CanonicalSizeCode = 'M';
    let liveResult: ExtendedSizeRecommendResponse | null = null;

    if (focusedSpec?.product) {
      const payload: Record<string, unknown> = {
        productId: focusedSpec.product.id,
        productSlug: focusedSpec.product.slug,
        slug: focusedSpec.product.slug,
        heightCm: editHeightCm,
        weightKg: editWeightKg,
        fitPreference: editFitPref,
      };
      if (parsedBust) payload.bustCm = parsedBust;
      if (parsedWaist) payload.waistCm = parsedWaist;
      if (parsedHip) payload.hipCm = parsedHip;

      const res = await apiFetch<ExtendedSizeRecommendResponse>(
        '/bff/v1/storefront/size-recommend',
        {
          method: 'POST',
          skipAuthRefresh: true,
          timeoutMs: 6000,
          body: JSON.stringify(payload),
        },
      );
      if (res.ok && res.data) {
        liveResult = res.data;
        if (isCanonicalSizeCode(res.data.recommendedSize)) {
          recSize = res.data.recommendedSize;
        }
      }
    }

    const nextSharedProfile: SharedBodyProfileV1 = {
      heightCm: editHeightCm,
      weightKg: editWeightKg,
      ...(parsedBust ? { bustCm: parsedBust } : {}),
      ...(parsedWaist ? { waistCm: parsedWaist } : {}),
      ...(parsedHip ? { hipCm: parsedHip } : {}),
      fitPreference: editFitPref,
      recommendedSize: recSize,
      updatedAt: Date.now(),
    };

    saveSharedBodyProfile(nextSharedProfile);
    // Keep Outfit Studio profile mirrored ONLY on explicit user save
    const studioMirror: StudioSizeProfile = {
      heightCm: editHeightCm,
      weightKg: editWeightKg,
      bustCm: parsedBust ?? liveResult?.estimatedMeasurements?.bustCm ?? 84,
      waistCm: parsedWaist ?? liveResult?.estimatedMeasurements?.waistCm ?? 66,
      hipCm: parsedHip ?? liveResult?.estimatedMeasurements?.hipCm ?? 90,
      fitPreference: mapProfileFitToApiFit(editFitPref),
      recommendedSize: recSize,
      updatedAt: new Date(nextSharedProfile.updatedAt).toISOString(),
    };
    saveStudioSizeProfile(studioMirror);

    setBodyProfile(nextSharedProfile);
    if (liveResult) {
      setSizeRecommendation(liveResult);
    }
    setSelectedSizeCode(recSize);
    setSizeRecLoading(false);
    setShowMeasureEditor(false);
    setShowFitVisualizer(Boolean(liveResult));
    showAtelierToast(
      liveResult?.crowdAdjusted && liveResult.crowdAdjustmentReason
        ? `Size ${recSize} — ${liveResult.crowdAdjustmentReason}`
        : `Đã lưu số đo ${editHeightCm}cm · ${editWeightKg}kg — đồng bộ Size ${recSize} vào giỏ hàng.`,
      'gold',
    );
  }, [
    editBustCm,
    editFitPref,
    editHeightCm,
    editHipCm,
    editWaistCm,
    editWeightKg,
    focusedSpec?.product,
  ]);

  // Compact Compare Bar Actions — STRICT P0-3 INVARIANT:
  // NEVER fall back to `personFrame.dataUrl` or `serverPortrait.previewDataUrl`!
  const resolvedAfterUrl =
    viewingSavedLook?.resultDataUrl ??
    (engineMode === 'server_vton'
      ? serverResult?.resultUrl ?? null
      : synthesisResult?.resultDataUrl ?? null);

  const referenceBeforeUrl =
    engineMode === 'server_vton'
      ? serverPortrait?.previewDataUrl ?? null
      : personFrame?.dataUrl ?? null;

  const hasValidAiResult = Boolean(
    resolvedAfterUrl &&
      referenceBeforeUrl &&
      resolvedAfterUrl !== referenceBeforeUrl &&
      (engineMode === 'server_vton' ? !serverErrorBanner : !synthesisError),
  );

  const canSaveCurrent = Boolean(
    hasValidAiResult &&
      (engineMode === 'server_vton'
        ? Boolean(serverResult?.resultUrl && !serverRunning)
        : Boolean(
            isShowingResultStage &&
              synthesisResult?.resultDataUrl &&
              !synthesizing,
          )) &&
      savedLooks.length < MAX_SAVED_LOOKS,
  );

  const handleRetrySynthesis = useCallback(() => {
    if (synthesizing) return;
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisRetryNonce((prev) => prev + 1);
  }, [synthesizing]);

  // Vision Feature 2: Smart Custom Garment Analyze (updates sleeveStyle for cleaner CatVTON mask)
  const runCustomGarmentVisionInspect = useCallback(
    async (params: {
      productId: string;
      imageSource: string;
      currentSleeveStyle?: GarmentSleeveStyle;
      targetCategory?: TryOnGarmentCategory;
      precomputedVision?: TryOnVisionInspectResponse | null;
    }) => {
      if (garmentVisionAbortRef.current) {
        garmentVisionAbortRef.current.abort();
      }

      if (params.precomputedVision?.garmentAnalysis) {
        garmentVisionResultRef.current = params.precomputedVision;
        setGarmentVisionDismissed(false);
        setGarmentVisionLoading(false);
        setGarmentVisionResult(params.precomputedVision);
        const detectedSleeve = params.precomputedVision.garmentAnalysis.sleeveStyle;
        if (
          detectedSleeve &&
          detectedSleeve !== (params.currentSleeveStyle ?? 'short_sleeve')
        ) {
          setCustomGarmentMetaMap((prev) => ({
            ...prev,
            [params.productId]: {
              ...(prev[params.productId] ?? {}),
              sleeveStyle: detectedSleeve,
            },
          }));
        }
        return;
      }

      const controller = new AbortController();
      garmentVisionAbortRef.current = controller;
      setGarmentVisionDismissed(false);
      setGarmentVisionLoading(true);
      setGarmentVisionResult(null);
      garmentVisionResultRef.current = null;

      let runPromise: Promise<TryOnVisionInspectResponse | null> | null = null;
      runPromise = (async (): Promise<TryOnVisionInspectResponse | null> => {
        try {
          const prepared = await prepareVisionDataUrlFromImageSource(
            params.imageSource,
            640,
          );
          if (controller.signal.aborted || !prepared) {
            return null;
          }
          const res = await inspectTryOnVision(
            {
              task: 'GARMENT_ANALYZE',
              imageDataUrl: prepared,
              ...(params.targetCategory
                ? { targetCategory: params.targetCategory }
                : {}),
            },
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return null;
          if (res?.garmentAnalysis) {
            garmentVisionResultRef.current = res;
            setGarmentVisionResult(res);
            const detectedSleeve = res.garmentAnalysis.sleeveStyle;
            if (
              detectedSleeve &&
              detectedSleeve !== (params.currentSleeveStyle ?? 'short_sleeve')
            ) {
              setCustomGarmentMetaMap((prev) => ({
                ...prev,
                [params.productId]: {
                  ...(prev[params.productId] ?? {}),
                  sleeveStyle: detectedSleeve,
                },
              }));
            }
            return res;
          }
          return null;
        } finally {
          if (garmentVisionPromiseRef.current === runPromise) {
            garmentVisionPromiseRef.current = null;
          }
          if (!controller.signal.aborted) {
            setGarmentVisionLoading(false);
          }
        }
      })();

      garmentVisionPromiseRef.current = runPromise;
      await runPromise;
    },
    [],
  );

  // Vision Feature 3: AI Stylist Critique on Synthesized Try-On Result
  useEffect(() => {
    if (stylistVisionAbortRef.current) {
      stylistVisionAbortRef.current.abort();
      stylistVisionAbortRef.current = null;
    }
    setStylistVisionLoading(false);
    setStylistVisionResult(null);
    setStylistVisionOpen(false);
  }, [resolvedAfterUrl]);

  const activeMotionGarmentKey = useMemo(
    () =>
      activeGarmentSpecs
        .map((spec) => `${spec.slot}:${spec.productId}:${spec.variantId}`)
        .join('|'),
    [activeGarmentSpecs],
  );

  // Zero-PII RAM-only: purge 2.5D Motion Reel whenever garment, portrait, result, mode, or modal changes
  useEffect(() => {
    clearMotionReelState();
  }, [
    activeMotionGarmentKey,
    clearMotionReelState,
    engineMode,
    isActive,
    personFrame?.frameHash,
    resolvedAfterUrl,
    serverPortrait?.sha256Hash,
  ]);

  const cloudI2vReady = Boolean(capabilities?.cloudI2vReady);
  const activeMotionEngineMode: 'offline_2_5d' | 'cloud_i2v' = cloudI2vReady
    ? motionEngineMode
    : 'offline_2_5d';

  const handleGenerateMotionReel = useCallback(
    async (
      presetOverride?: MotionReelPreset,
      modeOverride?: 'offline_2_5d' | 'cloud_i2v',
    ) => {
      if (!hasValidAiResult || !resolvedAfterUrl) return;
      const targetPreset = presetOverride ?? motionPreset;
      const targetMode = modeOverride ?? activeMotionEngineMode;
      const isCloudI2v = targetMode === 'cloud_i2v';

      if (motionReelAbortRef.current) {
        motionReelAbortRef.current.abort();
      }
      const controller = new AbortController();
      motionReelAbortRef.current = controller;
      setMotionReelLoading(true);
      setMotionReelError(null);

      const motionPromptByPreset: Record<MotionReelPreset, string> = {
        editorial_sway: 'subtle runway turn and natural fabric sway',
        runway_zoom:
          'confident menswear studio step forward with natural cloth drape',
        gentle_breeze:
          'gentle studio breeze rippling fabric naturally while standing poised',
        depth_orbit:
          'smooth 15-degree 3D parallax camera orbit preserving crisp face and fabric folds',
      };

      try {
        const clothType = resolveMotionReelClothType(
          focusedSpec,
          activeGarmentSpecs,
        );

        // Local 0₫ mode: prefer 60 FPS WebGL2 3D Depth-Parallax Player first (`Depth-Anything-V2`),
        // falling back seamlessly to `requestOfflineMotionReel` animated WebP if depth-map fails!
        if (!isCloudI2v) {
          try {
            const depthRes = await fetchTryOnDepthMap({
              imageDataUrl: resolvedAfterUrl,
              clothType,
              privacyConsent: true,
              headers: getGuestHeader(),
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (depthRes.ok && depthRes.depthMapDataUrl) {
              setDepthMapData(depthRes);
              setMotionReel(null);
              setMotionPreset(targetPreset);
              setMotionViewMode('motion');
              showAtelierToast(
                'Đã dựng Video 3D 60 FPS (Depth-Anything-V2 · 0₫ · RAM-only).',
                'gold',
              );
              return;
            }
          } catch (depthErr) {
            if (isAbortError(depthErr) || controller.signal.aborted) return;
            // Seamlessly fall through to offline animated WebP motion reel
          }
        }

        const result = await requestOfflineMotionReel({
          imageDataUrl: resolvedAfterUrl,
          clothType,
          preset: targetPreset,
          durationSeconds: 3.0,
          fps: isCloudI2v ? 12 : 18,
          outputFormat: isCloudI2v ? 'mp4' : 'webp',
          mode: targetMode,
          ...(isCloudI2v
            ? { motionPrompt: motionPromptByPreset[targetPreset] }
            : {}),
          headers: getGuestHeader(),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setDepthMapData(null);
        setMotionReel(result);
        setMotionViewMode('motion');
        showAtelierToast(
          result.contentType.startsWith('video/') || result.mode === 'cloud_i2v'
            ? 'Đã tạo Video AI Thật trên Cloud GPU (0₫ · chỉ giữ tạm trên RAM).'
            : 'Đã tạo Ảnh Động 2.5D Lookbook offline (0₫ · chỉ giữ tạm trên RAM).',
          'gold',
        );
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        const message =
          err instanceof TryOnSynthesisError || err instanceof Error
            ? err.message
            : isCloudI2v
              ? 'Cloud GPU tạo Video AI Thật tạm thời chưa sẵn sàng. Bạn có thể dùng chế độ 2.5D Offline (0₫) ngay bên cạnh.'
              : 'Dịch vụ tạo Ảnh Động 2.5D offline hiện tạm bận. Ảnh thử đồ tĩnh HD của bạn vẫn được giữ nguyên.';
        setMotionReelError(message);
      } finally {
        if (motionReelAbortRef.current === controller) {
          motionReelAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setMotionReelLoading(false);
        }
      }
    },
    [
      activeGarmentSpecs,
      activeMotionEngineMode,
      focusedSpec,
      hasValidAiResult,
      motionPreset,
      resolvedAfterUrl,
    ],
  );

  const handleDownloadMotionReel = useCallback(() => {
    if (!motionReel?.motionDataUrl || typeof document === 'undefined') {
      return;
    }
    const isVideo =
      motionReel.contentType.startsWith('video/') ||
      motionReel.format === 'mp4';
    const downloadFileName = isVideo
      ? `tryvibe-catwalk-ai-${motionReel.preset}.mp4`
      : `tryvibe-lookbook-2.5d-${motionReel.preset}.webp`;

    const bytes = dataUrlToUint8Array(motionReel.motionDataUrl);
    if (!bytes || bytes.byteLength === 0) {
      const fallbackAnchor = document.createElement('a');
      fallbackAnchor.href = motionReel.motionDataUrl;
      fallbackAnchor.download = downloadFileName;
      document.body.appendChild(fallbackAnchor);
      fallbackAnchor.click();
      document.body.removeChild(fallbackAnchor);
      return;
    }
    const blobBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(blobBuffer).set(bytes);
    const blob = new Blob([blobBuffer], {
      type: motionReel.contentType || (isVideo ? 'video/mp4' : 'image/webp'),
    });
    const blobUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = downloadFileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
    }, 1500);
  }, [motionReel]);

  const handleRequestStylistVisionReview = useCallback(async () => {
    if (stylistVisionLoading || !resolvedAfterUrl) return;
    if (stylistVisionResult?.stylistCritique) {
      setStylistVisionOpen((prev) => !prev);
      return;
    }

    if (stylistVisionAbortRef.current) {
      stylistVisionAbortRef.current.abort();
    }
    const controller = new AbortController();
    stylistVisionAbortRef.current = controller;
    setStylistVisionLoading(true);

    try {
      const prepared = await prepareVisionDataUrlFromImageSource(
        resolvedAfterUrl,
        640,
      );
      if (controller.signal.aborted) return;
      if (!prepared) {
        showAtelierToast(
          'Không thể đọc khung ảnh kết quả để nhận xét lúc này.',
          'warning',
        );
        return;
      }

      const primarySpec = focusedSpec ?? activeGarmentSpecs[0] ?? null;
      const summaryParts = [
        primarySpec?.name || activeGarmentSummaryText || 'Thiết kế TryVibe',
        primarySpec?.colorName ? `màu ${primarySpec.colorName}` : '',
        activeGarmentCategory,
      ].filter(Boolean);
      const garmentSummary = summaryParts.join(' · ').slice(0, 240);

      const res = await inspectTryOnVision(
        {
          task: 'RESULT_STYLIST',
          imageDataUrl: prepared,
          privacyConsent: true,
          garmentSummary,
          targetCategory: activeGarmentCategory,
        },
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      if (res?.stylistCritique) {
        setStylistVisionResult(res);
        setStylistVisionOpen(true);
      } else {
        showAtelierToast(
          'AI Stylist tạm thời bận — bạn vẫn có thể lưu ảnh hoặc đặt mua ngay.',
          'warning',
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        setStylistVisionLoading(false);
      }
    }
  }, [
    activeGarmentCategory,
    activeGarmentSpecs,
    activeGarmentSummaryText,
    focusedSpec,
    resolvedAfterUrl,
    stylistVisionLoading,
    stylistVisionResult,
  ]);

  const handleGarmentPayloadDrop = useCallback(
    (
      payload: TryOnDragGarmentPayload,
      precomputedVision?: TryOnVisionInspectResponse | null,
    ) => {
      const matched =
        extendedProductById.get(payload.productId) ??
        (payload.slug
          ? allProducts.find((p) => p.slug === payload.slug)
          : undefined);
      if (matched) {
        handleWearProduct(matched);
        if (isCustomGarmentProductId(matched.id) && payload.imageUrl) {
          setMultiLayerVisionNotice(null);
          void runCustomGarmentVisionInspect({
            productId: matched.id,
            imageSource: payload.garmentStudioDataUrl ?? payload.imageUrl,
            currentSleeveStyle: payload.sleeveStyle,
            targetCategory: payload.garmentCategory,
            precomputedVision,
          });
        }
        showAtelierToast(`Đã chọn "${matched.name}" để ướm thử!`, 'gold');
        return;
      }

      if (payload.imageUrl) {
        setMultiLayerVisionNotice(null);
        const customProd = synthesizeCustomGarmentProduct(payload);
        if (
          payload.garmentRgbaDataUrl ||
          payload.garmentStudioDataUrl ||
          payload.sleeveStyle ||
          payload.garmentBounds
        ) {
          setCustomGarmentMetaMap((prev) => ({
            ...prev,
            [customProd.id]: {
              garmentRgbaDataUrl: payload.garmentRgbaDataUrl,
              garmentStudioDataUrl: payload.garmentStudioDataUrl,
              sleeveStyle: payload.sleeveStyle,
              garmentBounds: payload.garmentBounds,
            },
          }));
        }
        setCustomGarmentProducts((prev) => [
          customProd,
          ...prev.filter((p) => p.id !== customProd.id),
        ]);
        handleWearProduct(customProd);
        void runCustomGarmentVisionInspect({
          productId: customProd.id,
          imageSource: payload.garmentStudioDataUrl ?? payload.imageUrl,
          currentSleeveStyle: payload.sleeveStyle,
          targetCategory: payload.garmentCategory,
          precomputedVision,
        });
        showAtelierToast(
          `Đã đặt "${customProd.name}" vào gương thử đồ AI!`,
          'gold',
        );
        return;
      }

      showAtelierToast(
        `Đã nhận "${payload.name}" — chọn mẫu tương ứng trong Tủ đồ Atelier.`,
        'gold',
      );
    },
    [
      allProducts,
      extendedProductById,
      handleWearProduct,
      runCustomGarmentVisionInspect,
    ],
  );

  const handleMultiLayerGarmentPayloadsDrop = useCallback(
    (
      payloads: TryOnDragGarmentPayload[],
      scanRes?: TryOnMultiLayerScanResponse | null,
    ) => {
      if (payloads.length <= 1) {
        if (payloads[0]) {
          handleGarmentPayloadDrop(payloads[0]);
        }
        return;
      }

      const createdProducts: ProductSpuDto[] = [];
      const nextSlots: ActiveSlots = {};
      const metaPatch: Record<
        string,
        {
          garmentRgbaDataUrl?: string;
          garmentStudioDataUrl?: string;
          sleeveStyle?: GarmentSleeveStyle;
          garmentBounds?: NormalizedGarmentBounds;
        }
      > = {};

      for (const payload of payloads) {
        const slot: TryOnGarmentSlot = payload.slot ?? 'upper';
        const customProd = synthesizeCustomGarmentProduct({
          ...payload,
          slot,
        });
        createdProducts.push(customProd);
        nextSlots[slot] = { productId: customProd.id, variantIdx: 0 };
        metaPatch[customProd.id] = {
          garmentRgbaDataUrl: payload.garmentRgbaDataUrl,
          garmentStudioDataUrl: payload.garmentStudioDataUrl ?? payload.imageUrl,
          sleeveStyle: payload.sleeveStyle,
          garmentBounds: payload.garmentBounds,
        };
      }

      const slotKeys = Object.keys(nextSlots) as TryOnGarmentSlot[];
      if (slotKeys.length <= 1) {
        if (payloads[0]) {
          handleGarmentPayloadDrop(payloads[0]);
        }
        return;
      }

      setCustomGarmentMetaMap((prev) => ({
        ...prev,
        ...metaPatch,
      }));
      setCustomGarmentProducts((prev) => {
        const newIds = new Set(createdProducts.map((p) => p.id));
        return [...createdProducts, ...prev.filter((p) => !newIds.has(p.id))];
      });
      setTryOnMode(TryOnMode.MIX_MATCH_OUTFIT);
      setActiveSlots(nextSlots);
      setFocusedSlot(slotKeys[0]!);
      setViewingSavedLook(null);
      setCartNotice(null);
      setGarmentVisionDismissed(false);
      setGarmentVisionLoading(false);
      setGarmentVisionResult(null);
      garmentVisionResultRef.current = null;
      setMultiLayerVisionNotice({
        layerCount: slotKeys.length,
        labels: payloads.map(
          (p) => `${SLOT_LABELS[p.slot ?? 'upper']}: ${p.name}`,
        ),
        aiProvider: scanRes?.aiProvider,
      });

      showAtelierToast(
        `TryVibe Fashion Store AI đã tự động bóc tách ${slotKeys.length} lớp trang phục từ ảnh mẫu`,
        'gold',
      );
    },
    [handleGarmentPayloadDrop],
  );

  const applyModalCustomGarmentInput = useCallback(
    async (input: {
      file?: File;
      imageUrl?: string;
      suggestedName?: string;
    }) => {
      try {
        setGarmentVisionDismissed(false);
        setGarmentVisionLoading(true);

        const preparedDataUrl = await prepareVisionDataUrlFromCustomInput(
          input,
          768,
        );

        let fallbackVisionRes: TryOnVisionInspectResponse | null = null;
        if (preparedDataUrl) {
          const summaryHint = input.suggestedName?.trim().slice(0, 240);
          let scanRes = await scanMultiLayerGarmentSet({
            imageDataUrl: preparedDataUrl,
            ...(summaryHint ? { garmentSummary: summaryHint } : {}),
          });

          if (!scanRes) {
            fallbackVisionRes = await inspectTryOnVision({
              task: 'GARMENT_ANALYZE',
              imageDataUrl: preparedDataUrl,
              ...(summaryHint ? { garmentSummary: summaryHint } : {}),
            });
            const detectedLayers =
              fallbackVisionRes?.garmentAnalysis?.detectedLayers ?? [];
            if (detectedLayers.length > 1) {
              scanRes = await scanMultiLayerGarmentSet({
                imageDataUrl: preparedDataUrl,
                targetSlots: detectedLayers.map((l) => l.slot).slice(0, 3),
                ...(summaryHint ? { garmentSummary: summaryHint } : {}),
              });
            }
          }

          if (scanRes?.ok && scanRes.layers.length > 1) {
            const multiPayloads = mapMultiLayerScanToGarmentPayloads(
              scanRes,
              input.suggestedName,
            );
            if (multiPayloads.length > 1) {
              setGarmentVisionLoading(false);
              handleMultiLayerGarmentPayloadsDrop(multiPayloads, scanRes);
              return;
            }
          }
        }

        const customPayload = await cleanAndNormalizeCustomGarmentImage(
          {
            file: input.file,
            imageUrl: input.imageUrl,
            suggestedName: input.suggestedName,
            preferredSlot: focusedSlot,
          },
          getGuestHeader(),
        );
        handleGarmentPayloadDrop(customPayload, fallbackVisionRes);
      } catch (err) {
        setGarmentVisionLoading(false);
        showAtelierToast(
          err instanceof Error
            ? err.message
            : 'Không thể đọc ảnh trang phục vừa chọn.',
          'warning',
        );
      }
    },
    [focusedSlot, handleGarmentPayloadDrop, handleMultiLayerGarmentPayloadsDrop],
  );

  // Global Ctrl+V clipboard paste inside VirtualTryOnModal (Static HD / Server VTON) -> Multi-layer Vision scan + fallback
  useEffect(() => {
    if (
      !isActive ||
      typeof window === 'undefined' ||
      engineMode === 'live_webrtc' ||
      modalScannerOpen ||
      (engineMode === 'ar_mirror' && inputTab === 'upload' && !personFrame)
    ) {
      return undefined;
    }
    const onModalPaste = (event: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const extracted = extractDroppedOrPastedImageSource(event.clipboardData);
      if (!extracted) return;
      event.preventDefault();
      void applyModalCustomGarmentInput(extracted);
    };
    window.addEventListener('paste', onModalPaste);
    return () => window.removeEventListener('paste', onModalPaste);
  }, [
    applyModalCustomGarmentInput,
    engineMode,
    inputTab,
    isActive,
    modalScannerOpen,
    personFrame,
  ]);

  const handleSelectParsedSuggestion = useCallback(
    (suggestion: CatalogSuggestionItem, _layer: ParsedGarmentLayer) => {
      const matched =
        extendedProductById.get(suggestion.spuId) ??
        allProducts.find((p) => p.slug === suggestion.slug);
      if (matched) {
        handleWearProduct(matched);
        showAtelierToast(
          `Đã chọn gợi ý "${matched.name}" từ tách lớp AI!`,
          'gold',
        );
        return;
      }
      showAtelierToast(
        `Gợi ý "${suggestion.title}" đang đồng bộ từ kho TryVibe.`,
        'gold',
      );
    },
    [allProducts, extendedProductById, handleWearProduct],
  );

  const handleLiveSnapshotCaptured = useCallback(
    (snapshot: {
      dataUrl: string;
      title: string;
      garmentSummary: string;
      productId?: string;
      variantId?: string;
      colorName?: string;
      source?: 'live_video';
    }) => {
      const primary = focusedSpec ?? activeGarmentSpecs[0] ?? null;
      const { looks } = pipMirrorStore.pushSavedLook({
        id: nextDeterministicClientId('live-snap'),
        title: snapshot.title,
        subtitle: `Live WebRTC · Size ${selectedSizeCode}`,
        priceVnd: totalOutfitPriceVnd || primary?.priceVnd || 0,
        resultDataUrl: snapshot.dataUrl,
        createdAt: Date.now(),
        garmentSummary: snapshot.garmentSummary,
        source: 'live_video',
        productId: snapshot.productId ?? primary?.productId,
        variantId: snapshot.variantId ?? primary?.variantId,
        skuId: primary?.skuId,
        slug: primary?.slug,
      });
      showAtelierToast(
        `Đã lưu Look Live Video vào khay đối chiếu (${looks.length}/${MAX_SAVED_LOOKS}) — Đối chiếu & thêm vào giỏ ngay!`,
        'gold',
      );
    },
    [activeGarmentSpecs, focusedSpec, selectedSizeCode, totalOutfitPriceVnd],
  );

  // 1-Click Handoff from Smooth 60 FPS Live AR Mirror -> Real CatVTON HD Synthesis
  const liveHandoffInFlightRef = useRef(false);
  const handleCaptureFromLiveToHdCatVton = useCallback(
    async (snapshotDataUrl: string) => {
      if (!isActive || liveHandoffInFlightRef.current) return;
      liveHandoffInFlightRef.current = true;
      try {
        const frameHash = await computeSha256Hex(snapshotDataUrl);
        if (!isActive) return;
        const now = Date.now();
        const capturedFrame: SessionPersonFrame = {
          frameId: nextDeterministicClientId('live-hd'),
          frameHash,
          dataUrl: snapshotDataUrl,
          width: 768,
          height: 1024,
          source: 'camera',
          label: 'Chụp từ Gương AR 60 FPS',
          poseLandmarks: [],
          ambientRgb: [220, 214, 206],
          isFullBodyCaptured: true,
          capturedAt: now,
          expiresAt: now + TRYON_SESSION_TTL_MS,
        };
        const hasGarmentReady = synthesisGarmentsRef.current.length > 0;
        // Batched state transition: unmounts LiveVideoMirrorSlot, skips SmartMirrorCamera
        // (since `isShowingResultStage` is immediately true), clears any stale prior result,
        // and immediately triggers the HD CatVTON synthesis effect cleanly once.
        setPrivacyConsent(true);
        userPickedEngineRef.current = true;
        setEngineMode('ar_mirror');
        setInputTab('camera');
        setSynthesisResult(null);
        setSynthesisProgress(null);
        setSynthesisError(null);
        setViewingSavedLook(null);
        clearMotionReelState();
        commitSessionPersonFrame(capturedFrame);
        showAtelierToast(
          hasGarmentReady
            ? 'Đã chụp ảnh từ Gương AR — đang dệt CatVTON AI chuẩn HD!'
            : 'Đã chụp ảnh từ Gương AR — chọn một thiết kế để dệt CatVTON AI chuẩn HD!',
          'gold',
        );
      } catch {
        userPickedEngineRef.current = true;
        setEngineMode('ar_mirror');
      } finally {
        liveHandoffInFlightRef.current = false;
      }
    },
    [clearMotionReelState, commitSessionPersonFrame, isActive],
  );

  const handleMinimizeToPip = useCallback(() => {
    const primary = focusedSpec ?? activeGarmentSpecs[0] ?? null;
    const primaryMeta = primary ? customGarmentMetaMap[primary.productId] : undefined;
    const primaryVariant = primary
      ? primary.product.variants[primary.variantIdx] ?? primary.product.variants[0]
      : undefined;
    pipMirrorStore.minimizeFromModal({
      activeGarment: primary
        ? {
            productId: primary.productId,
            variantId: primary.variantId,
            skuId: primary.skuId,
            slug: primary.slug,
            name: primary.name,
            imageUrl:
              primaryVariant?.tryonFlatPreviewUrl ||
              primary.product.tryonFlatAssetUrl ||
              primary.garmentImageUrl,
            garmentRgbaDataUrl: primaryMeta?.garmentRgbaDataUrl?.startsWith(
              'data:image/',
            )
              ? primaryMeta.garmentRgbaDataUrl
              : undefined,
            garmentStudioDataUrl:
              primaryMeta?.garmentStudioDataUrl ||
              primaryVariant?.studioLayerUrl ||
              primary.garmentImageUrl,
            sleeveStyle: primaryMeta?.sleeveStyle,
            garmentBounds: primaryMeta?.garmentBounds,
            colorName: primary.colorName,
            colorHex: primary.colorHex,
            priceVnd: primary.priceVnd,
            slot: primary.slot,
            garmentCategory: resolveGarmentCategoryForSpec(primary),
          }
        : null,
      personFrame,
      privacyConsent,
      resultDataUrl: hasValidAiResult ? resolvedAfterUrl : null,
      providerBadge: hasValidAiResult ? formatProviderBadge(synthesisResult) : null,
      lightingPreset,
      capabilities,
      mode:
        engineMode === 'live_webrtc'
          ? 'live_webrtc'
          : 'offline_hd',
    });
    if (onMinimizeToPip) {
      onMinimizeToPip();
    } else if (onClose) {
      onClose();
    }
  }, [
    activeGarmentSpecs,
    capabilities,
    customGarmentMetaMap,
    engineMode,
    focusedSpec,
    hasValidAiResult,
    lightingPreset,
    onClose,
    onMinimizeToPip,
    personFrame,
    privacyConsent,
    resolvedAfterUrl,
    synthesisResult,
  ]);

  const handleSaveCurrentLook = useCallback(() => {
    const activeResultUrl =
      engineMode === 'server_vton'
        ? serverResult?.resultUrl
        : synthesisResult?.resultDataUrl;
    if (!activeResultUrl) return;
    if (savedLooks.length >= MAX_SAVED_LOOKS) {
      showAtelierToast(
        'Khay đối chiếu đã đủ 3/3 bộ — xóa bớt 1 bộ để lưu thêm.',
        'warning',
      );
      return;
    }

    const title =
      activeGarmentSpecs.length >= 2
        ? `Bộ phối ${activeGarmentSpecs.length} món`
        : focusedSpec?.name ?? 'Thiết kế Atelier';
    const subtitle = focusedSpec
      ? `${focusedSpec.colorName} · Size ${selectedSizeCode}`
      : `Size ${selectedSizeCode}`;

    const { looks } = pipMirrorStore.pushSavedLook({
      id: nextDeterministicClientId('look'),
      title,
      subtitle,
      priceVnd: totalOutfitPriceVnd,
      resultDataUrl: activeResultUrl,
      createdAt: Date.now(),
      garmentSummary: activeGarmentSummaryText || title,
      source: 'static_tryon',
      productId: focusedSpec?.productId,
      variantId: focusedSpec?.variantId,
      skuId: focusedSpec?.skuId,
      slug: focusedSpec?.slug,
    });
    showAtelierToast(
      `Đã lưu "${title}" vào khay đối chiếu (${looks.length}/${MAX_SAVED_LOOKS}).`,
      'gold',
    );
  }, [
    activeGarmentSpecs.length,
    activeGarmentSummaryText,
    engineMode,
    focusedSpec,
    savedLooks.length,
    selectedSizeCode,
    serverResult?.resultUrl,
    synthesisResult?.resultDataUrl,
    totalOutfitPriceVnd,
  ]);

  const handleRemoveSavedLook = useCallback((id: string) => {
    pipMirrorStore.removeSavedLook(id);
    setViewingSavedLook((prev) => (prev?.id === id ? null : prev));
  }, []);

  const handleRetakeFullBody = useCallback(() => {
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
      activeAbortControllerRef.current = null;
    }
    clearMotionReelState();
    synthesisReqIdRef.current += 1;
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisResult(null);
    sessionPersonStore.clearFrame(false);
    setPersonFrame(null);
    userPickedEngineRef.current = true;
    setEngineMode('ar_mirror');
    setInputTab('camera');
  }, [clearMotionReelState]);

  const isHalfBodyMismatchForFullGarment = Boolean(
    personFrame &&
      needsFullBodyFraming &&
      personFrame.isFullBodyCaptured === false,
  );

  const handleRetakePhoto = useCallback(() => {
    clearMotionReelState();
    if (engineMode === 'server_vton') {
      resetServerVtonSession();
      setViewingSavedLook(null);
      return;
    }
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
      activeAbortControllerRef.current = null;
    }
    synthesisReqIdRef.current += 1;
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisResult(null);
    sessionPersonStore.clearFrame(false);
    setPersonFrame(null);
  }, [clearMotionReelState, engineMode, resetServerVtonSession]);

  const handleDownloadResult = useCallback(() => {
    const downloadUrl =
      viewingSavedLook?.resultDataUrl ??
      (hasValidAiResult ? resolvedAfterUrl : null);
    if (!downloadUrl || typeof document === 'undefined') {
      return;
    }
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = `tryvibe-atelier-tryon-${selectedSizeCode.toLowerCase()}.webp`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }, [hasValidAiResult, resolvedAfterUrl, selectedSizeCode, viewingSavedLook?.resultDataUrl]);

  // High-Conversion Sticky Buy CTA -> adds exact SKU (color + size) to cart, fires `fromAiTryOn: true` / `THEM_GIO_SAU_THU` AI Funnel telemetry & opens QuickBagDrawer
  const handleAddToBag = useCallback(
    async (overrideSpecs?: ActiveGarmentSpec[]) => {
      const rawSpecs =
        overrideSpecs && overrideSpecs.length > 0
          ? overrideSpecs
          : activeGarmentSpecs;
      const specsToAdd = rawSpecs.filter(
        (item) => !isCustomGarmentProductId(item.productId),
      );
      if (specsToAdd.length === 0) {
        if (rawSpecs.length > 0) {
          showAtelierToast(
            'Bạn đang thử ảnh trang phục bên ngoài — hãy chọn thiết kế TryVibe tương đồng trong Tủ đồ để đặt mua.',
            'gold',
          );
        }
        return;
      }
      if (addingToCart) return;
      setAddingToCart(true);
      setCartNotice(null);

      const activeTryOnSessionId =
        engineMode === 'server_vton'
          ? serverResult?.sessionId ?? undefined
          : synthesisResult?.jobId ?? undefined;

      try {
        const res =
          specsToAdd.length >= 2
            ? await apiFetch<CartDto>('/bff/v1/cart/outfit-bundle', {
                method: 'POST',
                headers: getGuestHeader(),
                timeoutMs: 6000,
                body: JSON.stringify({
                  ...(activeTryOnSessionId
                    ? { sessionId: activeTryOnSessionId }
                    : {}),
                  items: specsToAdd.map((item) => ({
                    skuId: item.skuId,
                    productId: item.productId,
                    variantId: item.variantId,
                    sizeCode: selectedSizeCode,
                    quantity: 1,
                    slot: mapSlotToOutfitSlot(item.slot),
                    fromAiTryOn: true,
                    tuPhongThuDoAi: true,
                    ...(activeTryOnSessionId
                      ? { sessionId: activeTryOnSessionId }
                      : {}),
                  })),
                }),
              })
            : await apiFetch<CartDto>('/bff/v1/cart/items', {
                method: 'POST',
                headers: getGuestHeader(),
                timeoutMs: 6000,
                body: JSON.stringify({
                  skuId: specsToAdd[0]!.skuId,
                  productId: specsToAdd[0]!.productId,
                  variantId: specsToAdd[0]!.variantId,
                  sizeCode: selectedSizeCode,
                  quantity: 1,
                  slot: mapSlotToOutfitSlot(specsToAdd[0]!.slot),
                  fromAiTryOn: true,
                  tuPhongThuDoAi: true,
                  ...(activeTryOnSessionId
                    ? { sessionId: activeTryOnSessionId }
                    : {}),
                }),
              });

        if (res.status === 401) {
          clearStoredSession();
          const returnPath = getCurrentReturnPath();
          if (specsToAdd.length >= 2) {
            requireStorefrontAuthForService({
              type: 'ADD_OUTFIT_BUNDLE',
              items: specsToAdd.map((item) => ({
                skuId: item.skuId,
                productId: item.productId,
                variantId: item.variantId,
                slot: mapSlotToOutfitSlot(item.slot),
                qty: 1,
                fromAiTryon: true,
              })),
              productTitle: `Bộ phối ${specsToAdd.length} thiết kế Try-On`,
              thumbnailUrl: specsToAdd[0]?.garmentImageUrl || undefined,
              openCartDrawer: true,
              returnPath,
              createdAt: Date.now(),
            });
          } else {
            const target = specsToAdd[0]!;
            requireStorefrontAuthForService({
              type: 'ADD_TO_CART',
              productId: target.productId,
              variantId: target.variantId,
              skuId: target.skuId,
              sizeCode: selectedSizeCode,
              colorName: target.colorName,
              slot: mapSlotToOutfitSlot(target.slot),
              fromAiTryon: true,
              quantity: 1,
              unitPriceVnd: target.priceVnd,
              productTitle: target.name,
              thumbnailUrl: target.garmentImageUrl || undefined,
              openCartDrawer: true,
              returnPath,
              createdAt: Date.now(),
            });
          }
          setCartNotice(
            'Vui lòng đăng nhập thành viên TryVibe để lưu thiết kế vào giỏ hàng.',
          );
          return;
        }

        if (!res.ok || !res.data) {
          const errorMessage =
            res.error?.message ||
            (res.status === 409
              ? 'Sản phẩm hoặc kích cỡ này hiện đã hết hàng hoặc vượt quá tồn kho khả dụng.'
              : res.status === 400
                ? 'Thông tin sản phẩm hoặc kích cỡ không hợp lệ. Vui lòng kiểm tra lại.'
                : 'Không thể thêm thiết kế vào giỏ hàng lúc này. Vui lòng thử lại sau.');
          setCartNotice(errorMessage);
          showAtelierToast(errorMessage, 'error');
          return;
        }

        const serverCart = res.data;
        setCartSnapshot(serverCart);
        emitCartUpdated(serverCart);

        const successText =
          specsToAdd.length >= 2
            ? `Đã thêm bộ phối ${specsToAdd.length} món (Size ${selectedSizeCode}) vào giỏ hàng.`
            : `Đã thêm ${specsToAdd[0]!.name} · ${specsToAdd[0]!.colorName} (Size ${selectedSizeCode}) vào giỏ hàng.`;

        setCartNotice(successText);
        showAtelierToast(
          'Đã thêm thiết kế từ Phòng Thử Đồ AI vào giỏ hàng!',
          'success',
        );
        onAddedToBag?.(serverCart);
      } catch (err) {
        const errorMessage =
          err instanceof Error && err.message
            ? `Không thể kết nối máy chủ để thêm vào giỏ hàng: ${err.message}`
            : 'Không thể kết nối máy chủ để thêm vào giỏ hàng. Vui lòng thử lại sau.';
        setCartNotice(errorMessage);
        showAtelierToast(errorMessage, 'error');
      } finally {
        setAddingToCart(false);
      }
    },
    [
      activeGarmentSpecs,
      addingToCart,
      engineMode,
      onAddedToBag,
      selectedSizeCode,
      serverResult?.sessionId,
      synthesisResult?.jobId,
    ],
  );

  // ============================================================================
  // Stage 5.2 — Multi-Garment P1 Sequential Try-On & Full Outfit Bundle Checkout
  // ============================================================================

  const handleSelectFullOutfitTryOnMode = useCallback(() => {
    if (outfitTryOnSteps.length === 0) return;
    setOutfitTryOnRunMode('full_outfit');
    setActiveSingleOutfitProductId(null);
    setViewingSavedLook(null);

    const nextSlots: ActiveSlots = {};
    for (const step of outfitTryOnSteps) {
      const matched = extendedProductById.get(step.garment.productId);
      let variantIdx = 0;
      if (matched && step.garment.colorName) {
        const byColor = matched.variants.findIndex(
          (v) =>
            v.colorName.trim().toLowerCase() ===
            step.garment.colorName?.trim().toLowerCase(),
        );
        if (byColor >= 0) variantIdx = byColor;
      }
      nextSlots[step.tryOnSlot] = {
        productId: step.garment.productId,
        variantIdx,
      };
    }

    setTryOnMode(
      outfitTryOnSteps.length >= 2
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE,
    );
    if (outfitTryOnSteps[0]) {
      setFocusedSlot(outfitTryOnSteps[0].tryOnSlot);
    }
    setActiveSlots(nextSlots);
  }, [extendedProductById, outfitTryOnSteps]);

  const handleSelectSingleOutfitGarment = useCallback(
    (step: SequentialP1TryOnStep) => {
      setOutfitTryOnRunMode('single_item');
      setActiveSingleOutfitProductId(step.garment.productId);
      setViewingSavedLook(null);

      const matched = extendedProductById.get(step.garment.productId);
      let variantIdx = 0;
      if (matched && step.garment.colorName) {
        const byColor = matched.variants.findIndex(
          (v) =>
            v.colorName.trim().toLowerCase() ===
            step.garment.colorName?.trim().toLowerCase(),
        );
        if (byColor >= 0) variantIdx = byColor;
      }

      setTryOnMode(TryOnMode.SINGLE);
      setFocusedSlot(step.tryOnSlot);
      setActiveSlots({
        [step.tryOnSlot]: {
          productId: step.garment.productId,
          variantIdx,
        },
      });
    },
    [extendedProductById],
  );

  const handleToggleCompanionAccessory = useCallback(
    (productId: string, availableQty: number) => {
      if (availableQty <= 0) return;
      setSelectedAccessoriesMap((prev) => ({
        ...prev,
        [productId]: !prev[productId],
      }));
    },
    [],
  );

  const multiGarmentBundleRequest = useMemo(() => {
    if (!outfitTryOnPayload) return null;
    return buildBundleRequestFromTryOnModal(
      outfitTryOnPayload.wearableGarments,
      outfitTryOnPayload.companionAccessories,
      selectedAccessoriesMap,
      {
        studioModelId: outfitTryOnPayload.studioModelId,
        comboHash: outfitTryOnPayload.comboHash,
        sourcePresetId: outfitTryOnPayload.sourcePresetId,
        fallbackSizeCode: selectedSizeCode,
      },
    );
  }, [outfitTryOnPayload, selectedAccessoriesMap, selectedSizeCode]);

  const multiGarmentBundleTotalVnd = useMemo(() => {
    if (!multiGarmentBundleRequest) return 0;
    return multiGarmentBundleRequest.items.reduce(
      (sum, item) => sum + item.unitPriceVnd * item.qty,
      0,
    );
  }, [multiGarmentBundleRequest]);

  const handleAddFullOutfitBundleFromTryOn = useCallback(async () => {
    if (!outfitTryOnPayload || !multiGarmentBundleRequest) return;
    if (multiGarmentBundleRequest.items.length === 0) {
      showAtelierToast(
        'Các món trong bộ phối hiện đã hết hàng — vui lòng chọn thiết kế khác còn hàng.',
        'warning',
      );
      return;
    }
    if (addingFullOutfitBundle) return;

    setAddingFullOutfitBundle(true);
    setCartNotice(null);

    try {
      const res = await apiFetch<AddOutfitBundleResponseDto>(
        '/bff/v1/customers/me/cart/outfit-bundle',
        {
          method: 'POST',
          timeoutMs: 10_000,
          body: JSON.stringify(multiGarmentBundleRequest),
        },
      );

      if (res.status === 401) {
        clearStoredSession();
        requireStorefrontAuthForService({
          type: 'ADD_OUTFIT_BUNDLE',
          items: multiGarmentBundleRequest.items.map((item) => ({
            skuId: item.skuId,
            productId: item.productId,
            slot: item.slot,
            qty: item.qty,
            fromAiTryon: true,
          })),
          productTitle: `Trọn bộ thử đồ AI (${multiGarmentBundleRequest.items.length} món)`,
          thumbnailUrl:
            multiGarmentBundleRequest.items[0]?.imageUrl || undefined,
          openCartDrawer: true,
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        setCartNotice(
          'Vui lòng đăng nhập thành viên TryVibe để thêm trọn bộ vừa thử vào giỏ hàng.',
        );
        return;
      }

      if (!res.ok || !res.data) {
        const msg =
          res.error?.message ||
          'Không thể thêm trọn bộ vừa thử vào giỏ hàng lúc này. Vui lòng thử lại sau.';
        setCartNotice(msg);
        showAtelierToast(msg, 'error');
        return;
      }

      const addedCount = res.data.addedItems.length;
      const skippedCount = res.data.skippedUnavailableItems.length;

      // Refresh live cart badge on Header & hydrate QuickBagDrawer
      refreshCartCount();
      let freshCart: CartDto | undefined;
      try {
        const cartRes = await apiFetch<CartDto>('/bff/v1/cart', {
          method: 'GET',
          timeoutMs: 4000,
        });
        if (cartRes.ok && cartRes.data) {
          freshCart = cartRes.data;
          setCartSnapshot(cartRes.data);
          emitCartUpdated(cartRes.data);
        }
      } catch {
        // Header badge already notified via refreshCartCount()
      }

      if (addedCount > 0 && skippedCount === 0) {
        const msg = `Đã thêm trọn bộ ${addedCount} món vừa thử vào giỏ hàng TryVibe!`;
        setCartNotice(msg);
        showAtelierToast(msg, 'success');
      } else if (addedCount > 0 && skippedCount > 0) {
        const msg = `Đã thêm ${addedCount} món vào giỏ (bỏ qua ${skippedCount} món vừa hết hàng).`;
        setCartNotice(msg);
        showAtelierToast(msg, 'warning');
      } else {
        const msg =
          'Các món trong bộ vừa thay đổi tồn kho — vui lòng chọn thiết kế khác.';
        setCartNotice(msg);
        showAtelierToast(msg, 'warning');
        return;
      }

      if (onAddedToBag) {
        onAddedToBag(freshCart);
      } else {
        onClose?.();
        openQuickBagDrawer(null);
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? `Không thể kết nối máy chủ: ${err.message}`
          : 'Không thể thêm trọn bộ vào giỏ hàng. Vui lòng thử lại sau.';
      setCartNotice(msg);
      showAtelierToast(msg, 'error');
    } finally {
      setAddingFullOutfitBundle(false);
    }
  }, [
    addingFullOutfitBundle,
    multiGarmentBundleRequest,
    onAddedToBag,
    onClose,
    outfitTryOnPayload,
  ]);

  const activeSequentialStepIndex = useMemo(() => {
    const activeProg =
      engineMode === 'server_vton' ? serverProgress : synthesisProgress;
    if (!activeProg || (!synthesizing && !serverRunning)) return 0;
    return Math.max(1, activeProg.stepCurrent ?? 1);
  }, [engineMode, serverProgress, serverRunning, synthesisProgress, synthesizing]);

  if (!isActive) {
    return null;
  }

  const stageBackdropClass =
    lightingPreset === 'morning'
      ? 'bg-[#18181B]'
      : lightingPreset === 'evening'
        ? 'bg-[#09090B]'
        : 'bg-[#111214]';

  const activeLightingFilter =
    LIGHTING_PRESET_CSS_FILTER[lightingPreset] ??
    LIGHTING_PRESET_CSS_FILTER.atelier;

  const isViewingMotionReel = Boolean(
    (depthMapData || motionReel) && motionViewMode === 'motion',
  );
  const isMotionReelVideo = Boolean(
    motionReel &&
      (motionReel.contentType.startsWith('video/') ||
        motionReel.format === 'mp4'),
  );
  const isMotionReelCloud = Boolean(
    motionReel &&
      (isMotionReelVideo || motionReel.mode === 'cloud_i2v'),
  );

  const motionReelStageFrame =
    depthMapData && resolvedAfterUrl ? (
      <DepthMotionVideoPlayer
        imageUrl={resolvedAfterUrl}
        depthMapDataUrl={depthMapData.depthMapDataUrl}
        clothMaskDataUrl={depthMapData.clothMaskDataUrl}
        personMaskDataUrl={depthMapData.personMaskDataUrl}
        depthBackend={depthMapData.depthBackend}
        preset={motionPreset}
        onPresetChange={setMotionPreset}
        lightingPreset={lightingPreset}
        onBackToStill={() => setMotionViewMode('still')}
      />
    ) : motionReel ? (
      <div
        data-testid="tryon-motion-reel-stage"
        className="relative flex aspect-[3/4] h-full max-h-full max-w-full items-center justify-center overflow-hidden rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
      >
        {isMotionReelVideo ? (
          <video
            autoPlay
            loop
            muted
            playsInline
            src={motionReel.motionDataUrl}
            data-testid="tryon-motion-reel-video"
            style={{ filter: activeLightingFilter }}
            className="block h-full w-full object-cover transition-[filter] duration-200 ease-out"
          />
        ) : (
          <img
            src={motionReel.motionDataUrl}
            alt="Ảnh động 2.5D Lookbook TryVibe"
            data-testid="tryon-motion-reel-img"
            draggable={false}
            style={{ filter: activeLightingFilter }}
            className="block h-full w-full object-cover transition-[filter] duration-200 ease-out"
          />
        )}
        <span
          data-testid="tryon-motion-reel-badge"
          className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1 rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/85 px-2.5 py-0.5 font-mono text-[9.5px] font-semibold tracking-[0.04em] whitespace-nowrap text-[#FFFFFF] shadow-md backdrop-blur-md"
        >
          <span aria-hidden="true">✦</span>
          <span>
            {isMotionReelCloud
              ? 'CLOUD AI VIDEO · 0₫ · RAM ONLY'
              : '2.5D OFFLINE · 0₫ · RAM ONLY'}
          </span>
        </span>

        <div className="absolute right-3 bottom-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2">
          <span className="rounded-full border border-[#27272A] bg-[#18181B]/82 px-2.5 py-1 font-mono text-[9.5px] whitespace-nowrap tabular-nums text-[#E5E5E3]/92 backdrop-blur-md">
            {motionReel.fps} FPS · {motionReel.durationSeconds.toFixed(1)}s ·{' '}
            {isMotionReelVideo ? 'MP4' : 'WebP'}
          </span>
          <button
            type="button"
            data-testid="tryon-motion-download-btn"
            onClick={handleDownloadMotionReel}
            className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] px-3 py-1 text-[10.5px] font-semibold whitespace-nowrap shadow-lg transition-all hover:brightness-105"
          >
            {isMotionReelVideo
              ? '⬇ Tải Video AI (.mp4)'
              : '⬇ Tải Ảnh Động (.webp)'}
          </button>
        </div>
      </div>
    ) : null;

  const hasAnyMotionOutput = Boolean(depthMapData || motionReel);

  const motionReelControlBar = (
    <div
      data-testid="tryon-motion-reel-controls"
      className="flex w-full max-w-[520px] shrink-0 flex-col gap-1.5 rounded-xl border border-[#27272A] bg-[#18181B]/94 px-3 py-2 text-[#FFFFFF]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {hasAnyMotionOutput ? (
          <div
            role="group"
            aria-label="Chuyển đổi giữa Ảnh Tĩnh HD và Video 3D 60 FPS"
            className="inline-flex items-center gap-0.5 rounded-full border border-[#27272A] bg-[#111214] p-0.5"
          >
            <button
              type="button"
              data-testid="tryon-motion-view-still-btn"
              aria-pressed={motionViewMode === 'still'}
              onClick={() => setMotionViewMode('still')}
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all ${
                motionViewMode === 'still'
                  ? 'bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] shadow-sm'
                  : 'text-[#E5E5E3]/75 hover:bg-[#27272A] hover:text-[#FFFFFF]'
              }`}
            >
              Ảnh Tĩnh HD
            </button>
            <button
              type="button"
              data-testid="tryon-motion-view-motion-btn"
              aria-pressed={motionViewMode === 'motion'}
              onClick={() => setMotionViewMode('motion')}
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all ${
                motionViewMode === 'motion'
                  ? 'bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] shadow-sm'
                  : 'text-[#E5E5E3]/75 hover:bg-[#27272A] hover:text-[#FFFFFF]'
              }`}
            >
              {depthMapData
                ? 'Video 3D 60 FPS'
                : isMotionReelCloud
                  ? 'Video AI Cloud'
                  : 'Ảnh Động 2.5D'}
            </button>
          </div>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium tracking-[0.04em] text-[#FFFFFF]">
            <span>
              {activeMotionEngineMode === 'cloud_i2v'
                ? '🎬 Video AI Thật (Cloud 0đ)'
                : '🎬 Video 3D 60 FPS (0₫ · Cục bộ)'}
            </span>
          </span>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {motionReel && !depthMapData && motionViewMode === 'still' ? (
            <button
              type="button"
              data-testid="tryon-motion-download-bar-btn"
              onClick={handleDownloadMotionReel}
              className="cursor-pointer rounded-full border border-[#27272A] bg-[#18181B] px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
            >
              {isMotionReelVideo
                ? 'Tải Video AI (.mp4)'
                : 'Tải Ảnh Động (.webp)'}
            </button>
          ) : null}

          <button
            type="button"
            data-testid="tryon-motion-generate-btn"
            disabled={motionReelLoading || synthesizing || serverRunning}
            onClick={() => {
              if (
                depthMapData &&
                activeMotionEngineMode === 'offline_2_5d'
              ) {
                setMotionViewMode('motion');
                return;
              }
              void handleGenerateMotionReel();
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] px-3 py-1 text-[10.5px] font-semibold whitespace-nowrap shadow-sm transition-all hover:brightness-105 disabled:cursor-wait disabled:opacity-65"
          >
            {motionReelLoading ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[#111111]/30 border-t-[#111111]"
                />
                <span>
                  {activeMotionEngineMode === 'cloud_i2v'
                    ? 'Đang tạo Video AI Cloud (0đ)...'
                    : 'Đang dựng bản đồ 3D 60 FPS...'}
                </span>
              </>
            ) : (
              <span>
                {activeMotionEngineMode === 'cloud_i2v'
                  ? '🎬 Tạo Video AI (Cloud)'
                  : depthMapData
                    ? '🎬 Xem Video 3D 60 FPS'
                    : motionReel && motionReel.preset !== motionPreset
                      ? '🎬 Tạo Video 3D (mẫu mới)'
                      : '🎬 Tạo Video 3D'}
              </span>
            )}
          </button>
        </div>
      </div>

      {cloudI2vReady ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#27272A] pt-1.5">
          <div
            role="group"
            aria-label="Chọn chế độ tạo chuyển động Offline 2.5D hoặc Cloud Video AI"
            className="inline-flex max-w-full flex-wrap items-center gap-1"
          >
            <button
              type="button"
              data-testid="tryon-motion-mode-offline-btn"
              aria-pressed={activeMotionEngineMode === 'offline_2_5d'}
              disabled={motionReelLoading}
              onClick={() => {
                setMotionEngineMode('offline_2_5d');
                setMotionReelError(null);
              }}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all disabled:opacity-60 ${
                activeMotionEngineMode === 'offline_2_5d'
                  ? 'border-[#E5E5E3]/45 bg-[#27272A] text-[#FFFFFF]'
                  : 'border-[#27272A] bg-[#111214] text-[#E5E5E3]/70 hover:border-[#E5E5E3]/55 hover:text-[#FFFFFF]'
              }`}
            >
              2.5D Offline 0₫
            </button>
            <button
              type="button"
              data-testid="tryon-motion-mode-cloud-i2v-btn"
              aria-pressed={activeMotionEngineMode === 'cloud_i2v'}
              disabled={motionReelLoading}
              onClick={() => {
                setMotionEngineMode('cloud_i2v');
                setMotionReelError(null);
              }}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all disabled:opacity-60 ${
                activeMotionEngineMode === 'cloud_i2v'
                  ? 'border-[#E5E5E3]/45 bg-[#FFFFFF] text-[#111111] shadow-xs'
                  : 'border-[#27272A] bg-[#111214] text-[#A1A1AA] hover:border-[#FFFFFF]/70 hover:text-[#FFFFFF]'
              }`}
            >
              🎬 Video AI Thật (Cloud 0đ)
            </button>
          </div>
          <span className="font-mono text-[9px] tracking-[0.04em] whitespace-nowrap text-emerald-300/85">
            Cloud GPU I2V sẵn sàng
          </span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#27272A] pt-1.5">
        <div
          role="group"
          aria-label="Chọn hiệu ứng chuyển động 2.5D Lookbook"
          className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-full border border-[#27272A] bg-[#111214] p-0.5"
        >
          {MOTION_REEL_PRESETS.map((option) => {
            const isSelected = motionPreset === option.id;
            return (
              <button
                key={option.id}
                type="button"
                data-testid={option.testId}
                aria-pressed={isSelected}
                disabled={motionReelLoading}
                onClick={() => {
                  setMotionPreset(option.id);
                  setMotionReelError(null);
                }}
                className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium tracking-[0.03em] whitespace-nowrap transition-all disabled:opacity-60 ${
                  isSelected
                    ? 'bg-[#FFFFFF] text-[#111111] shadow-xs'
                    : 'text-[#E5E5E3]/75 hover:bg-[#27272A] hover:text-[#FFFFFF]'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        <span className="font-mono text-[9px] tracking-[0.04em] whitespace-nowrap text-[#A1A1AA]">
          {depthMapData
            ? '3D DEPTH 60 FPS · WebGL2 · 0₫ · RAM ONLY'
            : motionReel
              ? isMotionReelCloud
                ? 'CLOUD AI VIDEO · 0₫ · RAM ONLY'
                : '2.5D OFFLINE · 0₫ · RAM ONLY'
              : activeMotionEngineMode === 'cloud_i2v'
                ? 'Cloud I2V MP4 · 0₫ · RAM Only'
                : '3D WebGL2 60 FPS · MP4/WebM · 0₫'}
        </span>
      </div>

      {motionReelError ? (
        <div
          role="alert"
          data-testid="tryon-motion-reel-error"
          className="flex items-center justify-between gap-2 rounded-lg border border-amber-400/45 bg-amber-950/55 px-2.5 py-1.5 text-[10px] leading-snug text-amber-100"
        >
          <span>{motionReelError}</span>
          <button
            type="button"
            aria-label="Đóng thông báo lỗi Ảnh Động 2.5D"
            onClick={() => setMotionReelError(null)}
            className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-amber-200/80 hover:bg-amber-900/60 hover:text-white"
          >
            ✕
          </button>
        </div>
      ) : null}
    </div>
  );

  const focusedProduct = focusedSpec?.product ?? null;
  const focusedVariantIdx = focusedSpec?.variantIdx ?? 0;
  const focusedVariant = focusedProduct
    ? focusedProduct.variants[focusedVariantIdx] ?? focusedProduct.variants[0]
    : null;

  // Strictly ordered canonical sizes: XS · S · M · L · XL
  const availableSizes = (() => {
    const skus = focusedVariant?.skus ?? [];
    return CANONICAL_SIZES.map((code) => {
      const match = skus.find((s) => s.sizeCode === code);
      return {
        sizeCode: code,
        inStock: match ? match.inStock : skus.length === 0,
      };
    });
  })();

  const formattedPrice = FORMAT_VND(totalOutfitPriceVnd);
  const retentionSeconds =
    capabilities?.retentionSeconds ?? SERVER_VTON_DEFAULT_TTL_SEC;
  const retentionMinutes = Math.max(1, Math.round(retentionSeconds / 60));
  const activeTier = capabilities?.activeTier ?? TryOnProviderTier.UNCONFIGURED;
  const capabilitiesBadge = resolveCapabilitiesBadgeInfo(
    capabilities,
    bffReachability,
  );
  const errorStatusBadge = resolveTryOnErrorStatusBadge(
    synthesisError,
    bffReachability,
    {
      isHealthy: capabilitiesBadge.isHealthy,
      label: capabilitiesBadge.label,
      guidanceDetail: capabilitiesBadge.workerStatusDetail,
    },
  );
  const showSeparateServerVtonTab =
    hasDistinctExternalStaticVtonEngine(capabilities);
  const shieldCount = capabilities?.securityShieldsActive?.length ?? 5;
  const ctaLabel = addingToCart
    ? 'ĐANG THÊM VÀO GIỎ HÀNG...'
    : tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && activeGarmentSpecs.length >= 2
      ? `THÊM CẢ BỘ VÀO GIỎ (${activeGarmentSpecs.length} MÓN) · ${formattedPrice}`
      : `THÊM VÀO GIỎ HÀNG · ${formattedPrice}`;

  const studioShell = (
    <div
      data-testid="virtual-tryon-modal"
      data-lenis-prevent=""
      role={embedded ? 'region' : 'dialog'}
      aria-modal={embedded ? undefined : 'true'}
      aria-label="Phòng Thử Đồ 3D TryVibe"
      className={`fixed inset-0 flex h-[100svh] max-h-[100dvh] w-screen flex-col overflow-hidden bg-[#111214] text-[#FFFFFF] ${
        embedded && quickBagDrawerOpen ? 'z-[80]' : 'z-[1200]'
      }`}
    >
      {/* 1. Dedicated 64px Neutral Studio Top Bar — 100% Unclipped, Zero SiteHeader Overlap */}
      <header
        data-testid="tryon-top-bar"
        className="flex h-16 min-h-16 shrink-0 items-center justify-between gap-3 border-b border-[#27272A] bg-[#18181B] px-4 sm:px-6"
      >
        <div className="min-w-0">
          <p
            data-testid="tryon-header-eyebrow"
            className="truncate text-[10px] font-medium tracking-[0.22em] uppercase text-[#FFFFFF]"
          >
            PHÒNG THỬ ĐỒ AI · TRYVIBE FASHION STORE
          </p>
          <h2
            data-testid="tryon-header-title"
            className="font-editorial truncate text-xl leading-tight font-light text-[#FFFFFF] sm:text-2xl"
          >
            Ướm thử trực tiếp trên vóc dáng thật
          </h2>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            data-testid="tryon-generative-gateway-badge"
            data-active-tier={activeTier}
            data-local-worker-online={String(Boolean(capabilities?.localWorkerOnline))}
            data-shields-count={String(shieldCount)}
            data-retention-seconds={String(retentionSeconds)}
            title={`${capabilitiesBadge.workerStatusDetail} · Bảo mật riêng tư tự xóa sau ${retentionMinutes} phút`}
            className={`hidden items-center gap-1.5 rounded-full border px-3 py-1 text-[10px] font-medium tracking-[0.04em] md:inline-flex ${
              capabilitiesBadge.isHealthy
                ? 'border-[#E5E5E3]/45 bg-[#27272A] text-[#E5E5E3]'
                : 'border-amber-400/55 bg-amber-950/55 text-amber-100'
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                capabilitiesBadge.isHealthy ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            <span
              data-testid="tryon-capabilities-tier"
              className="font-mono text-[10px] font-semibold text-[#FFFFFF]"
            >
              {capabilitiesBadge.label}
            </span>
            <span className="hidden text-[#A1A1AA] xl:inline" aria-hidden="true">
              ·
            </span>
            <span className="hidden font-mono text-[9.5px] text-emerald-300/90 xl:inline">
              Bảo mật riêng tư
            </span>
          </span>

          <span
            data-testid="tryon-privacy-badge"
            className="hidden items-center gap-1.5 rounded-full border border-[#27272A] bg-[#18181B] px-3 py-1 text-[10px] font-medium tracking-[0.12em] uppercase text-[#FFFFFF] lg:inline-flex"
          >
            <span aria-hidden="true">🔒</span>
            <span>TỰ ĐỘNG XÓA SAU {retentionMinutes} PHÚT</span>
          </span>

          {!embedded ? (
            <button
              type="button"
              data-testid="tryon-minimize-pip-btn"
              onClick={handleMinimizeToPip}
              title="Thu gọn thành Gương Nổi PiP để vừa duyệt hàng vừa kéo-thả thử đồ"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-3 py-1.5 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
            >
              <span aria-hidden="true">↘</span>
              <span className="hidden sm:inline">Gương PiP</span>
            </button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              data-testid="tryon-close-btn"
              onClick={onClose}
              aria-label="Đóng phòng thử"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E5E3]/45 bg-[#18181B] px-3.5 py-1.5 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
            >
              <span aria-hidden="true">✕</span>
              <span className="hidden sm:inline">Đóng</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* 2. Main 2-Column 100svh Atelier Studio Layout */}
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[minmax(0,1.08fr)_minmax(400px,0.92fr)]">
        {/* LEFT COLUMN — Engine Mode Switch + Input Tabs / Server VTON / Live 0:40 + 3:4 Stage + Compare Bar */}
        <section
          aria-label="Sân khấu Phòng Thử Đồ AI"
          className="flex min-h-0 flex-col gap-2 overflow-hidden border-b border-[#27272A] px-3 py-2.5 sm:px-5 sm:py-3 lg:border-r lg:border-b-0"
        >
          {/* Stage Engine Mode Switch + Live Quota Badge */}
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Chọn chế độ phòng thử đồ"
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-[#27272A] bg-[#111214] p-1"
            >
              <button
                type="button"
                data-testid="tryon-engine-live-webrtc"
                aria-pressed={engineMode === 'live_webrtc'}
                onClick={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('live_webrtc');
                  setViewingSavedLook(null);
                }}
                className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                  engineMode === 'live_webrtc'
                    ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111] shadow-sm'
                    : 'text-[#E5E5E3]/78 hover:text-[#FFFFFF]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse"
                />
                <span>⚡ Gương Video Trực Tiếp</span>
              </button>
              <button
                type="button"
                data-testid="tryon-engine-ar-mirror"
                aria-pressed={
                  engineMode === 'ar_mirror' ||
                  (!showSeparateServerVtonTab && engineMode === 'server_vton')
                }
                onClick={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('ar_mirror');
                  setViewingSavedLook(null);
                }}
                className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                  engineMode === 'ar_mirror' ||
                  (!showSeparateServerVtonTab && engineMode === 'server_vton')
                    ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111] shadow-sm'
                    : 'text-[#E5E5E3]/78 hover:text-[#FFFFFF]'
                }`}
              >
                ✦ Thử Ảnh Chuẩn HD
              </button>
              {showSeparateServerVtonTab ? (
                <button
                  type="button"
                  data-testid="tryon-engine-server-vton"
                  aria-pressed={engineMode === 'server_vton'}
                  onClick={() => {
                    userPickedEngineRef.current = true;
                    setEngineMode('server_vton');
                    setViewingSavedLook(null);
                  }}
                  className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                    engineMode === 'server_vton'
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111] shadow-sm'
                      : 'text-[#E5E5E3]/78 hover:text-[#FFFFFF]'
                  }`}
                >
                  ✦ Thử Ảnh Chuyên Sâu
                </button>
              ) : null}
            </div>

            <div
              data-testid="tryon-daily-quota-badge"
              className="inline-flex shrink-0 items-center gap-2 rounded-full border border-[#27272A] bg-[#18181B] px-3 py-1 font-mono text-[10px] text-[#FFFFFF]"
            >
              <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
                {!(serverQuota && serverQuota.remainingQuota === 0) ? (
                  <span
                    aria-hidden="true"
                    className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                  />
                ) : null}
                <span
                  className={`relative h-1.5 w-1.5 rounded-full ${
                    serverQuota && serverQuota.remainingQuota === 0
                      ? 'bg-amber-400'
                      : 'bg-emerald-400'
                  }`}
                />
              </span>
              {serverQuota ? (
                <div className="flex items-center gap-2">
                  <span>
                    Còn{' '}
                    <AnimatedTelemetryNumber
                      value={serverQuota.remainingQuota}
                    />
                    /{serverQuota.dailyLimit} lượt AI
                  </span>
                  <div className="hidden w-14 sm:block">
                    <LiveStreamProgressBar
                      percent={
                        serverQuota.dailyLimit > 0
                          ? Math.round(
                              (serverQuota.remainingQuota /
                                serverQuota.dailyLimit) *
                                100,
                            )
                          : 0
                      }
                      tone={
                        serverQuota.remainingQuota === 0
                          ? 'crimson'
                          : serverQuota.remainingQuota <= 2
                            ? 'amber'
                            : 'emerald'
                      }
                      height="xs"
                      isDark
                      ariaLabel="Hạn mức lượt thử đồ AI mỗi ngày"
                    />
                  </div>
                </div>
              ) : serverQuotaLoading ? (
                <span>Đang tải hạn mức AI...</span>
              ) : (
                <span>Hạn mức AI miễn phí mỗi ngày</span>
              )}
            </div>
          </div>

          {/* Camera Physical Garment Scan-to-Wear Overlay */}
          <CameraGarmentScannerOverlay
            open={modalScannerOpen}
            onClose={() => setModalScannerOpen(false)}
            hintSlot={focusedSlot}
            headers={getGuestHeader()}
            onGarmentScanned={handleGarmentPayloadDrop}
          />

          {/* Hidden file input for Static HD Mirror custom garment upload */}
          <input
            ref={stageCustomGarmentInputRef}
            type="file"
            data-testid="static-stage-custom-garment-input"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = '';
              if (picked) {
                void applyModalCustomGarmentInput({ file: picked });
              }
            }}
          />

          {/* 3 Practical Input Mode Tabs + Custom Garment Pill (shown in Static HD Mirror mode) */}
          {engineMode === 'ar_mirror' ? (
            <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex max-w-full flex-wrap items-center gap-1.5">
                <div
                  role="tablist"
                  aria-label="Chọn nguồn ảnh thử đồ"
                  className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-[#27272A] bg-[#111214] p-1"
                >
                  {INPUT_TABS.map((tab) => {
                    const active = inputTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={tab.testId}
                        onClick={() => handleSwitchInputTab(tab.id)}
                        className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1.5 text-[11px] font-medium tracking-[0.04em] whitespace-nowrap transition-all sm:flex-initial ${
                          active
                            ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111] shadow-sm'
                            : 'text-[#E5E5E3]/78 hover:text-[#FFFFFF]'
                        }`}
                      >
                        <span className="hidden sm:inline">{tab.label}</span>
                        <span className="sm:hidden">{tab.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  data-testid="static-stage-scan-garment-cam-btn"
                  onClick={() => setModalScannerOpen(true)}
                  title="Giơ phẳng chiếc áo / quần thật trước Camera để AI tự động tách nền & mặc thử ngay"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-3 py-1.5 text-[10.5px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  <span>📷 Quét áo thật qua Cam</span>
                </button>

                <button
                  type="button"
                  data-testid="static-stage-custom-garment-btn"
                  onClick={() => stageCustomGarmentInputRef.current?.click()}
                  title="Kéo thả ảnh trang phục bất kỳ vào gương, dán Ctrl+V hoặc bấm để tải ảnh sản phẩm muốn thử"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-dashed border-[#E5E5E3]/45 bg-[#18181B] px-3 py-1.5 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  <span>+ Thử ảnh trang phục bất kỳ</span>
                </button>
              </div>

              {personFrame ? (
                isHalfBodyMismatchForFullGarment ? (
                  <div className="flex min-w-0 max-w-full flex-col items-end gap-1">
                    <div
                      data-testid="tryon-session-frame-badge"
                      data-framing-status="half-body-warning"
                      className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-full border border-amber-400/65 bg-amber-950/75 px-3 py-1 text-[10.5px] text-amber-100 shadow-sm"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                        />
                        <span className="leading-snug">
                          Khung bán thân · Nên chụp lại toàn thân cho Quần dài / Set phối
                        </span>
                      </span>
                      <button
                        type="button"
                        data-testid="tryon-retake-fullbody-btn"
                        onClick={handleRetakeFullBody}
                        className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2.5 py-0.5 text-[10px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                      >
                        Chụp lại toàn thân
                      </button>
                    </div>
                    {personFrame.hazeWarning ? (
                      <span
                        data-testid="tryon-frame-haze-notice"
                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-amber-400/40 bg-[#27272A]/88 px-2.5 py-0.5 text-[9.5px] text-amber-200/95"
                      >
                        <span aria-hidden="true">⚠</span>
                        <span className="leading-snug">{personFrame.hazeWarning}</span>
                      </span>
                    ) : null}
                  </div>
                ) : personFrame.hazeWarning ? (
                  <div
                    data-testid="tryon-session-frame-badge"
                    data-framing-status="quality-warning"
                    className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-full border border-amber-400/55 bg-amber-950/65 px-3 py-1 text-[10.5px] text-amber-100"
                  >
                    <span
                      data-testid="tryon-frame-haze-notice"
                      className="inline-flex min-w-0 items-center gap-1.5"
                    >
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                      />
                      <span className="leading-snug">
                        {personFrame.hazeWarning}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-testid="tryon-retake-quality-btn"
                      onClick={handleRetakePhoto}
                      className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2.5 py-0.5 text-[10px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                    >
                      Chụp lại
                    </button>
                  </div>
                ) : (
                  <span
                    data-testid="tryon-session-frame-badge"
                    data-framing-status="locked"
                    className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[#27272A] bg-[#18181B] px-3 py-1 text-[10.5px] text-[#A1A1AA]"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    <span className="break-words">
                      Khung đã khóa · {personFrame.label}
                    </span>
                  </span>
                )
              ) : null}
            </div>
          ) : null}

          {/* Qwen3.5-VL Compact Vision Chips: Portrait Preflight, Multi-Layer Set & Custom Garment Tag (never blocks Try-On) */}
          {(!portraitVisionDismissed &&
            (portraitVisionLoading || portraitVisionResult?.portraitCheck)) ||
          (!garmentVisionDismissed &&
            (garmentVisionLoading ||
              garmentVisionResult?.garmentAnalysis ||
              Boolean(multiLayerVisionNotice))) ? (
            <div className="shrink-0 space-y-1.5">
              {!portraitVisionDismissed &&
              (portraitVisionLoading || portraitVisionResult?.portraitCheck) ? (
                (() => {
                  const check = portraitVisionResult?.portraitCheck ?? null;
                  if (!check) {
                    return (
                      <div
                        data-testid="tryon-portrait-vision-badge"
                        role="status"
                        className="flex items-center justify-between gap-2 rounded-xl border border-[#27272A] bg-[#18181B]/92 px-3 py-1.5 text-[10.5px] text-[#FFFFFF]"
                      >
                        <span className="truncate">
                          ✦ TryVibe Fashion Store AI đang kiểm tra ánh sáng &amp; khung
                          hình...
                        </span>
                      </div>
                    );
                  }
                  const hasPortraitWarning =
                    check.qualityStatus !== 'OPTIMAL' ||
                    check.qualityScore < 75 ||
                    !check.lightingOk ||
                    Boolean(check.severeBacklitDetected) ||
                    Boolean(check.bareSkinTorsoDetected) ||
                    check.occlusionDetected ||
                    check.heavyOuterwearDetected ||
                    (needsFullBodyFraming && !check.isFullBodyVisible);

                  if (!hasPortraitWarning) {
                    return (
                      <div
                        data-testid="tryon-portrait-vision-badge"
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-emerald-400/45 bg-[#18181B]/94 px-3 py-1.5 text-[10.5px] text-[#FFFFFF]"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[#FFFFFF]">
                            ✦ {check.headlineVi}
                          </span>
                          <span className="rounded-full border border-emerald-400/45 bg-emerald-950/65 px-2 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums text-emerald-200">
                            {Math.round(check.qualityScore)}/100
                          </span>
                          {portraitVisionResult?.vramReleased ? (
                            <span className="rounded-full border border-[#27272A] bg-[#27272A] px-2 py-0.5 text-[9.5px] text-[#E5E5E3]">
                              Đã xả VRAM cho CatVTON
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          aria-label="Đóng thông báo tiền kiểm ảnh"
                          onClick={() => setPortraitVisionDismissed(true)}
                          className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#A1A1AA] hover:bg-[#27272A] hover:text-[#FFFFFF]"
                        >
                          ✕
                        </button>
                      </div>
                    );
                  }

                  const warningTags: string[] = [];
                  if (check.severeBacklitDetected) {
                    warningTags.push('Ngược sáng mạnh · Tự bù sáng CLAHE');
                  } else if (!check.lightingOk) {
                    warningTags.push('Ánh sáng yếu / ngược sáng');
                  }
                  if (check.bareSkinTorsoDetected) {
                    warningTags.push('Đã bật mặt nạ phủ kín thân trên');
                  }
                  if (check.heavyOuterwearDetected) {
                    warningTags.push('Áo khoác dày che dáng');
                  }
                  if (check.occlusionDetected) {
                    warningTags.push('Có vật che khung người');
                  }
                  if (needsFullBodyFraming && !check.isFullBodyVisible) {
                    warningTags.push('Thiếu khung toàn thân');
                  }

                  return (
                    <div
                      data-testid="tryon-portrait-vision-badge"
                      role="status"
                      className="rounded-xl border border-amber-400/50 bg-[#18181B]/95 px-3 py-2 text-left text-[10.5px] text-amber-100 shadow-lg"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#FFFFFF]">
                            ✦ {check.headlineVi}
                          </span>
                          <span className="rounded-full border border-amber-400/45 bg-amber-950/70 px-2 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums text-amber-200">
                            {Math.round(check.qualityScore)}/100
                          </span>
                          {portraitVisionResult?.vramReleased ? (
                            <span className="rounded-full border border-[#27272A] bg-[#27272A] px-2 py-0.5 text-[9.5px] text-[#E5E5E3]">
                              Đã xả VRAM cho CatVTON
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          aria-label="Đóng cảnh báo tiền kiểm ảnh"
                          onClick={() => setPortraitVisionDismissed(true)}
                          className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-amber-200/80 hover:bg-amber-900/40 hover:text-amber-100"
                        >
                          ✕
                        </button>
                      </div>
                      {warningTags.length > 0 ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {warningTags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-full border border-amber-400/40 bg-amber-950/60 px-2 py-0.5 text-[9.5px] text-amber-200"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {check.tipsVi.length > 0 ? (
                        <ul className="mt-1 space-y-0.5 text-[10px] leading-snug text-[#E5E5E3]/85">
                          {check.tipsVi.slice(0, 3).map((tip) => (
                            <li key={tip}>• {tip}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })()
              ) : null}

              {!garmentVisionDismissed && multiLayerVisionNotice ? (
                <div
                  data-testid="tryon-multilayer-vision-badge"
                  role="status"
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#E5E5E3]/45 bg-[#18181B]/95 px-3 py-1.5 text-[10.5px] text-[#FFFFFF] shadow-sm"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-semibold text-[#FFFFFF]">
                      ✦ TryVibe Fashion Store AI đã tự động bóc tách{' '}
                      {multiLayerVisionNotice.layerCount} lớp trang phục từ ảnh
                      mẫu:
                    </span>{' '}
                    {multiLayerVisionNotice.labels.join(' · ')}
                  </span>
                  <button
                    type="button"
                    aria-label="Đóng thông báo bóc tách đa lớp"
                    onClick={() => setMultiLayerVisionNotice(null)}
                    className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#A1A1AA] hover:bg-[#27272A] hover:text-[#FFFFFF]"
                  >
                    ✕
                  </button>
                </div>
              ) : null}

              {!garmentVisionDismissed &&
              (garmentVisionLoading ||
                garmentVisionResult?.garmentAnalysis) ? (
                <div
                  data-testid="tryon-garment-vision-tag"
                  role="status"
                  title={
                    garmentVisionResult?.garmentAnalysis
                      ? `${garmentVisionResult.garmentAnalysis.silhouetteVi} · ${garmentVisionResult.garmentAnalysis.stylingNoteVi}`
                      : undefined
                  }
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#E5E5E3]/45 bg-[#18181B]/94 px-3 py-1.5 text-[10.5px] text-[#FFFFFF]"
                >
                  <span className="min-w-0 truncate">
                    {garmentVisionResult?.garmentAnalysis ? (
                      <>
                        <span className="font-semibold text-[#FFFFFF]">
                          ✦ TryVibe Fashion Store AI:
                        </span>{' '}
                        {garmentVisionResult.garmentAnalysis.necklineVi} ·{' '}
                        {garmentVisionResult.garmentAnalysis.fabricHintVi} ·{' '}
                        {garmentVisionResult.garmentAnalysis.colorNameVi}
                      </>
                    ) : (
                      <span className="text-[#FFFFFF]">
                        ✦ TryVibe Fashion Store AI đang nhận diện kiểu cổ, chất liệu &amp; tay
                        áo...
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    aria-label="Đóng thẻ nhận diện trang phục"
                    onClick={() => setGarmentVisionDismissed(true)}
                    className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#A1A1AA] hover:bg-[#27272A] hover:text-[#FFFFFF]"
                  >
                    ✕
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Stage 5.2 Multi-Garment P1 Sequential Bar ("Bộ trang phục đang ướm thử ([N] món)") */}
          {hasMultiGarmentPayload && outfitTryOnSteps.length > 0 ? (
            <div
              data-testid="vton-multi-garment-bar"
              data-priority-class="P1_PRIVATE_USER_TRYON"
              className="shrink-0 space-y-1.5 rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B]/95 px-3 py-2 text-[#FFFFFF]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-[#FFFFFF]">
                    Bộ trang phục đang ướm thử ({outfitTryOnSteps.length} món)
                  </span>
                  <span className="rounded-full border border-[#27272A] bg-[#27272A] px-2 py-0.5 font-mono text-[9.5px] whitespace-nowrap text-[#E5E5E3]">
                    P1 · Riêng tư 15p
                  </span>
                </div>

                <button
                  type="button"
                  data-testid="vton-mode-full-outfit"
                  aria-pressed={outfitTryOnRunMode === 'full_outfit'}
                  onClick={handleSelectFullOutfitTryOnMode}
                  className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap transition-colors ${
                    outfitTryOnRunMode === 'full_outfit'
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                      : 'border-[#27272A] bg-[#18181B] text-[#FFFFFF] hover:border-[#FFFFFF]'
                  }`}
                >
                  ✦ Ướm trọn bộ lên ảnh của tôi
                </button>
              </div>

              {/* 1-Tap Individual Garment Pills (no photo re-upload needed!) */}
              <div className="flex flex-wrap items-center gap-1.5">
                {outfitTryOnSteps.map((step) => {
                  const isSoloSelected =
                    outfitTryOnRunMode === 'single_item' &&
                    activeSingleOutfitProductId === step.garment.productId;
                  const isRunningThisStep =
                    outfitTryOnRunMode === 'full_outfit' &&
                    (synthesizing || serverRunning) &&
                    activeSequentialStepIndex === step.stepIndex;
                  return (
                    <button
                      key={step.garment.productId}
                      type="button"
                      data-testid={`vton-single-garment-pill-${step.garment.productId}`}
                      aria-pressed={isSoloSelected}
                      title={`Thử lẻ 1 chạm: ${step.garment.title}`}
                      onClick={() => handleSelectSingleOutfitGarment(step)}
                      className={`inline-flex max-w-[200px] cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] transition-all ${
                        isSoloSelected
                          ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111]'
                          : isRunningThisStep
                            ? 'border-[#FFFFFF] bg-[#27272A] text-[#FFFFFF] ring-1 ring-[#FFFFFF]/60'
                            : 'border-[#27272A] bg-[#111214] text-[#E5E5E3]/88 hover:border-[#FFFFFF]/75 hover:text-[#FFFFFF]'
                      }`}
                    >
                      <span className="shrink-0 font-mono text-[9px] opacity-80">
                        B{step.stepIndex}
                      </span>
                      {(() => {
                        const rawStepImg = step.garment.garmentImageUrl;
                        const stepImgSrc =
                          rawStepImg &&
                          isCustomGarmentProductId(step.garment.productId) &&
                          (/^data:image\/(?:png|jpeg|webp);base64,/i.test(
                            rawStepImg,
                          ) ||
                            rawStepImg.startsWith('blob:'))
                            ? rawStepImg
                            : normalizeMediaUrl(rawStepImg);
                        return stepImgSrc ? (
                          <img
                            src={stepImgSrc}
                            alt={step.garment.title}
                            className="h-4 w-3.5 shrink-0 rounded-xs object-cover"
                          />
                        ) : null;
                      })()}
                      <span className="truncate">{step.garment.title}</span>
                    </button>
                  );
                })}
              </div>

              {/* Sequential P1 Progress Trail */}
              {outfitTryOnRunMode === 'full_outfit' &&
              outfitTryOnSteps.length >= 2 ? (
                <p
                  data-testid="vton-sequential-progress-trail"
                  className="truncate font-mono text-[9.5px] text-[#A1A1AA]"
                  title={formatSequentialP1ProgressTrailVi(outfitTryOnSteps)}
                >
                  {synthesizing || serverRunning ? '⏳ ' : '▸ '}
                  {formatSequentialP1ProgressTrailVi(outfitTryOnSteps)}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* Main 3:4 Stage Viewport (`flex-1 min-h-0` — fits cleanly inside 100svh) */}
          <div
            data-testid="tryon-stage-viewport"
            data-engine-mode={engineMode}
            data-cache-hit={
              engineMode === 'server_vton'
                ? serverResult
                  ? String(serverResult.cacheHit)
                  : undefined
                : synthesisResult
                  ? String(synthesisResult.cacheHit)
                  : undefined
            }
            data-provider={
              engineMode === 'server_vton'
                ? serverResult?.providerUsed ?? undefined
                : synthesisResult?.provider ?? undefined
            }
            data-job-id={
              engineMode === 'server_vton'
                ? serverResult?.sessionId ?? serverProgress?.jobId ?? undefined
                : synthesisResult?.jobId ?? synthesisProgress?.jobId ?? undefined
            }
            data-step-total={
              engineMode === 'server_vton'
                ? serverProgress?.stepTotal !== undefined
                  ? String(serverProgress.stepTotal)
                  : undefined
                : synthesisResult?.stepTotal !== undefined
                  ? String(synthesisResult.stepTotal)
                  : synthesisProgress?.stepTotal !== undefined
                    ? String(synthesisProgress.stepTotal)
                    : undefined
            }
            data-provider-badge={
              engineMode === 'server_vton'
                ? serverResult?.providerDisplayBadge ?? undefined
                : synthesisResult
                  ? formatProviderBadge(synthesisResult)
                  : undefined
            }
            data-clean-collar={
              synthesisResult
                ? String(synthesisResult.cleanCollarApplied)
                : undefined
            }
            data-valid-ai-result={String(hasValidAiResult)}
            onDragEnter={(event) => {
              event.preventDefault();
              setStageDragOver(true);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              setStageDragOver(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setStageDragOver(false);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              setStageDragOver(false);
              const payload = parseTryVibeGarmentDragData(event.dataTransfer);
              if (payload) {
                handleGarmentPayloadDrop(payload);
                return;
              }
              const extracted = extractDroppedOrPastedImageSource(
                event.dataTransfer,
              );
              if (extracted) {
                void applyModalCustomGarmentInput(extracted);
              }
            }}
            className={`relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden rounded-2xl border border-[#27272A] ${stageBackdropClass} p-2 ${
              stageDragOver ? 'ring-2 ring-[#FFFFFF]/75' : ''
            }`}
          >
            {stageDragOver ? (
              <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-2xl bg-[#18181B]/65 backdrop-blur-xs">
                <span className="rounded-full border border-[#FFFFFF] bg-[#18181B]/92 px-4 py-2 text-xs font-semibold text-[#FFFFFF] shadow-2xl">
                  ✦ Kéo thả ảnh trang phục bất kỳ vào gương để ướm thử ngay
                </span>
              </div>
            ) : null}

            {engineMode === 'live_webrtc' && viewingSavedLook ? (
              <div
                data-testid="live-saved-look-preview"
                className="relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col justify-between overflow-hidden rounded-2xl border border-[#E5E5E3]/45 bg-[#111214] text-[#FFFFFF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
              >
                <img
                  src={viewingSavedLook.resultDataUrl}
                  alt={viewingSavedLook.title}
                  className="absolute inset-0 h-full w-full object-cover"
                />
                <div className="relative z-10 flex items-center justify-between gap-2 bg-gradient-to-b from-[#18181B]/88 to-transparent p-3">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/85 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#FFFFFF] backdrop-blur-md">
                    <span>✦</span>
                    <span>
                      {viewingSavedLook.source === 'live_video'
                        ? 'LIVE VIDEO LOOK · RAM 15 PHÚT'
                        : 'LOOK ĐÃ LƯU · RAM 15 PHÚT'}
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid="live-saved-look-back-btn"
                    onClick={() => setViewingSavedLook(null)}
                    className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A]/90 px-3 py-1 text-[10.5px] font-medium text-[#FFFFFF] backdrop-blur-md transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                  >
                    ← Quay lại Gương Video Live
                  </button>
                </div>

                <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-t from-[#111214]/95 via-[#111214]/75 to-transparent p-3.5 pt-8">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-editorial text-lg text-[#FFFFFF]">
                      {viewingSavedLook.title}
                    </p>
                    <p className="truncate text-[11px] text-[#A1A1AA]">
                      {viewingSavedLook.garmentSummary} · Size {selectedSizeCode}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="live-saved-look-add-cart-btn"
                    disabled={addingToCart || activeGarmentSpecs.length === 0}
                    onClick={() => void handleAddToBag()}
                    className="shrink-0 cursor-pointer rounded-full bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] px-3.5 py-1.5 text-[10.5px] font-semibold tracking-[0.06em] uppercase shadow-md transition-all hover:brightness-105 disabled:opacity-50"
                  >
                    {addingToCart ? 'Đang thêm...' : 'Thêm cả bộ vào giỏ'}
                  </button>
                </div>
              </div>
            ) : engineMode === 'live_webrtc' ? (
              <LiveVideoMirrorSlot
                capabilities={capabilities}
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                activeGarments={synthesisGarments}
                quickSwapGarments={allProducts.slice(0, 6).map((p) => {
                  const spec = buildActiveGarmentSpec(
                    inferGarmentSlot(p),
                    p,
                    0,
                    selectedSizeCode,
                  );
                  const v0 = p.variants[0];
                  const customQuickMeta = customGarmentMetaMap[spec.productId];
                  const quickInlineRgba =
                    customQuickMeta?.garmentRgbaDataUrl?.startsWith('data:image/')
                      ? customQuickMeta.garmentRgbaDataUrl
                      : undefined;
                  return {
                    productId: spec.productId,
                    variantId: spec.variantId,
                    slot: spec.slot,
                    garmentCategory: resolveGarmentCategoryForSpec(spec),
                    name: spec.name,
                    garmentImageUrl:
                      v0?.tryonFlatPreviewUrl ||
                      p.tryonFlatAssetUrl ||
                      spec.garmentImageUrl,
                    model3dUrl: p.model3dUrl ?? null,
                    ...(quickInlineRgba
                      ? { garmentRgbaDataUrl: quickInlineRgba }
                      : {}),
                    garmentStudioDataUrl:
                      v0?.studioLayerUrl || spec.garmentImageUrl,
                    colorHex: spec.colorHex,
                    colorName: spec.colorName,
                  };
                })}
                headers={getGuestHeader()}
                onSwitchToOfflineHd={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('ar_mirror');
                }}
                onHotSwapGarment={(garment) => {
                  const matched = extendedProductById.get(garment.productId);
                  if (matched) handleWearProduct(matched);
                }}
                onGarmentPayloadDrop={(payload) =>
                  handleGarmentPayloadDrop(payload)
                }
                onMultiLayerGarmentDrop={handleMultiLayerGarmentPayloadsDrop}
                onSnapshotCaptured={handleLiveSnapshotCaptured}
                onCaptureToHdCatVton={(snapshotDataUrl) => {
                  void handleCaptureFromLiveToHdCatVton(snapshotDataUrl);
                }}
              />
            ) : engineMode === 'server_vton' ? (
              <ServerPresignedVtonStagePanel
                serverFileInputRef={serverFileInputRef}
                serverResult={serverResult}
                serverPortrait={serverPortrait}
                hasValidAiResult={hasValidAiResult}
                resolvedAfterUrl={resolvedAfterUrl}
                serverPurgeSeconds={serverPurgeSeconds}
                serverRunning={serverRunning}
                serverProgress={serverProgress}
                serverErrorBanner={serverErrorBanner}
                serverPurgedNotice={serverPurgedNotice}
                serverFileError={serverFileError}
                serverPrivacyConsent={serverPrivacyConsent}
                activeGarmentCount={activeGarmentSpecs.length}
                capabilitiesBadge={capabilitiesBadge}
                retentionMinutes={retentionMinutes}
                needsFullBodyFraming={needsFullBodyFraming}
                personFrame={personFrame}
                isViewingMotionReel={isViewingMotionReel}
                motionReelStageFrame={motionReelStageFrame}
                motionReelControlBar={motionReelControlBar}
                lightingPreset={lightingPreset}
                viewingSavedLook={viewingSavedLook}
                activeGarmentSummaryText={activeGarmentSummaryText}
                canSaveCurrent={canSaveCurrent}
                stylistVisionLoading={stylistVisionLoading}
                stylistVisionOpen={stylistVisionOpen}
                stylistVisionResult={stylistVisionResult}
                onSelectFile={(picked) => {
                  void handleServerVtonSelectFile(picked);
                }}
                onImportCurrentFrame={() => {
                  void handleServerVtonImportCurrentFrame();
                }}
                onRunServerVton={() => {
                  void handleRunServerVton();
                }}
                onCancelServerVton={handleCancelServerVton}
                onChangePhoto={() => {
                  clearMotionReelState();
                  setServerResult(null);
                  setServerErrorBanner(null);
                }}
                onPrivacyConsentChange={(checked) => {
                  setServerPrivacyConsent(checked);
                  if (checked) setServerFileError(null);
                }}
                onLightingPresetChange={(nextPreset) => {
                  setViewingSavedLook(null);
                  setLightingPreset(nextPreset);
                }}
                onSaveLook={handleSaveCurrentLook}
                onDownloadResult={handleDownloadResult}
                onRequestStylistVision={() => {
                  void handleRequestStylistVisionReview();
                }}
                onCloseStylistVision={() => setStylistVisionOpen(false)}
              />
            ) : isShowingResultStage && personFrame ? (
              <div className="relative flex h-full w-full items-center justify-center">
                {!privacyConsent ? (
                  <div
                    data-testid="tryon-preset-privacy-gate"
                    className="relative flex aspect-[3/4] h-full max-h-full max-w-full items-end justify-center overflow-hidden rounded-2xl border border-[#27272A] bg-[#18181B] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
                  >
                    <img
                      src={personFrame.dataUrl}
                      alt={personFrame.label}
                      className="absolute inset-0 h-full w-full object-cover opacity-55"
                    />
                    <div className="relative z-10 m-3 w-full rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B]/94 p-4 text-left text-[#FFFFFF] shadow-2xl backdrop-blur-xl">
                      <p className="text-[10px] font-medium tracking-[0.16em] uppercase text-[#FFFFFF]">
                        🔒 XÁC NHẬN QUYỀN RIÊNG TƯ {retentionMinutes} PHÚT
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-[#E5E5E3]/85">
                        Vui lòng tích xác nhận đồng ý trước khi bắt đầu{' '}
                        <strong className="text-[#FFFFFF]">
                          Thử Ảnh Chuẩn HD TryVibe
                        </strong>
                        .
                      </p>
                      {needsFullBodyFraming ? (
                        <p
                          data-testid="tryon-fullbody-framing-reminder"
                          className="mt-2 rounded-lg border border-amber-400/45 bg-amber-950/55 px-2.5 py-1.5 text-[10.5px] text-amber-100"
                        >
                          Mẫu Set phối / Quần Nam đã tự động bật chế độ căn khung toàn thân.
                        </p>
                      ) : null}
                      <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#27272A] bg-[#111214]/88 p-2.5 text-[11px] leading-snug text-[#FFFFFF]">
                        <input
                          type="checkbox"
                          data-testid="tryon-preset-privacy-checkbox"
                          checked={privacyConsent}
                          onChange={(event) =>
                            setPrivacyConsent(event.target.checked)
                          }
                          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[#FFFFFF]"
                        />
                        <span>
                          Tôi đồng ý xử lý khung ảnh cục bộ (không gửi ra bên thứ
                          3) và xác nhận ảnh tự động xóa cứng sau{' '}
                          <strong className="text-[#FFFFFF]">
                            {retentionMinutes} phút
                          </strong>
                          .
                        </span>
                      </label>
                    </div>
                  </div>
                ) : hasValidAiResult && resolvedAfterUrl && !synthesizing ? (
                  <div className="relative flex h-full w-full flex-col items-center justify-center gap-2">
                    <div className="relative flex min-h-0 w-full flex-1 items-center justify-center">
                      {isViewingMotionReel ? (
                        motionReelStageFrame
                      ) : (
                        <BeforeAfterSlider
                          beforeImageUrl={personFrame.dataUrl}
                          afterImageUrl={resolvedAfterUrl}
                          lightingPreset={lightingPreset}
                          onLightingPresetChange={(nextPreset) => {
                            setViewingSavedLook(null);
                            setLightingPreset(nextPreset);
                          }}
                          remainingSeconds={remainingSeconds}
                          providerBadge={formatProviderBadge(synthesisResult)}
                          garmentSummary={
                            viewingSavedLook
                              ? `Đang xem lại: ${viewingSavedLook.title}`
                              : activeGarmentSummaryText
                          }
                          onSaveLook={handleSaveCurrentLook}
                          onDownloadResult={handleDownloadResult}
                          canSave={canSaveCurrent}
                        />
                      )}

                      <AiStylistVisionCritiqueOverlay
                        stylistVisionLoading={stylistVisionLoading}
                        stylistVisionOpen={stylistVisionOpen}
                        stylistVisionResult={stylistVisionResult}
                        onRequestReview={() => {
                          void handleRequestStylistVisionReview();
                        }}
                        onClose={() => setStylistVisionOpen(false)}
                      />
                    </div>
                    {motionReelControlBar}
                  </div>
                ) : (
                  /* STRICT P0-3: Portrait frame WITHOUT fake BeforeAfterSlider, WITHOUT lighting pills, WITHOUT fake badge! */
                  <div
                    data-testid="tryon-portrait-pending-or-error-stage"
                    className="relative aspect-[3/4] h-full max-h-full max-w-full overflow-hidden rounded-2xl border border-[#27272A] bg-[#18181B] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
                  >
                    <img
                      src={personFrame.dataUrl}
                      alt="Ảnh chân dung gốc của bạn"
                      data-testid="tryon-original-portrait-only"
                      className={`absolute inset-0 h-full w-full object-cover transition-all duration-300 ${
                        synthesisError && !synthesizing
                          ? 'scale-[1.01] opacity-40 brightness-75'
                          : 'opacity-88'
                      }`}
                    />

                    {/* Subtle top-left privacy TTL pill only */}
                    <span
                      data-testid="tryon-privacy-countdown"
                      className="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-1 rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/76 px-2.5 py-0.5 font-mono text-[10px] text-[#FFFFFF] backdrop-blur-md"
                    >
                      <span aria-hidden="true">🔒</span>
                      <span>{formatMmSsCountdown(remainingSeconds)}</span>
                    </span>

                    {/* Clean, Dignified Luxury Atelier Error Recovery Overlay Card (100% Centered, Never Clipped) */}
                    {synthesisError && !synthesizing ? (
                      <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#111214]/78 p-3 backdrop-blur-[2px]">
                        <div
                          data-testid="tryon-error-recovery-card"
                          data-error-code={synthesisError.code}
                          role="alert"
                          className="flex max-h-full w-full max-w-[340px] flex-col items-center overflow-y-auto rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B]/96 p-4 text-center text-[#FFFFFF] shadow-[0_24px_64px_rgba(0,0,0,0.85)] backdrop-blur-xl sm:p-5"
                        >
                          <div className="flex flex-wrap items-center justify-center gap-1.5">
                            <span
                              data-testid="tryon-worker-status-pill"
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[9.5px] font-medium ${
                                errorStatusBadge.isHealthy
                                  ? 'border-emerald-400/45 bg-emerald-950/60 text-emerald-200'
                                  : 'border-amber-400/55 bg-amber-950/65 text-amber-200'
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  errorStatusBadge.isHealthy
                                    ? 'bg-emerald-400'
                                    : 'bg-amber-400'
                                }`}
                              />
                              <span>{errorStatusBadge.label}</span>
                            </span>

                            <span
                              data-testid="tryon-quota-refund-notice"
                              className="inline-flex items-center rounded-full border border-emerald-400/45 bg-emerald-950/60 px-2.5 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-200"
                            >
                              {synthesisError.quotaRefunded
                                ? '+1 lượt đã hoàn'
                                : '0 lượt bị trừ'}
                            </span>
                          </div>

                          <h3 className="mt-3 font-editorial text-xl font-normal text-[#FFFFFF]">
                            Chưa thể hoàn tất tạo sinh AI
                          </h3>

                          <p
                            data-testid="tryon-synthesis-error"
                            className="mt-1.5 text-xs leading-relaxed text-[#E5E5E3]/88"
                          >
                            {synthesisError.message}
                          </p>

                          {shouldRenderTryOnErrorGuidance(
                            synthesisError.message,
                            errorStatusBadge.guidanceDetail,
                          ) ? (
                            <p
                              data-testid="tryon-error-guidance"
                              className="mt-2.5 w-full rounded-lg border border-[#27272A] bg-[#111214]/85 px-3 py-2 text-[10.5px] leading-snug text-[#A1A1AA]"
                            >
                              {errorStatusBadge.guidanceDetail}
                            </p>
                          ) : null}

                          <div className="mt-4 flex w-full flex-wrap items-center gap-2">
                            {synthesisError.code === 'AUTH_REQUIRED_FOR_SERVICE' ||
                            synthesisError.statusCode === 401 ? (
                              <button
                                type="button"
                                data-testid="tryon-error-login-btn"
                                onClick={() => {
                                  clearStoredSession();
                                  requireStorefrontAuthForService({
                                    type: 'OPEN_TRYON',
                                    mode: embedded ? 'PAGE' : 'MODAL',
                                    returnPath: getCurrentReturnPath(),
                                    createdAt: Date.now(),
                                  });
                                }}
                                className="min-w-[136px] flex-1 cursor-pointer rounded-full bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] px-4 py-2 text-[11px] font-semibold tracking-[0.08em] whitespace-nowrap uppercase shadow-md transition-all hover:brightness-105"
                              >
                                Đăng nhập ngay
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-testid="tryon-retry-btn"
                              disabled={synthesizing}
                              onClick={handleRetrySynthesis}
                              className="min-w-[136px] flex-1 cursor-pointer rounded-full bg-[#FFFFFF] text-[#111111] hover:bg-[#E5E5E3] px-4 py-2 text-[11px] font-semibold tracking-[0.08em] whitespace-nowrap uppercase shadow-md transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              Thử lại ngay
                            </button>
                            <button
                              type="button"
                              data-testid="tryon-error-retake-btn"
                              onClick={handleRetakePhoto}
                              className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-4 py-2 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
                            >
                              Chụp lại
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {/* Blurred while synthesizing, until the chosen tops show up in 3D on the photo */}
                    <Garment3DPreviewVeil
                      personFrame={personFrame}
                      garments={synthesisGarments}
                      visible={synthesizing}
                      resultKey={resolvedAfterUrl}
                      stepIndex={scanStepIndex}
                      progress={synthesisProgress}
                      onCancel={handleCancelSynthesis}
                    />
                  </div>
                )}
              </div>
            ) : inputTab === 'camera' ? (
              <SmartMirrorCamera
                selectedGarments={selectedGarmentsPip}
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                fullBodyRequired={needsFullBodyFraming}
                capabilities={capabilities}
                onFrameCaptured={commitSessionPersonFrame}
                onFallbackToUpload={() => handleSwitchInputTab('upload')}
              />
            ) : (
              <PhotoUploadGate
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                fullBodyRequired={needsFullBodyFraming}
                retentionSeconds={retentionSeconds}
                onFrameCaptured={commitSessionPersonFrame}
              />
            )}
          </div>

          {/* Left-Bottom Compact Compare Bar (directly beneath 3:4 stage) */}
          <div className="shrink-0">
            <CompactCompareBar
              savedLooks={savedLooks}
              activeLookId={viewingSavedLook?.id ?? null}
              canSaveCurrent={canSaveCurrent}
              onSaveCurrent={handleSaveCurrentLook}
              onSelectLook={(look) => {
                setSynthesisError(null);
                setViewingSavedLook(look);
                if (look.productId) {
                  const matched =
                    extendedProductById.get(look.productId) ??
                    (look.slug
                      ? allProducts.find((p) => p.slug === look.slug)
                      : undefined);
                  if (matched) {
                    handleWearProduct(matched);
                  }
                }
              }}
              onRemoveLook={handleRemoveSavedLook}
              onRetakePhoto={handleRetakePhoto}
              onDownloadResult={handleDownloadResult}
              canDownload={hasValidAiResult || Boolean(viewingSavedLook?.resultDataUrl)}
              onAddLookToCart={(look) => {
                setViewingSavedLook(look);
                let overrideSpecs: ActiveGarmentSpec[] | undefined;
                if (look.productId) {
                  const matched =
                    extendedProductById.get(look.productId) ??
                    (look.slug
                      ? allProducts.find((p) => p.slug === look.slug)
                      : undefined);
                  if (matched) {
                    handleWearProduct(matched);
                    const matchedVarIdx = look.variantId
                      ? Math.max(
                          0,
                          matched.variants.findIndex((v) => v.id === look.variantId),
                        )
                      : 0;
                    overrideSpecs = [
                      buildActiveGarmentSpec(
                        inferGarmentSlot(matched),
                        matched,
                        matchedVarIdx,
                        selectedSizeCode,
                      ),
                    ];
                  }
                }
                void handleAddToBag(overrideSpecs);
              }}
            />
          </div>
        </section>

        {/* RIGHT COLUMN — High-Conversion Wardrobe + Compact Variant/Size + Sticky Buy CTA */}
        <WardrobeDrawerPanel
          tryOnMode={tryOnMode}
          activeGarmentSpecs={activeGarmentSpecs}
          focusedSpec={focusedSpec}
          lineContext={lineContext}
          lineScopedProducts={lineScopedProducts}
          isLineFilterActive={isLineFilterActive}
          wardrobeSource={wardrobeSource}
          cartProducts={cartProducts}
          studioProducts={studioProducts}
          allProducts={allProducts}
          slotFilter={slotFilter}
          guestHeaders={getGuestHeader()}
          displayedWardrobeProducts={displayedWardrobeProducts}
          activeProductIds={activeProductIds}
          focusedProduct={focusedProduct}
          focusedVariant={focusedVariant}
          focusedVariantIdx={focusedVariantIdx}
          availableSizes={availableSizes}
          showMeasureEditor={showMeasureEditor}
          setShowMeasureEditor={setShowMeasureEditor}
          editHeightCm={editHeightCm}
          setEditHeightCm={setEditHeightCm}
          editWeightKg={editWeightKg}
          setEditWeightKg={setEditWeightKg}
          editShowOptional3={editShowOptional3}
          setEditShowOptional3={setEditShowOptional3}
          editBustCm={editBustCm}
          setEditBustCm={setEditBustCm}
          editWaistCm={editWaistCm}
          setEditWaistCm={setEditWaistCm}
          editHipCm={editHipCm}
          setEditHipCm={setEditHipCm}
          editFitPref={editFitPref}
          setEditFitPref={setEditFitPref}
          sizeRecLoading={sizeRecLoading}
          showFitVisualizer={showFitVisualizer}
          setShowFitVisualizer={setShowFitVisualizer}
          bodyProfile={bodyProfile}
          sizeRecommendation={sizeRecommendation}
          recommendedSizeLabel={recommendedSizeLabel}
          recommendedFitLabel={recommendedFitLabel}
          selectedSizeCode={selectedSizeCode}
          setSelectedSizeCode={setSelectedSizeCode}
          outfitCompanionAccessories={outfitCompanionAccessories}
          selectedAccessoriesMap={selectedAccessoriesMap}
          hasMultiGarmentPayload={hasMultiGarmentPayload}
          multiGarmentBundleRequest={multiGarmentBundleRequest}
          hasValidAiResult={hasValidAiResult}
          multiGarmentBundleTotalVnd={multiGarmentBundleTotalVnd}
          addingFullOutfitBundle={addingFullOutfitBundle}
          formattedPrice={formattedPrice}
          addingToCart={addingToCart}
          ctaLabel={ctaLabel}
          cartNotice={cartNotice}
          handleSwitchTryOnMode={handleSwitchTryOnMode}
          setFocusedSlot={setFocusedSlot}
          handleRemoveSlot={handleRemoveSlot}
          setLineFilterDismissed={setLineFilterDismissed}
          setWardrobeSource={setWardrobeSource}
          setSlotFilter={setSlotFilter}
          handleApplyEntireStudioOutfit={handleApplyEntireStudioOutfit}
          handleGarmentPayloadDrop={(payload) => handleGarmentPayloadDrop(payload)}
          handleSelectParsedSuggestion={handleSelectParsedSuggestion}
          onOpenCameraScanner={() => setModalScannerOpen(true)}
          handleWearProduct={handleWearProduct}
          handleSaveMeasurementsInline={handleSaveMeasurementsInline}
          handleSelectColorSwatch={handleSelectColorSwatch}
          handleToggleCompanionAccessory={handleToggleCompanionAccessory}
          handleAddFullOutfitBundleFromTryOn={handleAddFullOutfitBundleFromTryOn}
          handleAddToBag={handleAddToBag}
        />
      </div>
    </div>
  );

  // Modal renders into top-level `document.body` portal (`z-index: 1200`) for complete z-index isolation
  if (!embedded && mounted && typeof document !== 'undefined') {
    return createPortal(studioShell, document.body);
  }

  return studioShell;
}
