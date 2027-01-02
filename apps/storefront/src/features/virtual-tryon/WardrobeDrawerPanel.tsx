'use client';

import { useRef, type Dispatch, type SetStateAction } from 'react';
import {
  TryOnMode,
  type AddOutfitBundleRequestDto,
  type CatalogSuggestionItem,
  type ParsedGarmentLayer,
  type ProductSpuDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import {
  AnatomicalFitVisualizer,
  BODY_FIT_PREFERENCE_OPTIONS,
  isCanonicalSizeCode,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import { MirrorGarmentDropZone } from './MirrorGarmentDropZone';
import type { OutfitTryOnPayload } from './outfit-tryon-bridge';
import {
  attachTryVibeGarmentDragData,
  type TryOnDragGarmentPayload,
  type TryOnGarmentSlot,
} from './vton';
import {
  CATEGORY_FILTER_OPTIONS,
  FIT_BADGE_LABELS,
  SLOT_LABELS,
  inferGarmentSlot,
  type ActiveGarmentSpec,
  type CANONICAL_SIZES,
  type WardrobeSourceTab,
} from './vton/virtual-tryon-modal-helpers';

export interface WardrobeDrawerPanelProps {
  tryOnMode: TryOnMode;
  activeGarmentSpecs: readonly ActiveGarmentSpec[];
  focusedSpec: ActiveGarmentSpec | null;
  lineContext: TryOnLineContext | null;
  lineScopedProducts: readonly ProductSpuDto[];
  isLineFilterActive: boolean;
  wardrobeSource: WardrobeSourceTab;
  cartProducts: readonly ProductSpuDto[];
  studioProducts: readonly ProductSpuDto[];
  allProducts: readonly ProductSpuDto[];
  slotFilter: 'ALL' | TryOnGarmentSlot;
  guestHeaders: Record<string, string>;
  displayedWardrobeProducts: readonly ProductSpuDto[];
  activeProductIds: ReadonlySet<string>;
  focusedProduct: ProductSpuDto | null;
  focusedVariant: ProductSpuDto['variants'][number] | null | undefined;
  focusedVariantIdx: number;
  availableSizes: ReadonlyArray<{
    sizeCode: (typeof CANONICAL_SIZES)[number];
    inStock: boolean;
  }>;
  showMeasureEditor: boolean;
  setShowMeasureEditor: Dispatch<SetStateAction<boolean>>;
  editHeightCm: number;
  setEditHeightCm: Dispatch<SetStateAction<number>>;
  editWeightKg: number;
  setEditWeightKg: Dispatch<SetStateAction<number>>;
  editShowOptional3: boolean;
  setEditShowOptional3: Dispatch<SetStateAction<boolean>>;
  editBustCm: string;
  setEditBustCm: Dispatch<SetStateAction<string>>;
  editWaistCm: string;
  setEditWaistCm: Dispatch<SetStateAction<string>>;
  editHipCm: string;
  setEditHipCm: Dispatch<SetStateAction<string>>;
  editFitPref: BodyProfileFitPreference;
  setEditFitPref: Dispatch<SetStateAction<BodyProfileFitPreference>>;
  sizeRecLoading: boolean;
  showFitVisualizer: boolean;
  setShowFitVisualizer: Dispatch<SetStateAction<boolean>>;
  bodyProfile: SharedBodyProfileV1 | null;
  sizeRecommendation: ExtendedSizeRecommendResponse | null;
  recommendedSizeLabel: CanonicalSizeCode | null;
  recommendedFitLabel: string | null;
  selectedSizeCode: string;
  setSelectedSizeCode: Dispatch<SetStateAction<string>>;
  outfitCompanionAccessories: OutfitTryOnPayload['companionAccessories'];
  selectedAccessoriesMap: Record<string, boolean>;
  hasMultiGarmentPayload: boolean;
  multiGarmentBundleRequest: AddOutfitBundleRequestDto | null;
  hasValidAiResult: boolean;
  multiGarmentBundleTotalVnd: number;
  addingFullOutfitBundle: boolean;
  formattedPrice: string;
  addingToCart: boolean;
  ctaLabel: string;
  cartNotice: string | null;
  handleSwitchTryOnMode: (nextMode: TryOnMode) => void;
  setFocusedSlot: Dispatch<SetStateAction<TryOnGarmentSlot>>;
  handleRemoveSlot: (slot: TryOnGarmentSlot) => void;
  setLineFilterDismissed: Dispatch<SetStateAction<boolean>>;
  setWardrobeSource: Dispatch<SetStateAction<WardrobeSourceTab>>;
  setSlotFilter: Dispatch<SetStateAction<'ALL' | TryOnGarmentSlot>>;
  handleApplyEntireStudioOutfit: () => void;
  handleGarmentPayloadDrop: (payload: TryOnDragGarmentPayload) => void;
  handleSelectParsedSuggestion: (
    suggestion: CatalogSuggestionItem,
    layer: ParsedGarmentLayer,
  ) => void;
  onOpenCameraScanner: () => void;
  handleWearProduct: (product: ProductSpuDto) => void;
  handleSaveMeasurementsInline: () => Promise<void>;
  handleSelectColorSwatch: (variantIdx: number) => void;
  handleToggleCompanionAccessory: (
    productId: string,
    availableQty: number,
  ) => void;
  handleAddFullOutfitBundleFromTryOn: () => Promise<void>;
  handleAddToBag: (overrideSpecs?: ActiveGarmentSpec[]) => Promise<void>;
}

export function WardrobeDrawerPanel({
  tryOnMode,
  activeGarmentSpecs,
  focusedSpec,
  lineContext,
  lineScopedProducts,
  isLineFilterActive,
  wardrobeSource,
  cartProducts,
  studioProducts,
  allProducts,
  slotFilter,
  guestHeaders,
  displayedWardrobeProducts,
  activeProductIds,
  focusedProduct,
  focusedVariant,
  focusedVariantIdx,
  availableSizes,
  showMeasureEditor,
  setShowMeasureEditor,
  editHeightCm,
  setEditHeightCm,
  editWeightKg,
  setEditWeightKg,
  editShowOptional3,
  setEditShowOptional3,
  editBustCm,
  setEditBustCm,
  editWaistCm,
  setEditWaistCm,
  editHipCm,
  setEditHipCm,
  editFitPref,
  setEditFitPref,
  sizeRecLoading,
  showFitVisualizer,
  setShowFitVisualizer,
  bodyProfile,
  sizeRecommendation,
  recommendedSizeLabel,
  recommendedFitLabel,
  selectedSizeCode,
  setSelectedSizeCode,
  outfitCompanionAccessories,
  selectedAccessoriesMap,
  hasMultiGarmentPayload,
  multiGarmentBundleRequest,
  hasValidAiResult,
  multiGarmentBundleTotalVnd,
  addingFullOutfitBundle,
  formattedPrice,
  addingToCart,
  ctaLabel,
  cartNotice,
  handleSwitchTryOnMode,
  setFocusedSlot,
  handleRemoveSlot,
  setLineFilterDismissed,
  setWardrobeSource,
  setSlotFilter,
  handleApplyEntireStudioOutfit,
  handleGarmentPayloadDrop,
  handleSelectParsedSuggestion,
  onOpenCameraScanner,
  handleWearProduct,
  handleSaveMeasurementsInline,
  handleSelectColorSwatch,
  handleToggleCompanionAccessory,
  handleAddFullOutfitBundleFromTryOn,
  handleAddToBag,
}: WardrobeDrawerPanelProps) {
  const wardrobeScrollRef = useRef<HTMLDivElement | null>(null);
  const wardrobePagination = usePagination(displayedWardrobeProducts, {
    initialPageSize: 12,
    resetDeps: [
      wardrobeSource,
      slotFilter,
      isLineFilterActive,
      lineContext?.productLineId ?? '',
    ],
  });

  return (
        <aside
          aria-label="Tủ đồ Atelier và đặt mua trực tiếp"
          className="flex min-h-0 flex-col overflow-hidden bg-[#18181B]"
        >
          {/* Top Pinned Wardrobe Controls (`shrink-0`) */}
          <div className="shrink-0 space-y-2 border-b border-[#27272A] px-4 pt-3 pb-2.5">
            {/* Row 1: Mode Switch (Thử 1 món | Phối cả bộ) + Active count */}
            <div className="flex items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Kiểu ướm thử"
                className="inline-flex rounded-full border border-[#27272A] bg-[#111214] p-0.5"
              >
                <button
                  type="button"
                  data-testid="tryon-mode-single"
                  aria-pressed={tryOnMode === TryOnMode.SINGLE}
                  onClick={() => handleSwitchTryOnMode(TryOnMode.SINGLE)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    tryOnMode === TryOnMode.SINGLE
                      ? 'bg-[#FFFFFF] text-[#111111]'
                      : 'text-[#E5E5E3]/75 hover:text-[#FFFFFF]'
                  }`}
                >
                  Thử 1 món
                </button>
                <button
                  type="button"
                  data-testid="tryon-mode-outfit"
                  aria-pressed={tryOnMode === TryOnMode.MIX_MATCH_OUTFIT}
                  onClick={() =>
                    handleSwitchTryOnMode(TryOnMode.MIX_MATCH_OUTFIT)
                  }
                  className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    tryOnMode === TryOnMode.MIX_MATCH_OUTFIT
                      ? 'bg-[#FFFFFF] text-[#111111]'
                      : 'text-[#E5E5E3]/75 hover:text-[#FFFFFF]'
                  }`}
                >
                  Phối cả bộ
                </button>
              </div>

              <span className="font-mono text-[10px] text-[#E5E5E3]/85">
                Đang chọn {activeGarmentSpecs.length} món
              </span>
            </div>

            {/* Active Outfit Slot Chips (when Phối cả bộ) */}
            {tryOnMode === TryOnMode.MIX_MATCH_OUTFIT &&
            activeGarmentSpecs.length > 0 ? (
              <div
                data-testid="tryon-active-slot-chips"
                className="flex flex-wrap gap-1.5"
              >
                {activeGarmentSpecs.map((spec) => {
                  const isFocused = focusedSpec?.slot === spec.slot;
                  return (
                    <div
                      key={spec.slot}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] transition-colors ${
                        isFocused
                          ? 'border-[#FFFFFF] bg-[#FFFFFF]/15 text-[#FFFFFF]'
                          : 'border-[#27272A] bg-[#18181B] text-[#E5E5E3]/82'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setFocusedSlot(spec.slot)}
                        className="max-w-[140px] cursor-pointer truncate text-left"
                      >
                        <strong className="font-medium">
                          {SLOT_LABELS[spec.slot]}:
                        </strong>{' '}
                        {spec.name}
                      </button>
                      {activeGarmentSpecs.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => handleRemoveSlot(spec.slot)}
                          aria-label={`Bỏ ${SLOT_LABELS[spec.slot]}`}
                          className="ml-0.5 cursor-pointer text-[#E5E5E3]/75 hover:text-white"
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {/* Product Line Context Gold Banner (when trying a full brand product line) */}
            {lineContext && lineScopedProducts.length > 0 ? (
              isLineFilterActive ? (
                <div
                  data-testid="tryon-line-context-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E5E5E3]/45 bg-[#18181B] px-3 py-2 text-[11px] text-[#FFFFFF]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[#FFFFFF]"
                      aria-hidden="true"
                    />
                    <span className="truncate font-medium">
                      Đang thử trọn dòng: {lineContext.productLineName} (
                      {lineScopedProducts.length} thiết kế)
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="tryon-line-show-all-btn"
                    onClick={() => setLineFilterDismissed(true)}
                    className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/85 px-2.5 py-0.5 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                  >
                    Xem tất cả thiết kế
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-[#27272A] bg-[#18181B] px-3 py-1.5 text-[10px] text-[#E5E5E3]/80">
                  <span className="truncate">
                    Đang xem toàn bộ Tủ Đồ Atelier
                  </span>
                  <button
                    type="button"
                    data-testid="tryon-line-refilter-btn"
                    onClick={() => {
                      setLineFilterDismissed(false);
                      setWardrobeSource('catalog');
                    }}
                    className="shrink-0 cursor-pointer text-[#FFFFFF] underline underline-offset-2 hover:text-white"
                  >
                    Lọc lại dòng {lineContext.productLineName}
                  </button>
                </div>
              )
            ) : null}

            {/* Row 2: Wardrobe Source Tabs (Trong Giỏ Hàng · Bộ Đang Phối · Tủ Đồ Atelier) */}
            <div
              role="tablist"
              aria-label="Nguồn tủ đồ"
              className="grid grid-cols-3 gap-1 rounded-xl border border-[#27272A] bg-[#111214] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'cart'}
                data-testid="wardrobe-source-cart"
                onClick={() => setWardrobeSource('cart')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'cart'
                    ? 'bg-[#FFFFFF] text-[#111111]'
                    : 'text-[#E5E5E3]/75 hover:text-[#FFFFFF]'
                }`}
              >
                Trong Giỏ Hàng ({cartProducts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'studio'}
                data-testid="wardrobe-source-studio"
                onClick={() => setWardrobeSource('studio')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'studio'
                    ? 'bg-[#FFFFFF] text-[#111111]'
                    : 'text-[#E5E5E3]/75 hover:text-[#FFFFFF]'
                }`}
              >
                Bộ Đang Phối ({studioProducts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'catalog'}
                data-testid="wardrobe-source-catalog"
                onClick={() => setWardrobeSource('catalog')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'catalog'
                    ? 'bg-[#FFFFFF] text-[#111111]'
                    : 'text-[#E5E5E3]/75 hover:text-[#FFFFFF]'
                }`}
              >
                Tủ Đồ Atelier ({allProducts.length})
              </button>
            </div>

            {/* Row 3: Category Quick Filters (Tất cả · Áo Nam · Quần Nam · Set phối · Áo khoác) */}
            {wardrobeSource === 'catalog' ? (
              <div className="flex flex-wrap gap-1">
                {CATEGORY_FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`wardrobe-filter-${opt.id.toLowerCase()}`}
                    aria-pressed={slotFilter === opt.id}
                    onClick={() => setSlotFilter(opt.id)}
                    className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] transition-colors ${
                      slotFilter === opt.id
                        ? 'border-[#E5E5E3]/45 bg-[#FFFFFF]/15 text-[#FFFFFF]'
                        : 'border-[#27272A] text-[#E5E5E3]/68 hover:text-[#FFFFFF]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : wardrobeSource === 'studio' && studioProducts.length >= 2 ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleApplyEntireStudioOutfit}
                  className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#18181B] px-3 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  Mặc cả bộ đang phối ({studioProducts.length} món)
                </button>
              </div>
            ) : null}
            {/* Stage 2 Anywear Garment Drop & Ctrl+V Multilayer Parser Zone */}
            <MirrorGarmentDropZone
              compact
              enableGlobalPaste={false}
              headers={guestHeaders}
              onGarmentPayloadDrop={(payload) =>
                handleGarmentPayloadDrop(payload)
              }
              onSelectCatalogSuggestion={handleSelectParsedSuggestion}
              onOpenCameraScanner={onOpenCameraScanner}
            />
          </div>

          {/* ONLY This Middle 3:4 Garment Grid Scrolls (`flex-1 min-h-0 overflow-y-auto`) */}
          <div
            ref={wardrobeScrollRef}
            data-testid="tryon-wardrobe-grid-scroll"
            data-lenis-prevent=""
            className="min-h-0 flex-1 overflow-y-auto px-4 py-2.5 [scrollbar-color:#3F3F46_transparent] [scrollbar-width:thin]"
          >
            {displayedWardrobeProducts.length === 0 ? (
              <div className="flex h-full min-h-[160px] flex-col items-center justify-center rounded-xl border border-dashed border-[#27272A] bg-[#111214]/70 px-4 py-6 text-center">
                <p className="text-xs text-[#E5E5E3]/72">
                  {wardrobeSource === 'cart'
                    ? 'Giỏ hàng hiện chưa có thiết kế nào.'
                    : 'Chưa có bộ phối nào được lưu từ Phòng Phối Đồ.'}
                </p>
                <button
                  type="button"
                  onClick={() => setWardrobeSource('catalog')}
                  className="mt-2.5 cursor-pointer rounded-full border border-[#E5E5E3]/45 px-3.5 py-1 text-[10px] tracking-[0.14em] uppercase text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  Mở Tủ Đồ Atelier
                </button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 min-[441px]:grid-cols-3 content-start gap-2">
                  {wardrobePagination.pageItems.map((product) => {
                  const isWorn = activeProductIds.has(product.id);
                  const primaryImg = getPrimaryVariantImage(product, 0);
                  const thumbUrl =
                    product.variants[0]?.lookbookMainUrl ||
                    primaryImg.lookbookUrl ||
                    product.variants[0]?.rackFrontUrl ||
                    product.variants[0]?.tryonFlatPreviewUrl ||
                    primaryImg.flatUrl;
                  const fitBadge =
                    FIT_BADGE_LABELS[product.fitType] ?? 'REGULAR';
                  const slot = inferGarmentSlot(product);

                  return (
                    <button
                      key={product.id}
                      type="button"
                      draggable
                      onDragStart={(event) => {
                        attachTryVibeGarmentDragData(event.dataTransfer, {
                          productId: product.id,
                          variantId: product.variants[0]?.id,
                          slug: product.slug,
                          name: product.name,
                          imageUrl: thumbUrl,
                          colorName: product.variants[0]?.colorName,
                          colorHex: product.variants[0]?.colorHex,
                          priceVnd: product.minPriceVnd,
                          slot,
                          garmentCategory: product.tryonGarmentCategory,
                        });
                      }}
                      data-testid={`wardrobe-card-${product.slug}`}
                      aria-pressed={isWorn}
                      onClick={() => handleWearProduct(product)}
                      className={`group flex cursor-pointer flex-col overflow-hidden rounded-xl border text-left transition-all ${
                        isWorn
                          ? 'border-[#FFFFFF] bg-[#27272A] ring-1 ring-[#FFFFFF]/75'
                          : 'border-[#27272A] bg-[#18181B] hover:border-[#FFFFFF]/70'
                      }`}
                    >
                      <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#F6F6F5]">
                        <img
                          src={thumbUrl}
                          alt={product.name}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
                        />
                        <span className="absolute top-1 left-1 rounded bg-[#18181B]/82 px-1.5 py-0.5 text-[8px] font-medium tracking-[0.1em] text-[#FFFFFF]">
                          {fitBadge}
                        </span>
                        {isWorn ? (
                          <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#FFFFFF] text-[9px] font-bold text-[#111111]">
                            ✓
                          </span>
                        ) : null}
                      </div>
                      <div className="p-1.5">
                        <p className="truncate text-[10.5px] font-medium text-[#FFFFFF]">
                          {product.name}
                        </p>
                        <p className="font-mono text-[9.5px] text-[#FFFFFF]">
                          {FORMAT_VND(product.minPriceVnd)}
                        </p>
                      </div>
                      </button>
                    );
                  })}
                </div>
                <PaginationBar
                  page={wardrobePagination.page}
                  totalPages={wardrobePagination.totalPages}
                  totalItems={wardrobePagination.totalItems}
                  pageSize={wardrobePagination.pageSize}
                  pageSizeOptions={[12, 24]}
                  itemLabel="thiết kế"
                  tone="dark"
                  compact
                  ariaLabel="Phân trang tủ đồ Phòng Thử Đồ AI"
                  onPageChange={(nextPage) => {
                    wardrobePagination.setPage(nextPage);
                    wardrobeScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  onPageSizeChange={(nextSize) => {
                    wardrobePagination.setPageSize(nextSize);
                    wardrobeScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                />
              </>
            )}
          </div>

          {/* Compact Variant & Size Panel (Pinned directly above Sticky CTA) */}
          {focusedProduct ? (
            <div className="relative shrink-0 space-y-2 border-t border-[#27272A] bg-[#18181B] px-4 py-2.5">
              {/* Inline Measurement Editor Popover (never pushes Buy CTA off-screen) */}
              {showMeasureEditor ? (
                <div
                  data-testid="tryon-measurements-popover"
                  className="absolute right-3 bottom-full left-3 z-30 mb-2 rounded-2xl border border-[#E5E5E3]/45 bg-[#18181B]/98 p-3.5 shadow-[0_24px_60px_-14px_rgba(0,0,0,0.9)] backdrop-blur-xl"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <p className="text-[10px] font-medium tracking-[0.18em] uppercase text-[#FFFFFF]">
                      ✦ Tính chuẩn Size trong 5 giây
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowMeasureEditor(false)}
                      className="cursor-pointer text-xs text-[#E5E5E3]/70 hover:text-[#FFFFFF]"
                    >
                      ✕ Đóng
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                    <label className="block">
                      <span className="flex justify-between text-[10px] text-[#E5E5E3]/75">
                        <span>Chiều cao</span>
                        <strong className="font-mono text-[#FFFFFF]">
                          {editHeightCm}cm
                        </strong>
                      </span>
                      <input
                        type="range"
                        data-testid="tryon-height-slider"
                        min={155}
                        max={198}
                        value={editHeightCm}
                        onChange={(e) => setEditHeightCm(Number(e.target.value))}
                        className="mt-1 w-full accent-[#FFFFFF]"
                      />
                    </label>
                    <label className="block">
                      <span className="flex justify-between text-[10px] text-[#E5E5E3]/75">
                        <span>Cân nặng</span>
                        <strong className="font-mono text-[#FFFFFF]">
                          {editWeightKg}kg
                        </strong>
                      </span>
                      <input
                        type="range"
                        data-testid="tryon-weight-slider"
                        min={48}
                        max={120}
                        value={editWeightKg}
                        onChange={(e) => setEditWeightKg(Number(e.target.value))}
                        className="mt-1 w-full accent-[#FFFFFF]"
                      />
                    </label>
                  </div>

                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => setEditShowOptional3((prev) => !prev)}
                      className="cursor-pointer text-[10px] text-[#E5E5E3]/85 underline underline-offset-2 hover:text-[#FFFFFF]"
                    >
                      {editShowOptional3
                        ? 'Ẩn số đo 3 vòng tùy chọn'
                        : '+ Thêm số đo 3 vòng Ngực · Eo · Hông (tùy chọn)'}
                    </button>

                    {editShowOptional3 ? (
                      <div className="mt-1.5 grid grid-cols-3 gap-2 text-[10px]">
                        <label className="block">
                          <span className="text-[#E5E5E3]/70">Ngực (cm)</span>
                          <input
                            type="number"
                            min={60}
                            max={150}
                            placeholder="Ước tính"
                            value={editBustCm}
                            onChange={(e) => setEditBustCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#27272A] bg-[#111214] px-2 py-1 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[#E5E5E3]/70">Eo (cm)</span>
                          <input
                            type="number"
                            min={45}
                            max={140}
                            placeholder="Ước tính"
                            value={editWaistCm}
                            onChange={(e) => setEditWaistCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#27272A] bg-[#111214] px-2 py-1 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[#E5E5E3]/70">Hông (cm)</span>
                          <input
                            type="number"
                            min={65}
                            max={160}
                            placeholder="Ước tính"
                            value={editHipCm}
                            onChange={(e) => setEditHipCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#27272A] bg-[#111214] px-2 py-1 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                          />
                        </label>
                      </div>
                    ) : null}
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex gap-1">
                      {BODY_FIT_PREFERENCE_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setEditFitPref(opt.value)}
                          className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] ${
                            editFitPref === opt.value
                              ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                              : 'border-[#27272A] text-[#E5E5E3]/75'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      data-testid="tryon-apply-measurements-btn"
                      disabled={sizeRecLoading}
                      onClick={() => void handleSaveMeasurementsInline()}
                      className="cursor-pointer rounded-full bg-[#FFFFFF] px-3.5 py-1 text-[10px] font-semibold text-[#111111] hover:brightness-105 disabled:opacity-50"
                    >
                      {sizeRecLoading ? 'Đang tính...' : 'Tính & Lưu Size'}
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Floating 4-Zone <AnatomicalFitVisualizer /> Popover (never pushes Buy CTA off-screen) */}
              {!showMeasureEditor &&
              showFitVisualizer &&
              bodyProfile &&
              sizeRecommendation ? (
                <div
                  data-testid="tryon-fit-visualizer-popover"
                  className="absolute right-3 bottom-full left-3 z-30 mb-2 max-h-[min(560px,70vh)] overflow-y-auto rounded-2xl border border-[#E5E5E3]/45 bg-[#111214]/98 p-2.5 shadow-[0_24px_60px_-14px_rgba(0,0,0,0.92)] backdrop-blur-xl"
                >
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[10px] font-medium tracking-[0.14em] uppercase text-[#FFFFFF]">
                      {focusedProduct.name} · {bodyProfile.heightCm}cm /{' '}
                      {bodyProfile.weightKg}kg
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setShowFitVisualizer(false);
                          setShowMeasureEditor(true);
                        }}
                        className="cursor-pointer text-[10px] text-[#FFFFFF] underline underline-offset-2"
                      >
                        Đổi số đo
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowFitVisualizer(false)}
                        className="cursor-pointer text-xs text-[#E5E5E3]/70 hover:text-[#FFFFFF]"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <AnatomicalFitVisualizer
                    recommendedSize={recommendedSizeLabel ?? 'L'}
                    selectedSize={
                      isCanonicalSizeCode(selectedSizeCode)
                        ? selectedSizeCode
                        : 'L'
                    }
                    onSelectSize={(nextSize) => setSelectedSizeCode(nextSize)}
                    fitZones={sizeRecommendation.fitZones}
                    allSizesFitZones={sizeRecommendation.allSizesFitZones}
                    availableSizes={availableSizes}
                    estimatedMeasurements={
                      sizeRecommendation.estimatedMeasurements
                    }
                    rationaleVi={sizeRecommendation.rationaleVi}
                    crowdAdjusted={Boolean(sizeRecommendation.crowdAdjusted)}
                    crowdAdjustmentReason={
                      sizeRecommendation.crowdAdjustmentReason ?? null
                    }
                    theme="dark"
                    compact
                  />
                </div>
              ) : null}

              {/* Color Swatches */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-medium tracking-[0.14em] uppercase text-[#FFFFFF]">
                  Màu sắc:{' '}
                  <span className="text-[#FFFFFF]">
                    {focusedVariant?.colorName ?? 'Nguyên bản'}
                  </span>
                </p>

                <div className="flex flex-wrap items-center gap-1.5">
                  {focusedProduct.variants.map((variant, idx) => {
                    const active = idx === focusedVariantIdx;
                    return (
                      <button
                        key={variant.id}
                        type="button"
                        data-testid={`tryon-color-swatch-${idx}`}
                        data-color-name={variant.colorName}
                        aria-pressed={active}
                        onClick={() => handleSelectColorSwatch(idx)}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] transition-all ${
                          active
                            ? 'border-[#FFFFFF] bg-[#FFFFFF]/15 text-[#FFFFFF]'
                            : 'border-[#27272A] bg-[#18181B] text-[#E5E5E3]/82 hover:border-[#FFFFFF]/65'
                        }`}
                      >
                        <span
                          className="h-3 w-3 rounded-full border border-white/25 shadow-inner"
                          style={{ backgroundColor: variant.colorHex }}
                        />
                        <span>{variant.colorName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Strictly Ordered Canonical Size Pills (XS · S · M · L · XL) + Inline Size Advisor */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  data-testid="tryon-size-list"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {availableSizes.map((sku) => {
                    const selected = selectedSizeCode === sku.sizeCode;
                    return (
                      <button
                        key={sku.sizeCode}
                        type="button"
                        data-testid={`tryon-size-btn-${sku.sizeCode}`}
                        disabled={!sku.inStock}
                        aria-pressed={selected}
                        onClick={() => setSelectedSizeCode(sku.sizeCode)}
                        className={`min-w-[36px] cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          selected
                            ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                            : !sku.inStock
                              ? 'cursor-not-allowed border-white/10 text-white/30 line-through'
                              : 'border-[#27272A] bg-[#18181B] text-[#E5E5E3]/88 hover:border-[#FFFFFF]'
                        }`}
                      >
                        {sku.sizeCode}
                      </button>
                    );
                  })}
                </div>

                <div
                  data-testid="tryon-size-recommendation"
                  className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#E5E5E3]/85"
                >
                  {bodyProfile && recommendedSizeLabel ? (
                    <>
                      <span>
                        Cỡ thực tế:{' '}
                        <strong className="text-[#FFFFFF]">
                          Size {recommendedSizeLabel}
                        </strong>
                        {recommendedFitLabel ? ` · ${recommendedFitLabel}` : ''}
                      </span>
                      {sizeRecommendation ? (
                        <button
                          type="button"
                          data-testid="tryon-toggle-fit-visualizer-btn"
                          onClick={() => {
                            setShowMeasureEditor(false);
                            setShowFitVisualizer((prev) => !prev);
                          }}
                          className={`shrink-0 cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                            showFitVisualizer
                              ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                              : 'border-[#E5E5E3]/45 bg-[#27272A] text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]'
                          }`}
                        >
                          4 vùng phom
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid="tryon-edit-measurements-btn"
                        onClick={() => {
                          setShowFitVisualizer(false);
                          setShowMeasureEditor((prev) => !prev);
                        }}
                        className="shrink-0 cursor-pointer rounded-full border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#3F3F46]"
                      >
                        Chỉnh số đo
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      data-testid="tryon-calculate-size-cta"
                      onClick={() => {
                        setShowFitVisualizer(false);
                        setShowMeasureEditor((prev) => !prev);
                      }}
                      className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-3 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                    >
                      ✦ Tính chuẩn Size của bạn trong 5 giây
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {/* Stage 5.2 Companion Accessories Section (Explicitly outside CatVTON pipeline) */}
          {outfitCompanionAccessories.length > 0 ? (
            <div
              data-testid="vton-companion-accessories"
              className="shrink-0 space-y-1.5 border-t border-[#27272A] bg-[#18181B] px-4 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#FFFFFF]">
                  Phụ kiện đi kèm trong bộ phối ({outfitCompanionAccessories.length})
                </p>
                <span className="rounded-full border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[9px] whitespace-nowrap text-[#A1A1AA]">
                  Mua kèm bộ
                </span>
              </div>
              <p className="text-[10px] leading-snug text-[#A1A1AA]">
                Phụ kiện được tách khỏi luồng CatVTON để giữ phom trang phục sắc nét nhất.
              </p>

              <div className="space-y-1.5">
                {outfitCompanionAccessories.map((acc) => {
                  const isOos = acc.availableQty <= 0;
                  const checked =
                    !isOos &&
                    Boolean(
                      Object.prototype.hasOwnProperty.call(
                        selectedAccessoriesMap,
                        acc.productId,
                      )
                        ? selectedAccessoriesMap[acc.productId]
                        : acc.checkedForCart,
                    );
                  return (
                    <label
                      key={acc.productId}
                      data-testid={`vton-accessory-item-${acc.productId}`}
                      className={`flex items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] transition-colors ${
                        isOos
                          ? 'cursor-not-allowed border-[#C81E1E]/40 bg-[#111214]/80 opacity-65'
                          : checked
                            ? 'cursor-pointer border-[#E5E5E3]/45 bg-[#27272A]'
                            : 'cursor-pointer border-[#27272A] bg-[#111214] hover:border-[#E5E5E3]/55'
                      }`}
                    >
                      <input
                        type="checkbox"
                        data-testid={`vton-accessory-checkbox-${acc.productId}`}
                        checked={checked}
                        disabled={isOos}
                        onChange={() =>
                          handleToggleCompanionAccessory(
                            acc.productId,
                            acc.availableQty,
                          )
                        }
                        className="h-3.5 w-3.5 shrink-0 accent-[#FFFFFF] disabled:cursor-not-allowed"
                      />
                      {normalizeMediaUrl(acc.imageUrl) ? (
                        <img
                          src={normalizeMediaUrl(acc.imageUrl)!}
                          alt={acc.title}
                          className="h-8 w-6 shrink-0 rounded border border-[#27272A] object-cover"
                        />
                      ) : null}
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-[#FFFFFF]" title={acc.title}>
                          {acc.title}
                        </p>
                        <p className="truncate text-[9.5px] text-[#A1A1AA]">
                          {[
                            acc.colorName,
                            acc.sizeCode ? `Size ${acc.sizeCode}` : null,
                            isOos ? 'Tạm hết hàng' : `Còn ${acc.availableQty}`,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                        {FORMAT_VND(acc.priceVnd)}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Sticky High-Conversion Try-On Conversion Bar (`flex-shrink: 0`, ALWAYS visible!) */}
          <div
            data-testid="tryon-conversion-bar"
            className="shrink-0 border-t border-[#27272A] bg-[#18181B] px-4 py-3"
          >
            {hasMultiGarmentPayload && multiGarmentBundleRequest ? (
              <>
                <div className="mb-2 flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-[11px] font-medium text-[#FFFFFF]">
                      Trọn bộ vừa thử ({multiGarmentBundleRequest.items.length} món còn hàng)
                    </p>
                    {hasValidAiResult ? (
                      <p className="text-[9.5px] text-emerald-300/90">
                        ✓ Đã hoàn tất ướm thử trên ảnh cá nhân
                      </p>
                    ) : null}
                  </div>
                  <p
                    data-testid="tryon-conversion-price"
                    className="font-editorial shrink-0 text-xl font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]"
                  >
                    {FORMAT_VND(multiGarmentBundleTotalVnd)}
                  </p>
                </div>

                <button
                  type="button"
                  data-testid="vton-add-full-bundle-btn"
                  disabled={
                    addingFullOutfitBundle ||
                    multiGarmentBundleRequest.items.length === 0
                  }
                  onClick={() => void handleAddFullOutfitBundleFromTryOn()}
                  className="w-full cursor-pointer rounded-full bg-[#FFFFFF] px-5 py-2.5 text-xs font-bold tracking-[0.08em] uppercase text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {addingFullOutfitBundle
                    ? 'Đang thêm trọn bộ vào giỏ...'
                    : `Thêm trọn bộ vừa thử vào giỏ (${multiGarmentBundleRequest.items.length} món)`}
                </button>
              </>
            ) : (
              <>
                <div className="mb-2 flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-[11px] font-medium text-[#FFFFFF]">
                      {tryOnMode === TryOnMode.MIX_MATCH_OUTFIT &&
                      activeGarmentSpecs.length >= 2
                        ? `Bộ phối ${activeGarmentSpecs.length} món · Size ${selectedSizeCode}`
                        : `${focusedProduct?.name ?? 'Thiết kế Atelier'} · ${focusedVariant?.colorName ?? 'Nguyên bản'} · Size ${selectedSizeCode}`}
                    </p>
                  </div>
                  <p
                    data-testid="tryon-conversion-price"
                    className="font-editorial shrink-0 text-xl font-semibold text-[#FFFFFF]"
                  >
                    {formattedPrice}
                  </p>
                </div>

                <button
                  type="button"
                  data-testid="tryon-add-to-bag-btn"
                  disabled={addingToCart || activeGarmentSpecs.length === 0}
                  onClick={() => void handleAddToBag()}
                  className="w-full cursor-pointer rounded-full bg-[#FFFFFF] px-5 py-2.5 text-xs font-bold tracking-[0.12em] uppercase text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {ctaLabel}
                </button>
              </>
            )}

            {cartNotice ? (
              <p
                role="status"
                data-testid="tryon-cart-notice"
                className="mt-1.5 truncate text-center text-[10.5px] text-[#FFFFFF]"
              >
                {cartNotice}
              </p>
            ) : null}
          </div>
        </aside>
  );
}
