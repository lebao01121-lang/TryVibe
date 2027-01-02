'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COLOR_FAMILY_CATALOG,
  DEFAULT_YAME_NON_BRANDED_LINE_ID,
  DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
  DEFAULT_YAME_THE_CEO_LINE_ID,
  DEFAULT_YAME_Y2010_LINE_ID,
  GenderAffinity,
  ModelGender,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  OutfitSlot,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  isModelStylingAbortError,
  isModelStylingApiError,
  type StorefrontWardrobeCandidateDto,
  type StorefrontWardrobeCandidatesQuery,
  type StorefrontWardrobeCandidatesResponseDto,
} from './storefront-model-styling-api';

export interface WardrobeProductLineOption {
  id: string;
  label: string;
}

export interface WardrobeSlotPickerProps {
  open: boolean;
  targetSlot: OutfitSlot | null;
  activeModelGender: ModelGender;
  activeProductIdInSlot?: string | null;
  initialInStockOnly?: boolean;
  productLineOptions?: readonly WardrobeProductLineOption[];
  loadWardrobeCandidates: (
    query?: StorefrontWardrobeCandidatesQuery,
    signal?: AbortSignal,
  ) => Promise<StorefrontWardrobeCandidatesResponseDto>;
  onSelectCandidate: (
    slot: OutfitSlot,
    candidate: StorefrontWardrobeCandidateDto,
  ) => void | Promise<void>;
  onClose: () => void;
  className?: string;
}

type WardrobeGenderFilter = 'ALL' | GenderAffinity;

const GENDER_FILTER_OPTIONS: ReadonlyArray<{
  key: WardrobeGenderFilter;
  label: string;
}> = [
  { key: 'ALL', label: 'Tất cả' },
  { key: GenderAffinity.MALE, label: 'Đồ Nam' },
  { key: GenderAffinity.UNISEX, label: 'Unisex' },
] as const;

const SLOT_PICKER_TITLE_VI: Readonly<Record<OutfitSlot, string>> = {
  [OutfitSlot.ONE_PIECE]: 'Set phối đồng bộ Nam',
  [OutfitSlot.HEADWEAR]: 'Nón & Mũ Nam',
  [OutfitSlot.TOP]: 'Áo trên Nam',
  [OutfitSlot.BOTTOM]: 'Quần Nam',
  [OutfitSlot.OUTERWEAR]: 'Áo khoác Nam',
  [OutfitSlot.SOCKS]: 'Tất & Vớ Nam',
  [OutfitSlot.FOOTWEAR]: 'Giày & Dép Nam',
  [OutfitSlot.ACCESSORY]: 'Túi, Balo & Thắt lưng',
  [OutfitSlot.COMPANION]: 'Nước hoa & Đồ mang kèm',
};

const DEFAULT_PRODUCT_LINE_OPTIONS: readonly WardrobeProductLineOption[] = [
  { id: DEFAULT_YAME_NON_BRANDED_LINE_ID, label: 'Non Branded · Gu Đơn Giản' },
  { id: DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID, label: 'Seventy Seven · Cool Touch' },
  { id: DEFAULT_YAME_THE_CEO_LINE_ID, label: 'The CEO · Lịch Lãm' },
  { id: DEFAULT_YAME_Y2010_LINE_ID, label: 'Y2010 · Giày, Nước hoa & Phụ kiện' },
];

const SEARCH_DEBOUNCE_MS = 280;
const WARDROBE_PAGE_SIZE_OPTIONS = [12, 24, 48] as const;

function getCandidateQty(candidate: StorefrontWardrobeCandidateDto): number {
  if (typeof candidate.availableQty === 'number' && Number.isFinite(candidate.availableQty)) {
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

interface CandidateFlashSaleExt {
  flashSaleActive?: boolean;
  flashSalePriceVnd?: number | null;
  flashQuotaRemaining?: number | null;
  discountPct?: number | null;
}

function getCandidateEffectivePrice(
  candidate: StorefrontWardrobeCandidateDto,
): {
  effectiveVnd: number;
  baseVnd: number;
  hasDiscount: boolean;
  discountPct: number;
  flashSaleActive: boolean;
  flashQuotaRemaining: number | null;
} {
  const candidateExt = candidate as StorefrontWardrobeCandidateDto &
    CandidateFlashSaleExt;
  const flashSku = candidate.skus?.find(
    (sku) =>
      (sku as CandidateFlashSaleExt).flashSaleActive === true &&
      sku.availableQty > 0,
  ) as (CandidateFlashSaleExt & { basePriceVnd?: number }) | undefined;

  const flashSaleActive = Boolean(
    candidateExt.flashSaleActive === true || flashSku?.flashSaleActive === true,
  );
  const rawFlashPrice =
    candidateExt.flashSaleActive === true &&
    typeof candidateExt.flashSalePriceVnd === 'number' &&
    Number.isFinite(candidateExt.flashSalePriceVnd) &&
    candidateExt.flashSalePriceVnd > 0
      ? Math.round(candidateExt.flashSalePriceVnd)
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
    typeof candidate.salePriceVnd === 'number' && Number.isFinite(candidate.salePriceVnd)
      ? Math.max(0, Math.round(candidate.salePriceVnd))
      : null;

  const effectiveVnd =
    flashSaleActive && rawFlashPrice !== null
      ? rawFlashPrice
      : rawSale !== null && rawSale > 0 && rawSale < baseVnd
        ? rawSale
        : baseVnd;
  const hasDiscount = effectiveVnd > 0 && baseVnd > 0 && effectiveVnd < baseVnd;
  const discountPct = hasDiscount
    ? Math.max(
        1,
        Math.round(((baseVnd - effectiveVnd) / Math.max(1, baseVnd)) * 100),
      )
    : 0;
  const rawQuota =
    typeof candidateExt.flashQuotaRemaining === 'number' &&
    Number.isFinite(candidateExt.flashQuotaRemaining)
      ? Math.max(0, Math.floor(candidateExt.flashQuotaRemaining))
      : typeof flashSku?.flashQuotaRemaining === 'number' &&
          Number.isFinite(flashSku.flashQuotaRemaining)
        ? Math.max(0, Math.floor(flashSku.flashQuotaRemaining))
        : null;

  return {
    effectiveVnd,
    baseVnd,
    hasDiscount,
    discountPct,
    flashSaleActive,
    flashQuotaRemaining: rawQuota,
  };
}

function isCandidateInstant(
  candidate: StorefrontWardrobeCandidateDto,
  targetSlot: OutfitSlot,
): boolean {
  return Boolean(
    candidate.isInstantPrebaked === true ||
      candidate.isPrebakedWithActiveModel === true ||
      NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(targetSlot) ||
      NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(candidate.outfitSlot),
  );
}

function resolveGenderSwitchBadgeTarget(
  candidate: StorefrontWardrobeCandidateDto,
  activeModelGender: ModelGender,
): ModelGender | null {
  if (candidate.triggersGenderSwitchTo === ModelGender.MALE) {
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

interface CandidateCardProps {
  candidate: StorefrontWardrobeCandidateDto;
  targetSlot: OutfitSlot;
  activeModelGender: ModelGender;
  isCurrentlyWorn: boolean;
  isSelecting: boolean;
  testId: string;
  onSelect: (candidate: StorefrontWardrobeCandidateDto) => void;
}

function WardrobeCandidateCard({
  candidate,
  targetSlot,
  activeModelGender,
  isCurrentlyWorn,
  isSelecting,
  testId,
  onSelect,
}: CandidateCardProps) {
  const instant = isCandidateInstant(candidate, targetSlot);
  const switchToGender = resolveGenderSwitchBadgeTarget(
    candidate,
    activeModelGender,
  );
  const qty = getCandidateQty(candidate);
  const inStock = qty > 0 && candidate.inStock !== false;
  const pricing = getCandidateEffectivePrice(candidate);
  const imgUrl = normalizeMediaUrl(
    candidate.imageUrl || candidate.flatAssetUrl || null,
  );

  return (
    <button
      type="button"
      disabled={isSelecting}
      data-testid={testId}
      onClick={() => onSelect(candidate)}
      title={candidate.title}
      className={`group flex min-w-0 flex-col overflow-hidden rounded-xl border text-left transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFFFFF] disabled:opacity-60 ${
        isCurrentlyWorn
          ? 'border-[#FFFFFF] bg-[#27272A] ring-1 ring-[#FFFFFF]/50'
          : 'border-[#27272A] bg-[#18181B] hover:border-[#FFFFFF] hover:bg-[#27272A]'
      }`}
    >
      <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#111214]">
        {imgUrl ? (
          <img
            src={imgUrl}
            alt={candidate.title}
            loading="lazy"
            className="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.04]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[11px] text-[#D4D4D8]/45">
            TryVibe
          </div>
        )}

        {/* Speed Badge: Tier 1/3 Instant vs Tier 2 AI */}
        <span
          className={`absolute top-1.5 left-1.5 inline-flex items-center rounded-full border px-1.5 py-0.5 text-[9px] font-semibold whitespace-nowrap ${
            instant
              ? 'border-[#FFFFFF]/60 bg-[#111214]/92 text-[#FFFFFF]'
              : 'border-[#FFFFFF]/45 bg-[#27272A]/92 text-[#FFFFFF]/90'
          }`}
        >
          {instant ? '⚡ Hiện tức thì' : '✦ AI Phối mới'}
        </span>

        {/* Live Flash Sale Badge */}
        {pricing.flashSaleActive ? (
          <span
            data-testid={`wardrobe-flash-sale-badge-${candidate.productId}`}
            className="absolute bottom-1.5 left-1.5 inline-flex items-center gap-0.5 rounded-full border border-[#C81E1E] bg-[#C81E1E] px-1.5 py-0.5 text-[9px] font-bold tracking-wide whitespace-nowrap text-[#FFFFFF] shadow-sm"
          >
            ⚡ FLASH SALE
          </span>
        ) : null}

        {/* Male studio model badge */}
        {switchToGender === ModelGender.MALE ? (
          <span className="absolute right-1.5 bottom-1.5 inline-flex items-center rounded-full border border-[#FFFFFF]/30 bg-[#18181B]/94 px-1.5 py-0.5 text-[9px] font-semibold whitespace-nowrap text-[#E5E5E5]">
            ♂ Mẫu Nam Studio
          </span>
        ) : null}

        {isCurrentlyWorn ? (
          <span className="absolute top-1.5 right-1.5 rounded-full bg-[#FFFFFF] px-1.5 py-0.5 text-[9px] font-semibold whitespace-nowrap text-[#111111]">
            {candidate.outfitSlot === OutfitSlot.COMPANION ||
            candidate.isCompanionOnly
              ? 'Mang kèm'
              : 'Đang mặc'}
          </span>
        ) : null}
      </div>

      <div className="flex flex-1 flex-col justify-between gap-1 p-2">
        <div className="min-w-0">
          <p className="truncate text-[11px] font-medium text-[#FFFFFF]">
            {candidate.title}
          </p>
          <div className="mt-0.5 flex items-center justify-between gap-1">
            <span className="truncate text-[10px] text-[#D4D4D8]/65">
              {candidate.colorName || candidate.categoryName}
            </span>
            <span
              className={`shrink-0 text-[10px] whitespace-nowrap tabular-nums ${
                inStock ? 'text-[#4ADE80]' : 'text-[#FECACA]'
              }`}
            >
              {inStock ? `Còn ${qty}` : 'Hết hàng'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-baseline gap-1">
          <span className="font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
            {FORMAT_VND(pricing.effectiveVnd)}
          </span>
          {pricing.hasDiscount ? (
            <>
              <span className="font-mono text-[10px] line-through whitespace-nowrap tabular-nums text-[#D4D4D8]/50">
                {FORMAT_VND(pricing.baseVnd)}
              </span>
              {pricing.flashSaleActive ? (
                <span className="rounded bg-[#C81E1E] px-1 py-0.25 font-mono text-[9px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                  -{pricing.discountPct}%
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        {pricing.flashSaleActive &&
        pricing.flashQuotaRemaining !== null &&
        pricing.flashQuotaRemaining > 0 &&
        pricing.flashQuotaRemaining <= 5 ? (
          <span className="font-mono text-[9px] whitespace-nowrap tabular-nums text-[#E5E5E5]">
            Còn {pricing.flashQuotaRemaining} suất ưu đãi
          </span>
        ) : null}
      </div>
    </button>
  );
}

export function WardrobeSlotPicker({
  open,
  targetSlot,
  activeModelGender,
  activeProductIdInSlot = null,
  initialInStockOnly = false,
  productLineOptions,
  loadWardrobeCandidates,
  onSelectCandidate,
  onClose,
  className = '',
}: WardrobeSlotPickerProps) {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [genderFilter, setGenderFilter] = useState<WardrobeGenderFilter>('ALL');
  const [colorFamily, setColorFamily] = useState('');
  const [productLineId, setProductLineId] = useState('');
  const [inStockOnly, setInStockOnly] = useState(initialInStockOnly);

  const [candidates, setCandidates] = useState<StorefrontWardrobeCandidateDto[]>(
    [],
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectingProductId, setSelectingProductId] = useState<string | null>(
    null,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  const catalogTopRef = useRef<HTMLDivElement | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);

  // Reset filters cleanly whenever picker opens for a slot or switches slots
  useEffect(() => {
    if (!open || !targetSlot) return;
    setSearchInput('');
    setDebouncedQuery('');
    setGenderFilter('ALL');
    setColorFamily('');
    setProductLineId('');
    setInStockOnly(initialInStockOnly);
  }, [open, targetSlot, initialInStockOnly]);

  // Debounce search query cleanly (cleanup timer on change/unmount)
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Close on Escape key
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  // Fetch wardrobe candidates with AbortController cleanup
  useEffect(() => {
    if (!open || !targetSlot) {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      return;
    }

    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;

    let isCurrent = true;
    setIsLoading(true);
    setError(null);

    const run = async () => {
      try {
        const baseQuery: StorefrontWardrobeCandidatesQuery = {
          slot: targetSlot,
          genderAffinity: genderFilter,
          ...(debouncedQuery ? { q: debouncedQuery } : {}),
          ...(colorFamily ? { colorFamily } : {}),
          ...(productLineId ? { productLineId } : {}),
          ...(inStockOnly ? { inStockOnly: true } : {}),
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
          setError(
            isModelStylingApiError(err)
              ? err.message
              : 'Không thể tải danh sách trang phục từ tủ đồ.',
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
    open,
    targetSlot,
    debouncedQuery,
    genderFilter,
    colorFamily,
    productLineId,
    inStockOnly,
    reloadNonce,
    loadWardrobeCandidates,
  ]);

  const mergedLineOptions = useMemo(() => {
    const byId = new Map<string, WardrobeProductLineOption>();
    for (const opt of productLineOptions ?? DEFAULT_PRODUCT_LINE_OPTIONS) {
      byId.set(opt.id, opt);
    }
    for (const item of candidates) {
      const lineId = item.productLineId?.trim();
      if (lineId && !byId.has(lineId)) {
        byId.set(lineId, {
          id: lineId,
          label: `Dòng ${lineId.slice(0, 8)}`,
        });
      }
    }
    return Array.from(byId.values());
  }, [candidates, productLineOptions]);

  // Apply strict client-side in-stock safeguard on top of server filter
  const visibleCandidates = useMemo(() => {
    if (!inStockOnly) return candidates;
    return candidates.filter(
      (item) => getCandidateQty(item) > 0 && item.inStock !== false,
    );
  }, [candidates, inStockOnly]);

  const instantCandidates = useMemo(() => {
    if (!targetSlot) return [];
    return visibleCandidates.filter((item) =>
      isCandidateInstant(item, targetSlot),
    );
  }, [visibleCandidates, targetSlot]);

  const catalogPagination = usePagination(visibleCandidates, {
    initialPageSize: 12,
    resetDeps: [
      targetSlot,
      debouncedQuery,
      genderFilter,
      colorFamily,
      productLineId,
      inStockOnly,
    ],
  });

  const handleSelect = useCallback(
    async (candidate: StorefrontWardrobeCandidateDto) => {
      if (!targetSlot) return;
      setSelectingProductId(candidate.productId);
      try {
        await onSelectCandidate(targetSlot, candidate);
      } finally {
        setSelectingProductId(null);
      }
    },
    [onSelectCandidate, targetSlot],
  );

  const hasActiveFilters = Boolean(
    searchInput.trim() ||
      genderFilter !== 'ALL' ||
      colorFamily ||
      productLineId ||
      inStockOnly,
  );

  const handleResetFilters = useCallback(() => {
    setSearchInput('');
    setDebouncedQuery('');
    setGenderFilter('ALL');
    setColorFamily('');
    setProductLineId('');
    setInStockOnly(false);
  }, []);

  if (!open || !targetSlot) {
    return null;
  }

  return (
    <div
      data-testid="wardrobe-slot-picker-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className={`fixed inset-0 z-50 flex items-end bg-black/70 backdrop-blur-xs lg:static lg:inset-auto lg:z-auto lg:block lg:bg-transparent lg:backdrop-blur-none ${className}`}
    >
      <section
        role="region"
        aria-label={`Chọn trang phục cho ${SLOT_PICKER_TITLE_VI[targetSlot]}`}
        data-testid="wardrobe-slot-picker"
        className="flex max-h-[88dvh] w-full min-w-0 flex-col overflow-hidden rounded-t-3xl border-t border-[#FFFFFF]/45 bg-[#111214] shadow-[0_-18px_50px_rgba(0,0,0,0.75)] lg:max-h-none lg:rounded-2xl lg:border lg:border-[#FFFFFF]/40 lg:shadow-[0_14px_36px_-18px_rgba(0,0,0,0.75)]"
      >
        {/* Mobile grab handle */}
        <div className="flex justify-center pt-2 pb-1 lg:hidden">
          <span
            aria-hidden="true"
            className="h-1 w-10 rounded-full bg-[#FFFFFF]/30"
          />
        </div>

        {/* Picker Header */}
        <div className="flex items-start justify-between gap-2 border-b border-[#27272A] px-3.5 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                data-testid="wardrobe-picker-back-btn"
                className="inline-flex items-center gap-1 rounded-full border border-[#FFFFFF]/40 bg-[#18181B] px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#27272A]"
              >
                ← Đang mặc
              </button>
              <h2 className="truncate font-serif text-[16px] font-semibold text-[#FFFFFF]">
                Đổi {SLOT_PICKER_TITLE_VI[targetSlot]}
              </h2>
            </div>
            <p className="mt-1 truncate text-[11px] text-[#D4D4D8]/75">
              Tự do phối Đồ Nam &amp; Unisex trên Người mẫu Nam Studio
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng ngăn đổi món"
            data-testid="wardrobe-picker-close-btn"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#27272A] bg-[#18181B] text-sm text-[#D4D4D8] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
          >
            ×
          </button>
        </div>

        {/* Sticky Filter Bar */}
        <div className="space-y-2.5 border-b border-[#27272A] bg-[#18181B] px-3.5 py-3">
          {/* Search Input */}
          <div className="relative">
            <input
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={`Tìm ${SLOT_PICKER_TITLE_VI[targetSlot].toLowerCase()} theo tên, chất liệu, màu sắc...`}
              aria-label="Tìm sản phẩm trong tủ đồ"
              data-testid="wardrobe-picker-search-input"
              className="w-full rounded-xl border border-[#27272A] bg-[#18181B] py-2 pr-8 pl-3 text-xs text-[#FFFFFF] placeholder-[#D4D4D8]/45 outline-none transition-colors focus:border-[#FFFFFF]"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Xóa từ khóa tìm kiếm"
                onClick={() => setSearchInput('')}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full px-1.5 py-0.5 text-xs text-[#D4D4D8]/70 hover:text-[#FFFFFF]"
              >
                ×
              </button>
            ) : null}
          </div>

          {/* Cross-Gender Filter Pills */}
          <div
            role="tablist"
            aria-label="Lọc giới tính trang phục"
            className="flex flex-wrap items-center gap-1.5"
          >
            {GENDER_FILTER_OPTIONS.map((option) => {
              const active = genderFilter === option.key;
              return (
                <button
                  key={option.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`wardrobe-gender-filter-${option.key}`}
                  onClick={() => setGenderFilter(option.key)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111] font-semibold'
                      : 'border-[#27272A] bg-[#18181B] text-[#D4D4D8] hover:border-[#FFFFFF]/70 hover:text-[#FFFFFF]'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          {/* Color Family, Product Line & In-Stock Toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Lọc theo tông màu"
              data-testid="wardrobe-color-filter"
              value={colorFamily}
              onChange={(event) => setColorFamily(event.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[#27272A] bg-[#18181B] px-2.5 py-1.5 text-[11px] text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
            >
              <option value="">Tất cả màu sắc</option>
              {COLOR_FAMILY_CATALOG.map((entry) => (
                <option key={entry.slug} value={entry.slug}>
                  Màu {entry.label}
                </option>
              ))}
            </select>

            <select
              aria-label="Lọc theo dòng sản phẩm"
              data-testid="wardrobe-line-filter"
              value={productLineId}
              onChange={(event) => setProductLineId(event.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[#27272A] bg-[#18181B] px-2.5 py-1.5 text-[11px] text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
            >
              <option value="">Tất cả dòng thiết kế</option>
              {mergedLineOptions.map((line) => (
                <option key={line.id} value={line.id}>
                  {line.label}
                </option>
              ))}
            </select>

            <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[#27272A] bg-[#18181B] px-2.5 py-1.5 text-[11px] whitespace-nowrap text-[#FFFFFF]">
              <input
                type="checkbox"
                checked={inStockOnly}
                onChange={(event) => setInStockOnly(event.target.checked)}
                data-testid="wardrobe-instock-toggle"
                className="h-3.5 w-3.5 rounded border-[#FFFFFF]/60 bg-[#111214] accent-[#FFFFFF]"
              />
              <span>Chỉ hiện còn hàng</span>
            </label>

            {hasActiveFilters ? (
              <button
                type="button"
                onClick={handleResetFilters}
                className="text-[11px] whitespace-nowrap text-[#FFFFFF] underline-offset-2 hover:underline"
              >
                Xóa lọc
              </button>
            ) : null}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3">
          {error ? (
            <div className="rounded-xl border border-[#C81E1E]/55 bg-[#C81E1E]/18 p-3 text-xs text-[#FECACA]">
              <p>{error}</p>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="mt-2 rounded-full border border-[#FFFFFF]/50 bg-[#111214] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] hover:border-[#FFFFFF]"
              >
                Thử tải lại
              </button>
            </div>
          ) : isLoading ? (
            <div
              aria-busy="true"
              className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3"
            >
              {Array.from({ length: 6 }).map((_, idx) => (
                <div
                  key={idx}
                  className="animate-pulse overflow-hidden rounded-xl border border-[#27272A] bg-[#18181B]"
                >
                  <div className="aspect-[3/4] w-full bg-[#27272A]" />
                  <div className="space-y-1.5 p-2">
                    <div className="h-3 w-4/5 rounded bg-[#27272A]" />
                    <div className="h-2.5 w-1/2 rounded bg-[#27272A]" />
                  </div>
                </div>
              ))}
            </div>
          ) : visibleCandidates.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#27272A] bg-[#18181B]/65 px-4 py-8 text-center">
              <p className="text-xs font-medium text-[#FFFFFF]">
                Không tìm thấy thiết kế phù hợp với bộ lọc hiện tại.
              </p>
              <p className="mt-1 text-[11px] text-[#D4D4D8]/70">
                Thử nới lỏng bộ lọc màu sắc, dòng sản phẩm hoặc giới tính để xem thêm lựa chọn.
              </p>
              {hasActiveFilters ? (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="mt-3 rounded-full border border-[#FFFFFF]/60 bg-[#111214] px-3.5 py-1.5 text-[11px] font-medium text-[#FFFFFF] hover:bg-[#27272A]"
                >
                  Xem toàn bộ tủ đồ
                </button>
              ) : null}
            </div>
          ) : (
            <>
              {/* Section 1: Instant Prebaked / Tier 3 Accessory Recommendations */}
              {instantCandidates.length > 0 ? (
                <div
                  data-testid="wardrobe-instant-section"
                  className="rounded-xl border border-[#FFFFFF]/35 bg-[#18181B]/65 p-2.5"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="text-[12px] font-semibold text-[#FFFFFF]">
                      ⚡ Gợi ý ăn ý nhất (Hiện tức thì)
                    </h3>
                    <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-[#D4D4D8]/80">
                      {instantCandidates.length.toLocaleString('vi-VN')} mẫu
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3">
                    {instantCandidates.slice(0, 6).map((candidate) => (
                      <WardrobeCandidateCard
                        key={`instant-${candidate.productId}`}
                        candidate={candidate}
                        targetSlot={targetSlot}
                        activeModelGender={activeModelGender}
                        isCurrentlyWorn={
                          activeProductIdInSlot === candidate.productId
                        }
                        isSelecting={selectingProductId === candidate.productId}
                        testId={`wardrobe-instant-card-${candidate.productId}`}
                        onSelect={handleSelect}
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Section 2: Full Shop Wardrobe (Paginated with usePagination + PaginationBar) */}
              <div
                ref={catalogTopRef}
                data-testid="wardrobe-catalog-section"
                className="min-w-0"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-[12px] font-semibold tracking-[0.02em] text-[#FFFFFF]">
                    Toàn bộ Tủ đồ Shop
                  </h3>
                  <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-[#D4D4D8]/75">
                    {catalogPagination.totalItems.toLocaleString('vi-VN')} sản phẩm
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3">
                  {catalogPagination.pageItems.map((candidate) => (
                    <WardrobeCandidateCard
                      key={candidate.productId}
                      candidate={candidate}
                      targetSlot={targetSlot}
                      activeModelGender={activeModelGender}
                      isCurrentlyWorn={
                        activeProductIdInSlot === candidate.productId
                      }
                      isSelecting={selectingProductId === candidate.productId}
                      testId={`wardrobe-candidate-card-${candidate.productId}`}
                      onSelect={handleSelect}
                    />
                  ))}
                </div>

                <PaginationBar
                  page={catalogPagination.page}
                  totalPages={catalogPagination.totalPages}
                  totalItems={catalogPagination.totalItems}
                  pageSize={catalogPagination.pageSize}
                  onPageChange={catalogPagination.setPage}
                  onPageSizeChange={catalogPagination.setPageSize}
                  pageSizeOptions={WARDROBE_PAGE_SIZE_OPTIONS}
                  itemLabel="sản phẩm"
                  scrollTargetRef={catalogTopRef}
                  tone="dark"
                  compact
                  alwaysShow
                  ariaLabel="Phân trang toàn bộ tủ đồ shop"
                  testId="wardrobe-catalog-pagination"
                />
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
