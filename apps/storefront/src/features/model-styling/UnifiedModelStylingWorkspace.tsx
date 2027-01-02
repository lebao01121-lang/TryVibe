'use client';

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
  ModelGender,
  OUTFIT_OCCASION_LABELS_VI,
  type AddOutfitBundleResponseDto,
  type OutfitBundleReplacementSuggestionDto,
  type OutfitOccasion,
  type OutfitSlot,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { useStorefrontAuthGate } from '@/components/auth/StorefrontAuthGateProvider';
import {
  ensureWishlistLoaded,
  invalidateWishlistCache,
  useWishlistIds,
} from '@/components/WishlistButton';
import {
  buildOutfitTryOnPayload,
  useUnifiedModelStyling,
  type AnchorProductMeta,
  type CheckedBundleSummary,
  type OpenTryOnOptionsWithOutfit,
  type StorefrontWardrobeCandidateDto,
  type UnifiedSlotCardState,
  type UnifiedSlotsMap,
  type UnifiedVirtualTryOnGarmentItem,
} from '@/hooks/useUnifiedModelStyling';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { getCurrentReturnPath } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
  refreshCartCount,
} from '@/lib/storefront-actions';
import { FabricMacroInspectorModal } from './FabricMacroInspectorModal';
import {
  LeftWardrobeExplorer,
  mapOutfitSlotToLeftTab,
  type LeftWardrobeCategoryTab,
} from './LeftWardrobeExplorer';
import { ModelScanStageCanvas } from './ModelScanStageCanvas';
import { RightYourLookPanel } from './RightYourLookPanel';
import { SavedOutfitsDrawer } from './SavedOutfitsDrawer';
import { StudioCameraAndLightingDock } from './StudioCameraAndLightingDock';
import {
  buildWorkspaceSnapshotFingerprint,
  type StudioStageRenderMode,
} from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';
import type { WardrobeProductLineOption } from './WardrobeSlotPicker';

interface ModelStylingInitialContextValue {
  initialPresetId?: string | null;
}

const ModelStylingInitialContext =
  createContext<ModelStylingInitialContextValue>({});

export function ModelStylingInitialContextProvider({
  initialPresetId = null,
  children,
}: {
  initialPresetId?: string | null;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ initialPresetId }), [initialPresetId]);
  return (
    <ModelStylingInitialContext.Provider value={value}>
      {children}
    </ModelStylingInitialContext.Provider>
  );
}

export interface UnifiedWorkspaceSummarySnapshot {
  slotCards: UnifiedSlotCardState[];
  checkedBundleSummary: CheckedBundleSummary;
  activePresetTitle: string | null;
  activeOccasionLabel: string | null;
  savedOutfitsCount: number;
  isAddingBundleToCart: boolean;
  addCheckedBundleToCart: (opts?: {
    packagingOptionId?: string | null;
    giftNote?: string | null;
  }) => Promise<AddOutfitBundleResponseDto | null>;
  openPersonalVirtualTryOn: () => void;
}

export interface UnifiedModelStylingWorkspaceProps {
  initialPresetId?: string | null;
  anchorProductId?: string | null;
  anchorProductMeta?: AnchorProductMeta | null;
  initialOccasion?: OutfitOccasion | 'ALL';
  packagingOptionId?: string | null;
  giftNote?: string | null;
  productLineOptions?: readonly WardrobeProductLineOption[];
  /**
   * When true, trims full-page top navbar padding & min-height so the workspace
   * sits seamlessly inside OutfitStudio tabs or a PDP styling section.
   */
  embedded?: boolean;
  /** Optional controlled open state for SavedOutfitsDrawer. */
  savedOutfitsOpen?: boolean;
  onSavedOutfitsOpenChange?: (open: boolean) => void;
  onOpenBag?: () => void;
  onCartUpdated?: (result: AddOutfitBundleResponseDto) => void;
  onOpenVirtualTryOn?: (
    garments: UnifiedVirtualTryOnGarmentItem[],
    options: OpenTryOnOptionsWithOutfit,
  ) => void;
  onStateSnapshot?: (snapshot: UnifiedWorkspaceSummarySnapshot) => void;
  className?: string;
}

type MobileStudioDrawerKind = 'wardrobe' | 'look' | null;

function isCompactViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < 1024;
}

export function UnifiedModelStylingWorkspace({
  initialPresetId = null,
  anchorProductId = null,
  anchorProductMeta = null,
  initialOccasion = 'ALL',
  packagingOptionId = null,
  giftNote = null,
  embedded = false,
  savedOutfitsOpen: controlledSavedOpen,
  onSavedOutfitsOpenChange,
  onOpenBag,
  onCartUpdated,
  onOpenVirtualTryOn,
  onStateSnapshot,
  className = '',
}: UnifiedModelStylingWorkspaceProps) {
  const initialContext = useContext(ModelStylingInitialContext);
  const resolvedInitialPresetId =
    initialPresetId ?? initialContext.initialPresetId ?? null;

  const { requireAuthForService } = useStorefrontAuthGate();
  const wishlistedProductIds = useWishlistIds();

  // Cross-column UI coordination state
  const [leftCategoryTab, setLeftCategoryTab] =
    useState<LeftWardrobeCategoryTab>('ALL');
  const [leftOnlyInStock, setLeftOnlyInStock] = useState<boolean>(false);
  const [leftScrollToTopNonce, setLeftScrollToTopNonce] = useState<number>(0);
  const [activeSelectedSlot, setActiveSelectedSlot] =
    useState<OutfitSlot | null>(null);
  const [mobileDrawer, setMobileDrawer] =
    useState<MobileStudioDrawerKind>(null);
  const [stageRenderMode, setStageRenderMode] =
    useState<StudioStageRenderMode>('PHOTO_STUDIO');
  const didRefreshFor3dRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const modeParam = new URLSearchParams(window.location.search)
      .get('mode')
      ?.toLowerCase();
    if (modeParam === '3d') {
      setStageRenderMode('AVATAR_3D');
    }
  }, []);

  // Modals & drawers
  const [fabricInspectorOpen, setFabricInspectorOpen] = useState(false);
  const [fabricInspectorInitialSlot, setFabricInspectorInitialSlot] =
    useState<OutfitSlot | null>(null);
  const [uncontrolledSavedOpen, setUncontrolledSavedOpen] = useState(false);

  const isSavedControlled = controlledSavedOpen !== undefined;
  const isSavedDrawerOpen = isSavedControlled
    ? controlledSavedOpen
    : uncontrolledSavedOpen;

  const onSavedOutfitsOpenChangeRef = useRef(onSavedOutfitsOpenChange);
  const onOpenBagRef = useRef(onOpenBag);
  const onCartUpdatedRef = useRef(onCartUpdated);
  const onOpenVirtualTryOnRef = useRef(onOpenVirtualTryOn);
  const onStateSnapshotRef = useRef(onStateSnapshot);
  const wishlistBusyRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    onSavedOutfitsOpenChangeRef.current = onSavedOutfitsOpenChange;
    onOpenBagRef.current = onOpenBag;
    onCartUpdatedRef.current = onCartUpdated;
    onOpenVirtualTryOnRef.current = onOpenVirtualTryOn;
    onStateSnapshotRef.current = onStateSnapshot;
  }, [
    onCartUpdated,
    onOpenBag,
    onOpenVirtualTryOn,
    onSavedOutfitsOpenChange,
    onStateSnapshot,
  ]);

  // Close mobile bottom-sheet drawer on Escape
  useEffect(() => {
    if (!mobileDrawer || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileDrawer(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileDrawer]);

  const setSavedDrawerOpen = useCallback(
    (nextOpen: boolean) => {
      if (!isSavedControlled) {
        setUncontrolledSavedOpen(nextOpen);
      }
      onSavedOutfitsOpenChangeRef.current?.(nextOpen);
    },
    [isSavedControlled],
  );

  const handleCartUpdated = useCallback((result: AddOutfitBundleResponseDto) => {
    refreshCartCount();

    const addedCount = result.addedItems.length;
    const skippedCount = result.skippedUnavailableItems.length;

    if (addedCount > 0 && skippedCount === 0) {
      showAtelierToast(
        `Đã thêm ${addedCount} món vào giỏ hàng TryVibe.`,
        'success',
      );
      if (onOpenBagRef.current) {
        onOpenBagRef.current();
      } else {
        openQuickBagDrawer(null);
      }
    } else if (addedCount > 0 && skippedCount > 0) {
      showAtelierToast(
        `Đã thêm ${addedCount} món vào giỏ (bỏ qua ${skippedCount} món vừa hết hàng).`,
        'warning',
      );
    } else if (skippedCount > 0) {
      showAtelierToast(
        'Các món chọn mua vừa thay đổi tồn kho — vui lòng chọn mẫu tương tự còn hàng.',
        'warning',
      );
    }

    onCartUpdatedRef.current?.(result);
  }, []);

  const latestTryOnContextRef = useRef<{
    slotsMap: UnifiedSlotsMap;
    studioModelId: string | null;
    studioModelGender: ModelGender;
    sourcePresetId: string | null;
    comboHash: string | null;
  }>({
    slotsMap: {},
    studioModelId: null,
    studioModelGender: ModelGender.MALE,
    sourcePresetId: resolvedInitialPresetId,
    comboHash: null,
  });

  const handleOpenVirtualTryOn = useCallback(
    (
      garments: UnifiedVirtualTryOnGarmentItem[],
      options: OpenTryOnOptionsWithOutfit,
    ) => {
      const ctx = latestTryOnContextRef.current;
      const outfitTryOnPayload =
        options.outfitTryOnPayload ??
        buildOutfitTryOnPayload(ctx.slotsMap, {
          studioModelId: ctx.studioModelId,
          studioModelGender: ctx.studioModelGender,
          sourcePresetId: ctx.sourcePresetId,
          comboHash: ctx.comboHash,
        });
      const resolvedOptions: OpenTryOnOptionsWithOutfit = {
        ...options,
        outfitTryOnPayload,
      };
      if (onOpenVirtualTryOnRef.current) {
        onOpenVirtualTryOnRef.current(garments, resolvedOptions);
        return;
      }
      openVirtualTryOnModal({
        ...resolvedOptions,
        outfitTryOnPayload,
      });
    },
    [],
  );

  const styling = useUnifiedModelStyling({
    initialPresetId: resolvedInitialPresetId,
    anchorProductId,
    anchorProductMeta,
    initialOccasion,
    onCartUpdated: handleCartUpdated,
    onOpenVirtualTryOn: handleOpenVirtualTryOn,
  });

  const {
    isBootstrapping,
    bootstrapError,
    presets,
    occasions,
    brands,
    selectedOccasion,
    setSelectedOccasion,
    filteredPresets,
    activePreset,
    isCustomizedFromPreset,
    reloadBootstrap,
    activeStudioModel,
    activeModelGender,
    genderSwitchControl,
    setGenderSwitchControl,
    activeSide,
    flipSide,
    showHotspots,
    activeFrontImageUrl,
    activeBackImageUrl,
    canFlipToBack,
    comboHash,
    comboRecord,
    hotspots,
    accessoryOverlay,
    stageOverlays,
    slotsMap,
    slotCards,
    checkedBundleSummary,
    fabricInspectorItems,
    isResolvingSlots,
    selectPreset,
    selectGarmentForSlot,
    removeGarmentFromSlot,
    selectSkuForSlot,
    toggleSlotCheckedForCart,
    resetToInitialPreset,
    canUndo,
    canRedo,
    undoStylingStep,
    redoStylingStep,
    cameraFraming,
    setCameraFraming,
    lightingMood,
    setLightingMood,
    scanTransition,
    completeScanTransition,
    scheduleHoverPreload,
    cancelHoverPreload,
    renderState,
    queuePosition,
    renderError,
    requiresLoginForTier2,
    authPromptNoticeVi,
    retryTier2Render,
    genderSwitchBanner,
    dismissGenderSwitchBanner,
    undoLastGenderSwitch,
    recommendedExtras,
    isLoadingRecommendedExtras,
    loadWardrobeCandidates,
    isAddingBundleToCart,
    lastBundleCartResult,
    bundleCartError,
    addCheckedBundleToCart,
    savedOutfits,
    isLoadingSavedOutfits,
    isSavingOutfit,
    savedOutfitsError,
    loadSavedOutfits,
    saveCurrentOutfit,
    applySavedOutfit,
    deleteSavedOutfit,
    openPersonalVirtualTryOn,
  } = styling;

  // Keep latest Try-On context synced so openVirtualTryOnModal always carries full outfitTryOnPayload
  useEffect(() => {
    latestTryOnContextRef.current = {
      slotsMap,
      studioModelId: activeStudioModel?.id ?? null,
      studioModelGender: activeModelGender,
      sourcePresetId: activePreset?.id ?? null,
      comboHash: comboHash ?? comboRecord?.comboHash ?? null,
    };
  }, [
    activeModelGender,
    activePreset?.id,
    activeStudioModel?.id,
    comboHash,
    comboRecord?.comboHash,
    slotsMap,
  ]);

  const addCheckedBundleToCartRef = useRef(addCheckedBundleToCart);
  const openPersonalVirtualTryOnRef = useRef(openPersonalVirtualTryOn);
  const lastSnapshotFingerprintRef = useRef<string | null>(null);

  useEffect(() => {
    addCheckedBundleToCartRef.current = addCheckedBundleToCart;
    openPersonalVirtualTryOnRef.current = openPersonalVirtualTryOn;
  }, [addCheckedBundleToCart, openPersonalVirtualTryOn]);

  const stableAddCheckedBundleToCart = useCallback(
    (opts?: {
      packagingOptionId?: string | null;
      giftNote?: string | null;
    }) => addCheckedBundleToCartRef.current(opts),
    [],
  );

  const stableOpenPersonalVirtualTryOn = useCallback(() => {
    openPersonalVirtualTryOnRef.current();
  }, []);

  const activeOccasionLabel = useMemo(() => {
    const occasionCode =
      selectedOccasion !== 'ALL'
        ? selectedOccasion
        : (activePreset?.occasion ?? null);
    return occasionCode ? OUTFIT_OCCASION_LABELS_VI[occasionCode] : null;
  }, [activePreset?.occasion, selectedOccasion]);

  const snapshotFingerprint = useMemo(
    () =>
      buildWorkspaceSnapshotFingerprint({
        slotCards,
        checkedBundleSummary,
        activePresetTitle: activePreset?.titleVi ?? null,
        activeOccasionLabel,
        savedOutfitsCount: savedOutfits.length,
        isAddingBundleToCart,
      }),
    [
      activeOccasionLabel,
      activePreset?.titleVi,
      checkedBundleSummary,
      isAddingBundleToCart,
      savedOutfits.length,
      slotCards,
    ],
  );

  // Sync summary snapshot upward when embedded in OutfitStudio (fingerprint-guarded)
  useEffect(() => {
    const callback = onStateSnapshotRef.current;
    if (!callback) return;
    if (lastSnapshotFingerprintRef.current === snapshotFingerprint) {
      return;
    }
    lastSnapshotFingerprintRef.current = snapshotFingerprint;
    callback({
      slotCards,
      checkedBundleSummary,
      activePresetTitle: activePreset?.titleVi ?? null,
      activeOccasionLabel,
      savedOutfitsCount: savedOutfits.length,
      isAddingBundleToCart,
      addCheckedBundleToCart: stableAddCheckedBundleToCart,
      openPersonalVirtualTryOn: stableOpenPersonalVirtualTryOn,
    });
  }, [
    activeOccasionLabel,
    activePreset?.titleVi,
    checkedBundleSummary,
    isAddingBundleToCart,
    savedOutfits.length,
    slotCards,
    snapshotFingerprint,
    stableAddCheckedBundleToCart,
    stableOpenPersonalVirtualTryOn,
  ]);

  // Load saved outfits whenever external control flips drawer open
  useEffect(() => {
    if (isSavedControlled && controlledSavedOpen) {
      void loadSavedOutfits();
    }
  }, [controlledSavedOpen, isSavedControlled, loadSavedOutfits]);

  const wornProductIds = useMemo(
    () => new Set<string>(slotCards.map((card) => card.productId)),
    [slotCards],
  );

  const activePresetsList = useMemo(
    () => (filteredPresets.length > 0 ? filteredPresets : presets),
    [filteredPresets, presets],
  );

  const activePresetIndex = useMemo(() => {
    if (!activePreset) return 0;
    const inActive = activePresetsList.findIndex(
      (preset) => preset.id === activePreset.id,
    );
    return Math.max(0, inActive);
  }, [activePreset, activePresetsList]);

  const totalPresetsCount = Math.max(1, activePresetsList.length);

  // ============================================================================
  // 3-Column Cross-Communication Handlers
  // ============================================================================

  const handleFocusSlotInLeftWardrobe = useCallback((slot: OutfitSlot) => {
    setActiveSelectedSlot(slot);
    setLeftCategoryTab(mapOutfitSlotToLeftTab(slot));
    setLeftScrollToTopNonce((n) => n + 1);
    if (isCompactViewport()) {
      setMobileDrawer('wardrobe');
    }
  }, []);

  const handleFindInStockReplacement = useCallback(
    (slot: OutfitSlot, options?: { inStockOnly?: boolean }) => {
      setActiveSelectedSlot(slot);
      setLeftCategoryTab(mapOutfitSlotToLeftTab(slot));
      setLeftOnlyInStock(options?.inStockOnly ?? true);
      setLeftScrollToTopNonce((n) => n + 1);
      if (isCompactViewport()) {
        setMobileDrawer('wardrobe');
      }
    },
    [],
  );

  const handleSelectGarmentFromWardrobe = useCallback(
    async (slot: OutfitSlot, candidate: StorefrontWardrobeCandidateDto) => {
      setActiveSelectedSlot(slot);
      await selectGarmentForSlot(slot, candidate);
      if (isCompactViewport()) {
        setMobileDrawer(null);
      }
    },
    [selectGarmentForSlot],
  );

  const handleSelectPresetFromWardrobe = useCallback(
    async (presetId: string) => {
      setActiveSelectedSlot(null);
      await selectPreset(presetId);
      if (isCompactViewport()) {
        setMobileDrawer(null);
      }
    },
    [selectPreset],
  );

  const handleTryRecommendedItem = useCallback(
    async (item: StorefrontWardrobeCandidateDto) => {
      setActiveSelectedSlot(item.outfitSlot);
      await selectGarmentForSlot(item.outfitSlot, item);
      if (isCompactViewport()) {
        setMobileDrawer(null);
      }
    },
    [selectGarmentForSlot],
  );

  const handleReplaceSkippedItem = useCallback(
    async (
      slot: OutfitSlot,
      suggestion?: OutfitBundleReplacementSuggestionDto,
    ) => {
      if (suggestion) {
        await selectGarmentForSlot(slot, {
          id: suggestion.productId,
          title: suggestion.title,
          outfitSlot: slot,
        });
        showAtelierToast(
          `Đã đổi sang "${suggestion.title}" còn hàng.`,
          'success',
        );
        return;
      }
      handleFindInStockReplacement(slot, { inStockOnly: true });
    },
    [handleFindInStockReplacement, selectGarmentForSlot],
  );

  const handleToggleWishlist = useCallback(
    async (product: StorefrontWardrobeCandidateDto) => {
      const productId = product.productId;
      if (!productId || wishlistBusyRef.current.has(productId)) return;

      const preferredSku =
        product.skus.find((sku) => sku.availableQty > 0) ?? product.skus[0];
      const priceVnd =
        product.flashSaleActive &&
        typeof product.flashSalePriceVnd === 'number' &&
        product.flashSalePriceVnd > 0
          ? Math.round(product.flashSalePriceVnd)
          : Math.round(
              product.effectivePriceVnd ??
                product.salePriceVnd ??
                product.minPriceVnd ??
                0,
            );

      const session = getStoredSession();
      if (!session?.accessToken) {
        requireAuthForService({
          type: 'TOGGLE_WISHLIST',
          productId,
          ...(preferredSku?.skuId ? { preferredSkuId: preferredSku.skuId } : {}),
          ...(preferredSku?.variantId
            ? { variantId: preferredSku.variantId }
            : {}),
          productTitle: product.title,
          ...(priceVnd >= 0 ? { priceVnd } : {}),
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }

      const alreadySaved = wishlistedProductIds.has(productId);
      wishlistBusyRef.current.add(productId);
      try {
        if (alreadySaved) {
          const res = await apiFetch<unknown>(
            `/bff/v1/customers/me/wishlist/${encodeURIComponent(productId)}`,
            { method: 'DELETE' },
          );
          if (res.ok) {
            invalidateWishlistCache();
            void ensureWishlistLoaded();
            showAtelierToast(
              `Đã bỏ "${product.title}" khỏi danh sách Yêu thích.`,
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
              ...(preferredSku?.skuId
                ? { preferredSkuId: preferredSku.skuId }
                : {}),
              ...(preferredSku?.variantId
                ? { variantId: preferredSku.variantId }
                : {}),
              ...(priceVnd >= 0 ? { priceAtSaveVnd: priceVnd } : {}),
            }),
          });
          if (res.ok) {
            invalidateWishlistCache();
            void ensureWishlistLoaded();
            showAtelierToast(
              `Đã lưu "${product.title}" vào danh sách Yêu thích.`,
              'success',
            );
          } else {
            showAtelierToast(
              res.error?.message || 'Chưa thể lưu vào danh sách Yêu thích.',
              'error',
            );
          }
        }
      } finally {
        wishlistBusyRef.current.delete(productId);
      }
    },
    [requireAuthForService, wishlistedProductIds],
  );

  const handleOpenFabricInspector = useCallback((initialSlot?: OutfitSlot) => {
    setFabricInspectorInitialSlot(initialSlot ?? null);
    setFabricInspectorOpen(true);
  }, []);

  const handleOpenSavedOutfitsDrawer = useCallback(() => {
    setMobileDrawer(null);
    setSavedDrawerOpen(true);
    void loadSavedOutfits();
  }, [loadSavedOutfits, setSavedDrawerOpen]);

  const handleAddBundleToCart = useCallback(() => {
    return addCheckedBundleToCart({
      ...(packagingOptionId ? { packagingOptionId } : {}),
      ...(giftNote?.trim() ? { giftNote: giftNote.trim() } : {}),
    });
  }, [addCheckedBundleToCart, giftNote, packagingOptionId]);

  const handleResetToInitialPreset = useCallback(async () => {
    setActiveSelectedSlot(null);
    await resetToInitialPreset();
  }, [resetToInitialPreset]);

  const handleRetryTier2Fast = useCallback(() => {
    retryTier2Render('fast');
  }, [retryTier2Render]);

  const handleChangeStageRenderMode = useCallback(
    (nextMode: StudioStageRenderMode) => {
      setStageRenderMode(nextMode);
      if (nextMode === 'AVATAR_3D' && !didRefreshFor3dRef.current) {
        const hasAnyGlb = slotCards.some(
          (card) => !card.isCompanionOnly && Boolean(card.model3dUrl),
        );
        if (!hasAnyGlb && slotCards.length > 0) {
          didRefreshFor3dRef.current = true;
          void reloadBootstrap();
        }
      }
    },
    [reloadBootstrap, slotCards],
  );

  // Shared props objects so desktop floating glass panels & mobile drawers stay 100% consistent
  const leftWardrobeNode = (
    <LeftWardrobeExplorer
      wornProductIds={wornProductIds}
      activeStudioModel={activeStudioModel}
      activeModelGender={activeModelGender}
      genderSwitchControl={genderSwitchControl}
      onChangeGenderControl={setGenderSwitchControl}
      presets={activePresetsList}
      activePresetId={activePreset?.id ?? null}
      isCustomizedFromPreset={isCustomizedFromPreset}
      brands={brands}
      loadWardrobeCandidates={loadWardrobeCandidates}
      activeCategoryTab={leftCategoryTab}
      onCategoryTabChange={setLeftCategoryTab}
      onlyInStock={leftOnlyInStock}
      onOnlyInStockChange={setLeftOnlyInStock}
      scrollToTopNonce={leftScrollToTopNonce}
      scanningCardProductId={scanTransition.scanningCardProductId}
      onHoverPreload={scheduleHoverPreload}
      onCancelHoverPreload={cancelHoverPreload}
      onSelectGarment={handleSelectGarmentFromWardrobe}
      onSelectPreset={handleSelectPresetFromWardrobe}
      onToggleWishlist={handleToggleWishlist}
      wishlistedProductIds={wishlistedProductIds}
      isBusy={isBootstrapping || isResolvingSlots}
    />
  );

  const rightLookNode = (
    <RightYourLookPanel
      slotsMap={slotsMap}
      slotCards={slotCards}
      activeStudioModel={activeStudioModel}
      activePreset={activePreset}
      presets={activePresetsList}
      occasions={occasions}
      selectedOccasion={selectedOccasion}
      onSelectOccasion={setSelectedOccasion}
      onSelectPreset={handleSelectPresetFromWardrobe}
      onFilterLeftBySlot={handleFocusSlotInLeftWardrobe}
      onHoverPreload={scheduleHoverPreload}
      onCancelHoverPreload={cancelHoverPreload}
      scanningCardProductId={scanTransition.scanningCardProductId}
      isCustomizedFromPreset={isCustomizedFromPreset}
      checkedBundleSummary={checkedBundleSummary}
      isResolvingSlots={isResolvingSlots}
      isAddingBundleToCart={isAddingBundleToCart}
      lastBundleCartResult={lastBundleCartResult}
      bundleCartError={bundleCartError}
      isSavingOutfit={isSavingOutfit}
      savedOutfitsCount={savedOutfits.length}
      recommendedExtras={recommendedExtras}
      isLoadingRecommendedExtras={isLoadingRecommendedExtras}
      onSelectSku={selectSkuForSlot}
      onToggleCheckedForCart={toggleSlotCheckedForCart}
      onRemoveSlot={removeGarmentFromSlot}
      onFindInStockReplacement={handleFindInStockReplacement}
      onAddBundleToCart={handleAddBundleToCart}
      onOpenPersonalTryOn={openPersonalVirtualTryOn}
      onSaveCurrentOutfit={saveCurrentOutfit}
      onOpenSavedOutfits={handleOpenSavedOutfitsDrawer}
      onReplaceSkippedItem={handleReplaceSkippedItem}
      onTryRecommendedItem={handleTryRecommendedItem}
    />
  );

  return (
    <div
      id="unified-model-styling-root"
      data-testid="unified-model-styling-workspace"
      className={`${styles.studioShell} ${
        embedded ? '!min-h-0 !bg-none' : ''
      }${className ? ` ${className}` : ''}`}
    >
      {/* Full-Bleed Architectural Studio Hall */}
      <div
        data-testid="full-bleed-studio-hall"
        className={`${styles.fullBleedHall} ${
          embedded ? styles.fullBleedHallEmbedded : styles.fullBleedHallOffset
        }`}
      >
        {/* LAYER 1: Full-Bleed Edge-to-Edge Model Scan Stage Canvas */}
        <div className="absolute inset-0 z-10">
          <ModelScanStageCanvas
            activeStudioModel={activeStudioModel}
            frontImageUrl={activeFrontImageUrl}
            backImageUrl={activeBackImageUrl}
            viewSide={activeSide}
            cameraFraming={cameraFraming}
            lightingMood={lightingMood}
            scanTransition={scanTransition}
            onScanTransitionComplete={completeScanTransition}
            activePreset={activePreset}
            activePresetIndex={activePresetIndex}
            totalPresets={totalPresetsCount}
            isCustomizedFromPreset={isCustomizedFromPreset}
            comboRecord={comboRecord}
            renderState={renderState}
            queuePosition={queuePosition}
            renderError={renderError}
            requiresLoginForTier2={requiresLoginForTier2}
            authPromptNoticeVi={authPromptNoticeVi}
            onRetryTier2Render={handleRetryTier2Fast}
            accessoryOverlay={accessoryOverlay}
            stageOverlays={stageOverlays}
            hotspots={hotspots}
            showHotspots={showHotspots}
            activeSelectedSlot={activeSelectedSlot}
            onSelectHotspotSlot={handleFocusSlotInLeftWardrobe}
            slotCards={slotCards}
            onSelectFloatingSlot={handleFocusSlotInLeftWardrobe}
            onRemoveSlot={removeGarmentFromSlot}
            genderSwitchBanner={genderSwitchBanner}
            onUndoGenderSwitch={undoLastGenderSwitch}
            onDismissGenderSwitchBanner={dismissGenderSwitchBanner}
            isBootstrapping={isBootstrapping}
            isBusy={isBootstrapping || isResolvingSlots}
            activePresetBackImageUrl={activePreset?.backImageUrl ?? null}
            stageRenderMode={stageRenderMode}
            slotsMap={slotsMap}
            onChangeStageRenderMode={handleChangeStageRenderMode}
          />
        </div>

        {/* Non-blocking Bootstrap Error Recovery Banner */}
        {bootstrapError && !isBootstrapping ? (
          <div className="pointer-events-none absolute inset-x-0 top-14 z-30 flex justify-center px-4">
            <div
              role="alert"
              data-testid="model-styling-bootstrap-error"
              className="pointer-events-auto flex max-w-xl flex-wrap items-center justify-between gap-2 rounded-xl border border-[#C81E1E]/55 bg-[#C81E1E]/20 px-3.5 py-2 text-xs text-[#FECACA] backdrop-blur-md"
            >
              <span>{bootstrapError}</span>
              <button
                type="button"
                onClick={() => {
                  void reloadBootstrap();
                }}
                className="shrink-0 cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#18181B] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                Thử tải lại
              </button>
            </div>
          </div>
        ) : null}

        {/* LAYER 2: 3 Floating Frosted Glass Clusters (pointer-events-none corridor preserves model clicks) */}
        <div
          data-testid="studio-floating-glass-overlay"
          className="pointer-events-none relative z-20 flex h-full w-full items-stretch justify-between gap-3 p-2.5 sm:p-3 lg:p-3.5"
        >
          {/* LEFT FLOATING GLASS CLUSTER (Desktop >= 1024px) */}
          <div className="pointer-events-auto hidden h-full min-h-0 w-[310px] shrink-0 lg:flex xl:w-[345px]">
            {leftWardrobeNode}
          </div>

          {/* CENTER OPEN CORRIDOR -> Bottom-Center Floating Camera & Lighting Dock */}
          <div className="pointer-events-none flex min-w-0 flex-1 flex-col items-center justify-end pb-[68px] lg:pb-1">
            <StudioCameraAndLightingDock
              canUndo={canUndo}
              canRedo={canRedo}
              onUndo={undoStylingStep}
              onRedo={redoStylingStep}
              cameraFraming={cameraFraming}
              onChangeCameraFraming={setCameraFraming}
              viewSide={activeSide}
              canFlipToBack={canFlipToBack}
              onFlipSide={flipSide}
              onOpenFabricInspector={() => handleOpenFabricInspector()}
              isCustomizedFromPreset={isCustomizedFromPreset}
              onResetToInitialPreset={handleResetToInitialPreset}
              lightingMood={lightingMood}
              onChangeLightingMood={setLightingMood}
              stageRenderMode={stageRenderMode}
              onChangeStageRenderMode={handleChangeStageRenderMode}
              isBusy={isResolvingSlots}
              isBootstrapping={isBootstrapping}
            />
          </div>

          {/* RIGHT FLOATING GLASS CLUSTER (Desktop >= 1024px) */}
          <div className="pointer-events-auto hidden h-full min-h-0 w-[320px] shrink-0 lg:flex xl:w-[360px]">
            {rightLookNode}
          </div>
        </div>
      </div>

      {/* Mobile / Tablet (< 1024px) Pinned 2-Button Bottom Dock */}
      <div
        data-testid="mobile-studio-dock"
        className={styles.mobileStudioDock}
      >
        <button
          type="button"
          data-testid="mobile-open-wardrobe-btn"
          onClick={() => setMobileDrawer('wardrobe')}
          className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[#FFFFFF]/25 bg-[#18181B] px-3 py-2.5 text-[11.5px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF]"
        >
          <span>Tủ đồ &amp; Thương hiệu</span>
        </button>

        <button
          type="button"
          data-testid="mobile-open-look-btn"
          onClick={() => setMobileDrawer('look')}
          className="inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-xl bg-[#FFFFFF] px-3 py-2.5 text-[11.5px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:bg-[#E5E5E5]"
        >
          <span className="truncate tabular-nums">
            Bộ phối ({checkedBundleSummary.checkedCount}) ·{' '}
            {FORMAT_VND(checkedBundleSummary.totalVnd)}
          </span>
        </button>
      </div>

      {/* Mobile / Tablet (< 1024px) Bottom Sheet Drawer */}
      {mobileDrawer !== null ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={
            mobileDrawer === 'wardrobe'
              ? 'Tủ đồ và Thương hiệu'
              : 'Bộ phối của bạn'
          }
          data-testid={`mobile-sheet-${mobileDrawer}`}
          className={styles.mobileSheetBackdrop}
          onClick={() => setMobileDrawer(null)}
        >
          <div
            className={`${styles.mobileSheetDrawer} ${styles.floatingGlassCard} !rounded-b-none`}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-2 flex shrink-0 items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setMobileDrawer('wardrobe')}
                  className={`cursor-pointer rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                    mobileDrawer === 'wardrobe'
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/18 text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/20 text-[#E5E5E5]'
                  }`}
                >
                  Tủ đồ &amp; Thương hiệu
                </button>
                <button
                  type="button"
                  onClick={() => setMobileDrawer('look')}
                  className={`cursor-pointer rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                    mobileDrawer === 'look'
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/18 text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/20 text-[#E5E5E5]'
                  }`}
                >
                  Bộ phối của bạn ({checkedBundleSummary.checkedCount})
                </button>
              </div>
              <button
                type="button"
                aria-label="Đóng bảng ngăn kéo"
                onClick={() => setMobileDrawer(null)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#FFFFFF]/22 bg-[#111214] text-sm text-[#E5E5E5] hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
              >
                ×
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {mobileDrawer === 'wardrobe' ? leftWardrobeNode : rightLookNode}
            </div>
          </div>
        </div>
      ) : null}

      {/* Multi-Garment 2x Optical Fabric Macro Loupe Modal */}
      <FabricMacroInspectorModal
        open={fabricInspectorOpen}
        items={fabricInspectorItems}
        initialSlot={fabricInspectorInitialSlot}
        onClose={() => setFabricInspectorOpen(false)}
      />

      {/* Saved Custom Outfits Drawer (1-Tap Reapply) */}
      <SavedOutfitsDrawer
        open={isSavedDrawerOpen}
        savedOutfits={savedOutfits}
        isLoading={isLoadingSavedOutfits}
        error={savedOutfitsError}
        onClose={() => setSavedDrawerOpen(false)}
        onRefresh={loadSavedOutfits}
        onApplySavedOutfit={applySavedOutfit}
        onDeleteSavedOutfit={deleteSavedOutfit}
      />
    </div>
  );
}
