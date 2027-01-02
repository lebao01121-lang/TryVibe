'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GenderAffinity,
  ModelGender,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  OUTFIT_OCCASION_LABELS_VI,
  OutfitSlot,
  foldVietnamese,
  isPrimaryStoreBrandSlug,
  type StudioModelDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { SafeAtelierImage } from '@/components/SafeAtelierImage';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  isModelStylingAbortError,
  isModelStylingApiError,
  type StorefrontBrandOptionDto,
  type StorefrontLookbookPresetDto,
  type StorefrontWardrobeCandidateDto,
  type StorefrontWardrobeCandidatesQuery,
  type StorefrontWardrobeCandidatesResponseDto,
  type StorefrontWardrobeSubCategory,
} from './storefront-model-styling-api';
import type { GenderSwitchControlValue } from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

export type LeftWardrobeCategoryTab =
  | 'ALL'
  | 'PRESETS'
  | 'TOP'
  | 'BOTTOM'
  | 'ONE_PIECE'
  | 'OUTERWEAR'
  | 'HEADWEAR'
  | 'SHOES'
  | 'SOCKS'
  | 'ACCESSORY'
  | 'COMPANION';

export interface LeftWardrobeExplorerProps {
  /** Product IDs currently worn on the center model stage (drives `ĐANG MẶC` badge). */
  wornProductIds: ReadonlySet<string>;
  /** Active studio model metadata (for top ModelIdentityGlassCard avatar & stats). */
  activeStudioModel?: StudioModelDto | null;
  /** Active studio model gender (Male Studio Model). */
  activeModelGender: ModelGender;
  /** Model switch control: [✦ Tự động | Mẫu Nam]. */
  genderSwitchControl?: GenderSwitchControlValue;
  onChangeGenderControl?: (
    control: GenderSwitchControlValue,
  ) => void | Promise<void>;
  /** Curated presets list for the `Bộ mẫu sẵn` (`PRESETS`) tab. */
  presets: readonly StorefrontLookbookPresetDto[];
  activePresetId: string | null;
  isCustomizedFromPreset?: boolean;
  /** Brands list from bootstrap (`brands`); auto-derived from candidates if empty. */
  brands?: readonly StorefrontBrandOptionDto[];
  /** Wardrobe candidates fetcher from `useUnifiedModelStyling`. */
  loadWardrobeCandidates: (
    query?: StorefrontWardrobeCandidatesQuery,
    signal?: AbortSignal,
  ) => Promise<StorefrontWardrobeCandidatesResponseDto>;

  /** Optional externally controlled category tab (e.g. from Center floating cards or Right panel). */
  activeCategoryTab?: LeftWardrobeCategoryTab;
  onCategoryTabChange?: (tab: LeftWardrobeCategoryTab) => void;
  /** Optional externally controlled in-stock filter (e.g. Right panel `[⇄ Đổi mẫu còn hàng]`). */
  onlyInStock?: boolean;
  onOnlyInStockChange?: (onlyInStock: boolean) => void;
  /** Increment to force scrolling the wardrobe grid back to top. */
  scrollToTopNonce?: number;

  /** Product or preset ID currently executing Phase 1 card laser sweep. */
  scanningCardProductId?: string | null;
  /** Predictive hover image preloader callbacks (> 120ms debounce in hook). */
  onHoverPreload?: (url: string | null | undefined) => void;
  onCancelHoverPreload?: () => void;

  /** Core styling & wishlist callbacks. */
  onSelectGarment: (
    slot: OutfitSlot,
    candidate: StorefrontWardrobeCandidateDto,
  ) => void | Promise<void>;
  onSelectPreset: (presetId: string) => void | Promise<void>;
  onToggleWishlist?: (
    product: StorefrontWardrobeCandidateDto,
  ) => void | Promise<void>;
  wishlistedProductIds?: ReadonlySet<string>;

  isBusy?: boolean;
  className?: string;
}

export function mapOutfitSlotToLeftTab(
  slot: OutfitSlot,
): LeftWardrobeCategoryTab {
  switch (slot) {
    case OutfitSlot.HEADWEAR:
      return 'HEADWEAR';
    case OutfitSlot.TOP:
      return 'TOP';
    case OutfitSlot.BOTTOM:
      return 'BOTTOM';
    case OutfitSlot.ONE_PIECE:
      return 'ONE_PIECE';
    case OutfitSlot.OUTERWEAR:
      return 'OUTERWEAR';
    case OutfitSlot.SOCKS:
      return 'SOCKS';
    case OutfitSlot.FOOTWEAR:
      return 'SHOES';
    case OutfitSlot.ACCESSORY:
      return 'ACCESSORY';
    case OutfitSlot.COMPANION:
      return 'COMPANION';
  }
}

interface CategoryTabDef {
  key: LeftWardrobeCategoryTab;
  labelVi: string;
}

const CATEGORY_TABS: readonly CategoryTabDef[] = [
  { key: 'ALL', labelVi: 'Tất cả' },
  { key: 'PRESETS', labelVi: 'Bộ mẫu' },
  { key: 'TOP', labelVi: 'Áo Nam' },
  { key: 'BOTTOM', labelVi: 'Quần Nam' },
  { key: 'OUTERWEAR', labelVi: 'Áo khoác' },
  { key: 'HEADWEAR', labelVi: 'Nón & Mũ' },
  { key: 'SHOES', labelVi: 'Giày & Dép' },
  { key: 'SOCKS', labelVi: 'Tất & Vớ' },
  { key: 'ACCESSORY', labelVi: 'Túi & Dây nịt' },
  { key: 'COMPANION', labelVi: 'Đồ kèm' },
  { key: 'ONE_PIECE', labelVi: 'Set bộ' },
] as const;

type WardrobeGenderFilter = 'ALL' | GenderAffinity;

const GENDER_FILTER_OPTIONS: ReadonlyArray<{
  key: WardrobeGenderFilter;
  labelVi: string;
}> = [
  { key: 'ALL', labelVi: 'Tất cả' },
  { key: GenderAffinity.MALE, labelVi: 'Nam' },
  { key: GenderAffinity.UNISEX, labelVi: 'Unisex' },
] as const;

const SEARCH_DEBOUNCE_MS = 250;
const WARDROBE_PAGE_SIZE_OPTIONS = [12, 24, 48] as const;

function slugifyBrandName(name: string): string {
  return foldVietnamese(name)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function resolveTabQueryMapping(tab: LeftWardrobeCategoryTab): {
  slot?: OutfitSlot;
  subCategory?: StorefrontWardrobeSubCategory;
} {
  switch (tab) {
    case 'TOP':
      return { slot: OutfitSlot.TOP };
    case 'BOTTOM':
      return { slot: OutfitSlot.BOTTOM };
    case 'ONE_PIECE':
      return { slot: OutfitSlot.ONE_PIECE };
    case 'OUTERWEAR':
      return { slot: OutfitSlot.OUTERWEAR };
    case 'HEADWEAR':
      return { slot: OutfitSlot.HEADWEAR };
    case 'SHOES':
      return { slot: OutfitSlot.FOOTWEAR, subCategory: 'SHOES_SANDALS' };
    case 'SOCKS':
      return { slot: OutfitSlot.SOCKS };
    case 'ACCESSORY':
      return { slot: OutfitSlot.ACCESSORY };
    case 'COMPANION':
      return { slot: OutfitSlot.COMPANION };
    case 'ALL':
    case 'PRESETS':
    default:
      return {};
  }
}

function getCandidateQty(candidate: StorefrontWardrobeCandidateDto): number {
  if (
    typeof candidate.availableQty === 'number' &&
    Number.isFinite(candidate.availableQty)
  ) {
    return Math.max(0, Math.round(candidate.availableQty));
  }
  if (
    typeof candidate.totalAvailableQty === 'number' &&
    Number.isFinite(candidate.totalAvailableQty)
  ) {
    return Math.max(0, Math.round(candidate.totalAvailableQty));
  }
  return candidate.inStock ? 1 : 0;
}

function getCandidatePricing(candidate: StorefrontWardrobeCandidateDto): {
  effectiveVnd: number;
  baseVnd: number;
  hasDiscount: boolean;
  discountPct: number;
  flashSaleActive: boolean;
} {
  const flashSku = candidate.skus?.find(
    (sku) => sku.flashSaleActive === true && sku.availableQty > 0,
  );
  const flashSaleActive = Boolean(
    candidate.flashSaleActive === true || flashSku?.flashSaleActive === true,
  );
  const rawFlashPrice =
    candidate.flashSaleActive === true &&
    typeof candidate.flashSalePriceVnd === 'number' &&
    Number.isFinite(candidate.flashSalePriceVnd) &&
    candidate.flashSalePriceVnd > 0
      ? Math.round(candidate.flashSalePriceVnd)
      : flashSku &&
          typeof flashSku.flashSalePriceVnd === 'number' &&
          Number.isFinite(flashSku.flashSalePriceVnd) &&
          flashSku.flashSalePriceVnd > 0
        ? Math.round(flashSku.flashSalePriceVnd)
        : null;

  const baseVnd = Math.max(
    0,
    Math.round(flashSku?.basePriceVnd ?? candidate.minPriceVnd ?? 0),
  );
  const rawSale =
    typeof candidate.salePriceVnd === 'number' &&
    Number.isFinite(candidate.salePriceVnd)
      ? Math.max(0, Math.round(candidate.salePriceVnd))
      : null;

  const effectiveVnd =
    flashSaleActive && rawFlashPrice !== null
      ? rawFlashPrice
      : rawSale !== null && rawSale > 0 && rawSale < baseVnd
        ? rawSale
        : typeof candidate.effectivePriceVnd === 'number' &&
            Number.isFinite(candidate.effectivePriceVnd) &&
            candidate.effectivePriceVnd > 0
          ? Math.round(candidate.effectivePriceVnd)
          : baseVnd;

  const hasDiscount =
    effectiveVnd > 0 && baseVnd > 0 && effectiveVnd < baseVnd;
  const discountPct = hasDiscount
    ? Math.max(
        1,
        Math.round(((baseVnd - effectiveVnd) / Math.max(1, baseVnd)) * 100),
      )
    : 0;

  return {
    effectiveVnd,
    baseVnd,
    hasDiscount,
    discountPct,
    flashSaleActive,
  };
}

function isCandidateInstant(
  candidate: StorefrontWardrobeCandidateDto,
): boolean {
  return Boolean(
    candidate.isInstantPrebaked === true ||
      candidate.isPrebakedWithActiveModel === true ||
      NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(candidate.outfitSlot),
  );
}

function resolveCrossGenderBadge(
  candidate: StorefrontWardrobeCandidateDto,
  activeModelGender: ModelGender,
): ModelGender | null {
  if (
    candidate.triggersGenderSwitchTo === ModelGender.MALE &&
    activeModelGender !== ModelGender.MALE
  ) {
    return ModelGender.MALE;
  }
  if (
    candidate.genderAffinity === GenderAffinity.MALE &&
    activeModelGender !== ModelGender.MALE
  ) {
    return ModelGender.MALE;
  }
  return null;
}

function countPresetItems(preset: StorefrontLookbookPresetDto): number {
  if (Array.isArray(preset.resolvedProducts) && preset.resolvedProducts.length > 0) {
    return preset.resolvedProducts.length;
  }
  const slotIds = [
    preset.slots?.headwearProductId,
    preset.slots?.onePieceProductId,
    preset.slots?.topProductId,
    preset.slots?.bottomProductId,
    preset.slots?.outerwearProductId,
    preset.slots?.socksProductId,
    preset.slots?.footwearProductId,
    preset.slots?.accessoryProductId,
    preset.slots?.companionProductId,
  ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  if (slotIds.length > 0) return slotIds.length;
  return preset.slots?.items?.length ?? 0;
}

function getPresetThumbUrl(preset: StorefrontLookbookPresetDto): string | null {
  return (
    preset.thumbnailUrl?.trim() ||
    preset.heroImageUrl?.trim() ||
    preset.frontImageUrl?.trim() ||
    null
  );
}

export function LeftWardrobeExplorer({
  wornProductIds,
  activeStudioModel = null,
  activeModelGender,
  genderSwitchControl = 'AUTO',
  onChangeGenderControl,
  presets,
  activePresetId,
  isCustomizedFromPreset = false,
  brands = [],
  loadWardrobeCandidates,
  activeCategoryTab: controlledTab,
  onCategoryTabChange,
  onlyInStock: controlledOnlyInStock,
  onOnlyInStockChange,
  scrollToTopNonce = 0,
  scanningCardProductId = null,
  onHoverPreload,
  onCancelHoverPreload,
  onSelectGarment,
  onSelectPreset,
  onToggleWishlist,
  wishlistedProductIds,
  isBusy = false,
  className = '',
}: LeftWardrobeExplorerProps) {
  const [uncontrolledTab, setUncontrolledTab] =
    useState<LeftWardrobeCategoryTab>('ALL');
  const [uncontrolledOnlyInStock, setUncontrolledOnlyInStock] =
    useState<boolean>(false);

  const isTabControlled = controlledTab !== undefined;
  const currentTab: LeftWardrobeCategoryTab = isTabControlled
    ? controlledTab
    : uncontrolledTab;

  const isOnlyInStockControlled = controlledOnlyInStock !== undefined;
  const currentOnlyInStock: boolean = isOnlyInStockControlled
    ? controlledOnlyInStock
    : uncontrolledOnlyInStock;

  const setCategoryTab = useCallback(
    (nextTab: LeftWardrobeCategoryTab) => {
      if (!isTabControlled) {
        setUncontrolledTab(nextTab);
      }
      onCategoryTabChange?.(nextTab);
    },
    [isTabControlled, onCategoryTabChange],
  );

  const setOnlyInStock = useCallback(
    (nextInStock: boolean) => {
      if (!isOnlyInStockControlled) {
        setUncontrolledOnlyInStock(nextInStock);
      }
      onOnlyInStockChange?.(nextInStock);
    },
    [isOnlyInStockControlled, onOnlyInStockChange],
  );

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [genderFilter, setGenderFilter] =
    useState<WardrobeGenderFilter>('ALL');
  const [selectedBrandSlug, setSelectedBrandSlug] = useState<string | null>(
    null,
  );
  const [showAllBrands, setShowAllBrands] = useState(false);

  const [candidates, setCandidates] = useState<
    StorefrontWardrobeCandidateDto[]
  >([]);
  const [discoveredBrands, setDiscoveredBrands] = useState<
    StorefrontBrandOptionDto[]
  >([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectingProductId, setSelectingProductId] = useState<string | null>(
    null,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const gridTopAnchorRef = useRef<HTMLDivElement | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);

  // Debounce search input cleanly (250ms setTimeout with unmount cleanup)
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Auto-scroll left grid to top when switching category tab, in-stock mode, or external jump
  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [currentTab, currentOnlyInStock, scrollToTopNonce]);

  // Accumulate unique brands observed across unfiltered/filtered fetches so chips never disappear on click
  useEffect(() => {
    if (brands.length > 0) return;
    if (candidates.length === 0 && presets.length === 0) return;

    setDiscoveredBrands((prev) => {
      const bySlug = new Map<string, StorefrontBrandOptionDto>();
      for (const existing of prev) {
        bySlug.set(existing.slug, { ...existing });
      }
      let changed = false;
      const registerItem = (item: StorefrontWardrobeCandidateDto) => {
        const rawName = item.brandName?.trim();
        if (!rawName) return;
        const slug = item.brandSlug?.trim() || slugifyBrandName(rawName);
        if (!slug) return;
        if (!bySlug.has(slug)) {
          changed = true;
          bySlug.set(slug, {
            id: item.brandId?.trim() || slug,
            slug,
            name: rawName,
            productCount: 1,
          });
        }
      };
      for (const item of candidates) {
        registerItem(item);
      }
      for (const preset of presets) {
        for (const item of preset.resolvedProducts ?? []) {
          registerItem(item);
        }
      }
      return changed ? Array.from(bySlug.values()) : prev;
    });
  }, [brands.length, candidates, presets]);

  // Derive normalized brand options: prefer bootstrap `brands`, else accumulated unique brands from candidates/presets
  const resolvedBrands = useMemo<StorefrontBrandOptionDto[]>(() => {
    if (brands.length > 0) {
      return [...brands];
    }
    if (discoveredBrands.length > 0) {
      return discoveredBrands;
    }
    const bySlug = new Map<string, StorefrontBrandOptionDto>();
    const collectFromCandidate = (item: StorefrontWardrobeCandidateDto) => {
      const rawName = item.brandName?.trim();
      if (!rawName) return;
      const slug = item.brandSlug?.trim() || slugifyBrandName(rawName);
      if (!slug) return;
      const existing = bySlug.get(slug);
      if (existing) {
        existing.productCount += 1;
      } else {
        bySlug.set(slug, {
          id: item.brandId?.trim() || slug,
          slug,
          name: rawName,
          productCount: 1,
        });
      }
    };

    for (const item of candidates) {
      collectFromCandidate(item);
    }
    if (bySlug.size === 0) {
      for (const preset of presets) {
        for (const item of preset.resolvedProducts ?? []) {
          collectFromCandidate(item);
        }
      }
    }
    if (bySlug.size === 0) {
      bySlug.set('tryvibe-atelier', {
        id: 'tryvibe-atelier',
        slug: 'tryvibe-atelier',
        name: 'TryVibe Fashion Store',
        productCount: Math.max(1, candidates.length),
      });
    }
    return Array.from(bySlug.values());
  }, [brands, candidates, discoveredBrands, presets]);

  const selectedBrandOption = useMemo(
    () =>
      selectedBrandSlug
        ? resolvedBrands.find((b) => b.slug === selectedBrandSlug) ?? null
        : null,
    [resolvedBrands, selectedBrandSlug],
  );

  // Fetch wardrobe candidates whenever active tab (non-PRESETS) or filters change
  useEffect(() => {
    if (currentTab === 'PRESETS') {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      return;
    }

    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    let isCurrent = true;
    setIsLoading(true);
    setLoadError(null);

    const run = async () => {
      try {
        const tabMapping = resolveTabQueryMapping(currentTab);
        const baseQuery: StorefrontWardrobeCandidatesQuery = {
          ...(tabMapping.slot ? { slot: tabMapping.slot } : {}),
          ...(tabMapping.subCategory
            ? { subCategory: tabMapping.subCategory }
            : {}),
          genderAffinity: genderFilter,
          ...(debouncedQuery ? { q: debouncedQuery } : {}),
          ...(selectedBrandSlug ? { brandSlug: selectedBrandSlug } : {}),
          ...(selectedBrandOption?.id &&
          selectedBrandOption.id !== selectedBrandOption.slug
            ? { brandId: selectedBrandOption.id }
            : {}),
          ...(currentOnlyInStock ? { inStockOnly: true } : {}),
          page: 1,
          limit: 100,
        };

        const firstPage = await loadWardrobeCandidates(
          baseQuery,
          controller.signal,
        );
        if (!isCurrent || controller.signal.aborted) return;

        let allItems = [...firstPage.items];
        const maxExtraPages = Math.min(3, Math.max(1, firstPage.totalPages));
        if (firstPage.total > allItems.length && maxExtraPages > 1) {
          for (let nextPage = 2; nextPage <= maxExtraPages; nextPage += 1) {
            if (controller.signal.aborted) return;
            const pageRes = await loadWardrobeCandidates(
              { ...baseQuery, page: nextPage },
              controller.signal,
            );
            if (!isCurrent || controller.signal.aborted) return;
            allItems = [...allItems, ...pageRes.items];
          }
        }

        // Deduplicate by productId while preserving server order
        const seen = new Set<string>();
        const uniqueItems: StorefrontWardrobeCandidateDto[] = [];
        for (const item of allItems) {
          if (seen.has(item.productId)) continue;
          seen.add(item.productId);
          uniqueItems.push(item);
        }

        setCandidates(uniqueItems);
      } catch (err) {
        if (isModelStylingAbortError(err) || controller.signal.aborted) {
          return;
        }
        if (isCurrent) {
          setLoadError(
            isModelStylingApiError(err)
              ? err.message
              : 'Không thể tải danh sách sản phẩm trong tủ đồ.',
          );
          setCandidates([]);
        }
      } finally {
        if (isCurrent && !controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    };

    void run();

    return () => {
      isCurrent = false;
      controller.abort();
    };
  }, [
    currentTab,
    debouncedQuery,
    genderFilter,
    selectedBrandSlug,
    selectedBrandOption?.id,
    selectedBrandOption?.slug,
    currentOnlyInStock,
    reloadNonce,
    loadWardrobeCandidates,
  ]);

  // Client-side safeguard for in-stock & brand filters
  const visibleCandidates = useMemo(() => {
    return candidates.filter((item) => {
      if (currentOnlyInStock) {
        if (getCandidateQty(item) <= 0 || item.inStock === false) {
          return false;
        }
      }
      if (selectedBrandSlug) {
        const itemSlug =
          item.brandSlug?.trim() ||
          (item.brandName ? slugifyBrandName(item.brandName) : '');
        const itemBrandId = item.brandId?.trim() || '';
        const matchesSlug =
          itemSlug.length > 0 && itemSlug === selectedBrandSlug;
        const matchesId =
          selectedBrandOption?.id &&
          itemBrandId.length > 0 &&
          itemBrandId === selectedBrandOption.id;
        // Support canonical ('tryvibe-fashion-store') <-> legacy ('tryvibe-atelier') & missing brandSlug fallback
        const matchesPrimaryStoreAlias =
          isPrimaryStoreBrandSlug(selectedBrandSlug) &&
          (!itemSlug || isPrimaryStoreBrandSlug(itemSlug));
        if (!matchesSlug && !matchesId && !matchesPrimaryStoreAlias) {
          return false;
        }
      }
      return true;
    });
  }, [
    candidates,
    currentOnlyInStock,
    selectedBrandOption?.id,
    selectedBrandSlug,
  ]);

  // Filter presets for PRESETS tab by search & gender
  const visiblePresets = useMemo(() => {
    const q = debouncedQuery.toLowerCase();
    return presets.filter((preset) => {
      if (genderFilter !== 'ALL' && genderFilter !== GenderAffinity.UNISEX) {
        const presetGender =
          preset.modelGender ?? preset.studioModel?.gender ?? ModelGender.MALE;
        if (
          genderFilter === GenderAffinity.MALE &&
          presetGender !== ModelGender.MALE
        ) {
          return false;
        }
      }
      if (q) {
        const occasionCode = preset.occasion ?? preset.occasionTag;
        const occasionLabel = occasionCode
          ? OUTFIT_OCCASION_LABELS_VI[occasionCode]
          : '';
        const haystack = `${preset.titleVi} ${occasionLabel}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [debouncedQuery, genderFilter, presets]);

  const candidatesPagination = usePagination(visibleCandidates, {
    initialPageSize: 12,
    resetDeps: [
      currentTab,
      debouncedQuery,
      genderFilter,
      selectedBrandSlug,
      currentOnlyInStock,
    ],
  });

  const presetsPagination = usePagination(visiblePresets, {
    initialPageSize: 12,
    resetDeps: [currentTab, debouncedQuery, genderFilter],
  });

  const handleSelectCandidate = useCallback(
    async (candidate: StorefrontWardrobeCandidateDto) => {
      setSelectingProductId(candidate.productId);
      try {
        await onSelectGarment(candidate.outfitSlot, candidate);
      } finally {
        setSelectingProductId(null);
      }
    },
    [onSelectGarment],
  );

  const handleBrandClick = useCallback(
    (brandSlug: string) => {
      setSelectedBrandSlug((prev) => (prev === brandSlug ? null : brandSlug));
      if (currentTab === 'PRESETS') {
        setCategoryTab('ALL');
      }
    },
    [currentTab, setCategoryTab],
  );

  const handleResetFilters = useCallback(() => {
    setSearchInput('');
    setDebouncedQuery('');
    setGenderFilter('ALL');
    setSelectedBrandSlug(null);
    setOnlyInStock(false);
  }, [setOnlyInStock]);

  const hasActiveFilters = Boolean(
    searchInput.trim() ||
      genderFilter !== 'ALL' ||
      selectedBrandSlug ||
      currentOnlyInStock,
  );

  const modelHeightCm = activeStudioModel?.heightCm ?? 178;
  const modelWeightKg = activeStudioModel?.weightKg ?? 70;
  const modelStatsLineVi = `NGƯỜI MẪU NAM STUDIO · ${modelHeightCm} cm · ${modelWeightKg} kg`;

  const hasMultiGenderCatalog = useMemo(
    () =>
      activeModelGender === ModelGender.FEMALE ||
      candidates.some((item) => item.genderAffinity === GenderAffinity.FEMALE) ||
      presets.some(
        (preset) =>
          (preset.modelGender ?? preset.studioModel?.gender) ===
          ModelGender.FEMALE,
      ),
    [activeModelGender, candidates, presets],
  );
  const showBrandFilterAndLabels = resolvedBrands.length > 1;

  return (
    <aside
      data-testid="left-wardrobe-explorer"
      aria-label="Khám phá tủ đồ và thương hiệu"
      className={`flex h-full min-h-0 w-full flex-col gap-2 lg:w-[310px] xl:w-[345px] ${className}`.trim()}
    >
      {/* 0. Compact 1-Line ModelIdentityGlassCard */}
      <div
        data-testid="model-identity-glass-card"
        className={`shrink-0 px-3 py-1.5 ${styles.floatingGlassCard}`}
      >
        <div className="flex items-center gap-2">
          <div className="h-6 w-6 shrink-0 overflow-hidden rounded-full border border-[#FFFFFF]/45 bg-[#111214]">
            <SafeAtelierImage
              src={activeStudioModel?.baseFrontImageUrl ?? null}
              alt={modelStatsLineVi}
              fallbackVariant="model"
              fallbackLabel="NAM"
              className="h-full w-full"
              imgClassName="h-full w-full object-cover object-top"
            />
          </div>

          <p
            data-testid="left-model-identity-stats"
            title={modelStatsLineVi}
            className="min-w-0 flex-1 truncate text-[10.5px] font-semibold tracking-[0.04em] whitespace-nowrap tabular-nums text-[#FFFFFF]"
          >
            {modelStatsLineVi}
          </p>
        </div>

        {/* Auto-hidden when single Male Studio model & Men's catalog */}
        {hasMultiGenderCatalog && onChangeGenderControl ? (
          <div
            role="group"
            aria-label="Chế độ người mẫu Nam Studio"
            className="mt-1.5 grid grid-cols-2 gap-1 rounded-full border border-[#FFFFFF]/25 bg-[#111214]/75 p-0.5"
          >
            {(
              [
                {
                  key: 'AUTO',
                  testId: 'gender-control-auto',
                  labelVi: '✦ Tự động',
                },
                {
                  key: 'MALE',
                  testId: 'gender-control-male',
                  labelVi: 'Mẫu Nam',
                },
              ] as const
            ).map((opt) => {
              const active = genderSwitchControl === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  disabled={isBusy}
                  data-testid={opt.testId}
                  onClick={() => {
                    void onChangeGenderControl(opt.key);
                  }}
                  className={`cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-60 ${
                    active
                      ? 'bg-[#FFFFFF] font-semibold text-[#111111]'
                      : 'text-[#E5E5E5]/78 hover:bg-[#27272A]/80 hover:text-[#FFFFFF]'
                  }`}
                >
                  {opt.labelVi}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* WardrobeExplorerGlassCard: Search + Wrapped Category Chip Grid + 2-Col Grid */}
      <div
        data-testid="wardrobe-explorer-glass-card"
        className={`flex min-h-0 flex-1 flex-col overflow-hidden p-2.5 ${styles.floatingGlassCard}`}
      >
        {/* 1. Top Minimalist Search Bar */}
        <div className="shrink-0">
          <div className="relative flex items-center">
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 text-[#A1A1AA]/75"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>

            <input
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Tìm sản phẩm, chất liệu..."
              aria-label="Tìm kiếm sản phẩm, thương hiệu, chất liệu"
              data-testid="left-wardrobe-search-input"
              className="w-full rounded-xl border border-[#FFFFFF]/24 bg-[#111214]/80 py-1.5 pr-7 pl-8 text-xs text-[#FFFFFF] placeholder-[#E5E5E5]/45 outline-none transition-colors focus:border-[#FFFFFF]"
            />

            {searchInput ? (
              <button
                type="button"
                aria-label="Xóa từ khóa tìm kiếm"
                data-testid="left-wardrobe-search-clear"
                onClick={() => setSearchInput('')}
                className="absolute right-2 inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-sm text-[#E5E5E5]/70 transition-colors hover:bg-[#FFFFFF]/10 hover:text-[#FFFFFF]"
              >
                ×
              </button>
            ) : null}
          </div>
        </div>

        {/* 2. Wrapped Category Chip Grid (0 horizontal scroll clipping!) */}
        <div className="mt-2 shrink-0 border-b border-[#FFFFFF]/15 pb-2">
          <div
            role="tablist"
            aria-label="Danh mục trang phục"
            data-testid="left-category-chip-grid"
            className="flex flex-wrap items-center gap-1"
          >
            {CATEGORY_TABS.map((tab) => {
              const isActive = currentTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-testid={`left-tab-${tab.key}`}
                  onClick={() => setCategoryTab(tab.key)}
                  className={`shrink-0 cursor-pointer rounded-full border px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap transition-colors ${
                    isActive
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111]'
                      : 'border-[#FFFFFF]/20 bg-[#111214]/75 text-[#E5E5E5]/82 hover:border-[#FFFFFF]/55 hover:text-[#FFFFFF]'
                  }`}
                >
                  {tab.labelVi}
                </button>
              );
            })}
          </div>

          {hasMultiGenderCatalog ? (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
              <div
                role="group"
                aria-label="Lọc giới tính trang phục"
                className="flex items-center gap-1"
              >
                {GENDER_FILTER_OPTIONS.map((opt) => {
                  const active = genderFilter === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={active}
                      data-testid={`left-gender-filter-${opt.key}`}
                      onClick={() => setGenderFilter(opt.key)}
                      className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${
                        active
                          ? 'border-[#FFFFFF]/80 bg-[#FFFFFF] font-semibold text-[#111111]'
                          : 'border-[#FFFFFF]/22 bg-[#111214]/75 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/55 hover:text-[#FFFFFF]'
                      }`}
                    >
                      {opt.labelVi}
                    </button>
                  );
                })}
              </div>

              {currentTab !== 'PRESETS' ? (
                <button
                  type="button"
                  aria-pressed={currentOnlyInStock}
                  data-testid="left-instock-toggle"
                  onClick={() => setOnlyInStock(!currentOnlyInStock)}
                  className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${
                    currentOnlyInStock
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/18 text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/22 bg-[#111214]/75 text-[#E5E5E5]/70 hover:border-[#FFFFFF]/50 hover:text-[#FFFFFF]'
                  }`}
                >
                  {currentOnlyInStock ? '✓ Còn hàng' : 'Còn hàng'}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

      {/* 3. SHOP BY BRAND (`MUA THEO THƯƠNG HIỆU`) — auto-hidden when <= 1 brand */}
      {showBrandFilterAndLabels ? (
        <div
          data-testid="left-brand-filter-section"
          className="mt-2 shrink-0 border-b border-[#FFFFFF]/15 pb-2"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h2 className="text-[9.5px] font-semibold tracking-[0.18em] text-[#A1A1AA] uppercase">
              MUA THEO THƯƠNG HIỆU
            </h2>

            {selectedBrandSlug ? (
              <button
                type="button"
                data-testid="left-brand-clear-btn"
                onClick={() => setSelectedBrandSlug(null)}
                className="cursor-pointer text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] underline-offset-2 hover:underline"
              >
                Bỏ lọc
              </button>
            ) : resolvedBrands.length > 3 ? (
              <button
                type="button"
                data-testid="left-brand-toggle-all-btn"
                onClick={() => setShowAllBrands((prev) => !prev)}
                className="cursor-pointer text-[10px] font-medium whitespace-nowrap text-[#E5E5E5]/72 transition-colors hover:text-[#FFFFFF]"
              >
                {showAllBrands ? 'Thu gọn' : 'Xem tất cả'}
              </button>
            ) : null}
          </div>

          <div
            className={
              showAllBrands
                ? 'flex flex-wrap items-center gap-1.5'
                : `flex items-center gap-1.5 overflow-x-auto pb-0.5 ${styles.noScrollbar}`
            }
          >
            {resolvedBrands.map((brand) => {
              const isSelected = selectedBrandSlug === brand.slug;
              return (
                <button
                  key={brand.slug}
                  type="button"
                  aria-pressed={isSelected}
                  data-testid={`left-brand-chip-${brand.slug}`}
                  onClick={() => handleBrandClick(brand.slug)}
                  className={`shrink-0 cursor-pointer rounded-full border px-2.5 py-1 text-[10.5px] font-medium whitespace-nowrap transition-all ${
                    isSelected
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/20 text-[#FFFFFF] shadow-[0_0_12px_-4px_rgba(255,255,255,0.25)]'
                      : 'border-[#FFFFFF]/24 bg-[#111214]/80 text-[#E5E5E5]/85 hover:border-[#FFFFFF]/65 hover:text-[#FFFFFF]'
                  }`}
                >
                  <span>{brand.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 4. Independently Scrollable 2-Column Grid */}
      <div
        ref={scrollContainerRef}
        data-lenis-prevent=""
        className={`mt-2.5 min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1 ${styles.thinDarkScroll}`}
      >
        <div ref={gridTopAnchorRef} />

        {currentTab === 'PRESETS' ? (
          /* PRESETS TAB: 2-Column Curated Lookbook Presets */
          <div data-testid="left-presets-grid-section">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-[10px] font-semibold tracking-[0.16em] text-[#E5E5E5]/85 uppercase">
                BỘ MẪU SẴN
              </h3>
              <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-[#A1A1AA]">
                ({visiblePresets.length.toLocaleString('vi-VN')} bộ phối)
              </span>
            </div>

            {visiblePresets.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#FFFFFF]/25 bg-[#111214]/70 px-3 py-8 text-center">
                <p className="text-xs font-medium text-[#FFFFFF]">
                  Không tìm thấy bộ mẫu phù hợp.
                </p>
                {hasActiveFilters ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="mt-2.5 cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#18181B] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] hover:bg-[#27272A]"
                  >
                    Xóa bộ lọc
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2.5">
                  {presetsPagination.pageItems.map((preset) => {
                    const isActive = activePresetId === preset.id;
                    const isScanningPreset = scanningCardProductId === preset.id;
                    const thumbUrl = getPresetThumbUrl(preset);
                    const targetPreviewUrl =
                      preset.heroImageUrl?.trim() ||
                      preset.frontImageUrl?.trim() ||
                      thumbUrl;
                    const occasionCode =
                      preset.occasion ?? preset.occasionTag ?? null;
                    const occasionLabel = occasionCode
                      ? OUTFIT_OCCASION_LABELS_VI[occasionCode]
                      : 'Phối mẫu';
                    const itemCount = countPresetItems(preset);

                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={isBusy}
                        aria-pressed={isActive}
                        data-testid={`left-preset-card-${preset.id}`}
                        onPointerEnter={() =>
                          onHoverPreload?.(targetPreviewUrl)
                        }
                        onPointerLeave={() => onCancelHoverPreload?.()}
                        onClick={() => {
                          void onSelectPreset(preset.id);
                        }}
                        title={preset.titleVi}
                        className={`group flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-xl border text-left transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFFFFF] disabled:opacity-60 ${
                          isActive || isScanningPreset
                            ? 'border-[#FFFFFF] bg-[#27272A] ring-1 ring-[#FFFFFF]/50'
                            : 'border-[#FFFFFF]/18 bg-[#111214]/90 hover:border-[#FFFFFF]/65 hover:bg-[#18181B]'
                        }`}
                      >
                        <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#111214]">
                          <SafeAtelierImage
                            src={thumbUrl}
                            alt={preset.titleVi}
                            fallbackVariant="preset"
                            fallbackLabel={occasionLabel}
                            className="h-full w-full"
                            imgClassName="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.04]"
                          />

                          {isScanningPreset ? (
                            <div
                              aria-hidden="true"
                              data-testid="card-laser-sweep-active"
                              className={styles.cardLaserSweep}
                            />
                          ) : null}

                          {isActive ? (
                            <span
                              data-testid="preset-wearing-badge"
                              className="absolute bottom-1.5 left-1.5 rounded-full bg-[#FFFFFF] px-2 py-0.5 text-[9px] font-bold tracking-[0.06em] whitespace-nowrap text-[#111111] shadow-sm"
                            >
                              {isCustomizedFromPreset ? 'ĐANG MẶC · GỐC' : 'ĐANG MẶC'}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex flex-1 flex-col justify-between gap-0.5 p-2">
                          <span className="line-clamp-1 text-xs font-medium text-[#FFFFFF]">
                            {preset.titleVi}
                          </span>
                          <div className="flex items-center justify-between gap-1 text-[10px] text-[#A1A1AA]/85">
                            <span className="truncate">{occasionLabel}</span>
                            {itemCount > 0 ? (
                              <span className="shrink-0 font-mono whitespace-nowrap tabular-nums text-[#E5E5E5]/65">
                                {itemCount} món
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                <PaginationBar
                  page={presetsPagination.page}
                  totalPages={presetsPagination.totalPages}
                  totalItems={presetsPagination.totalItems}
                  pageSize={presetsPagination.pageSize}
                  onPageChange={presetsPagination.setPage}
                  onPageSizeChange={presetsPagination.setPageSize}
                  pageSizeOptions={WARDROBE_PAGE_SIZE_OPTIONS}
                  itemLabel="bộ phối"
                  scrollTargetRef={gridTopAnchorRef}
                  tone="dark"
                  compact
                  ariaLabel="Phân trang bộ mẫu sẵn"
                  testId="left-presets-pagination"
                />
              </>
            )}
          </div>
        ) : (
          /* PRODUCT TABS: 2-Column Style Recommendations Grid */
          <div data-testid="left-products-grid-section">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <h3 className="truncate text-[10px] font-semibold tracking-[0.16em] text-[#E5E5E5]/85 uppercase">
                  GỢI Ý THEO PHONG CÁCH
                </h3>
                <span
                  data-testid="left-products-total-count"
                  className="shrink-0 font-mono text-[10px] whitespace-nowrap tabular-nums text-[#A1A1AA]"
                >
                  ({visibleCandidates.length.toLocaleString('vi-VN')})
                </span>
              </div>

              {!hasMultiGenderCatalog ? (
                <button
                  type="button"
                  aria-pressed={currentOnlyInStock}
                  data-testid="left-instock-toggle"
                  onClick={() => setOnlyInStock(!currentOnlyInStock)}
                  className={`shrink-0 cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium whitespace-nowrap transition-colors ${
                    currentOnlyInStock
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/18 text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/22 bg-[#111214]/75 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/55 hover:text-[#FFFFFF]'
                  }`}
                >
                  {currentOnlyInStock ? '✓ Còn hàng' : 'Còn hàng'}
                </button>
              ) : null}
            </div>

            {loadError ? (
              <div className="rounded-xl border border-[#C81E1E]/55 bg-[#C81E1E]/18 p-3 text-xs text-[#FECACA]">
                <p>{loadError}</p>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="mt-2 cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#111214] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] hover:border-[#FFFFFF]"
                >
                  Thử tải lại
                </button>
              </div>
            ) : isLoading ? (
              <div aria-busy="true" className="grid grid-cols-2 gap-2.5">
                {Array.from({ length: 6 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="overflow-hidden rounded-xl border border-[#FFFFFF]/15 bg-[#111214]"
                  >
                    <div
                      className={`aspect-[3/4] w-full ${styles.atelierImgShimmer}`}
                    />
                    <div className="space-y-1.5 p-2">
                      <div className="h-2 w-1/2 rounded bg-[#27272A]" />
                      <div className="h-3 w-4/5 rounded bg-[#27272A]" />
                      <div className="h-2.5 w-2/5 rounded bg-[#27272A]" />
                    </div>
                  </div>
                ))}
              </div>
            ) : visibleCandidates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#FFFFFF]/25 bg-[#111214]/70 px-3 py-8 text-center">
                <p className="text-xs font-medium text-[#FFFFFF]">
                  Chưa tìm thấy sản phẩm phù hợp với bộ lọc hiện tại.
                </p>
                <p className="mt-1 text-[11px] text-[#E5E5E5]/65">
                  Thử đổi danh mục, bỏ lọc thương hiệu hoặc từ khóa tìm kiếm.
                </p>
                {hasActiveFilters ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="mt-3 cursor-pointer rounded-full border border-[#FFFFFF]/60 bg-[#18181B] px-3.5 py-1.5 text-[11px] font-medium text-[#FFFFFF] hover:bg-[#27272A]"
                  >
                    Xem toàn bộ tủ đồ
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2.5">
                  {candidatesPagination.pageItems.map((item) => {
                    const isWorn = wornProductIds.has(item.productId);
                    const isWishlisted = Boolean(
                      wishlistedProductIds?.has(item.productId),
                    );
                    const instant = isCandidateInstant(item);
                    const crossGenderTarget = resolveCrossGenderBadge(
                      item,
                      activeModelGender,
                    );
                    const pricing = getCandidatePricing(item);
                    const qty = getCandidateQty(item);
                    const inStock = qty > 0 && item.inStock !== false;
                    // Prioritize clean flat garment image for single-item wardrobe cards
                    const imgUrl = item.flatAssetUrl || item.imageUrl || null;
                    const targetPreviewUrl =
                      item.imageUrl || item.flatAssetUrl || null;
                    const brandLabel =
                      item.brandName?.trim() || 'TryVibe Fashion Store';
                    const isSelecting = selectingProductId === item.productId;
                    const isScanningCard =
                      scanningCardProductId === item.productId;

                    return (
                      <article
                        key={item.productId}
                        data-testid={`left-wardrobe-card-${item.productId}`}
                        onPointerEnter={() =>
                          onHoverPreload?.(targetPreviewUrl)
                        }
                        onPointerLeave={() => onCancelHoverPreload?.()}
                        className={`group relative flex min-w-0 flex-col overflow-hidden rounded-xl border transition-all duration-200 ${
                          isWorn || isScanningCard
                            ? 'border-[#FFFFFF] bg-[#27272A] ring-1 ring-[#FFFFFF]/45'
                            : 'border-[#FFFFFF]/18 bg-[#111214]/92 hover:border-[#FFFFFF]/65 hover:bg-[#18181B]'
                        }`}
                      >
                        {/* Top-right Wishlist Heart Button (sibling to main click target for valid HTML) */}
                        <button
                          type="button"
                          aria-label={
                            isWishlisted
                              ? `Bỏ yêu thích ${item.title}`
                              : `Lưu yêu thích ${item.title}`
                          }
                          aria-pressed={isWishlisted}
                          data-testid={`wardrobe-wishlist-btn-${item.productId}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void onToggleWishlist?.(item);
                          }}
                          className={`absolute top-1.5 right-1.5 z-10 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border text-xs transition-colors ${
                            isWishlisted
                              ? 'border-[#FFFFFF]/80 bg-[#C81E1E] text-[#FFFFFF]'
                              : 'border-[#FFFFFF]/25 bg-[#111214]/85 text-[#FFFFFF]/90 hover:border-[#FFFFFF] hover:text-[#FFFFFF]'
                          }`}
                        >
                          <span aria-hidden="true">
                            {isWishlisted ? '♥' : '♡'}
                          </span>
                        </button>

                        {/* Main Clickable Card Surface */}
                        <button
                          type="button"
                          disabled={isBusy || isSelecting}
                          onClick={() => {
                            void handleSelectCandidate(item);
                          }}
                          title={item.title}
                          className="flex min-w-0 flex-1 cursor-pointer flex-col text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#FFFFFF] disabled:opacity-60"
                        >
                          {/* 3:4 Product Image Stage */}
                          <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#F5F5F5]">
                            <SafeAtelierImage
                              src={imgUrl}
                              alt={item.title}
                              fallbackVariant="garment"
                              fallbackLabel={brandLabel}
                              className="h-full w-full"
                              imgClassName={`h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04] ${
                                item.flatAssetUrl ? 'object-center' : 'object-top'
                              }`}
                            />

                            {/* Phase 1 Card Laser Sweep Overlay */}
                            {isScanningCard ? (
                              <div
                                aria-hidden="true"
                                data-testid="card-laser-sweep-active"
                                className={styles.cardLaserSweep}
                              />
                            ) : null}

                            {/* Top-left Micro-Badges: Tier Speed (⚡ Đổi tức thì / ✦ Thử AI) + Cross-Gender */}
                            <div className="pointer-events-none absolute top-1.5 left-1.5 z-[2] flex max-w-[calc(100%-34px)] flex-wrap items-center gap-1">
                              <span
                                data-testid={
                                  instant
                                    ? 'wardrobe-instant-badge'
                                    : 'wardrobe-ai-badge'
                                }
                                title={
                                  instant
                                    ? 'Đổi trang phục mượt tức thì trên người mẫu 3D'
                                    : 'AI may đo tổ hợp mới trên người mẫu'
                                }
                                className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[8.5px] font-semibold whitespace-nowrap ${
                                  instant
                                    ? 'border-[#FFFFFF]/75 bg-[#111214]/92 text-[#FFFFFF]'
                                    : 'border-[#FFFFFF]/45 bg-[#27272A]/92 text-[#FFFFFF]'
                                }`}
                              >
                                {instant ? '⚡ Đổi tức thì' : '✦ Thử AI'}
                              </span>

                              {crossGenderTarget === ModelGender.MALE ? (
                                <span className="inline-flex items-center rounded-full border border-[#FFFFFF]/30 bg-[#18181B]/94 px-1.5 py-0.5 text-[8.5px] font-semibold whitespace-nowrap text-[#E5E5E5]">
                                  ♂ Mẫu Nam
                                </span>
                              ) : null}
                            </div>

                            {/* Bottom-left Worn / Companion Badge */}
                            {isWorn ? (
                              <span
                                data-testid="wardrobe-wearing-badge"
                                className="pointer-events-none absolute bottom-1.5 left-1.5 z-[2] rounded-full bg-[#FFFFFF] px-2 py-0.5 text-[9px] font-bold tracking-[0.06em] whitespace-nowrap text-[#111111] shadow-sm"
                              >
                                {item.outfitSlot === OutfitSlot.COMPANION ||
                                item.isCompanionOnly
                                  ? 'MANG KÈM'
                                  : 'ĐANG MẶC'}
                              </span>
                            ) : !inStock ? (
                              <span className="pointer-events-none absolute bottom-1.5 left-1.5 z-[2] rounded-full border border-[#C81E1E]/60 bg-[#111214]/88 px-1.5 py-0.5 text-[8.5px] font-semibold whitespace-nowrap text-[#FECACA]">
                                Tạm hết
                              </span>
                            ) : null}
                          </div>

                          {/* Card Info: Optional Multi-Brand -> 2-Line Title -> Price */}
                          <div className="flex flex-1 flex-col justify-between gap-1 p-2">
                            <div className="min-w-0">
                              {showBrandFilterAndLabels ? (
                                <span className="mb-0.5 block truncate text-[9.5px] font-medium tracking-[0.14em] text-[#A1A1AA] uppercase">
                                  {brandLabel}
                                </span>
                              ) : null}
                              <p className="line-clamp-2 text-[11.5px] leading-snug font-medium text-[#FFFFFF]">
                                {item.title}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-baseline gap-1">
                              <span className="font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                                {FORMAT_VND(pricing.effectiveVnd)}
                              </span>
                              {pricing.hasDiscount ? (
                                <>
                                  <span className="font-mono text-[9.5px] line-through whitespace-nowrap tabular-nums text-[#E5E5E5]/45">
                                    {FORMAT_VND(pricing.baseVnd)}
                                  </span>
                                  {pricing.flashSaleActive ? (
                                    <span className="rounded bg-[#C81E1E] px-1 py-0.25 font-mono text-[8.5px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                                      -{pricing.discountPct}%
                                    </span>
                                  ) : null}
                                </>
                              ) : null}
                            </div>
                          </div>
                        </button>
                      </article>
                    );
                  })}
                </div>

                <PaginationBar
                  page={candidatesPagination.page}
                  totalPages={candidatesPagination.totalPages}
                  totalItems={candidatesPagination.totalItems}
                  pageSize={candidatesPagination.pageSize}
                  onPageChange={candidatesPagination.setPage}
                  onPageSizeChange={candidatesPagination.setPageSize}
                  pageSizeOptions={WARDROBE_PAGE_SIZE_OPTIONS}
                  itemLabel="sản phẩm"
                  scrollTargetRef={gridTopAnchorRef}
                  tone="dark"
                  compact
                  alwaysShow
                  ariaLabel="Phân trang gợi ý trang phục"
                  testId="left-wardrobe-pagination"
                />
              </>
            )}
          </div>
        )}
        </div>
      </div>
    </aside>
  );
}
