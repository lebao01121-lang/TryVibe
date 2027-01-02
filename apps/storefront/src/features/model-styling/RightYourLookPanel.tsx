'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  OUTFIT_OCCASION_LABELS_VI,
  OUTFIT_SLOT_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  type AddOutfitBundleResponseDto,
  type CustomerSavedOutfitDto,
  type OutfitBundleReplacementSuggestionDto,
  type StudioModelDto,
  type WardrobeCandidateSkuDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { PaginationBar } from '@/components/PaginationBar';
import { SafeAtelierImage } from '@/components/SafeAtelierImage';
import { useStorefrontAuthGate } from '@/components/auth/StorefrontAuthGateProvider';
import { usePagination } from '@/hooks/usePagination';
import { getStoredSession } from '@/lib/api-client';
import { getCurrentReturnPath } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  isModelStylingApiError,
  subscribeBackInStock,
  type StorefrontLookbookPresetDto,
  type StorefrontModelStylingOccasionSummaryDto,
  type StorefrontWardrobeCandidateDto,
} from './storefront-model-styling-api';
import {
  BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
  COMPANION_TRAY_BADGE_VI,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  SOCKS_OCCLUDED_STATUS_NOTE_VI,
  UNIFIED_SLOT_DISPLAY_ORDER,
  computeStyleAndFitMetrics,
  isBeltOccludedByOuterwear,
  isSocksOccludedByLongBottom,
  type CheckedBundleSummary,
  type UnifiedSlotCardState,
  type UnifiedSlotsMap,
} from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SLOT_SHORT_LABEL_VI: Readonly<Record<OutfitSlot, string>> = {
  [OutfitSlot.ONE_PIECE]: 'Set phối Nam',
  [OutfitSlot.HEADWEAR]: 'Nón & Mũ',
  [OutfitSlot.TOP]: 'Áo Nam',
  [OutfitSlot.BOTTOM]: 'Quần Nam',
  [OutfitSlot.OUTERWEAR]: 'Áo khoác',
  [OutfitSlot.SOCKS]: 'Tất & Vớ',
  [OutfitSlot.FOOTWEAR]: 'Giày & Dép',
  [OutfitSlot.ACCESSORY]: 'Túi & Thắt lưng',
  [OutfitSlot.COMPANION]: 'Đồ mang kèm',
};

const SLOT_GROUP_LABEL_VI: Readonly<Record<OutfitSlot, string>> = {
  [OutfitSlot.HEADWEAR]: 'NÓN & MŨ NAM',
  [OutfitSlot.TOP]: 'ÁO TRÊN NAM',
  [OutfitSlot.BOTTOM]: 'QUẦN NAM',
  [OutfitSlot.ONE_PIECE]: 'SET PHỐI ĐỒNG BỘ',
  [OutfitSlot.OUTERWEAR]: 'ÁO KHOÁC NAM',
  [OutfitSlot.SOCKS]: 'TẤT & VỚ NAM',
  [OutfitSlot.FOOTWEAR]: 'GIÀY & DÉP NAM',
  [OutfitSlot.ACCESSORY]: 'TÚI, BALO & THẮT LƯNG',
  [OutfitSlot.COMPANION]: 'NƯỚC HOA & ĐỒ KÈM',
};

const RIGHT_OCCASION_PILLS: ReadonlyArray<{
  key: OutfitOccasion | 'ALL';
  labelVi: string;
}> = [
  { key: 'ALL', labelVi: 'Tất cả' },
  { key: OutfitOccasion.THUONG_NGAY, labelVi: 'Thường ngày' },
  { key: OutfitOccasion.CONG_SO, labelVi: 'Công sở' },
  { key: OutfitOccasion.TIEC_TOI, labelVi: 'Tiệc tối' },
  { key: OutfitOccasion.DAO_PHO, labelVi: 'Dạo phố' },
  { key: OutfitOccasion.RESORT, labelVi: 'Resort' },
] as const;

function getPresetCardImageUrl(
  preset: StorefrontLookbookPresetDto,
): string | null {
  return (
    preset.heroImageUrl?.trim() ||
    preset.frontImageUrl?.trim() ||
    preset.thumbnailUrl?.trim() ||
    null
  );
}

interface ColorOptionGroup {
  colorName: string;
  colorHex: string;
  hasInStock: boolean;
}

interface CandidateBrandExt {
  brandName?: string | null;
  brandSlug?: string | null;
}

function deriveColorOptions(
  skus: readonly WardrobeCandidateSkuDto[],
): ColorOptionGroup[] {
  const byColor = new Map<string, ColorOptionGroup>();
  for (const sku of skus) {
    const key = sku.colorName.trim();
    if (!key) continue;
    const existing = byColor.get(key);
    const skuInStock = sku.availableQty > 0 && sku.inStock !== false;
    if (!existing) {
      byColor.set(key, {
        colorName: key,
        colorHex: sku.colorHex || '#E5E5E5',
        hasInStock: skuInStock,
      });
    } else if (skuInStock) {
      existing.hasInStock = true;
    }
  }
  return Array.from(byColor.values());
}

function deriveSizeSkusForColor(
  skus: readonly WardrobeCandidateSkuDto[],
  selectedColorName: string | null,
): WardrobeCandidateSkuDto[] {
  const matching = selectedColorName
    ? skus.filter((sku) => sku.colorName === selectedColorName)
    : [...skus];
  const source = matching.length > 0 ? matching : skus;

  const bySize = new Map<string, WardrobeCandidateSkuDto>();
  for (const sku of source) {
    const existing = bySize.get(sku.sizeCode);
    if (!existing || (existing.availableQty <= 0 && sku.availableQty > 0)) {
      bySize.set(sku.sizeCode, sku);
    }
  }
  return Array.from(bySize.values());
}

function resolveCardPricing(card: UnifiedSlotCardState): {
  flashSaleActive: boolean;
  displayPriceVnd: number;
  basePriceVnd: number;
  hasDiscount: boolean;
  discountPct: number;
} {
  const selectedSku = card.selectedSkuId
    ? card.skus.find((sku) => sku.skuId === card.selectedSkuId) ?? null
    : null;
  const flashSaleActive = Boolean(
    selectedSku?.flashSaleActive === true || card.flashSaleActive === true,
  );
  const rawFlashPrice =
    selectedSku?.flashSaleActive === true &&
    typeof selectedSku.flashSalePriceVnd === 'number' &&
    selectedSku.flashSalePriceVnd > 0
      ? Math.round(selectedSku.flashSalePriceVnd)
      : card.flashSaleActive === true &&
          typeof card.flashSalePriceVnd === 'number' &&
          card.flashSalePriceVnd > 0
        ? Math.round(card.flashSalePriceVnd)
        : null;

  const basePriceVnd = Math.max(0, Math.round(card.basePriceVnd));
  const displayPriceVnd =
    flashSaleActive && rawFlashPrice !== null
      ? rawFlashPrice
      : Math.max(0, Math.round(card.effectivePriceVnd));
  const hasDiscount =
    displayPriceVnd > 0 && basePriceVnd > 0 && displayPriceVnd < basePriceVnd;
  const discountPct = hasDiscount
    ? Math.max(
        1,
        Math.round(((basePriceVnd - displayPriceVnd) / Math.max(1, basePriceVnd)) * 100),
      )
    : 0;

  return {
    flashSaleActive,
    displayPriceVnd,
    basePriceVnd,
    hasDiscount,
    discountPct,
  };
}

function resolveCandidatePriceVnd(item: StorefrontWardrobeCandidateDto): number {
  if (
    item.flashSaleActive === true &&
    typeof item.flashSalePriceVnd === 'number' &&
    item.flashSalePriceVnd > 0
  ) {
    return Math.round(item.flashSalePriceVnd);
  }
  if (typeof item.effectivePriceVnd === 'number' && item.effectivePriceVnd > 0) {
    return Math.round(item.effectivePriceVnd);
  }
  if (typeof item.salePriceVnd === 'number' && item.salePriceVnd > 0) {
    return Math.round(item.salePriceVnd);
  }
  return Math.max(0, Math.round(item.minPriceVnd ?? 0));
}

export interface RightYourLookPanelProps {
  slotsMap: UnifiedSlotsMap;
  slotCards: readonly UnifiedSlotCardState[];
  activeStudioModel: StudioModelDto | null;
  activePreset: StorefrontLookbookPresetDto | null;
  /** Lookbook presets rendered in the top 4-column OUTFITS grid. */
  presets?: readonly StorefrontLookbookPresetDto[];
  /** Optional occasion counts from bootstrap for compact filter pills. */
  occasions?: readonly StorefrontModelStylingOccasionSummaryDto[];
  selectedOccasion: OutfitOccasion | 'ALL';
  onSelectOccasion?: (occasion: OutfitOccasion | 'ALL') => void;
  onSelectPreset?: (presetId: string) => void | Promise<void>;
  /** Click slot group label to immediately filter Left Wardrobe to that exact slot. */
  onFilterLeftBySlot?: (slot: OutfitSlot) => void;
  /** Predictive hover image preload (> 120ms). */
  onHoverPreload?: (url: string | null | undefined) => void;
  onCancelHoverPreload?: () => void;
  /** Preset/product ID currently running Phase 1 card laser sweep. */
  scanningCardProductId?: string | null;
  isCustomizedFromPreset: boolean;
  checkedBundleSummary: CheckedBundleSummary;
  isResolvingSlots?: boolean;
  isAddingBundleToCart: boolean;
  lastBundleCartResult: AddOutfitBundleResponseDto | null;
  bundleCartError: string | null;
  isSavingOutfit: boolean;
  savedOutfitsCount: number;
  recommendedExtras: readonly StorefrontWardrobeCandidateDto[];
  isLoadingRecommendedExtras?: boolean;
  onSelectSku: (slot: OutfitSlot, skuId: string) => void;
  onToggleCheckedForCart: (slot: OutfitSlot, checked?: boolean) => void;
  onRemoveSlot: (slot: OutfitSlot) => void | Promise<void>;
  onFindInStockReplacement: (
    slot: OutfitSlot,
    options?: { inStockOnly?: boolean },
  ) => void;
  onAddBundleToCart: () => Promise<AddOutfitBundleResponseDto | null> | void;
  onOpenPersonalTryOn: () => void;
  onSaveCurrentOutfit: (
    titleVi: string,
    noteVi?: string | null,
  ) => Promise<CustomerSavedOutfitDto | null> | void;
  onOpenSavedOutfits: () => void;
  onReplaceSkippedItem?: (
    slot: OutfitSlot,
    suggestion?: OutfitBundleReplacementSuggestionDto,
  ) => void | Promise<void>;
  onTryRecommendedItem: (item: StorefrontWardrobeCandidateDto) => void | Promise<void>;
  className?: string;
}

export function RightYourLookPanel({
  slotsMap,
  slotCards,
  activeStudioModel,
  activePreset,
  presets = [],
  occasions,
  selectedOccasion,
  onSelectOccasion,
  onSelectPreset,
  onFilterLeftBySlot,
  onHoverPreload,
  onCancelHoverPreload,
  scanningCardProductId = null,
  isCustomizedFromPreset,
  checkedBundleSummary,
  isResolvingSlots = false,
  isAddingBundleToCart,
  lastBundleCartResult,
  bundleCartError,
  isSavingOutfit,
  savedOutfitsCount,
  recommendedExtras,
  isLoadingRecommendedExtras = false,
  onSelectSku,
  onToggleCheckedForCart,
  onRemoveSlot,
  onFindInStockReplacement,
  onAddBundleToCart,
  onOpenPersonalTryOn,
  onSaveCurrentOutfit,
  onOpenSavedOutfits,
  onReplaceSkippedItem,
  onTryRecommendedItem,
  className = '',
}: RightYourLookPanelProps) {
  const { requireAuthForService } = useStorefrontAuthGate();

  // Single-row Accordion state so right panel height stays compact inside One-Viewport
  const [expandedSlot, setExpandedSlot] = useState<OutfitSlot | null>(null);

  // Quick Save Outfit inline bar state
  const defaultOutfitTitle = useMemo(() => {
    if (isCustomizedFromPreset) {
      return activePreset?.titleVi
        ? `${activePreset.titleVi} (Tự phối)`
        : 'Bộ tự phối của tôi';
    }
    return activePreset?.titleVi ?? 'Bộ tự phối của tôi';
  }, [activePreset?.titleVi, isCustomizedFromPreset]);

  const [isSaveFormOpen, setIsSaveFormOpen] = useState(false);
  const [saveTitleInput, setSaveTitleInput] = useState(defaultOutfitTitle);
  const [dismissedResult, setDismissedResult] =
    useState<AddOutfitBundleResponseDto | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  // Back-in-stock real API state per product:sku
  const [notifiedRestockKeys, setNotifiedRestockKeys] = useState<
    Record<string, boolean>
  >({});
  const [submittingRestockKeys, setSubmittingRestockKeys] = useState<
    Record<string, boolean>
  >({});
  const [openRestockEmailKeys, setOpenRestockEmailKeys] = useState<
    Record<string, boolean>
  >({});
  const [restockEmailsByKey, setRestockEmailsByKey] = useState<
    Record<string, string>
  >({});
  const [restockErrorsByKey, setRestockErrorsByKey] = useState<
    Record<string, string | null>
  >({});
  const restockAbortMapRef = useRef<Map<string, AbortController>>(new Map());

  useEffect(() => {
    const abortMap = restockAbortMapRef.current;
    return () => {
      for (const controller of abortMap.values()) {
        controller.abort();
      }
      abortMap.clear();
    };
  }, []);

  useEffect(() => {
    if (!isSaveFormOpen) {
      setSaveTitleInput(defaultOutfitTitle);
    }
  }, [defaultOutfitTitle, isSaveFormOpen]);

  // Collapse expanded slot automatically if that slot was removed
  useEffect(() => {
    if (expandedSlot && !slotsMap[expandedSlot]) {
      setExpandedSlot(null);
    }
  }, [expandedSlot, slotsMap]);

  const metrics = useMemo(
    () =>
      computeStyleAndFitMetrics({
        slotCards,
        activeStudioModel,
        activePreset,
        selectedOccasion,
      }),
    [activePreset, activeStudioModel, selectedOccasion, slotCards],
  );

  const metricRows = useMemo(
    () => [
      { key: 'fit', ...metrics.fitReadiness },
      { key: 'style', ...metrics.styleHarmony },
      { key: 'proportion', ...metrics.proportionBalance },
    ],
    [metrics],
  );

  const averageFitStylePct = useMemo(
    () =>
      metricRows.length > 0
        ? Math.round(
            metricRows.reduce((sum, row) => sum + row.pct, 0) /
              metricRows.length,
          )
        : 0,
    [metricRows],
  );
  const [metricsExpanded, setMetricsExpanded] = useState(false);
  const [presetsExpanded, setPresetsExpanded] = useState(false);

  const canSelectAllInStock =
    checkedBundleSummary.inStockCount > 0 &&
    checkedBundleSummary.checkedCount < checkedBundleSummary.inStockCount;

  const showResultBanner =
    lastBundleCartResult !== null && lastBundleCartResult !== dismissedResult;
  const showErrorBanner =
    Boolean(bundleCartError) && bundleCartError !== dismissedError;

  const handleSelectAllInStock = useCallback(() => {
    for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
      const card = slotsMap[slot];
      if (!card) continue;
      if (card.availableQty > 0 && card.inStock && !card.checkedForCart) {
        onToggleCheckedForCart(slot, true);
      }
    }
  }, [onToggleCheckedForCart, slotsMap]);

  const handleConfirmSaveOutfit = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      const finalTitle =
        saveTitleInput.trim() || defaultOutfitTitle || 'Bộ tự phối của tôi';
      const saved = await onSaveCurrentOutfit(finalTitle, null);
      if (saved) {
        setIsSaveFormOpen(false);
        showAtelierToast(
          `Đã lưu bộ phối "${saved.titleVi || finalTitle}".`,
          'success',
        );
      }
    },
    [defaultOutfitTitle, onSaveCurrentOutfit, saveTitleInput],
  );

  const getRestockKey = (card: UnifiedSlotCardState): string =>
    `${card.productId}:${card.selectedSkuId ?? 'default'}`;

  const submitBackInStockAlert = useCallback(
    async (
      card: UnifiedSlotCardState,
      rawEmail?: string,
      allowJwtEmailFallback = false,
    ) => {
      const key = getRestockKey(card);
      if (notifiedRestockKeys[key] || submittingRestockKeys[key]) return;

      const email = (rawEmail ?? '').trim();
      const hasValidEmail = EMAIL_PATTERN.test(email);
      if (!hasValidEmail && !allowJwtEmailFallback) {
        setRestockErrorsByKey((prev) => ({
          ...prev,
          [key]: 'Vui lòng nhập email hợp lệ để nhận thông báo về hàng.',
        }));
        return;
      }

      const resolvedSkuId =
        card.selectedSkuId?.trim() ||
        card.skus[0]?.skuId?.trim() ||
        card.productId;

      restockAbortMapRef.current.get(key)?.abort();
      const controller = new AbortController();
      restockAbortMapRef.current.set(key, controller);

      setSubmittingRestockKeys((prev) => ({ ...prev, [key]: true }));
      setRestockErrorsByKey((prev) => ({ ...prev, [key]: null }));

      try {
        await subscribeBackInStock(
          {
            productId: card.productId,
            skuId: resolvedSkuId,
            ...(card.selectedSizeCode ? { sizeCode: card.selectedSizeCode } : {}),
            ...(hasValidEmail ? { email } : {}),
            sourceChannel: 'MODEL_STYLING',
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;

        setNotifiedRestockKeys((prev) => ({ ...prev, [key]: true }));
        setOpenRestockEmailKeys((prev) => ({ ...prev, [key]: false }));
        const variantDetail = [card.selectedColorName, card.selectedSizeCode]
          .filter(Boolean)
          .join(' · ');
        showAtelierToast(
          `Đã đăng ký báo khi về hàng cho "${card.title}"${variantDetail ? ` (${variantDetail})` : ''}.`,
          'success',
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        if (
          allowJwtEmailFallback &&
          isModelStylingApiError(err) &&
          err.status === 400
        ) {
          setOpenRestockEmailKeys((prev) => ({ ...prev, [key]: true }));
        }
        const message = isModelStylingApiError(err)
          ? err.message
          : 'Không thể đăng ký thông báo về hàng lúc này.';
        setRestockErrorsByKey((prev) => ({ ...prev, [key]: message }));
        showAtelierToast(message, 'error');
      } finally {
        if (restockAbortMapRef.current.get(key) === controller) {
          restockAbortMapRef.current.delete(key);
        }
        if (!controller.signal.aborted) {
          setSubmittingRestockKeys((prev) => ({ ...prev, [key]: false }));
        }
      }
    },
    [notifiedRestockKeys, submittingRestockKeys],
  );

  const handleTriggerBackInStock = useCallback(
    (card: UnifiedSlotCardState) => {
      const key = getRestockKey(card);
      if (notifiedRestockKeys[key] || submittingRestockKeys[key]) return;

      const session = getStoredSession();
      if (!session?.accessToken) {
        requireAuthForService({
          type: 'OPEN_OUTFIT_BUILDER',
          productTitle: `Đăng ký báo khi về hàng · ${card.title}`,
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }

      const sessionEmail = session.user?.email?.trim() ?? '';
      if (sessionEmail && EMAIL_PATTERN.test(sessionEmail)) {
        void submitBackInStockAlert(card, sessionEmail, false);
        return;
      }
      void submitBackInStockAlert(card, undefined, true);
    },
    [
      notifiedRestockKeys,
      requireAuthForService,
      submitBackInStockAlert,
      submittingRestockKeys,
    ],
  );

  const handleSelectColorForCard = useCallback(
    (card: UnifiedSlotCardState, nextColorName: string) => {
      if (card.skus.length === 0) return;
      const colorSkus = card.skus.filter(
        (sku) => sku.colorName === nextColorName,
      );
      if (colorSkus.length === 0) return;
      const sameSizeInStock = card.selectedSizeCode
        ? colorSkus.find(
            (sku) =>
              sku.sizeCode === card.selectedSizeCode && sku.availableQty > 0,
          )
        : undefined;
      const firstInStock = colorSkus.find((sku) => sku.availableQty > 0);
      const sameSizeAny = card.selectedSizeCode
        ? colorSkus.find((sku) => sku.sizeCode === card.selectedSizeCode)
        : undefined;
      const chosen =
        sameSizeInStock ?? firstInStock ?? sameSizeAny ?? colorSkus[0];
      if (chosen) {
        onSelectSku(card.slot, chosen.skuId);
      }
    },
    [onSelectSku],
  );

  const visibleRecommended = useMemo(
    () => recommendedExtras.slice(0, 3),
    [recommendedExtras],
  );
  const [recommendedExpanded, setRecommendedExpanded] = useState(
    () => slotCards.length < 3,
  );
  const userToggledRecommendedRef = useRef(false);

  useEffect(() => {
    if (!userToggledRecommendedRef.current) {
      setRecommendedExpanded(slotCards.length < 3);
    }
  }, [slotCards.length]);

  const displayedPresets = useMemo(() => {
    if (presets.length > 0) return presets;
    return activePreset ? [activePreset] : [];
  }, [activePreset, presets]);

  const presetsGridPagination = usePagination(displayedPresets, {
    initialPageSize: 5,
    resetDeps: [selectedOccasion],
  });

  const occasionCountMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!occasions || occasions.length === 0) return map;
    for (const item of occasions) {
      map.set(item.code, item.count);
    }
    return map;
  }, [occasions]);

  const handleFilterSlotOnLeft = useCallback(
    (slot: OutfitSlot) => {
      if (onFilterLeftBySlot) {
        onFilterLeftBySlot(slot);
        return;
      }
      onFindInStockReplacement(slot, { inStockOnly: false });
    },
    [onFilterLeftBySlot, onFindInStockReplacement],
  );

  return (
    <aside
      aria-label="Bộ phối của bạn"
      data-testid="right-your-look-panel"
      className={`flex h-full min-h-0 w-full flex-col gap-2 overflow-hidden p-2.5 text-[#FFFFFF] lg:w-[320px] xl:w-[360px] ${styles.floatingGlassCard} ${className}`.trim()}
    >
      {/* 1. TOP BLOCK — BỘ MẪU PHỐI SẴN (Compact 4-Col Strip by Default, Expandable to Full Portrait Grid + Occasion Pills) */}
      <section
        aria-label="Bộ mẫu phối sẵn"
        data-testid="right-presets-section"
        className="shrink-0 space-y-1.5 border-b border-white/10 pb-1.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate text-[10.5px] font-semibold tracking-[0.16em] uppercase text-[#FFFFFF]">
              BỘ MẪU PHỐI SẴN
            </h2>
            <span className="shrink-0 rounded-full border border-[#FFFFFF]/30 bg-[#111214]/80 px-1.5 py-0.5 font-mono text-[9.5px] font-medium whitespace-nowrap tabular-nums text-[#FFFFFF]">
              {displayedPresets.length} bộ
            </span>
          </div>

          <button
            type="button"
            data-testid="right-presets-collapse-toggle"
            aria-expanded={presetsExpanded}
            onClick={() => setPresetsExpanded((prev) => !prev)}
            className="shrink-0 cursor-pointer text-[9.5px] font-medium whitespace-nowrap text-[#D4D4D8]/75 transition-colors hover:text-[#FFFFFF]"
          >
            {presetsExpanded ? 'Thu gọn ▴' : 'Mở rộng ▾'}
          </button>
        </div>

        {/* Compact Occasion Filter Pills (shown when expanded) */}
        {presetsExpanded ? (
          <div
            role="group"
            aria-label="Lọc bộ mẫu theo dịp mặc"
            className={`flex items-center gap-1 overflow-x-auto pb-0.5 ${styles.noScrollbar}`}
          >
            {RIGHT_OCCASION_PILLS.map((pill) => {
              const isSelected = selectedOccasion === pill.key;
              const occCount = occasionCountMap.get(pill.key);
              return (
                <button
                  key={pill.key}
                  type="button"
                  aria-pressed={isSelected}
                  data-testid={`styling-occasion-pill-${pill.key}`}
                  onClick={() => onSelectOccasion?.(pill.key)}
                  className={`shrink-0 cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${
                    isSelected
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/20 font-semibold text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/22 bg-[#111214]/75 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/55 hover:text-[#FFFFFF]'
                  }`}
                >
                  <span>{pill.labelVi}</span>
                  {typeof occCount === 'number' && occCount > 0 ? (
                    <span className="ml-1 font-mono text-[9px] tabular-nums opacity-80">
                      {occCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {/* 4-Column Preset Grid (Ultra-Compact h-[44px] Tiles by Default; Full 3:4 Portrait When Expanded) */}
        <div
          data-testid="right-presets-grid-4col"
          className="grid grid-cols-4 gap-1.5"
        >
          {presetsGridPagination.pageItems.map((preset) => {
            const isActive = activePreset?.id === preset.id;
            const isScanningPreset = scanningCardProductId === preset.id;
            const previewUrl = getPresetCardImageUrl(preset);
            const occasionCode = preset.occasion ?? preset.occasionTag ?? null;
            const occasionLabel = occasionCode
              ? OUTFIT_OCCASION_LABELS_VI[occasionCode]
              : 'Phối mẫu';

            return (
              <button
                key={preset.id}
                type="button"
                disabled={isResolvingSlots || !onSelectPreset}
                aria-pressed={isActive}
                data-testid={`right-preset-thumb-${preset.id}`}
                title={`${preset.titleVi} · ${occasionLabel}`}
                onPointerEnter={() => onHoverPreload?.(previewUrl)}
                onPointerLeave={() => onCancelHoverPreload?.()}
                onClick={() => {
                  void onSelectPreset?.(preset.id);
                }}
                className={`group relative w-full cursor-pointer overflow-hidden rounded-lg border bg-[#111214] transition-all focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-60 ${
                  presetsExpanded ? 'aspect-[3/4]' : 'h-[44px]'
                } ${
                  isActive
                    ? 'border-[#FFFFFF] ring-1 ring-[#FFFFFF]/80 shadow-[0_0_14px_-4px_rgba(255,255,255,0.28)]'
                    : 'border-[#FFFFFF]/24 hover:border-[#FFFFFF]/65'
                }`}
              >
                <SafeAtelierImage
                  src={previewUrl}
                  alt={preset.titleVi}
                  fallbackVariant="preset"
                  fallbackLabel={occasionLabel}
                  className="h-full w-full"
                  imgClassName="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.05]"
                />

                {isScanningPreset ? (
                  <div
                    aria-hidden="true"
                    data-testid="card-laser-sweep-active"
                    className={styles.cardLaserSweep}
                  />
                ) : null}

                <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-[#111214]/95 via-[#111214]/65 to-transparent px-1 pt-2 pb-0.5 text-[8.5px] font-medium text-[#FFFFFF]">
                  {preset.titleVi}
                </span>
              </button>
            );
          })}
        </div>
        {presetsGridPagination.totalPages > 1 ? (
          <PaginationBar
            page={presetsGridPagination.page}
            totalPages={presetsGridPagination.totalPages}
            totalItems={presetsGridPagination.totalItems}
            pageSize={presetsGridPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="bộ mẫu"
            tone="dark"
            compact
            ariaLabel="Phân trang bộ mẫu phối sẵn"
            testId="right-presets-pagination"
            onPageChange={presetsGridPagination.setPage}
            onPageSizeChange={presetsGridPagination.setPageSize}
          />
        ) : null}
      </section>

      {/* 2. MIDDLE BLOCK — Active Outfit Header + Scrollable Accordion List */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 pb-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 className="truncate text-[10.5px] font-semibold tracking-[0.16em] uppercase text-[#FFFFFF]">
              BỘ PHỐI CỦA BẠN
            </h2>
            <span
              data-testid="right-panel-selected-count"
              className="inline-flex shrink-0 items-center rounded-full border border-[#FFFFFF]/30 bg-[#27272A] px-1.5 py-0.5 font-mono text-[9.5px] font-medium whitespace-nowrap tabular-nums text-[#FFFFFF]"
            >
              {checkedBundleSummary.checkedCount}/{slotCards.length} món
            </span>
          </div>

          <span className="shrink-0 text-[9.5px] text-[#D4D4D8]/60">
            Chạm khe để đổi mẫu
          </span>
        </div>

        {/* Scrollable Accordion List of Active Worn Slots */}
        <div
          data-testid="active-slots-list"
          data-lenis-prevent=""
          className={`min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain py-1 pr-1 ${styles.thinDarkScroll}`}
        >
          {slotCards.length === 0 ? (
            <div className="flex h-full min-h-[100px] flex-col items-center justify-center rounded-xl border border-dashed border-[#FFFFFF]/25 bg-[#111214]/70 px-3 py-4 text-center">
              <p className="text-xs font-medium text-[#E5E5E5]">
                Chưa có trang phục trên người mẫu
              </p>
              <p className="mt-1 text-[11px] text-[#D4D4D8]/65">
                Chọn thiết kế ở Tủ đồ bên trái để bắt đầu phối bộ.
              </p>
            </div>
          ) : (
            slotCards.map((card) => {
              const isOutOfStock = card.availableQty <= 0 || !card.inStock;
              const isExpanded = expandedSlot === card.slot;
              const pricing = resolveCardPricing(card);
              const restockKey = getRestockKey(card);
              const notifiedRestock = Boolean(notifiedRestockKeys[restockKey]);
              const submittingRestock = Boolean(
                submittingRestockKeys[restockKey],
              );
              const restockEmailOpen = Boolean(openRestockEmailKeys[restockKey]);
              const restockError = restockErrorsByKey[restockKey] ?? null;

              const colorOptions = isExpanded
                ? deriveColorOptions(card.skus)
                : [];
              const sizeSkus = isExpanded
                ? deriveSizeSkusForColor(card.skus, card.selectedColorName)
                : [];

              const slotGroupLabel = SLOT_GROUP_LABEL_VI[card.slot];
              const variantMeta = [
                card.selectedColorName,
                card.selectedSizeCode ? `Size ${card.selectedSizeCode}` : null,
              ]
                .filter(Boolean)
                .join(' · ');
              const canRemove =
                slotCards.length > 1 ||
                card.slot === OutfitSlot.OUTERWEAR ||
                NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(card.slot);
              const isCompanionItem =
                card.slot === OutfitSlot.COMPANION ||
                Boolean(card.isCompanionOnly);
              const isOccludedSocks =
                card.slot === OutfitSlot.SOCKS &&
                isSocksOccludedByLongBottom(slotsMap);
              const isOccludedBelt =
                card.slot === OutfitSlot.ACCESSORY &&
                isBeltOccludedByOuterwear(slotsMap);
              const hasRenderedColorMismatch = Boolean(
                !isCompanionItem &&
                  card.selectedColorName &&
                  card.renderedColorName &&
                  card.selectedColorName.trim().toLowerCase() !==
                    card.renderedColorName.trim().toLowerCase(),
              );

              return (
                <article
                  key={`${card.slot}-${card.productId}`}
                  data-testid={`active-slot-card-${card.slot}`}
                  className={`rounded-xl border transition-colors ${
                    isExpanded
                      ? 'border-[#FFFFFF]/60 bg-[#27272A]/90'
                      : isOutOfStock
                        ? 'border-[#C81E1E]/45 bg-[#18181B]/85'
                        : 'border-[#FFFFFF]/16 bg-[#111214]/78 hover:border-[#FFFFFF]/38'
                  }`}
                >
                  {/* Slim Slot Group Header Strip: Click slot label to filter Left Wardrobe */}
                  <div className="flex items-center justify-between gap-1.5 px-2 pt-1">
                    <button
                      type="button"
                      data-testid={`slot-group-filter-btn-${card.slot}`}
                      onClick={() => handleFilterSlotOnLeft(card.slot)}
                      title={`Lọc Tủ đồ bên trái theo ${slotGroupLabel}`}
                      className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-left transition-colors hover:text-[#FFFFFF]"
                    >
                      <span className="truncate text-[8.5px] font-semibold tracking-[0.13em] uppercase text-[#A1A1AA]">
                        {slotGroupLabel}
                      </span>
                    </button>

                    {isOutOfStock ? (
                      <span
                        data-testid={`slot-oos-badge-${card.slot}`}
                        className="shrink-0 rounded-full border border-[#C81E1E]/55 bg-[#C81E1E]/18 px-1.5 py-0.25 text-[8.5px] font-semibold whitespace-nowrap text-[#FECACA]"
                      >
                        Tạm hết
                      </span>
                    ) : isCompanionItem ? (
                      <span
                        data-testid="slot-companion-badge"
                        className="shrink-0 rounded-full border border-[#FFFFFF]/30 bg-[#27272A] px-1.5 py-0.25 text-[8.5px] font-medium whitespace-nowrap text-[#E5E5E5]"
                      >
                        {COMPANION_TRAY_BADGE_VI}
                      </span>
                    ) : isOccludedSocks ? (
                      <span
                        data-testid="slot-socks-occluded-badge"
                        className="shrink-0 rounded-full border border-[#FFFFFF]/25 bg-[#27272A]/85 px-1.5 py-0.25 text-[8.5px] font-medium whitespace-nowrap text-[#D4D4D8]"
                      >
                        {SOCKS_OCCLUDED_STATUS_NOTE_VI}
                      </span>
                    ) : isOccludedBelt ? (
                      <span
                        data-testid="slot-belt-occluded-badge"
                        className="shrink-0 rounded-full border border-[#FFFFFF]/25 bg-[#27272A]/85 px-1.5 py-0.25 text-[8.5px] font-medium whitespace-nowrap text-[#D4D4D8]"
                      >
                        {BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI}
                      </span>
                    ) : pricing.flashSaleActive ? (
                      <span
                        data-testid={`slot-flash-sale-badge-${card.slot}`}
                        className="shrink-0 rounded-full bg-[#C81E1E] px-1.5 py-0.25 text-[8.5px] font-bold tracking-wide whitespace-nowrap text-[#FFFFFF]"
                      >
                        ⚡ -{pricing.discountPct}%
                      </span>
                    ) : null}
                  </div>

                  {/* Compact Row Body (fits 5-6 items simultaneously without clipping) */}
                  <div className="flex items-center gap-2 px-2 pt-0.5 pb-1.5">
                    {/* Cart Purchase Checkbox */}
                    <label
                      className="flex shrink-0 cursor-pointer items-center"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        data-testid={`slot-cart-checkbox-${card.slot}`}
                        checked={!isOutOfStock && card.checkedForCart}
                        disabled={isOutOfStock}
                        aria-label={`Chọn mua ${card.title}`}
                        onChange={(event) =>
                          onToggleCheckedForCart(
                            card.slot,
                            event.target.checked,
                          )
                        }
                        className="h-3.5 w-3.5 cursor-pointer rounded border-[#FFFFFF]/55 bg-[#111214] accent-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-40"
                      />
                    </label>

                    {/* Compact 32x40 Garment Thumbnail via SafeAtelierImage */}
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSlot((prev) =>
                          prev === card.slot ? null : card.slot,
                        )
                      }
                      className="relative h-[40px] w-[32px] shrink-0 cursor-pointer overflow-hidden rounded-md border border-[#FFFFFF]/22 bg-[#111214]"
                      aria-label={`Tùy chỉnh màu và size cho ${card.title}`}
                    >
                      <SafeAtelierImage
                        src={card.imageUrl}
                        alt={card.title}
                        fallbackVariant="garment"
                        fallbackLabel={SLOT_SHORT_LABEL_VI[card.slot]}
                        className="h-full w-full"
                        imgClassName="h-full w-full object-cover object-top"
                      />
                    </button>

                    {/* Product Meta Column (0 redundant brand label!) */}
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSlot((prev) =>
                          prev === card.slot ? null : card.slot,
                        )
                      }
                      aria-expanded={isExpanded}
                      className="min-w-0 flex-1 cursor-pointer text-left"
                    >
                      <p
                        title={card.title}
                        className="truncate text-[11.5px] leading-tight font-medium text-[#FFFFFF]"
                      >
                        {card.title}
                      </p>

                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] leading-tight">
                        <span className="shrink-0 font-mono font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                          {FORMAT_VND(pricing.displayPriceVnd)}
                        </span>
                        {pricing.hasDiscount ? (
                          <span className="shrink-0 font-mono text-[9px] line-through whitespace-nowrap tabular-nums text-[#D4D4D8]/45">
                            {FORMAT_VND(pricing.basePriceVnd)}
                          </span>
                        ) : null}
                        {variantMeta ? (
                          <span
                            title={variantMeta}
                            className="min-w-0 truncate text-[9.5px] text-[#D4D4D8]/78"
                          >
                            · {variantMeta}
                          </span>
                        ) : null}
                      </div>

                      {hasRenderedColorMismatch ? (
                        <p
                          data-testid={`slot-color-mismatch-note-${card.slot}`}
                          title={`Màu mua: ${card.selectedColorName} · Trên mẫu: ${card.renderedColorName}`}
                          className="mt-0.5 truncate text-[9px] leading-tight text-[#E5E5E5]/82"
                        >
                          Màu mua: {card.selectedColorName} · Trên mẫu:{' '}
                          {card.renderedColorName}
                        </p>
                      ) : null}
                    </button>

                    {/* Accordion Toggle Chevron */}
                    <button
                      type="button"
                      data-testid={`slot-accordion-toggle-${card.slot}`}
                      aria-expanded={isExpanded}
                      aria-label={
                        isExpanded
                          ? `Thu gọn ${card.title}`
                          : `Mở chọn màu & size cho ${card.title}`
                      }
                      onClick={() =>
                        setExpandedSlot((prev) =>
                          prev === card.slot ? null : card.slot,
                        )
                      }
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#A1A1AA] transition-colors hover:bg-[#FFFFFF]/12 hover:text-[#FFFFFF]"
                    >
                      <svg
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        className={`transition-transform duration-200 ${
                          isExpanded ? 'rotate-90' : ''
                        }`}
                      >
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                    </button>
                  </div>

                {/* Out-of-Stock Quick Recovery Buttons (always visible when OOS) */}
                {isOutOfStock ? (
                  <div className="space-y-1.5 border-t border-[#C81E1E]/30 bg-[#111214]/80 px-2 py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isResolvingSlots}
                        data-testid={`replace-oos-slot-btn-${card.slot}`}
                        onClick={() =>
                          onFindInStockReplacement(card.slot, {
                            inStockOnly: true,
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#FFFFFF] px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:bg-[#E5E5E5] disabled:opacity-50"
                      >
                        ⇄ Đổi mẫu còn hàng
                      </button>

                      <button
                        type="button"
                        disabled={notifiedRestock || submittingRestock}
                        data-testid={`back-in-stock-slot-btn-${card.slot}`}
                        onClick={() => handleTriggerBackInStock(card)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed ${
                          notifiedRestock
                            ? 'border-[#15803D]/60 bg-[#15803D]/22 text-[#DCFCE7]'
                            : 'border-[#FFFFFF]/40 bg-[#18181B] text-[#D4D4D8] hover:border-[#FFFFFF] hover:text-[#FFFFFF]'
                        }`}
                      >
                        {notifiedRestock
                          ? '✓ Đã đăng ký báo'
                          : submittingRestock
                            ? 'Đang gửi...'
                            : '🔔 Báo khi về hàng'}
                      </button>
                    </div>

                    {restockEmailOpen && !notifiedRestock ? (
                      <form
                        onSubmit={(event: FormEvent) => {
                          event.preventDefault();
                          void submitBackInStockAlert(
                            card,
                            restockEmailsByKey[restockKey] ?? '',
                          );
                        }}
                        className="flex items-center gap-1"
                      >
                        <input
                          type="email"
                          required
                          value={restockEmailsByKey[restockKey] ?? ''}
                          onChange={(event) =>
                            setRestockEmailsByKey((prev) => ({
                              ...prev,
                              [restockKey]: event.target.value,
                            }))
                          }
                          placeholder="Nhập email nhận tin về hàng..."
                          className="min-w-0 flex-1 rounded-lg border border-[#27272A] bg-[#18181B] px-2 py-1 text-[10.5px] text-[#FFFFFF] placeholder-[#D4D4D8]/45 outline-none focus:border-[#FFFFFF]"
                        />
                        <button
                          type="submit"
                          disabled={submittingRestock}
                          className="shrink-0 cursor-pointer rounded-lg bg-[#FFFFFF] px-2 py-1 text-[10px] font-semibold text-[#111111]"
                        >
                          Gửi
                        </button>
                      </form>
                    ) : null}

                    {restockError ? (
                      <p role="alert" className="text-[10px] text-[#FCA5A5]">
                        {restockError}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {/* Expanded Single-Row Quick Variant Drawer (Color + Size + Stock + Actions) */}
                {isExpanded ? (
                  <div
                    data-testid={`slot-accordion-body-${card.slot}`}
                    className="space-y-2 border-t border-[#FFFFFF]/15 bg-[#111214]/80 px-2.5 py-2"
                  >
                    {colorOptions.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="mr-0.5 text-[10px] text-[#D4D4D8]/70">
                          Màu:
                        </span>
                        {colorOptions.map((color) => {
                          const selected =
                            card.selectedColorName === color.colorName;
                          return (
                            <button
                              key={color.colorName}
                              type="button"
                              onClick={() =>
                                handleSelectColorForCard(card, color.colorName)
                              }
                              aria-pressed={selected}
                              className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                                selected
                                  ? 'border-[#FFFFFF] bg-[#27272A] text-[#FFFFFF]'
                                  : 'border-[#27272A] bg-[#18181B] text-[#D4D4D8]/80 hover:border-[#FFFFFF]/65'
                              } ${!color.hasInStock ? 'opacity-55' : ''}`}
                            >
                              <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 rounded-full border border-[#FFFFFF]/35"
                                style={{ backgroundColor: color.colorHex }}
                              />
                              <span className="max-w-[82px] truncate">
                                {color.colorName}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}

                    {sizeSkus.length > 0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="mr-0.5 text-[10px] text-[#D4D4D8]/70">
                            Size:
                          </span>
                          {sizeSkus.map((sku) => {
                            const selected = card.selectedSkuId === sku.skuId;
                            const skuOos =
                              sku.availableQty <= 0 || sku.inStock === false;
                            return (
                              <button
                                key={sku.skuId}
                                type="button"
                                onClick={() => onSelectSku(card.slot, sku.skuId)}
                                aria-pressed={selected}
                                title={
                                  skuOos
                                    ? `Size ${sku.sizeCode} — Tạm hết hàng`
                                    : `Size ${sku.sizeCode} — Còn ${sku.availableQty} sp`
                                }
                                className={`min-w-[26px] cursor-pointer rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap tabular-nums transition-colors ${
                                  selected
                                    ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111]'
                                    : skuOos
                                      ? 'border-[#27272A] bg-[#111214] text-[#D4D4D8]/40 line-through hover:border-[#C81E1E]/60'
                                      : 'border-[#27272A] bg-[#18181B] text-[#FFFFFF]/90 hover:border-[#FFFFFF]'
                                }`}
                              >
                                {sku.sizeCode}
                              </button>
                            );
                          })}
                        </div>

                        <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-[#D4D4D8]/75">
                          {isOutOfStock
                            ? 'Hết hàng'
                            : card.availableQty <= 3
                              ? `Chỉ còn ${card.availableQty}`
                              : `Còn ${card.availableQty} sp`}
                        </span>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isResolvingSlots}
                          onClick={() =>
                            onFindInStockReplacement(card.slot, {
                              inStockOnly: false,
                            })
                          }
                          className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#18181B] px-2 py-0.5 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#27272A] disabled:opacity-50"
                        >
                          ⇄ Đổi món
                        </button>
                        {canRemove ? (
                          <button
                            type="button"
                            disabled={isResolvingSlots}
                            onClick={() => {
                              void onRemoveSlot(card.slot);
                            }}
                            className="cursor-pointer rounded-full border border-[#27272A] px-2 py-0.5 text-[10px] whitespace-nowrap text-[#D4D4D8]/75 transition-colors hover:border-[#C81E1E]/75 hover:text-[#FCA5A5] disabled:opacity-50"
                          >
                            × Cởi bỏ
                          </button>
                        ) : null}
                      </div>

                      <a
                        href={`/san-pham/${card.slug}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] whitespace-nowrap text-[#A1A1AA] underline-offset-2 hover:text-[#FFFFFF] hover:underline"
                      >
                        Chi tiết ↗
                      </a>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })
        )}

        {/* Inline Feedback Banners (Cart Error / Bundle Result) */}
        {showErrorBanner && bundleCartError ? (
          <div
            role="alert"
            data-testid="outfit-bundle-error-banner"
            className="flex items-start justify-between gap-2 rounded-xl border border-[#C81E1E]/55 bg-[#C81E1E]/18 px-2.5 py-2 text-[10.5px] text-[#FECACA]"
          >
            <p className="min-w-0 flex-1">{bundleCartError}</p>
            <button
              type="button"
              aria-label="Đóng thông báo lỗi"
              onClick={() => setDismissedError(bundleCartError)}
              className="shrink-0 cursor-pointer text-xs text-[#FECACA]/80 hover:text-[#FFFFFF]"
            >
              ×
            </button>
          </div>
        ) : null}

        {showResultBanner && lastBundleCartResult ? (
          <div
            role="status"
            data-testid="outfit-bundle-result-banner"
            className="space-y-1.5 rounded-xl border border-[#FFFFFF]/40 bg-[#18181B] p-2 text-[10.5px]"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                {lastBundleCartResult.addedItems.length > 0 ? (
                  <p className="font-medium text-[#DCFCE7]">
                    ✓ Đã thêm{' '}
                    <span className="font-mono tabular-nums">
                      {lastBundleCartResult.addedItems.length}
                    </span>{' '}
                    món vào giỏ
                    {lastBundleCartResult.cartSummary.comboDiscountVnd > 0 ? (
                      <span className="ml-1 text-[#FFFFFF]">
                        (-
                        {FORMAT_VND(
                          lastBundleCartResult.cartSummary.comboDiscountVnd,
                        )}
                        )
                      </span>
                    ) : null}
                  </p>
                ) : (
                  <p className="font-medium text-[#FECACA]">
                    Chưa có món nào được thêm do tồn kho vừa thay đổi.
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Đóng kết quả thêm giỏ"
                onClick={() => setDismissedResult(lastBundleCartResult)}
                className="shrink-0 cursor-pointer text-xs text-[#D4D4D8]/70 hover:text-[#FFFFFF]"
              >
                ×
              </button>
            </div>

            {lastBundleCartResult.skippedUnavailableItems.length > 0 ? (
              <ul
                data-testid="outfit-bundle-skipped-list"
                className="space-y-1 border-t border-[#27272A] pt-1.5"
              >
                {lastBundleCartResult.skippedUnavailableItems.map((skipped) => {
                  const label =
                    skipped.productName?.trim() ||
                    OUTFIT_SLOT_LABELS_VI[skipped.slot];
                  return (
                    <li
                      key={`${skipped.slot}-${skipped.skuId}`}
                      className="rounded-lg border border-[#C81E1E]/40 bg-[#111214] p-1.5"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate font-medium text-[#FFFFFF]">
                          {label}
                        </span>
                        <span className="shrink-0 text-[9.5px] text-[#FECACA]">
                          Hết hàng
                        </span>
                      </div>
                      {onReplaceSkippedItem ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {skipped.suggestions.slice(0, 1).map((suggestion) => (
                            <button
                              key={suggestion.skuId}
                              type="button"
                              onClick={() => {
                                void onReplaceSkippedItem(
                                  skipped.slot,
                                  suggestion,
                                );
                              }}
                              className="cursor-pointer truncate rounded-full border border-[#FFFFFF]/60 bg-[#27272A] px-2 py-0.5 text-[9.5px] text-[#FFFFFF]"
                            >
                              ⇄ {suggestion.title}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => {
                              void onReplaceSkippedItem(skipped.slot);
                            }}
                            className="cursor-pointer rounded-full border border-[#27272A] px-2 py-0.5 text-[9.5px] text-[#D4D4D8]"
                          >
                            Đổi mẫu khác
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ) : null}

        {/* Compact Collapsible "✦ GỢI Ý THÊM CHO BẠN" Strip (inside scroll area so bottom CTAs never clip on 1366x768) */}
        {visibleRecommended.length > 0 || isLoadingRecommendedExtras ? (
          <section
            aria-label="Gợi ý thêm cho bạn"
            className="mt-1.5 rounded-xl border border-[#FFFFFF]/16 bg-[#111214]/72 p-2"
          >
            <button
              type="button"
              data-testid="recommended-for-you-toggle"
              aria-expanded={recommendedExpanded}
              onClick={() => {
                userToggledRecommendedRef.current = true;
                setRecommendedExpanded((prev) => !prev);
              }}
              className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
            >
              <span className="text-[9.5px] font-semibold tracking-[0.14em] uppercase text-[#FFFFFF]">
                ✦ GỢI Ý THÊM CHO BẠN
              </span>
              <span className="text-[9.5px] text-[#D4D4D8]/65">
                {recommendedExpanded ? 'Thu gọn ▴' : 'Mở gợi ý ▾'}
              </span>
            </button>

            {recommendedExpanded ? (
              <div
                data-testid="recommended-for-you-strip"
                className="mt-1.5 grid grid-cols-3 gap-1.5"
              >
                {visibleRecommended.length > 0 ? (
                  visibleRecommended.map((item) => {
                    const ext = item as StorefrontWardrobeCandidateDto &
                      CandidateBrandExt;
                    const brandLabel =
                      ext.brandName?.trim() ||
                      SLOT_SHORT_LABEL_VI[item.outfitSlot];
                    const priceVnd = resolveCandidatePriceVnd(item);
                    const previewUrl =
                      item.imageUrl ?? item.flatAssetUrl ?? null;

                    return (
                      <button
                        key={item.productId}
                        type="button"
                        disabled={isResolvingSlots}
                        data-testid={`recommended-extra-card-${item.productId}`}
                        title={`Mặc thử ${item.title}`}
                        onPointerEnter={() => onHoverPreload?.(previewUrl)}
                        onPointerLeave={() => onCancelHoverPreload?.()}
                        onClick={() => {
                          void onTryRecommendedItem(item);
                        }}
                        className="group flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-lg border border-[#FFFFFF]/18 bg-[#18181B]/88 p-1 text-left transition-all hover:border-[#FFFFFF]/65 hover:bg-[#27272A] disabled:opacity-50"
                      >
                        <div className="relative aspect-square w-full overflow-hidden rounded-md bg-[#111214]">
                          <SafeAtelierImage
                            src={item.flatAssetUrl ?? item.imageUrl}
                            alt={item.title}
                            fallbackVariant="square"
                            fallbackLabel={SLOT_SHORT_LABEL_VI[item.outfitSlot]}
                            className="h-full w-full"
                            imgClassName="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-105"
                          />
                        </div>
                        <span className="mt-1 block truncate text-[8px] font-semibold tracking-[0.1em] uppercase text-[#A1A1AA]">
                          {brandLabel}
                        </span>
                        <span className="block truncate text-[9.5px] font-medium text-[#FFFFFF]">
                          {item.title}
                        </span>
                        <span className="mt-0.5 block font-mono text-[9px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                          {FORMAT_VND(priceVnd)}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  [0, 1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="flex flex-col rounded-lg border border-[#FFFFFF]/12 bg-[#111214]/70 p-1"
                    >
                      <div
                        className={`aspect-square w-full rounded-md bg-[#18181B] ${styles.atelierImgShimmer}`}
                      />
                      <div className="mt-1.5 h-2 w-2/3 rounded bg-[#27272A]" />
                      <div className="mt-1 h-2 w-full rounded bg-[#27272A]" />
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </section>
        ) : null}
        </div>
      </div>

      {/* 3. BOTTOM BLOCK — Fit Summary + Total VND + Primary/Secondary CTAs */}
      <div className="shrink-0 space-y-1.5 border-t border-white/10 pt-2">
        {/* Compact 1-Line "Hợp phom & phong cách" Summary Bar + Expandable 3-Row Detail */}
        <section
          aria-label="Vừa vặn và phong cách"
          data-testid="style-and-fit-metrics"
          className="rounded-xl border border-[#FFFFFF]/16 bg-[#111214]/82 px-2.5 py-1.5"
        >
          <button
            type="button"
            data-testid="style-and-fit-summary-toggle"
            aria-expanded={metricsExpanded}
            onClick={() => setMetricsExpanded((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-[11px]"
          >
            <span className="min-w-0 truncate font-medium text-[#E5E5E5]">
              <span
                aria-hidden="true"
                className={`mr-1 font-bold ${
                  averageFitStylePct >= 80 ? 'text-[#4ADE80]' : 'text-[#A1A1AA]'
                }`}
              >
                ✓
              </span>
              Hợp phom &amp; phong cách:{' '}
              <strong className="font-mono font-semibold tabular-nums text-[#FFFFFF]">
                {averageFitStylePct}%
              </strong>
            </span>

            <span className="flex shrink-0 items-center gap-1.5">
              <span
                data-testid="outfit-bundle-total-vnd"
                className="font-mono text-[13px] leading-none font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]"
              >
                {FORMAT_VND(checkedBundleSummary.totalVnd)}
              </span>
              <span
                aria-hidden="true"
                className="text-[9.5px] text-[#A1A1AA]"
              >
                {metricsExpanded ? '▴' : '▾'}
              </span>
            </span>
          </button>

          {metricsExpanded ? (
            <ul className="mt-1.5 space-y-0.5 border-t border-white/10 pt-1.5">
              {metricRows.map((row) => {
                const strong = row.pct >= 80;
                return (
                  <li
                    key={row.key}
                    title={row.detailVi}
                    className="flex items-center justify-between gap-2 text-[10.5px]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={`shrink-0 text-[9.5px] font-bold ${
                          strong ? 'text-[#4ADE80]' : 'text-[#A1A1AA]'
                        }`}
                      >
                        {strong ? '✓' : '○'}
                      </span>
                      <span
                        className="truncate text-[#E5E5E5]"
                        title={row.labelVi}
                      >
                        {row.labelVi}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                      {row.pct}%
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>

        {/* Inline Save Form (compact, expands only when user taps Lưu bộ phối) */}
        {isSaveFormOpen ? (
          <form
            onSubmit={(event) => {
              void handleConfirmSaveOutfit(event);
            }}
            data-testid="save-outfit-inline-form"
            className="flex items-center gap-1 rounded-xl border border-[#FFFFFF]/40 bg-[#111214] p-1.5"
          >
            <input
              type="text"
              maxLength={120}
              value={saveTitleInput}
              onChange={(event) => setSaveTitleInput(event.target.value)}
              placeholder="Đặt tên bộ phối..."
              aria-label="Tên bộ tự phối"
              data-testid="save-outfit-title-input"
              className="min-w-0 flex-1 rounded-lg border border-[#27272A] bg-[#18181B] px-2 py-1 text-[11px] text-[#FFFFFF] placeholder-[#D4D4D8]/45 outline-none focus:border-[#FFFFFF]"
            />
            <button
              type="submit"
              disabled={isSavingOutfit}
              data-testid="confirm-save-outfit-btn"
              className="shrink-0 cursor-pointer rounded-lg bg-[#FFFFFF] px-2.5 py-1 text-[10.5px] font-semibold whitespace-nowrap text-[#111111] disabled:opacity-50"
            >
              {isSavingOutfit ? 'Lưu...' : 'Lưu'}
            </button>
            <button
              type="button"
              onClick={() => setIsSaveFormOpen(false)}
              className="shrink-0 cursor-pointer rounded-lg border border-[#27272A] px-1.5 py-1 text-[10.5px] text-[#D4D4D8]"
            >
              ×
            </button>
          </form>
        ) : null}

        {/* Primary CTA: Mua trọn bộ phối */}
        <button
          type="button"
          disabled={
            checkedBundleSummary.checkedCount === 0 || isAddingBundleToCart
          }
          data-testid="add-outfit-bundle-btn"
          onClick={() => {
            void onAddBundleToCart();
          }}
          className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#FFFFFF] hover:bg-[#E5E5E5] px-3 py-2 text-[11.5px] font-bold tracking-[0.04em] whitespace-nowrap text-[#111111] shadow-[0_10px_24px_-10px_rgba(255,255,255,0.25)] transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none"
        >
          {isAddingBundleToCart ? (
            'ĐANG THÊM VÀO GIỎ HÀNG...'
          ) : (
            <span className="truncate tabular-nums">
              MUA TRỌN BỘ PHỐI — {FORMAT_VND(checkedBundleSummary.totalVnd)}
            </span>
          )}
        </button>

        {/* Secondary CTA: Personal AI VTON */}
        <button
          type="button"
          data-testid="right-panel-vton-btn"
          onClick={onOpenPersonalTryOn}
          className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[#FFFFFF]/60 bg-[#111214]/80 px-3 py-1.5 text-[11px] font-semibold tracking-[0.04em] whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF]/14 hover:text-[#FFFFFF]"
        >
          ✦ ƯỚM LÊN ẢNH CỦA TÔI (AI)
        </button>

        {/* Compact Single-Line Utility Links */}
        <div className="flex items-center justify-between gap-1.5 px-0.5 text-[10px] text-[#D4D4D8]/85">
          <button
            type="button"
            disabled={isSavingOutfit}
            data-testid="save-custom-outfit-btn"
            onClick={() => setIsSaveFormOpen((prev) => !prev)}
            className="cursor-pointer whitespace-nowrap transition-colors hover:text-[#FFFFFF] disabled:opacity-50"
          >
            ♡ Lưu bộ phối
          </button>

          <span aria-hidden="true" className="text-[#A1A1AA]/30">
            ·
          </span>

          <button
            type="button"
            data-testid="open-saved-outfits-btn"
            onClick={onOpenSavedOutfits}
            className="cursor-pointer whitespace-nowrap tabular-nums transition-colors hover:text-[#FFFFFF]"
          >
            Bộ đã lưu ({savedOutfitsCount})
          </button>

          <span aria-hidden="true" className="text-[#A1A1AA]/30">
            ·
          </span>

          <button
            type="button"
            disabled={!canSelectAllInStock}
            data-testid="select-all-instock-btn"
            onClick={handleSelectAllInStock}
            className="cursor-pointer whitespace-nowrap transition-colors hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-40"
          >
            Chọn tất cả
          </button>
        </div>
      </div>
    </aside>
  );
}
