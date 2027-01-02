'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  ExchangePolicy,
  FitFeedback,
  Gender,
  GenderAffinity,
  TryOnGarmentCategory,
  TryOnMode,
  WarrantyPolicy,
  YAME_FIT_LABELS_VI,
  computeHaversineDistanceKm,
  computeYaMeVipDiscountPct,
  formatProductFabricWeightLabelVi,
  formatProductFitLabelVi,
  formatProductStretchLabelVi,
  normalizeYaMeFitType,
  resolveYaMeItemPolicy,
  resolveYaMeTryOnCategory,
  sortByNaturalSizeOrder,
  type CartDto,
  type CustomerBodyProfileDto,
  type InStoreReservationResponse,
  type LoyaltyWalletDto,
  type ProductFitStatsDto,
  type ProductReviewsResponseDto,
  type ProductSpuDto,
  type ShowroomStockBranch,
  type VerifiedReviewDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  AnatomicalFitVisualizer,
  BODY_FIT_PREFERENCE_OPTIONS,
  BODY_PROFILE_UPDATED_EVENT,
  CANONICAL_SIZE_CODES,
  isCanonicalSizeCode,
  loadSharedBodyProfile,
  mapApiFitToProfileFit,
  recommendMensApparelSize,
  recommendMensEuShoeSize,
  recommendMensWaistSize,
  saveSharedBodyProfile,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { WishlistButton } from '@/components/WishlistButton';
import {
  mapInStoreReservationErrorVi,
  normalizeShowroomAvailabilityResult,
  sanitizeSafeExternalHttpUrl,
  submitInStoreReservation,
} from '@/components/chat/storefront-chat-api';
import { UnifiedModelStylingWorkspace } from '@/features/model-styling/UnifiedModelStylingWorkspace';
import { normalizeStorefrontModel3dGlbUrl } from '@/features/model-styling/storefront-model-styling-api';
import { usePagination } from '@/hooks/usePagination';
import type { AnchorProductMeta } from '@/hooks/useUnifiedModelStyling';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import {
  emitPixelEvent,
  recordRecentlyViewedProduct,
} from '@/lib/attribution';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  extractActiveFlashSales,
  extractProductArray,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  type ActiveFlashSaleEventView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl, resolveProductViewerModelUrl } from '@/lib/media-url';
import {
  buildDynamicSizeChartTableColumns,
  buildSelectedSizeSpecsPresentation,
  getProductMeasurementKind,
  isMatchingSizeCode,
  resolveProductSizeChartRows,
} from '@/lib/product-size-specs';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  openVirtualTryOnModal,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';

export type ReviewSentimentLabel = 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';

export interface ReviewSentimentSummary {
  positivePct: number;
  neutralPct: number;
  negativePct: number;
  positiveCount?: number;
  neutralCount?: number;
  negativeCount?: number;
  averageSentimentScore?: number | null;
  totalScored: number;
}

type ReviewWithSentiment = VerifiedReviewDto & {
  sentimentLabel?: ReviewSentimentLabel | string | null;
  diemCamXucNlp?: number | null;
};

type ExtendedProductReviewsResponse = Omit<
  ProductReviewsResponseDto,
  'reviews'
> & {
  reviews: ReviewWithSentiment[];
  sentimentSummary?: Partial<ReviewSentimentSummary> | null;
};

export interface ProductDetailClientProps {
  product: ProductSpuDto;
  initialFitStats?: ProductFitStatsDto | null;
  initialReviews?: ReviewWithSentiment[];
  initialSentimentSummary?: ReviewSentimentSummary | null;
  initialFlashSales?: ActiveFlashSaleEventView[];
  reviewsDegraded?: boolean;
  initialOpenTryOn?: boolean;
}

const FIT_FEEDBACK_LABELS: Record<FitFeedback, string> = {
  [FitFeedback.RUNS_SMALL]: 'Hơi chật',
  [FitFeedback.TRUE_TO_SIZE]: 'Chuẩn size',
  [FitFeedback.RUNS_LARGE]: 'Hơi rộng',
};

const SENTIMENT_BADGE_CONFIG: Record<
  ReviewSentimentLabel,
  { label: string; badgeClass: string; dotClass: string }
> = {
  POSITIVE: {
    label: 'Tích cực',
    badgeClass: 'border-[#15803D]/30 bg-[#FFFFFF] text-[#15803D]',
    dotClass: 'bg-[#15803D]',
  },
  NEUTRAL: {
    label: 'Trung lập',
    badgeClass: 'border-[#CCCCCC] bg-[#F6F6F5] text-[#666660]',
    dotClass: 'bg-[#666660]',
  },
  NEGATIVE: {
    label: 'Cần lưu ý',
    badgeClass: 'border-[#C81E1E]/30 bg-[#FFFFFF] text-[#C81E1E]',
    dotClass: 'bg-[#C81E1E]',
  },
};

type O2oCityFilter = 'ALL' | 'TP.HCM' | 'Hà Nội';
type PdpSizeDomain = 'PERFUME' | 'SHOES' | 'WAIST_PANTS' | 'FREE_SIZE' | 'APPAREL';

const O2O_CITY_FILTERS: ReadonlyArray<{ value: O2oCityFilter; label: string }> =
  [
    { value: 'ALL', label: 'Tất cả' },
    { value: 'TP.HCM', label: 'TP.HCM' },
    { value: 'Hà Nội', label: 'Hà Nội' },
  ];

function isFreeSizeCode(code: string): boolean {
  return /^(?:FREE(?:[-_\s]?SIZE)?|ONE[-_\s]?SIZE)$/i.test(code.trim());
}

function detectPdpSizeDomain(text: string, sizeCodes: readonly string[]): PdpSizeDomain {
  if (/\b(nuoc[-_\s]?hoa|perfume|edp)\b/i.test(text) || sizeCodes.some((c) => /^\d+ML$/i.test(c))) return 'PERFUME';
  if (/\b(giay|dep|loafer|sneaker|sandal|derby|slip[-_\s]?on)\b/i.test(text) || sizeCodes.some((c) => /^(?:3[89]|4[0-5])(?:-(?:39|4[135]))?$/.test(c))) return 'SHOES';
  if (sizeCodes.length > 0 && sizeCodes.every(isFreeSizeCode)) return 'FREE_SIZE';
  if (sizeCodes.some((c) => /^(?:2[89]|3[0-6])$/.test(c))) return 'WAIST_PANTS';
  return 'APPAREL';
}

function resolveBranchDistanceKm(
  branch: ShowroomStockBranch,
  coords: { lat: number; lng: number } | null,
): number | null {
  const ext = branch as ShowroomStockBranch & {
    distanceKm?: number | null;
    latitude?: number | null;
    longitude?: number | null;
    lat?: number | null;
    lng?: number | null;
  };
  if (typeof ext.distanceKm === 'number' && Number.isFinite(ext.distanceKm)) {
    return Math.round(ext.distanceKm * 10) / 10;
  }
  const bLat = ext.latitude ?? ext.lat;
  const bLng = ext.longitude ?? ext.lng;
  if (coords && typeof bLat === 'number' && typeof bLng === 'number') {
    return Math.round(computeHaversineDistanceKm(coords.lat, coords.lng, bLat, bLng) * 10) / 10;
  }
  return null;
}

function collectShowroomBranches(
  raw: ReturnType<typeof normalizeShowroomAvailabilityResult>,
): ShowroomStockBranch[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: ShowroomStockBranch[] = [];
  for (const branch of [
    raw.requestedAreaMatch,
    ...(raw.requestedAreaBranches ?? []),
    ...(raw.nearestFallbacks ?? []),
  ]) {
    if (!branch?.warehouseId || seen.has(branch.warehouseId)) continue;
    seen.add(branch.warehouseId);
    out.push(branch);
  }
  return out;
}

function resolveReviewSentimentLabel(
  review: ReviewWithSentiment,
): ReviewSentimentLabel | null {
  if (typeof review.sentimentLabel === 'string') {
    const upper = review.sentimentLabel.trim().toUpperCase();
    if (upper === 'POSITIVE' || upper === 'NEUTRAL' || upper === 'NEGATIVE') {
      return upper;
    }
  }
  const score =
    typeof review.sentimentScore === 'number' &&
    Number.isFinite(review.sentimentScore)
      ? review.sentimentScore
      : typeof review.diemCamXucNlp === 'number' &&
          Number.isFinite(review.diemCamXucNlp)
        ? review.diemCamXucNlp
        : null;
  if (score === null) return null;
  if (score >= 0.2) return 'POSITIVE';
  if (score <= -0.2) return 'NEGATIVE';
  return 'NEUTRAL';
}

function normalizeSentimentSummary(
  raw: Partial<ReviewSentimentSummary> | null | undefined,
): ReviewSentimentSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const countFromBuckets =
    (typeof raw.positiveCount === 'number' && Number.isFinite(raw.positiveCount)
      ? Math.max(0, Math.round(raw.positiveCount))
      : 0) +
    (typeof raw.neutralCount === 'number' && Number.isFinite(raw.neutralCount)
      ? Math.max(0, Math.round(raw.neutralCount))
      : 0) +
    (typeof raw.negativeCount === 'number' && Number.isFinite(raw.negativeCount)
      ? Math.max(0, Math.round(raw.negativeCount))
      : 0);
  const rawTotalScored =
    typeof raw.totalScored === 'number' && Number.isFinite(raw.totalScored)
      ? Math.max(0, Math.round(raw.totalScored))
      : 0;
  const totalScored = Math.max(rawTotalScored, countFromBuckets);
  const positivePct =
    typeof raw.positivePct === 'number' && Number.isFinite(raw.positivePct)
      ? Math.max(0, Math.min(100, Math.round(raw.positivePct)))
      : null;
  if (positivePct === null || totalScored <= 0) return null;
  const neutralPct =
    typeof raw.neutralPct === 'number' && Number.isFinite(raw.neutralPct)
      ? Math.max(0, Math.min(100, Math.round(raw.neutralPct)))
      : Math.max(0, 100 - positivePct);
  const negativePct =
    typeof raw.negativePct === 'number' && Number.isFinite(raw.negativePct)
      ? Math.max(0, Math.min(100, Math.round(raw.negativePct)))
      : Math.max(0, 100 - positivePct - neutralPct);
  return {
    positivePct,
    neutralPct,
    negativePct,
    averageSentimentScore:
      typeof raw.averageSentimentScore === 'number' &&
      Number.isFinite(raw.averageSentimentScore)
        ? raw.averageSentimentScore
        : null,
    totalScored,
  };
}

function computeSentimentSummaryFromReviews(
  list: ReviewWithSentiment[],
): ReviewSentimentSummary | null {
  let positive = 0;
  let neutral = 0;
  let negative = 0;
  let scoreSum = 0;
  let scoreCount = 0;

  for (const rev of list) {
    const label = resolveReviewSentimentLabel(rev);
    if (!label) continue;
    if (label === 'POSITIVE') positive += 1;
    else if (label === 'NEGATIVE') negative += 1;
    else neutral += 1;

    const score =
      typeof rev.sentimentScore === 'number' &&
      Number.isFinite(rev.sentimentScore)
        ? rev.sentimentScore
        : typeof rev.diemCamXucNlp === 'number' &&
            Number.isFinite(rev.diemCamXucNlp)
          ? rev.diemCamXucNlp
          : null;
    if (score !== null) {
      scoreSum += score;
      scoreCount += 1;
    }
  }

  const totalScored = positive + neutral + negative;
  if (totalScored <= 0) return null;

  const buckets = [
    { key: 'POSITIVE' as const, raw: (positive / totalScored) * 100 },
    { key: 'NEUTRAL' as const, raw: (neutral / totalScored) * 100 },
    { key: 'NEGATIVE' as const, raw: (negative / totalScored) * 100 },
  ].map((b) => ({
    ...b,
    floored: Math.floor(b.raw),
    remainder: b.raw - Math.floor(b.raw),
  }));

  let remainderPoints = 100 - buckets.reduce((acc, b) => acc + b.floored, 0);
  const ranked = [...buckets].sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < ranked.length && remainderPoints > 0; i += 1) {
    ranked[i]!.floored += 1;
    remainderPoints -= 1;
  }

  const byKey = new Map(ranked.map((b) => [b.key, b.floored]));
  return {
    positivePct: byKey.get('POSITIVE') ?? 0,
    neutralPct: byKey.get('NEUTRAL') ?? 0,
    negativePct: byKey.get('NEGATIVE') ?? 0,
    averageSentimentScore:
      scoreCount > 0 ? Math.round((scoreSum / scoreCount) * 1000) / 1000 : null,
    totalScored,
  };
}

function formatHeightMeters(heightCm: number | null): string | null {
  if (!heightCm || !Number.isFinite(heightCm)) return null;
  const meters = Math.floor(heightCm / 100);
  const remainder = Math.round(heightCm % 100)
    .toString()
    .padStart(2, '0');
  return `${meters}m${remainder}`;
}

function formatReviewDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

const Product3DViewer = dynamic(
  () => import('./Product3DViewer').then((m) => m.Product3DViewer),
  { ssr: false },
);

interface GalleryMediaItem {
  id: string;
  url: string;
  label: string;
  isFlat?: boolean;
}

export function ProductDetailClient({
  product,
  initialFitStats = null,
  initialReviews = [],
  initialSentimentSummary = null,
  initialFlashSales = [],
  reviewsDegraded = false,
  initialOpenTryOn = false,
}: ProductDetailClientProps) {
  const [selectedVariantIdx, setSelectedVariantIdx] = useState(0);
  const [activeGalleryIdx, setActiveGalleryIdx] = useState(0);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [show3D, setShow3D] = useState(false);
  const model3dUrl = resolveProductViewerModelUrl(
    normalizeStorefrontModel3dGlbUrl(product.model3dUrl),
  );
  const [specsExpanded, setSpecsExpanded] = useState(false);
  const [pdpStylingExpanded, setPdpStylingExpanded] = useState(false);
  const pdpStylingSectionRef = useRef<HTMLElement | null>(null);
  const pdpSizeChartSectionRef = useRef<HTMLDivElement | null>(null);
  const pdpScrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (
        pdpScrollRafRef.current !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(pdpScrollRafRef.current);
        pdpScrollRafRef.current = null;
      }
    };
  }, []);

  const pdpAnchorMeta = useMemo<AnchorProductMeta>(
    () => ({
      id: product.id,
      productId: product.id,
      title: product.name,
      slug: product.slug,
      genderAffinity:
        product.gender === Gender.UNISEX
          ? GenderAffinity.UNISEX
          : GenderAffinity.MALE,
      categoryName: product.categoryName,
      categorySlug: product.categorySlug,
    }),
    [
      product.categoryName,
      product.categorySlug,
      product.gender,
      product.id,
      product.name,
      product.slug,
    ],
  );

  const handleOpenPdpModelStyling = useCallback(() => {
    setPdpStylingExpanded(true);
    if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      if (pdpScrollRafRef.current !== null) {
        window.cancelAnimationFrame(pdpScrollRafRef.current);
      }
      pdpScrollRafRef.current = window.requestAnimationFrame(() => {
        pdpScrollRafRef.current = null;
        pdpStylingSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      });
    }
  }, []);

  const activeVariant =
    product.variants[selectedVariantIdx] ?? product.variants[0];
  const sortedActiveSkus = useMemo(
    () => sortByNaturalSizeOrder(activeVariant?.skus ?? [], (s) => s.sizeCode),
    [activeVariant?.skus],
  );
  const measurementKind = useMemo(
    () => getProductMeasurementKind(product),
    [product],
  );
  const calibratedSizeRows = useMemo(
    () => resolveProductSizeChartRows(product),
    [product],
  );
  const dynamicSizeChartColumns = useMemo(
    () => buildDynamicSizeChartTableColumns(measurementKind, calibratedSizeRows),
    [calibratedSizeRows, measurementKind],
  );

  const handleJumpToSizeChart = useCallback(() => {
    setSpecsExpanded(true);
    if (
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      if (pdpScrollRafRef.current !== null) {
        window.cancelAnimationFrame(pdpScrollRafRef.current);
      }
      pdpScrollRafRef.current = window.requestAnimationFrame(() => {
        pdpScrollRafRef.current = null;
        pdpSizeChartSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      });
    }
  }, []);

  const productCategoryProbe = useMemo(
    () =>
      `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`,
    [product.categoryName, product.categorySlug, product.name, product.slug],
  );

  const sizeDomain = useMemo<PdpSizeDomain>(
    () =>
      detectPdpSizeDomain(
        productCategoryProbe,
        sortedActiveSkus.map((s) => s.sizeCode),
      ),
    [productCategoryProbe, sortedActiveSkus],
  );

  // Explicit user size selection — auto-selects single-SKU or FREESIZE accessories,
  // otherwise starts empty so YaMe's "Vui lòng chọn size sản phẩm" triggers honestly.
  const [selectedSkuId, setSelectedSkuId] = useState<string>(() => {
    const skus = sortedActiveSkus;
    if (skus.length === 1 && skus[0]?.inStock) return skus[0].id;
    const freeSizeSku = skus.find((s) => s.inStock && isFreeSizeCode(s.sizeCode));
    return skus.length > 0 && skus.every((s) => isFreeSizeCode(s.sizeCode)) && freeSizeSku
      ? freeSizeSku.id
      : '';
  });
  const [sizeValidationError, setSizeValidationError] = useState<string | null>(
    null,
  );
  const [quantity, setQuantity] = useState<number>(1);

  const [addingToCart, setAddingToCart] = useState(false);
  const [skuAvailability, setSkuAvailability] = useState<
    Record<string, { availableQty: number; inStock: boolean }>
  >({});
  const [cartFeedback, setCartFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [memberVipPct, setMemberVipPct] = useState<number>(0);

  // Honest Men's Size Advisor (Apparel S–XXL, Jeans/Trousers 29–36, Shoes/Sandals EU 39–45)
  const [savedBodyProfile, setSavedBodyProfile] =
    useState<SharedBodyProfileV1 | null>(null);
  const [advisorExpanded, setAdvisorExpanded] = useState(false);
  const [showExtraMeasurements, setShowExtraMeasurements] = useState(false);
  const [heightCm, setHeightCm] = useState(172);
  const [weightKg, setWeightKg] = useState(66);
  const [bustCm, setBustCm] = useState('');
  const [waistCm, setWaistCm] = useState('');
  const [hipCm, setHipCm] = useState('');
  const [pantsWaistCm, setPantsWaistCm] = useState(80);
  const [footLengthCm, setFootLengthCm] = useState(26);
  const [fitPreference, setFitPreference] =
    useState<BodyProfileFitPreference>('TRUE_TO_SIZE');
  const [sizeLoading, setSizeLoading] = useState(false);
  const [sizeResult, setSizeResult] =
    useState<ExtendedSizeRecommendResponse | null>(null);
  const [visualizerSize, setVisualizerSize] = useState<CanonicalSizeCode>('L');
  const [sizeError, setSizeError] = useState<string | null>(null);

  // Customer Reviews + Fit Telemetry
  const [fitStats, setFitStats] = useState<ProductFitStatsDto | null>(
    initialFitStats,
  );
  const [reviews, setReviews] = useState<ReviewWithSentiment[]>(initialReviews);
  const [sentimentSummary, setSentimentSummary] =
    useState<ReviewSentimentSummary | null>(initialSentimentSummary);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [selectedReviewSize, setSelectedReviewSize] = useState<string>('ALL');
  const [sameBodyOnly, setSameBodyOnly] = useState(false);
  const [profileBody, setProfileBody] = useState<CustomerBodyProfileDto | null>(
    null,
  );

  // Flash Sales, Wishlist prompt, Back-in-Stock modal, Recommendations
  const [flashSales, setFlashSales] =
    useState<ActiveFlashSaleEventView[]>(initialFlashSales);
  const [guestWishlistPrompt, setGuestWishlistPrompt] = useState(false);
  const [bisModalOpen, setBisModalOpen] = useState(false);
  const [bisSkuId, setBisSkuId] = useState<string>('');
  const [bisEmail, setBisEmail] = useState('');
  const [bisPhone, setBisPhone] = useState('');
  const [bisSubmitting, setBisSubmitting] = useState(false);
  const [bisFeedback, setBisFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [recommendedProducts, setRecommendedProducts] = useState<
    ProductSpuDto[]
  >([]);

  // O2O Branch Stock & 0₫ In-Store Reservation
  const [o2oOpen, setO2oOpen] = useState(false);
  const [o2oCity, setO2oCity] = useState<O2oCityFilter>('ALL');
  const [o2oLoading, setO2oLoading] = useState(false);
  const [o2oBranches, setO2oBranches] = useState<ShowroomStockBranch[]>([]);
  const [o2oDegraded, setO2oDegraded] = useState(false);
  const [o2oHoldBranchId, setO2oHoldBranchId] = useState<string | null>(null);
  const [o2oHoldName, setO2oHoldName] = useState('');
  const [o2oHoldPhone, setO2oHoldPhone] = useState('');
  const [o2oHoldSubmitting, setO2oHoldSubmitting] = useState(false);
  const [o2oHoldError, setO2oHoldError] = useState<string | null>(null);
  const [o2oHoldSuccess, setO2oHoldSuccess] =
    useState<InStoreReservationResponse | null>(null);
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(
    null,
  );
  const [geoLocating, setGeoLocating] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);

  const reviewsSectionRef = useRef<HTMLElement | null>(null);
  const recommendationsSectionRef = useRef<HTMLElement | null>(null);

  const selectedSku =
    (selectedSkuId
      ? sortedActiveSkus.find((sku) => sku.id === selectedSkuId)
      : null) ?? null;
  const displaySku =
    selectedSku ??
    sortedActiveSkus.find((sku) => sku.inStock) ??
    sortedActiveSkus[0];
  const pdpSelectedSizeSpecs = useMemo(
    () =>
      buildSelectedSizeSpecsPresentation(product, {
        selectedSizeCode: selectedSku?.sizeCode ?? null,
        fallbackSizeCode: displaySku?.sizeCode ?? null,
        includeWarrantyOnApparel: true,
      }),
    [displaySku?.sizeCode, product, selectedSku?.sizeCode],
  );
  const o2oResolvedSkuId = displaySku?.id ?? '';

  const sortedO2oBranches = useMemo(() => {
    if (!userCoords) return o2oBranches;
    return [...o2oBranches].sort((a, b) => {
      const da = resolveBranchDistanceKm(a, userCoords) ?? Number.MAX_SAFE_INTEGER;
      const db = resolveBranchDistanceKm(b, userCoords) ?? Number.MAX_SAFE_INTEGER;
      return da - db;
    });
  }, [o2oBranches, userCoords]);

  const reviewsPagination = usePagination(reviews, {
    initialPageSize: 10,
    resetDeps: [selectedReviewSize, sameBodyOnly, product.id],
  });
  const recommendationsPagination = usePagination(recommendedProducts, {
    initialPageSize: 12,
    resetDeps: [product.id],
  });
  const o2oPagination = usePagination(sortedO2oBranches, {
    initialPageSize: 5,
    resetDeps: [activeVariant?.id, o2oResolvedSkuId, o2oCity, product.id, userCoords?.lat],
  });

  const initialTryOnTriggeredRef = useRef(false);

  const { lookbookUrl, flatUrl } = getPrimaryVariantImage(
    product,
    selectedVariantIdx,
  );

  const galleryImages = useMemo<GalleryMediaItem[]>(() => {
    const items: GalleryMediaItem[] = [];
    const seen = new Set<string>();
    const isPngCutout = (u: string) =>
      Boolean((u.split(/[?#]/)[0] ?? '').toLowerCase().endsWith('.png'));
    const pushUnique = (url: string | null | undefined, label: string, allowFlatPng = false) => {
      const cleaned = url?.trim();
      if (!cleaned || seen.has(cleaned)) return;
      seen.add(cleaned);
      items.push({
        id: `${items.length}-${cleaned}`,
        url: cleaned,
        label,
        isFlat: allowFlatPng && isPngCutout(cleaned),
      });
    };
    pushUnique(lookbookUrl, `${product.name} — Ảnh chính`);
    for (const url of activeVariant?.lookbookGalleryUrls ?? []) {
      pushUnique(url, `${product.name} — Thư viện ảnh`);
    }
    pushUnique(activeVariant?.rackBackUrl, `${product.name} — Mặt sau`);
    pushUnique(flatUrl, `${product.name} — Chi tiết`, true);
    pushUnique(activeVariant?.studioLayerUrl, `${product.name} — Studio`, true);
    if (items.length === 0) {
      pushUnique(`/products/${product.slug}-1.webp`, `${product.name} — Ảnh chính`);
      pushUnique(`/products/${product.slug}-2.webp`, `${product.name} — Góc chi tiết`);
    }
    return items;
  }, [activeVariant, flatUrl, lookbookUrl, product.name, product.slug]);

  const safeGalleryIdx =
    activeGalleryIdx >= 0 && activeGalleryIdx < galleryImages.length
      ? activeGalleryIdx
      : 0;
  const activeGalleryMedia = galleryImages[safeGalleryIdx] ?? galleryImages[0]!;

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );
  const activeFlashSale = useMemo(() => {
    if (displaySku) {
      if (
        displaySku.flashSale &&
        displaySku.flashSale.endsAt &&
        Date.parse(displaySku.flashSale.endsAt) > Date.now()
      ) {
        return {
          flashSaleId: displaySku.flashSale.flashSaleId,
          flashSaleTitle: displaySku.flashSale.name ?? 'Flash Sale TryVibe',
          startsAt: displaySku.flashSale.startsAt,
          endsAt: displaySku.flashSale.endsAt,
          skuId: displaySku.id,
          productId: product.id,
          productSlug: product.slug,
          productName: product.name,
          flashPriceVnd: displaySku.flashSale.flashPriceVnd,
          originalPriceVnd:
            displaySku.flashSale.originalPriceVnd ?? displaySku.basePriceVnd,
          flashQuota: displaySku.flashSale.flashQuota,
          soldQty: displaySku.flashSale.flashSold,
        };
      }
      const bySku = flashLookup.bySkuId.get(displaySku.id);
      if (bySku) return bySku;
    }
    return findFlashSaleForProduct(product, flashLookup);
  }, [displaySku, flashLookup, product]);

  const activePriceVnd =
    activeFlashSale?.flashPriceVnd ??
    displaySku?.salePriceVnd ??
    displaySku?.basePriceVnd ??
    product.minPriceVnd;

  const activeOriginalPriceVnd =
    activeFlashSale?.originalPriceVnd &&
    activeFlashSale.originalPriceVnd > activeFlashSale.flashPriceVnd
      ? activeFlashSale.originalPriceVnd
      : displaySku && displaySku.salePriceVnd < displaySku.basePriceVnd
        ? displaySku.basePriceVnd
        : null;

  const activeDiscountPct =
    activeOriginalPriceVnd && activeOriginalPriceVnd > activePriceVnd
      ? Math.max(
          1,
          Math.round(
            ((activeOriginalPriceVnd - activePriceVnd) / activeOriginalPriceVnd) *
              100,
          ),
        )
      : 0;

  const isDeepPromoNonStackable = Boolean(activeFlashSale) || activeDiscountPct >= 20;
  const itemPolicy = useMemo(
    () => resolveYaMeItemPolicy(productCategoryProbe, activeDiscountPct),
    [activeDiscountPct, productCategoryProbe],
  );
  const canUseVton = useMemo(
    () =>
      Boolean(
        product.isTryonEnabled &&
          product.tryonGarmentCategory !== TryOnGarmentCategory.NONE &&
          resolveYaMeTryOnCategory(productCategoryProbe) !==
            TryOnGarmentCategory.NONE,
      ),
    [product.isTryonEnabled, product.tryonGarmentCategory, productCategoryProbe],
  );
  const canonicalFitCode = useMemo(
    () => normalizeYaMeFitType(product.fitType),
    [product.fitType],
  );
  const fitBadgeLabelVi = YAME_FIT_LABELS_VI[canonicalFitCode];

  const outOfStockSkus = useMemo(
    () => sortedActiveSkus.filter((s) => !s.inStock),
    [sortedActiveSkus],
  );

  const allProductSkuIds = useMemo(
    () =>
      Array.from(
        new Set(
          product.variants
            .flatMap((v) => v.skus.map((s) => s.id))
            .filter(Boolean),
        ),
      ),
    [product.variants],
  );

  const syncLiveAvailabilityAndFlashSales = useCallback(
    async (isCancelled?: () => boolean) => {
      const availabilityTask =
        allProductSkuIds.length > 0
          ? apiFetch<{
              items?: Record<string, { availableQty: number; inStock: boolean }>;
            }>('/bff/v1/storefront/inventory/batch-availability', {
              method: 'POST',
              skipAuthRefresh: true,
              timeoutMs: 3500,
              body: JSON.stringify({ skuIds: allProductSkuIds }),
            })
          : Promise.resolve(null);

      const flashSalesTask = apiFetch<unknown>(
        '/bff/v1/storefront/flash-sales/active',
        {
          skipAuthRefresh: true,
          timeoutMs: 3500,
        },
      );

      const [availRes, flashRes] = await Promise.all([
        availabilityTask,
        flashSalesTask,
      ]);
      if (isCancelled?.()) return;
      if (availRes?.ok && availRes.data?.items) {
        setSkuAvailability(availRes.data.items);
      }
      if (flashRes.ok && flashRes.data !== null) {
        const parsed = extractActiveFlashSales(flashRes.data);
        setFlashSales(parsed);
      }
    },
    [allProductSkuIds],
  );

  // Hydrate & re-sync batch SKU availability + active Flash Sales on mount and tab visibilitychange (GAP-08)
  useEffect(() => {
    let cancelled = false;
    const checkCancelled = () => cancelled;
    void syncLiveAvailabilityAndFlashSales(checkCancelled);

    const onVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        void syncLiveAvailabilityAndFlashSales(checkCancelled);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [syncLiveAvailabilityAndFlashSales]);

  const maxOrderableQty = useMemo(() => {
    if (!selectedSku) return 10;
    const avail = skuAvailability[selectedSku.id]?.availableQty;
    return typeof avail === 'number' && avail > 0 ? Math.min(20, avail) : 10;
  }, [selectedSku, skuAvailability]);

  useEffect(() => {
    setQuantity((prev) => Math.max(1, Math.min(prev, maxOrderableQty)));
  }, [maxOrderableQty]);

  // Record Recently Viewed, ViewContent pixel, Recommendations & Flash Sales
  useEffect(() => {
    const primaryImg = getPrimaryVariantImage(product, 0).lookbookUrl;
    recordRecentlyViewedProduct({
      id: product.id,
      slug: product.slug,
      name: product.name,
      categoryName: product.categoryName,
      minPriceVnd: product.minPriceVnd,
      imageUrl: primaryImg,
      isTryonEnabled: product.isTryonEnabled,
    });

    const session = getStoredSession();
    if (session?.user?.email) {
      setBisEmail((prev) => prev || session.user?.email || '');
    }
    if (session?.user?.fullName) {
      setO2oHoldName((prev) => prev || session.user?.fullName?.trim() || '');
    }
    if (session?.accessToken) {
      void apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty', {
        skipAuthRefresh: true,
        timeoutMs: 3500,
      }).then((res) => {
        if (!res.ok || !res.data) return;
        const pct =
          typeof res.data.vipDiscountPct === 'number'
            ? res.data.vipDiscountPct
            : computeYaMeVipDiscountPct(res.data.lifetimeSpendVnd ?? 0);
        setMemberVipPct(pct);
      });
    }

    void emitPixelEvent({
      eventName: 'ViewContent',
      productIds: [product.id],
      valueVnd: product.minPriceVnd,
    });

    let cancelled = false;
    void Promise.all([
      apiFetch<unknown>(
        `/bff/v1/storefront/products/${encodeURIComponent(product.slug)}/similar`,
        { skipAuthRefresh: true, timeoutMs: 4000 },
      ),
      apiFetch<unknown>(
        `/bff/v1/storefront/recommendations/personalized?surface=pdp&excludeProductId=${encodeURIComponent(product.id)}&limit=16`,
        { skipAuthRefresh: true, timeoutMs: 4000 },
      ),
    ]).then(([simRes, recRes]) => {
      if (cancelled) return;
      const seen = new Set<string>([product.id, product.slug]);
      const combined: ProductSpuDto[] = [];
      for (const candidate of [
        ...(simRes.ok && simRes.data ? extractProductArray(simRes.data) : []),
        ...(recRes.ok && recRes.data ? extractProductArray(recRes.data) : []),
      ]) {
        if (
          !candidate?.id ||
          seen.has(candidate.id) ||
          seen.has(candidate.slug)
        ) {
          continue;
        }
        seen.add(candidate.id);
        seen.add(candidate.slug);
        combined.push(candidate);
      }
      setRecommendedProducts(combined.slice(0, 24));
    });

    return () => {
      cancelled = true;
    };
  }, [product]);

  const handleOpenBackInStock = (skuId?: string) => {
    const targetId = skuId || selectedSku?.id || outOfStockSkus[0]?.id || '';
    setBisSkuId(targetId);
    setBisFeedback(null);
    setBisModalOpen(true);
  };

  const handleSubmitBackInStock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const targetSku =
      (activeVariant?.skus ?? []).find((s) => s.id === bisSkuId) ??
      outOfStockSkus[0] ??
      displaySku;

    if (!targetSku || !bisEmail.trim().includes('@')) {
      setBisFeedback({
        kind: 'error',
        text: 'Vui lòng nhập email hợp lệ để nhận thông báo khi sản phẩm có hàng lại.',
      });
      return;
    }

    setBisSubmitting(true);
    setBisFeedback(null);
    const res = await apiFetch<{ subscribed?: boolean; message?: string }>(
      '/bff/v1/storefront/alerts/back-in-stock',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          productId: product.id,
          skuId: targetSku.id,
          skuCode: targetSku.skuCode,
          sizeCode: targetSku.sizeCode,
          email: bisEmail.trim().toLowerCase(),
          ...(bisPhone.trim() ? { phone: bisPhone.trim() } : {}),
        }),
      },
    );
    setBisSubmitting(false);

    if (res.ok) {
      setBisFeedback({
        kind: 'success',
        text:
          res.data?.message ||
          `Đã đăng ký nhận thông báo cho Size ${targetSku.sizeCode} (${activeVariant?.colorName}).`,
      });
    } else {
      setBisFeedback({
        kind: 'error',
        text:
          res.error?.message ||
          'Không thể đăng ký thông báo lúc này. Vui lòng thử lại sau.',
      });
    }
  };

  const availableSizeCodes = useMemo(() => {
    const set = new Set<string>();
    for (const variant of product.variants) {
      for (const sku of variant.skus) {
        set.add(sku.sizeCode);
      }
    }
    return Array.from(set);
  }, [product.variants]);

  const buildTryOnLaunchOptions = useCallback((): OpenTryOnOptions => {
    const garmentRef = {
      productId: product.id,
      variantId: activeVariant?.id,
      skuId: displaySku?.id,
      slug: product.slug,
    };
    if (product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
      return { mode: TryOnMode.SINGLE, onePiece: garmentRef };
    }
    if (product.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
      return { mode: TryOnMode.SINGLE, lower: garmentRef };
    }
    return { mode: TryOnMode.SINGLE, upper: garmentRef };
  }, [
    activeVariant?.id,
    displaySku?.id,
    product.id,
    product.slug,
    product.tryonGarmentCategory,
  ]);

  const handleOpenTryOn = useCallback(() => {
    openVirtualTryOnModal(buildTryOnLaunchOptions());
  }, [buildTryOnLaunchOptions]);

  useEffect(() => {
    if (!initialOpenTryOn || initialTryOnTriggeredRef.current) return;
    initialTryOnTriggeredRef.current = true;
    openVirtualTryOnModal(buildTryOnLaunchOptions());
  }, [initialOpenTryOn, buildTryOnLaunchOptions]);

  const syncSelectedSkuToSize = useCallback(
    (sizeCode: string) => {
      if (isCanonicalSizeCode(sizeCode)) {
        setVisualizerSize(sizeCode);
      }
      const matchingSku =
        activeVariant?.skus.find((s) => s.sizeCode === sizeCode && s.inStock) ??
        activeVariant?.skus.find((s) => s.sizeCode === sizeCode);
      if (matchingSku && matchingSku.inStock) {
        setSelectedSkuId(matchingSku.id);
        setSizeValidationError(null);
      }
    },
    [activeVariant],
  );

  const runSizeRecommendation = useCallback(
    async (
      profileInput: {
        heightCm: number;
        weightKg: number;
        bustCm?: number;
        waistCm?: number;
        hipCm?: number;
        fitPreference: BodyProfileFitPreference;
      },
      persistProfile: boolean,
    ) => {
      setSizeLoading(true);
      setSizeError(null);

      const payload: Record<string, unknown> = {
        productId: product.id,
        productSlug: product.slug,
        slug: product.slug,
        heightCm: profileInput.heightCm,
        weightKg: profileInput.weightKg,
        fitPreference: profileInput.fitPreference,
      };
      if (profileInput.bustCm && profileInput.bustCm >= 50) {
        payload.bustCm = profileInput.bustCm;
      }
      if (profileInput.waistCm && profileInput.waistCm >= 40) {
        payload.waistCm = profileInput.waistCm;
      }
      if (profileInput.hipCm && profileInput.hipCm >= 50) {
        payload.hipCm = profileInput.hipCm;
      }

      const res = await apiFetch<ExtendedSizeRecommendResponse>(
        '/bff/v1/storefront/size-recommend',
        {
          method: 'POST',
          skipAuthRefresh: true,
          body: JSON.stringify(payload),
        },
      );

      if (res.ok && res.data) {
        const recSize: CanonicalSizeCode = isCanonicalSizeCode(
          res.data.recommendedSize,
        )
          ? res.data.recommendedSize
          : recommendMensApparelSize(
              profileInput.heightCm,
              profileInput.weightKg,
              canonicalFitCode,
            );
        setSizeResult(res.data);
        setVisualizerSize(recSize);
        if (res.data.fitStats) {
          setFitStats(res.data.fitStats);
        }
        syncSelectedSkuToSize(recSize);

        if (persistProfile) {
          const nextProfile: SharedBodyProfileV1 = {
            heightCm: profileInput.heightCm,
            weightKg: profileInput.weightKg,
            ...(profileInput.bustCm ? { bustCm: profileInput.bustCm } : {}),
            ...(profileInput.waistCm ? { waistCm: profileInput.waistCm } : {}),
            ...(profileInput.hipCm ? { hipCm: profileInput.hipCm } : {}),
            fitPreference: profileInput.fitPreference,
            recommendedSize: recSize,
            updatedAt: Date.now(),
          };
          saveSharedBodyProfile(nextProfile);
          setSavedBodyProfile(nextProfile);
          setAdvisorExpanded(false);
        }
      } else {
        setSizeResult(null);
        setSizeError(
          res.error?.message ||
            'Chưa thể kết nối hệ thống tư vấn size lúc này.',
        );
      }
      setSizeLoading(false);
    },
    [canonicalFitCode, product.id, product.slug, syncSelectedSkuToSize],
  );

  useEffect(() => {
    let cancelled = false;
    const localProfile = loadSharedBodyProfile();

    if (localProfile) {
      setSavedBodyProfile(localProfile);
      setHeightCm(localProfile.heightCm);
      setWeightKg(localProfile.weightKg);
      if (localProfile.bustCm || localProfile.chestCm) {
        setBustCm(String(localProfile.chestCm ?? localProfile.bustCm));
      }
      if (localProfile.waistCm) {
        setWaistCm(String(localProfile.waistCm));
        setPantsWaistCm(Math.max(68, Math.min(102, Math.round(localProfile.waistCm))));
      }
      if (localProfile.footLengthCm) {
        setFootLengthCm(localProfile.footLengthCm);
      }
      if (localProfile.hipCm) setHipCm(String(localProfile.hipCm));
      setFitPreference(localProfile.fitPreference);
      if (sizeDomain === 'APPAREL') {
        void runSizeRecommendation(localProfile, false);
      }
    }

    const session = getStoredSession();
    if (session?.accessToken) {
      void apiFetch<CustomerBodyProfileDto>(
        '/bff/v1/customers/me/body-profile',
        { skipAuthRefresh: true },
      ).then((res) => {
        if (cancelled || !res.ok || !res.data) return;
        setProfileBody(res.data);
        if (!localProfile) {
          const mapped: SharedBodyProfileV1 = {
            heightCm: Math.round(res.data.heightCm),
            weightKg: Math.round(res.data.weightKg),
            ...(res.data.bustCm ? { bustCm: res.data.bustCm } : {}),
            ...(res.data.waistCm ? { waistCm: res.data.waistCm } : {}),
            ...(res.data.hipCm ? { hipCm: res.data.hipCm } : {}),
            fitPreference: mapApiFitToProfileFit(res.data.fitPreference),
            updatedAt: Date.now(),
          };
          setSavedBodyProfile(mapped);
          setHeightCm(mapped.heightCm);
          setWeightKg(mapped.weightKg);
          if (mapped.bustCm) setBustCm(String(mapped.bustCm));
          if (mapped.waistCm) setWaistCm(String(mapped.waistCm));
          if (mapped.hipCm) setHipCm(String(mapped.hipCm));
          setFitPreference(mapped.fitPreference);
          if (sizeDomain === 'APPAREL') {
            void runSizeRecommendation(mapped, false);
          }
        }
      });
    }

    const onBodyProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      const latest = detail ?? loadSharedBodyProfile();
      if (!latest) return;
      setSavedBodyProfile(latest);
      setHeightCm(latest.heightCm);
      setWeightKg(latest.weightKg);
      setBustCm(latest.bustCm ? String(latest.bustCm) : '');
      setWaistCm(latest.waistCm ? String(latest.waistCm) : '');
      setHipCm(latest.hipCm ? String(latest.hipCm) : '');
      setFitPreference(latest.fitPreference);
    };

    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onBodyProfileUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(
        BODY_PROFILE_UPDATED_EVENT,
        onBodyProfileUpdated,
      );
    };
  }, [runSizeRecommendation, sizeDomain]);

  useEffect(() => {
    if (!zoomOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setZoomOpen(false);
      if (event.key === 'ArrowRight') {
        setActiveGalleryIdx((prev) => (prev + 1) % galleryImages.length);
      }
      if (event.key === 'ArrowLeft') {
        setActiveGalleryIdx(
          (prev) => (prev - 1 + galleryImages.length) % galleryImages.length,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [galleryImages.length, zoomOpen]);

  const handleVariantChange = (idx: number) => {
    setSelectedVariantIdx(idx);
    setActiveGalleryIdx(0);
    // The model has one baked colour; the photos show the colour just chosen
    setShow3D(false);
    setCartFeedback(null);
    setSizeValidationError(null);
    const nextVariant = product.variants[idx];
    const nextSkus = sortByNaturalSizeOrder(
      nextVariant?.skus ?? [],
      (s) => s.sizeCode,
    );
    if (selectedSku) {
      const sameSizeSku = nextSkus.find(
        (s) => s.sizeCode === selectedSku.sizeCode && s.inStock,
      );
      setSelectedSkuId(sameSizeSku?.id ?? '');
    } else if (nextSkus.length === 1 && nextSkus[0]?.inStock) {
      setSelectedSkuId(nextSkus[0].id);
    } else if (
      nextSkus.length > 0 &&
      nextSkus.every((s) => isFreeSizeCode(s.sizeCode))
    ) {
      setSelectedSkuId(nextSkus.find((s) => s.inStock)?.id ?? '');
    } else {
      setSelectedSkuId('');
    }
  };

  const handleAddToCart = async () => {
    if (!selectedSku) {
      setSizeValidationError('Vui lòng chọn size sản phẩm');
      return;
    }
    if (!selectedSku.inStock) {
      setCartFeedback({
        kind: 'error',
        message: 'Size đã chọn tạm hết hàng. Vui lòng chọn size khác.',
      });
      return;
    }

    setSizeValidationError(null);
    const safeQty = Math.max(1, Math.min(quantity, maxOrderableQty));

    if (!getStoredSession()?.accessToken) {
      requireStorefrontAuthForService({
        type: 'ADD_TO_CART',
        productId: product.id,
        variantId: activeVariant?.id,
        skuId: selectedSku.id,
        sizeCode: selectedSku.sizeCode,
        colorName: activeVariant?.colorName,
        quantity: safeQty,
        unitPriceVnd: activePriceVnd,
        productTitle: product.name,
        thumbnailUrl:
          activeVariant?.lookbookMainUrl ||
          activeVariant?.tryonFlatPreviewUrl ||
          getPrimaryVariantImage(product).lookbookUrl ||
          undefined,
        openCartDrawer: true,
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }

    setAddingToCart(true);
    setCartFeedback(null);

    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({
        skuId: selectedSku.id,
        productId: product.id,
        variantId: activeVariant?.id,
        qty: safeQty,
        fromAiTryon: false,
      }),
    });

    if (res.ok && res.data) {
      emitCartUpdated(res.data);
      void emitPixelEvent({
        eventName: 'AddToCart',
        productIds: [product.id],
        valueVnd: activePriceVnd * safeQty,
      });
      setCartFeedback({
        kind: 'success',
        message: `Đã thêm ${safeQty} × ${product.name} (${activeVariant?.colorName} · Size ${selectedSku.sizeCode}) vào giỏ hàng.`,
      });
      openQuickBagDrawer(null);
    } else {
      setCartFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Chưa thể thêm vào giỏ hàng lúc này. Vui lòng thử lại.',
      });
    }
    setAddingToCart(false);
  };

  const handleComputeSize = async () => {
    if (
      !Number.isFinite(heightCm) ||
      !Number.isFinite(weightKg) ||
      heightCm < 120 ||
      weightKg < 25
    ) {
      setSizeError('Vui lòng chọn chiều cao (cm) và cân nặng (kg) hợp lệ.');
      return;
    }

    const parsedBust = bustCm && Number(bustCm) >= 50 ? Number(bustCm) : undefined;
    const parsedWaist =
      waistCm && Number(waistCm) >= 40 ? Number(waistCm) : undefined;
    const parsedHip = hipCm && Number(hipCm) >= 50 ? Number(hipCm) : undefined;

    await runSizeRecommendation(
      {
        heightCm,
        weightKg,
        bustCm: parsedBust,
        waistCm: parsedWaist,
        hipCm: parsedHip,
        fitPreference,
      },
      true,
    );

    if (sameBodyOnly) {
      void fetchFilteredReviews({
        size: selectedReviewSize,
        matchBody: true,
        h: heightCm,
        w: weightKg,
      });
    }
  };

  const fetchFilteredReviews = useCallback(
    async (opts: { size: string; matchBody: boolean; h: number; w: number }) => {
      setReviewsLoading(true);
      setReviewsError(null);

      const query = new URLSearchParams();
      if (opts.size && opts.size !== 'ALL') {
        query.set('size', opts.size);
      }
      if (opts.matchBody) {
        query.set('heightCm', String(opts.h));
        query.set('weightKg', String(opts.w));
        query.set('toleranceCm', '4');
        query.set('toleranceKg', '4');
      }

      const qs = query.toString();
      let res = await apiFetch<ExtendedProductReviewsResponse>(
        `/bff/v1/storefront/products/${encodeURIComponent(product.slug)}/reviews${qs ? `?${qs}` : ''}`,
        { skipAuthRefresh: true },
      );
      if (!res.ok && res.status === 404) {
        res = await apiFetch<ExtendedProductReviewsResponse>(
          `/bff/v1/storefront/reviews/products/${encodeURIComponent(product.id)}${qs ? `?${qs}` : ''}`,
          { skipAuthRefresh: true },
        );
      }

      if (res.ok && res.data) {
        const nextReviews = Array.isArray(res.data.reviews)
          ? res.data.reviews
          : [];
        setReviews(nextReviews);
        if (res.data.fitStats && res.data.fitStats.totalReviews >= 0) {
          setFitStats(res.data.fitStats);
        }
        const normalizedSummary = normalizeSentimentSummary(
          res.data.sentimentSummary,
        );
        if (normalizedSummary) {
          setSentimentSummary(normalizedSummary);
        } else if (nextReviews.length > 0) {
          setSentimentSummary(computeSentimentSummaryFromReviews(nextReviews));
        }
      } else {
        let localList = [...initialReviews];
        if (opts.size && opts.size !== 'ALL') {
          localList = localList.filter((r) => r.sizePurchased === opts.size);
        }
        if (opts.matchBody) {
          localList = localList.filter(
            (r) =>
              r.reviewerHeightCm != null &&
              r.reviewerWeightKg != null &&
              Math.abs(r.reviewerHeightCm - opts.h) <= 4 &&
              Math.abs(r.reviewerWeightKg - opts.w) <= 4,
          );
        }
        setReviews(localList);
        setReviewsError(
          res.error?.message ||
            'Đang lọc trên dữ liệu đánh giá đã tải gần nhất.',
        );
      }
      setReviewsLoading(false);
    },
    [initialReviews, product.id, product.slug],
  );

  const handleToggleSameBody = async () => {
    const nextValue = !sameBodyOnly;
    setSameBodyOnly(nextValue);
    const targetH = savedBodyProfile
      ? savedBodyProfile.heightCm
      : profileBody
        ? Math.round(profileBody.heightCm)
        : heightCm;
    const targetW = savedBodyProfile
      ? savedBodyProfile.weightKg
      : profileBody
        ? Math.round(profileBody.weightKg)
        : weightKg;
    await fetchFilteredReviews({
      size: selectedReviewSize,
      matchBody: nextValue,
      h: targetH,
      w: targetW,
    });
  };

  const handleReviewSizeChange = async (nextSize: string) => {
    setSelectedReviewSize(nextSize);
    const targetH = savedBodyProfile
      ? savedBodyProfile.heightCm
      : profileBody
        ? Math.round(profileBody.heightCm)
        : heightCm;
    const targetW = savedBodyProfile
      ? savedBodyProfile.weightKg
      : profileBody
        ? Math.round(profileBody.weightKg)
        : weightKg;
    await fetchFilteredReviews({
      size: nextSize,
      matchBody: sameBodyOnly,
      h: targetH,
      w: targetW,
    });
  };

  // Fetch O2O showroom availability when panel opens
  useEffect(() => {
    if (!o2oOpen) return;
    let cancelled = false;
    setO2oLoading(true);
    setO2oDegraded(false);
    setO2oHoldError(null);

    const qs = new URLSearchParams();
    qs.set('productId', product.id);
    if (o2oResolvedSkuId) qs.set('skuId', o2oResolvedSkuId);
    if (o2oCity !== 'ALL') qs.set('provinceQuery', o2oCity);
    if (userCoords) {
      qs.set('lat', String(userCoords.lat));
      qs.set('lng', String(userCoords.lng));
    }
    qs.set('maxFallbacks', '5');

    void apiFetch<unknown>(
      `/bff/v1/storefront/showrooms/availability?${qs.toString()}`,
      { skipAuthRefresh: true, timeoutMs: 4000 },
    ).then((res) => {
      if (cancelled) return;
      if (res.ok && res.data) {
        const normalized = normalizeShowroomAvailabilityResult(res.data);
        setO2oBranches(collectShowroomBranches(normalized));
        setO2oDegraded(false);
      } else {
        setO2oBranches([]);
        setO2oDegraded(true);
      }
      setO2oLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [o2oCity, o2oOpen, o2oResolvedSkuId, product.id, userCoords]);

  const handleLocateNearestStores = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGeoError('Trình duyệt không hỗ trợ định vị GPS.');
      return;
    }
    setGeoLocating(true);
    setGeoError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserCoords({
          lat: Math.round(pos.coords.latitude * 10000) / 10000,
          lng: Math.round(pos.coords.longitude * 10000) / 10000,
        });
        setGeoLocating(false);
      },
      () => {
        setGeoError('Không thể lấy vị trí — vui lòng cấp quyền định vị hoặc chọn TP.HCM / Hà Nội.');
        setGeoLocating(false);
      },
      { enableHighAccuracy: false, timeout: 6000, maximumAge: 120_000 },
    );
  }, []);

  const handleSubmitO2oHold = async (
    event: FormEvent<HTMLFormElement>,
    branch: ShowroomStockBranch,
  ) => {
    event.preventDefault();
    const cleanedPhone = o2oHoldPhone.replace(/[\s.-]+/g, '').trim();
    if (!/^0\d{9}$|^\+84\d{9}$/.test(cleanedPhone)) {
      setO2oHoldError(
        'Vui lòng nhập số điện thoại Việt Nam hợp lệ (VD: 0901234567).',
      );
      return;
    }
    const holdSkuId =
      branch.availableSkus.find((s) => s.skuId === o2oResolvedSkuId)?.skuId ??
      branch.availableSkus.find(
        (s) => s.eligibleForZeroVndHold || s.availableQty >= 2,
      )?.skuId ??
      branch.availableSkus[0]?.skuId ??
      o2oResolvedSkuId;

    if (!holdSkuId) {
      setO2oHoldError(
        'Vui lòng chọn phiên bản kích cỡ trước khi giữ đồ tại cửa hàng.',
      );
      return;
    }

    setO2oHoldSubmitting(true);
    setO2oHoldError(null);
    setO2oHoldSuccess(null);

    try {
      const res = await submitInStoreReservation({
        pickupWarehouseId: branch.warehouseId,
        pickupWarehouseCode: branch.warehouseCode,
        customerName: o2oHoldName.trim() || 'Khách hàng Showroom',
        customerPhone: cleanedPhone,
        holdHours: 24,
        items: [{ skuId: holdSkuId, qty: 1 }],
      });

      if (res.ok && res.data) {
        setO2oHoldSuccess(res.data);
        setO2oHoldBranchId(null);
      } else {
        const mapped = mapInStoreReservationErrorVi({
          status: res.status,
          code: res.error?.code,
          violationCode: res.violationCode,
          message: res.error?.message,
        });
        setO2oHoldError(res.friendlyErrorVi || mapped.friendlyErrorVi);
      }
    } catch (err) {
      const mapped = mapInStoreReservationErrorVi({
        message: err instanceof Error ? err.message : null,
      });
      setO2oHoldError(mapped.friendlyErrorVi);
    } finally {
      setO2oHoldSubmitting(false);
    }
  };

  // Silently hydrate live sentimentSummary on mount if absent
  useEffect(() => {
    if (reviewsDegraded || initialSentimentSummary) return undefined;
    let cancelled = false;
    void (async () => {
      let res = await apiFetch<ExtendedProductReviewsResponse>(
        `/bff/v1/storefront/products/${encodeURIComponent(product.slug)}/reviews`,
        { skipAuthRefresh: true, timeoutMs: 3500 },
      );
      if (!res.ok && res.status === 404) {
        res = await apiFetch<ExtendedProductReviewsResponse>(
          `/bff/v1/storefront/reviews/products/${encodeURIComponent(product.id)}`,
          { skipAuthRefresh: true, timeoutMs: 3500 },
        );
      }
      if (cancelled || !res.ok || !res.data) return;
      const summary = normalizeSentimentSummary(res.data.sentimentSummary);
      if (summary) setSentimentSummary(summary);
      if (Array.isArray(res.data.reviews) && res.data.reviews.length > 0) {
        const freshReviews = res.data.reviews;
        setReviews((prev) => {
          if (prev.length === 0) return freshReviews;
          const prevMissingSentiment = prev.some(
            (r) => !resolveReviewSentimentLabel(r),
          );
          return prevMissingSentiment ? freshReviews : prev;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialSentimentSummary, product.id, product.slug, reviewsDegraded]);

  const effectiveFitStats = sizeResult?.fitStats ?? fitStats;
  const effectiveSentimentSummary = useMemo(
    () => sentimentSummary ?? computeSentimentSummaryFromReviews(reviews),
    [reviews, sentimentSummary],
  );
  const targetFilterHeight = savedBodyProfile
    ? savedBodyProfile.heightCm
    : profileBody
      ? Math.round(profileBody.heightCm)
      : heightCm;
  const targetFilterWeight = savedBodyProfile
    ? savedBodyProfile.weightKg
    : profileBody
      ? Math.round(profileBody.weightKg)
      : weightKg;

  const activeSkuAvailableQty = selectedSku
    ? skuAvailability[selectedSku.id]?.availableQty
    : undefined;

  return (
    <div className="w-full bg-[#FCFCFC] text-[#202020]">
      <div className="mx-auto max-w-[1200px] px-5 py-6 lg:px-[50px]">
        {/* YaMe Breadcrumb */}
        <nav
          aria-label="Breadcrumb"
          className="mb-6 flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
        >
          <Link href="/" className="transition-colors hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <Link
            href={`/bo-suu-tap/${encodeURIComponent(product.categorySlug)}`}
            className="transition-colors hover:underline"
          >
            {product.categoryName}
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <span className="text-[#666666]">{product.name}</span>
        </nav>

        {/* Asymmetric 2-Column YaMe Top Layout */}
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-12 lg:gap-12">
          {/* Left Gallery (7 cols) */}
          <div id="pdp-overview" className="space-y-3 lg:col-span-7">
            <div className="group relative aspect-[5/6] w-full overflow-hidden rounded-none bg-[#F4F4F4]">
              {show3D && model3dUrl ? (
                <Product3DViewer url={model3dUrl} name={product.name} />
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setZoomOpen(true)}
                    aria-label="Phóng to ảnh sản phẩm toàn màn hình"
                    className="block h-full w-full cursor-zoom-in text-left"
                  >
                    <img
                      src={normalizeMediaUrl(activeGalleryMedia.url) ?? activeGalleryMedia.url}
                      alt={activeGalleryMedia.label}
                      className={`h-full w-full transition-transform duration-500 group-hover:scale-[1.02] ${
                        activeGalleryMedia.isFlat
                          ? 'bg-[#F4F4F4] object-contain p-6'
                          : 'object-cover'
                      }`}
                    />
                  </button>

                  {galleryImages.length > 1 ? (
                    <>
                      <button
                        type="button"
                        aria-label="Ảnh trước"
                        onClick={() =>
                          setActiveGalleryIdx(
                            (prev) =>
                              (prev - 1 + galleryImages.length) %
                              galleryImages.length,
                          )
                        }
                        className="absolute top-1/2 left-3 flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-none border border-[#202020]/15 bg-[#FFFFFF]/90 text-[18px] text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        aria-label="Ảnh tiếp theo"
                        onClick={() =>
                          setActiveGalleryIdx(
                            (prev) => (prev + 1) % galleryImages.length,
                          )
                        }
                        className="absolute top-1/2 right-3 flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-none border border-[#202020]/15 bg-[#FFFFFF]/90 text-[18px] text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                      >
                        ›
                      </button>
                    </>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => setZoomOpen(true)}
                    className="absolute right-3 bottom-3 cursor-pointer rounded-none border border-[#202020]/20 bg-[#FFFFFF]/95 px-3 py-1.5 text-[12px] font-medium text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                  >
                    Phóng to
                  </button>
                </>
              )}

              {model3dUrl ? (
                <button
                  type="button"
                  data-testid="pdp-3d-toggle"
                  onClick={() => setShow3D((prev) => !prev)}
                  className="absolute bottom-3 left-3 cursor-pointer rounded-none border border-[#202020]/20 bg-[#FFFFFF]/95 px-3 py-1.5 text-[12px] font-medium text-[#202020] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  {show3D ? 'Xem ảnh' : 'Xoay 3D'}
                </button>
              ) : null}
            </div>

            {/* Horizontal 84x84 Square Thumbnail Strip */}
            <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
              {galleryImages.map((img, idx) => {
                const isActive = !show3D && idx === safeGalleryIdx;
                return (
                  <button
                    key={img.id}
                    type="button"
                    onClick={() => {
                      setActiveGalleryIdx(idx);
                      setShow3D(false);
                    }}
                    aria-label={`Xem ảnh ${idx + 1}`}
                    aria-current={isActive ? 'true' : undefined}
                    className={`h-[84px] w-[84px] shrink-0 cursor-pointer overflow-hidden rounded-none bg-[#F4F4F4] transition-opacity ${
                      isActive
                        ? 'border border-[#111111] opacity-100'
                        : 'border border-transparent opacity-75 hover:opacity-100'
                    }`}
                  >
                    <img
                      src={normalizeMediaUrl(img.url) ?? img.url}
                      alt={img.label}
                      className={`h-full w-full ${
                        img.isFlat ? 'object-contain p-1.5' : 'object-cover'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Sticky Buy Box (5 cols) */}
          <div
            id="pdp-buy"
            className="scroll-mt-28 lg:sticky lg:top-[100px] lg:col-span-5"
          >
            {/* 1. Clean Sans-Serif H1 Title */}
            <h1 className="text-[22px] leading-[1.3] font-medium text-[#000000] sm:text-[26px]">
              {product.name}
            </h1>

            {/* 2. Price Row: strikethrough MSRP BEFORE bold active price + Campaign & Freeship pills */}
            <div className="mt-3 flex flex-wrap items-center gap-2.5 tabular-nums">
              {activeOriginalPriceVnd ? (
                <span className="text-[15px] whitespace-nowrap text-[#888888] line-through tabular-nums">
                  {FORMAT_VND(activeOriginalPriceVnd)}
                </span>
              ) : null}
              <span className="text-[18px] font-bold whitespace-nowrap text-[#111111] tabular-nums">
                {FORMAT_VND(activePriceVnd)}
              </span>
              {activeDiscountPct > 0 ? (
                <span
                  data-testid="pdp-discount-campaign-badge"
                  className="rounded-none bg-[#1C2024] px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] tabular-nums"
                >
                  {activeFlashSale
                    ? `FLASH SALE -${activeDiscountPct}%`
                    : activeDiscountPct >= 25
                      ? `OUTLET -${activeDiscountPct}%`
                      : activeDiscountPct >= 18
                        ? `DÙNG THỬ -${activeDiscountPct}%`
                        : `-${activeDiscountPct}%`}
                </span>
              ) : null}
              <span className="rounded-full border border-[#202020]/30 px-2.5 py-0.5 text-[11px] whitespace-nowrap text-[#202020]">
                Miễn phí ship*
              </span>
            </div>

            {/* YaMe Dual-Axis VIP 5%–15% Preview Strip (strictly non-double-stacked on >=20% / Flash Sale) */}
            <p
              data-testid="pdp-vip-discount-note"
              className="mt-1.5 text-[12px] text-[#454A4C] tabular-nums"
            >
              {isDeepPromoNonStackable
                ? `Giá ưu đãi chiến dịch (-${activeDiscountPct}%) · Không áp dụng cộng dồn chiết khấu thẻ VIP`
                : memberVipPct >= 5
                  ? `Đặc quyền VIP của bạn (-${memberVipPct}%): chỉ còn ${FORMAT_VND(Math.round(activePriceVnd * (1 - memberVipPct / 100)))} · Freeship từ 50.000₫`
                  : 'Đặc quyền Thành viên VIP giảm thêm 5%–15% trọn đời · Freeship toàn quốc từ 50.000₫'}
            </p>

            {/* 3. SKU Line + YaMe F1–F5 Fit Tag */}
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-[#666666] tabular-nums">
              <span>
                Mã sản phẩm: {displaySku?.skuCode ?? product.slug.toUpperCase()}
              </span>
              {sizeDomain === 'APPAREL' || sizeDomain === 'WAIST_PANTS' ? (
                <span
                  data-testid="pdp-yame-fit-badge"
                  className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 text-[11px] font-medium text-[#202020]"
                >
                  {fitBadgeLabelVi}
                </span>
              ) : null}
            </div>

            {activeFlashSale ? (
              <div className="mt-3">
                <FlashSaleCountdown
                  endsAt={activeFlashSale.endsAt}
                  flashQuota={activeFlashSale.flashQuota}
                  soldQty={activeFlashSale.soldQty}
                  flashPriceVnd={activeFlashSale.flashPriceVnd}
                  originalPriceVnd={
                    activeFlashSale.originalPriceVnd ?? displaySku?.basePriceVnd
                  }
                  label={activeFlashSale.flashSaleTitle || 'Flash Sale TryVibe'}
                  variant="card"
                />
              </div>
            ) : null}

            {/* 4. Pill-Shaped Size / Volume / Footwear Selector */}
            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-[#202020]">
                  {sizeDomain === 'PERFUME'
                    ? 'Dung tích'
                    : sizeDomain === 'SHOES'
                      ? 'Size Giày / Dép (EU)'
                      : sizeDomain === 'WAIST_PANTS'
                        ? 'Size Quần Nam'
                        : 'Size'}
                  {selectedSku ? `: ${selectedSku.sizeCode}` : ''}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  {calibratedSizeRows.length > 0 &&
                  dynamicSizeChartColumns.length > 0 ? (
                    <button
                      type="button"
                      data-testid="pdp-open-size-chart-btn"
                      onClick={handleJumpToSizeChart}
                      className="cursor-pointer text-[12px] font-medium text-[#111111] underline underline-offset-4 hover:text-[#000000]"
                    >
                      Bảng thông số kích cỡ →
                    </button>
                  ) : null}
                  {sizeDomain === 'SHOES' ? (
                    <button
                      type="button"
                      onClick={() => setAdvisorExpanded((prev) => !prev)}
                      className="cursor-pointer text-[12px] text-[#666666] underline underline-offset-4 hover:text-[#000000]"
                    >
                      Đo chiều dài bàn chân (cm)
                    </button>
                  ) : sizeDomain === 'WAIST_PANTS' ? (
                    <button
                      type="button"
                      onClick={() => setAdvisorExpanded((prev) => !prev)}
                      className="cursor-pointer text-[12px] text-[#666666] underline underline-offset-4 hover:text-[#000000]"
                    >
                      Tư vấn chọn size quần (29–36)
                    </button>
                  ) : sizeDomain === 'APPAREL' ? (
                    <button
                      type="button"
                      onClick={() => setAdvisorExpanded((prev) => !prev)}
                      className="cursor-pointer text-[12px] text-[#666666] underline underline-offset-4 hover:text-[#000000]"
                    >
                      {sizeResult
                        ? `Gợi ý AI: Size ${sizeResult.recommendedSize}`
                        : 'Tư vấn chọn size'}
                    </button>
                  ) : null}
                </div>
              </div>

              <div
                role="radiogroup"
                aria-label="Chọn kích cỡ sản phẩm"
                className="mt-2.5 flex flex-wrap gap-2"
              >
                {sortedActiveSkus.map((sku) => {
                  const selected = sku.id === selectedSku?.id;
                  const isRecommended =
                    sizeResult?.recommendedSize === sku.sizeCode;
                  return (
                    <button
                      key={sku.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`pdp-size-btn-${sku.sizeCode}`}
                      onClick={() => {
                        if (!sku.inStock) {
                          handleOpenBackInStock(sku.id);
                          return;
                        }
                        setSelectedSkuId(sku.id);
                        setSizeValidationError(null);
                        setCartFeedback(null);
                        if (isCanonicalSizeCode(sku.sizeCode)) {
                          setVisualizerSize(sku.sizeCode);
                        }
                      }}
                      className={`inline-flex h-[38px] min-w-[52px] cursor-pointer items-center justify-center rounded-[40px] border px-4 text-[13px] transition-colors ${
                        selected
                          ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                          : sku.inStock
                            ? 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                            : 'border-[#CCCCCC] bg-[#F4F4F4] text-[#888888] line-through'
                      }`}
                    >
                      <span>{sku.sizeCode}</span>
                      {isRecommended ? (
                        <span
                          title="Size gợi ý từ số đo của bạn"
                          className={`ml-1.5 inline-block h-1.5 w-1.5 rounded-full ${
                            selected ? 'bg-[#FFDE59]' : 'bg-[#15803D]'
                          }`}
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {sizeValidationError ? (
                <p
                  role="alert"
                  data-testid="pdp-size-validation-error"
                  className="mt-2 text-[13px] font-medium text-[#C81E1E]"
                >
                  {sizeValidationError}
                </p>
              ) : null}

              {selectedSku?.inStock &&
              typeof activeSkuAvailableQty === 'number' &&
              activeSkuAvailableQty >= 1 &&
              activeSkuAvailableQty <= 5 ? (
                <p
                  data-testid="pdp-low-stock-urgency"
                  className="mt-2 text-[12px] font-medium tabular-nums text-[#C81E1E]"
                >
                  Chỉ còn {activeSkuAvailableQty} sản phẩm Size{' '}
                  {selectedSku.sizeCode} tại kho trực tuyến
                </p>
              ) : null}

              {outOfStockSkus.length > 0 ? (
                <button
                  type="button"
                  data-testid="pdp-oos-notify-link"
                  onClick={() => handleOpenBackInStock(outOfStockSkus[0]?.id)}
                  className="mt-2 block cursor-pointer text-[12px] text-[#666666] underline underline-offset-4 hover:text-[#111111]"
                >
                  Size tạm hết ({outOfStockSkus.map((s) => s.sizeCode).join(', ')})? Báo tôi khi có hàng lại
                </button>
              ) : null}

              {/* Live Selected-Size Measurement & Core Attribute Card */}
              <div
                data-testid="pdp-selected-size-specs-card"
                className="mt-3 space-y-1.5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[12.5px] leading-snug text-[#202020]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold text-[#111111]">
                    {pdpSelectedSizeSpecs.titleVi}
                  </p>
                  {calibratedSizeRows.length > 0 &&
                  dynamicSizeChartColumns.length > 0 ? (
                    <button
                      type="button"
                      onClick={handleJumpToSizeChart}
                      className="cursor-pointer text-[11.5px] font-medium text-[#666666] underline underline-offset-2 hover:text-[#111111]"
                    >
                      Xem toàn bộ bảng size ↓
                    </button>
                  ) : null}
                </div>

                {pdpSelectedSizeSpecs.primaryMetricsVi.length > 0 ? (
                  <p className="font-medium tabular-nums text-[#111111]">
                    {pdpSelectedSizeSpecs.primaryMetricsVi.join(' · ')}
                  </p>
                ) : null}

                {pdpSelectedSizeSpecs.bodyFitHintVi ? (
                  <p className="tabular-nums text-[#666666]">
                    {pdpSelectedSizeSpecs.bodyFitHintVi}
                  </p>
                ) : null}

                {pdpSelectedSizeSpecs.attributeItemsVi.length > 0 ? (
                  <p className="border-t border-[#EEEEEE] pt-1.5 text-[11.5px] text-[#666666]">
                    {pdpSelectedSizeSpecs.attributeItemsVi.join(' · ')}
                  </p>
                ) : null}
              </div>

              {/* Domain-Specific Info & Recommender Blocks */}
              {sizeDomain === 'PERFUME' ? (
                <div
                  data-testid="pdp-perfume-notes-card"
                  className="mt-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[12.5px]"
                >
                  <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#111111]">
                    Nước Hoa Nam Eau De Parfum · Lưu hương 6–8 giờ
                  </p>
                  <p className="mt-1 leading-relaxed text-[#454A4C]">
                    {product.subtitle ||
                      product.fabricComposition ||
                      'Hương gỗ nam tính & cam bergamot tươi mát · Chọn chai 8ml bỏ túi dùng thử hoặc 50ml tiêu chuẩn.'}
                  </p>
                </div>
              ) : sizeDomain === 'FREE_SIZE' ? (
                <p
                  data-testid="pdp-freesize-spec-note"
                  className="mt-2.5 border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-[12px] text-[#454A4C]"
                >
                  Phụ kiện Nam Freesize chuẩn kích thước sử dụng hằng ngày ·{' '}
                  {product.fabricComposition}
                  {product.fabricWeight ? ` (${product.fabricWeight})` : ''}
                </p>
              ) : sizeDomain === 'SHOES' ? (
                <div
                  data-testid="pdp-shoe-size-advisor"
                  className={
                    advisorExpanded
                      ? 'mt-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4'
                      : 'sr-only'
                  }
                >
                  <div className="flex items-center justify-between text-[12px]">
                    <label
                      htmlFor="pdp-foot-length-slider"
                      className="font-semibold uppercase tracking-[0.06em] text-[#202020]"
                    >
                      Chiều dài bàn chân Nam
                    </label>
                    <span className="font-bold tabular-nums text-[#111111]">
                      {footLengthCm.toFixed(1)} cm
                    </span>
                  </div>
                  <input
                    id="pdp-foot-length-slider"
                    data-testid="pdp-foot-length-slider"
                    type="range"
                    min={23.5}
                    max={29}
                    step={0.5}
                    value={footLengthCm}
                    onChange={(e) => setFootLengthCm(Number(e.target.value))}
                    className="mt-2 w-full accent-[#1C2024]"
                  />
                  {(() => {
                    const isDualSandal = (activeVariant?.skus ?? []).some((s) =>
                      s.sizeCode.includes('-'),
                    );
                    const recShoeSize = recommendMensEuShoeSize(
                      footLengthCm,
                      isDualSandal,
                    );
                    return (
                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[#EEEEEE] pt-2.5 text-[12px]">
                        <span>
                          Gợi ý chuẩn EU:{' '}
                          <strong className="text-[14px] text-[#111111]">
                            Size {recShoeSize}
                          </strong>
                        </span>
                        <button
                          type="button"
                          data-testid="pdp-apply-shoe-size-btn"
                          onClick={() => {
                            syncSelectedSkuToSize(recShoeSize);
                            setAdvisorExpanded(false);
                          }}
                          className="h-[34px] cursor-pointer rounded-none bg-[#1C2024] px-3.5 text-[12px] font-medium text-[#FFFFFF] hover:bg-[#000000]"
                        >
                          Chọn Size {recShoeSize}
                        </button>
                      </div>
                    );
                  })()}
                </div>
              ) : sizeDomain === 'WAIST_PANTS' ? (
                <div
                  data-testid="pdp-waist-size-advisor"
                  className={
                    advisorExpanded
                      ? 'mt-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4'
                      : 'sr-only'
                  }
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-2.5 text-[12px]">
                      <div className="flex justify-between">
                        <span className="text-[#666666]">Vòng lưng quần</span>
                        <strong className="tabular-nums text-[#111111]">
                          {pantsWaistCm} cm
                        </strong>
                      </div>
                      <input
                        data-testid="pdp-waist-cm-slider"
                        type="range"
                        min={68}
                        max={102}
                        value={pantsWaistCm}
                        onChange={(e) => setPantsWaistCm(Number(e.target.value))}
                        className="mt-1.5 w-full accent-[#1C2024]"
                      />
                    </div>
                    <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-2.5 text-[12px]">
                      <div className="flex justify-between">
                        <span className="text-[#666666]">Cân nặng</span>
                        <strong className="tabular-nums text-[#111111]">
                          {weightKg} kg
                        </strong>
                      </div>
                      <input
                        type="range"
                        min={48}
                        max={120}
                        value={weightKg}
                        onChange={(e) => setWeightKg(Number(e.target.value))}
                        className="mt-1.5 w-full accent-[#1C2024]"
                      />
                    </div>
                  </div>
                  {(() => {
                    const recWaist = recommendMensWaistSize(
                      pantsWaistCm,
                      weightKg,
                    );
                    return (
                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[#EEEEEE] pt-2.5 text-[12px]">
                        <span>
                          Gợi ý quần Nam ({fitBadgeLabelVi.split(' · ')[0]}):{' '}
                          <strong className="text-[14px] text-[#111111]">
                            Size {recWaist}
                          </strong>
                        </span>
                        <button
                          type="button"
                          data-testid="pdp-apply-waist-size-btn"
                          onClick={() => {
                            syncSelectedSkuToSize(recWaist);
                            setAdvisorExpanded(false);
                          }}
                          className="h-[34px] cursor-pointer rounded-none bg-[#1C2024] px-3.5 text-[12px] font-medium text-[#FFFFFF] hover:bg-[#000000]"
                        >
                          Chọn Size {recWaist}
                        </button>
                      </div>
                    );
                  })()}
                </div>
              ) : null}

              {/* Collapsible Honest Apparel Size Advisor Panel (S–XXL) */}
              <div
                id="pdp-size-advisor"
                data-testid="pdp-size-advisor"
                className={
                  sizeDomain === 'APPAREL' && advisorExpanded
                    ? 'mt-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4'
                    : 'sr-only'
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[12px] font-semibold uppercase tracking-[0.08em] text-[#202020]">
                    Tư vấn kích cỡ theo số đo thực tế
                  </p>
                  {savedBodyProfile ? (
                    <button
                      type="button"
                      data-testid="pdp-edit-size-profile-btn"
                      onClick={() => setAdvisorExpanded(false)}
                      className="cursor-pointer text-[12px] text-[#666666] underline"
                    >
                      Đóng
                    </button>
                  ) : null}
                </div>

                {!savedBodyProfile && !advisorExpanded ? (
                  <button
                    type="button"
                    data-testid="pdp-calculate-size-cta"
                    onClick={() => setAdvisorExpanded(true)}
                    className="mt-2 text-[12px] underline"
                  >
                    Tính chuẩn Size của bạn
                  </button>
                ) : null}

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-3">
                    <div className="flex items-center justify-between text-[12px]">
                      <label htmlFor="pdp-advisor-height" className="text-[#666666]">
                        Chiều cao
                      </label>
                      <span className="font-semibold tabular-nums text-[#111111]">
                        {heightCm} cm
                      </span>
                    </div>
                    <input
                      id="pdp-advisor-height"
                      data-testid="pdp-height-slider"
                      type="range"
                      min={155}
                      max={198}
                      value={heightCm}
                      onChange={(e) => setHeightCm(Number(e.target.value))}
                      className="mt-2 w-full accent-[#1C2024]"
                    />
                  </div>
                  <div className="rounded-none border border-[#E5E5E3] bg-[#FCFCFC] p-3">
                    <div className="flex items-center justify-between text-[12px]">
                      <label htmlFor="pdp-advisor-weight" className="text-[#666666]">
                        Cân nặng
                      </label>
                      <span className="font-semibold tabular-nums text-[#111111]">
                        {weightKg} kg
                      </span>
                    </div>
                    <input
                      id="pdp-advisor-weight"
                      data-testid="pdp-weight-slider"
                      type="range"
                      min={48}
                      max={120}
                      value={weightKg}
                      onChange={(e) => setWeightKg(Number(e.target.value))}
                      className="mt-2 w-full accent-[#1C2024]"
                    />
                  </div>
                </div>

                <div className="mt-2.5">
                  <button
                    type="button"
                    onClick={() => setShowExtraMeasurements((prev) => !prev)}
                    className="cursor-pointer text-[12px] text-[#202020] underline underline-offset-4"
                  >
                    {showExtraMeasurements
                      ? 'Ẩn số đo Ngực / Eo / Hông'
                      : '+ Nhập thêm Ngực / Eo / Hông (tùy chọn)'}
                  </button>
                  {showExtraMeasurements ? (
                    <div className="mt-2 grid grid-cols-3 gap-2">
                      <input
                        type="number"
                        min={60}
                        max={150}
                        placeholder="Ngực (cm)"
                        value={bustCm}
                        onChange={(e) => setBustCm(e.target.value)}
                        className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] tabular-nums outline-none focus:border-[#111111]"
                      />
                      <input
                        type="number"
                        min={45}
                        max={140}
                        placeholder="Eo (cm)"
                        value={waistCm}
                        onChange={(e) => setWaistCm(e.target.value)}
                        className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] tabular-nums outline-none focus:border-[#111111]"
                      />
                      <input
                        type="number"
                        min={65}
                        max={160}
                        placeholder="Hông (cm)"
                        value={hipCm}
                        onChange={(e) => setHipCm(e.target.value)}
                        className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] tabular-nums outline-none focus:border-[#111111]"
                      />
                    </div>
                  ) : null}
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {BODY_FIT_PREFERENCE_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      data-testid={`pdp-fit-pref-${option.value}`}
                      onClick={() => setFitPreference(option.value)}
                      className={`cursor-pointer rounded-none border px-3 py-1.5 text-[12px] transition-colors ${
                        fitPreference === option.value
                          ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                          : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  data-testid="pdp-submit-size-btn"
                  disabled={sizeLoading}
                  onClick={() => void handleComputeSize()}
                  className="mt-3 h-[40px] w-full cursor-pointer rounded-none bg-[#1C2024] px-4 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                >
                  {sizeLoading ? 'Đang đối chiếu thông số...' : 'Áp dụng số đo'}
                </button>

                {sizeError ? (
                  <p className="mt-2 text-[12px] text-[#C81E1E]">{sizeError}</p>
                ) : null}

                {sizeResult ? (
                  <div className="mt-3 space-y-3 border-t border-[#EEEEEE] pt-3">
                    <div className="flex items-center justify-between text-[12px]">
                      <span>
                        Đề xuất ({targetFilterHeight}cm · {targetFilterWeight}kg):{' '}
                        <strong
                          data-testid="pdp-recommended-size-badge"
                          className="text-[14px] text-[#111111]"
                        >
                          Size {sizeResult.recommendedSize}
                        </strong>
                      </span>
                      <span className="tabular-nums text-[#666666]">
                        Điểm tin cậy {Math.round(sizeResult.confidence * 100)}/100
                      </span>
                    </div>
                    <AnatomicalFitVisualizer
                      recommendedSize={
                        isCanonicalSizeCode(sizeResult.recommendedSize)
                          ? sizeResult.recommendedSize
                          : 'L'
                      }
                      selectedSize={visualizerSize}
                      onSelectSize={(nextSize) => syncSelectedSkuToSize(nextSize)}
                      fitZones={sizeResult.fitZones}
                      allSizesFitZones={sizeResult.allSizesFitZones}
                      availableSizes={CANONICAL_SIZE_CODES.map((code) => ({
                        sizeCode: code,
                        inStock: Boolean(
                          activeVariant?.skus.some(
                            (s) => s.sizeCode === code && s.inStock,
                          ),
                        ),
                      }))}
                      estimatedMeasurements={sizeResult.estimatedMeasurements}
                      rationaleVi={sizeResult.rationaleVi}
                      crowdAdjusted={Boolean(sizeResult.crowdAdjusted)}
                      crowdAdjustmentReason={
                        sizeResult.crowdAdjustmentReason ?? null
                      }
                      theme="light"
                      compact
                    />
                  </div>
                ) : null}
              </div>
            </div>

            {/* 5. Thin Divider */}
            <hr className="my-5 border-0 border-t border-[#202020]/[0.08]" />

            {/* 6. Outlined Full-Width O2O Store Availability Button + 3D Try-On & Outfit Studio Button */}
            <div className="space-y-2.5">
              <button
                type="button"
                aria-expanded={o2oOpen}
                onClick={() => setO2oOpen((prev) => !prev)}
                className="flex h-[47px] w-full cursor-pointer items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Kiểm tra cửa hàng có hàng gần nhất
              </button>

              {/* O2O Showroom Stock & 0₫ Reservation Panel */}
              <div
                data-testid="pdp-o2o-showroom-stock"
                className={
                  o2oOpen
                    ? 'rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4'
                    : 'hidden'
                }
              >
                <div
                  role="group"
                  aria-label="Lọc cửa hàng theo thành phố"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {O2O_CITY_FILTERS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`pdp-o2o-city-${opt.value}`}
                      onClick={() => {
                        setO2oCity(opt.value);
                        setO2oHoldBranchId(null);
                        setO2oHoldError(null);
                      }}
                      className={`cursor-pointer rounded-none border px-3 py-1 text-[12px] font-medium transition-colors ${
                        o2oCity === opt.value
                          ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                          : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    data-testid="pdp-o2o-geolocate-btn"
                    disabled={geoLocating}
                    onClick={handleLocateNearestStores}
                    className={`cursor-pointer rounded-none border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      userCoords
                        ? 'border-[#15803D] bg-[#FFFFFF] text-[#15803D]'
                        : 'border-[#1C2024] bg-[#FFFFFF] text-[#1C2024] hover:bg-[#1C2024] hover:text-[#FFFFFF]'
                    }`}
                  >
                    {geoLocating
                      ? 'Đang định vị...'
                      : userCoords
                        ? '✓ Gần tôi nhất'
                        : 'Định vị gần tôi'}
                  </button>
                  {displaySku ? (
                    <span className="ml-auto text-[11px] whitespace-nowrap tabular-nums text-[#666666]">
                      {activeVariant?.colorName} · Size {displaySku.sizeCode}
                    </span>
                  ) : null}
                </div>
                {geoError ? (
                  <p className="mt-2 text-[11.5px] text-[#C81E1E]">{geoError}</p>
                ) : null}

                {o2oHoldSuccess ? (
                  <div
                    data-testid="pdp-o2o-hold-success"
                    role="status"
                    className="mt-3 rounded-none border border-[#15803D]/35 bg-[#FCFCFC] p-3 text-[12px] text-[#202020]"
                  >
                    <p className="font-semibold text-[#15803D]">
                      Đã giữ đồ 0₫ thành công · Mã {o2oHoldSuccess.orderCode}
                    </p>
                    <p className="mt-1 text-[#666666]">
                      Chi nhánh:{' '}
                      <strong className="text-[#111111]">
                        {o2oHoldSuccess.pickupWarehouseName}
                      </strong>{' '}
                      · Giữ trong{' '}
                      <span className="tabular-nums">
                        {o2oHoldSuccess.holdHours}h
                      </span>
                    </p>
                    <div className="mt-2 flex items-center gap-3">
                      <Link
                        href={`/tra-cuu-don-hang?code=${encodeURIComponent(o2oHoldSuccess.orderCode)}`}
                        className="font-medium text-[#111111] underline"
                      >
                        Xem phiếu giữ đồ →
                      </Link>
                      <button
                        type="button"
                        onClick={() => setO2oHoldSuccess(null)}
                        className="cursor-pointer text-[#666666] hover:text-[#111111]"
                      >
                        Đóng
                      </button>
                    </div>
                  </div>
                ) : null}

                {o2oLoading ? (
                  <p className="mt-3 border border-[#EEEEEE] bg-[#FCFCFC] px-3 py-3 text-center text-[12px] text-[#666666]">
                    Đang kiểm tra tồn kho thực tế tại hệ thống cửa hàng...
                  </p>
                ) : o2oBranches.length === 0 ? (
                  <div
                    data-testid="pdp-o2o-empty"
                    className="mt-3 border border-[#EEEEEE] bg-[#FCFCFC] px-3.5 py-3 text-[12px] leading-relaxed text-[#666666]"
                  >
                    {o2oDegraded
                      ? 'Hệ thống tồn kho cửa hàng đang đồng bộ. Bạn có thể đặt giao tận nơi toàn quốc.'
                      : 'Chưa có cửa hàng còn sẵn phiên bản này tại khu vực đang chọn. Thử chuyển sang "Tất cả" hoặc đặt giao tận nơi.'}
                  </div>
                ) : (
                  <div className="mt-3 space-y-2">
                    {o2oPagination.pageItems.map((branch) => {
                      const safeMapsUrl = sanitizeSafeExternalHttpUrl(
                        branch.googleMapsUrl,
                      );
                      const fullAddress = [
                        branch.streetAddress,
                        branch.districtName,
                        branch.provinceCity,
                      ]
                        .filter(Boolean)
                        .join(', ');
                      const isFormOpen = o2oHoldBranchId === branch.warehouseId;
                      const distKm = resolveBranchDistanceKm(branch, userCoords);

                      return (
                        <div
                          key={branch.warehouseId}
                          data-testid={`pdp-o2o-branch-${branch.warehouseCode}`}
                          className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-3"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <p
                                  className="truncate text-[13px] font-medium text-[#111111]"
                                  title={branch.warehouseName}
                                >
                                  {branch.warehouseName}
                                </p>
                                {distKm !== null ? (
                                  <span className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-1.5 py-0.25 text-[10.5px] font-medium whitespace-nowrap tabular-nums text-[#202020]">
                                    {distKm} km
                                  </span>
                                ) : null}
                              </div>
                              {fullAddress ? (
                                <p
                                  className="mt-0.5 truncate text-[12px] text-[#666666]"
                                  title={fullAddress}
                                >
                                  {fullAddress}
                                </p>
                              ) : null}
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#666666]">
                                {branch.openingHoursVi ? (
                                  <span>{branch.openingHoursVi}</span>
                                ) : null}
                                {safeMapsUrl ? (
                                  <a
                                    href={safeMapsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[#111111] underline"
                                  >
                                    Chỉ đường
                                  </a>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-1.5">
                              <span className="border border-[#15803D]/30 bg-[#FFFFFF] px-2 py-0.5 text-[11px] font-medium whitespace-nowrap tabular-nums text-[#15803D]">
                                Còn {branch.availableQty} sp
                              </span>
                              <button
                                type="button"
                                data-testid={`pdp-o2o-hold-trigger-${branch.warehouseCode}`}
                                onClick={() => {
                                  setO2oHoldBranchId(
                                    isFormOpen ? null : branch.warehouseId,
                                  );
                                  setO2oHoldError(null);
                                }}
                                className="cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                              >
                                {isFormOpen ? 'Đóng' : 'Giữ đồ 0₫'}
                              </button>
                            </div>
                          </div>

                          {isFormOpen ? (
                            <form
                              data-testid={`pdp-o2o-hold-form-${branch.warehouseCode}`}
                              onSubmit={(e) =>
                                void handleSubmitO2oHold(e, branch)
                              }
                              className="mt-3 space-y-2.5 border-t border-[#EEEEEE] pt-3"
                            >
                              <div className="grid gap-2 sm:grid-cols-2">
                                <input
                                  type="text"
                                  value={o2oHoldName}
                                  onChange={(e) =>
                                    setO2oHoldName(e.target.value)
                                  }
                                  placeholder="Họ tên người nhận"
                                  data-testid="pdp-o2o-hold-name"
                                  className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 py-2 text-[12px] text-[#202020] outline-none focus:border-[#111111]"
                                />
                                <input
                                  type="tel"
                                  required
                                  value={o2oHoldPhone}
                                  onChange={(e) =>
                                    setO2oHoldPhone(e.target.value)
                                  }
                                  placeholder="Số điện thoại (0901234567) *"
                                  data-testid="pdp-o2o-hold-phone"
                                  className="rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 py-2 text-[12px] tabular-nums text-[#202020] outline-none focus:border-[#111111]"
                                />
                              </div>
                              {o2oHoldError ? (
                                <p
                                  role="alert"
                                  data-testid="pdp-o2o-hold-error"
                                  className="text-[12px] text-[#C81E1E]"
                                >
                                  {o2oHoldError}
                                </p>
                              ) : null}
                              <button
                                type="submit"
                                disabled={o2oHoldSubmitting}
                                data-testid="pdp-o2o-hold-submit"
                                className="h-[40px] w-full cursor-pointer rounded-none bg-[#1C2024] px-3 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                              >
                                {o2oHoldSubmitting
                                  ? 'Đang tạo phiếu giữ đồ 0₫...'
                                  : 'Xác nhận giữ đồ 0₫ tại cửa hàng'}
                              </button>
                            </form>
                          ) : null}
                        </div>
                      );
                    })}

                    <PaginationBar
                      page={o2oPagination.page}
                      totalPages={o2oPagination.totalPages}
                      totalItems={o2oPagination.totalItems}
                      pageSize={o2oPagination.pageSize}
                      pageSizeOptions={[5, 10, 20]}
                      itemLabel="cửa hàng"
                      compact
                      alwaysShow
                      ariaLabel="Phân trang danh sách cửa hàng còn hàng"
                      testId="pdp-o2o-showroom-pagination"
                      onPageChange={o2oPagination.setPage}
                      onPageSizeChange={o2oPagination.setPageSize}
                    />
                  </div>
                )}
              </div>

              {/* Clean Sharp Secondary Action: Thử đồ 3D (only for wearable garments) & Phối bộ Studio */}
              {canUseVton ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    data-testid="pdp-tryon-3d-btn"
                    onClick={handleOpenTryOn}
                    className="flex h-[42px] cursor-pointer items-center justify-center rounded-none border border-[#202020]/35 bg-[#FFFFFF] px-3 text-[12.5px] font-medium text-[#202020] transition-colors hover:border-[#1C2024] hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                  >
                    Thử đồ 3D trực tiếp
                  </button>
                  <Link
                    href={`/phoi-do?productId=${encodeURIComponent(product.id)}`}
                    data-testid="pdp-full-studio-link"
                    className="flex h-[42px] items-center justify-center rounded-none border border-[#202020]/35 bg-[#FFFFFF] px-3 text-[12.5px] font-medium text-[#202020] transition-colors hover:border-[#1C2024] hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                  >
                    Thử đồ 3D &amp; Phối bộ thiết kế
                  </Link>
                </div>
              ) : (
                <Link
                  href={`/phoi-do?productId=${encodeURIComponent(product.id)}`}
                  data-testid="pdp-full-studio-link"
                  className="flex h-[42px] w-full items-center justify-center rounded-none border border-[#202020]/35 bg-[#FFFFFF] px-3 text-[12.5px] font-medium text-[#202020] transition-colors hover:border-[#1C2024] hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  Phối sản phẩm này trên Người mẫu Nam Studio →
                </Link>
              )}
            </div>

            {/* 7. Số lượng Sharp 142×47px Stepper */}
            <div className="mt-5">
              <span className="mb-2 block text-[13px] text-[#202020]">
                Số lượng
              </span>
              <div className="flex items-center gap-3">
                <div className="flex h-[47px] w-[142px] items-center justify-between rounded-none border border-[#202020]/45 bg-[#FFFFFF]">
                  <button
                    type="button"
                    aria-label="Giảm số lượng"
                    disabled={quantity <= 1}
                    onClick={() => setQuantity((prev) => Math.max(1, prev - 1))}
                    className="flex h-full w-11 cursor-pointer items-center justify-center rounded-none text-[18px] text-[#202020] transition-colors hover:bg-[#F4F4F4] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    −
                  </button>
                  <span className="min-w-[36px] text-center text-[14px] font-medium whitespace-nowrap tabular-nums text-[#111111]">
                    {quantity}
                  </span>
                  <button
                    type="button"
                    aria-label="Tăng số lượng"
                    disabled={quantity >= maxOrderableQty}
                    onClick={() =>
                      setQuantity((prev) => Math.min(maxOrderableQty, prev + 1))
                    }
                    className="flex h-full w-11 cursor-pointer items-center justify-center rounded-none text-[18px] text-[#202020] transition-colors hover:bg-[#F4F4F4] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    +
                  </button>
                </div>

                <WishlistButton
                  productId={product.id}
                  preferredSkuId={displaySku?.id}
                  variantId={activeVariant?.id}
                  productName={product.name}
                  priceVnd={activePriceVnd}
                  variant="pill"
                  className="!rounded-none"
                  onGuestClick={() => setGuestWishlistPrompt(true)}
                />
              </div>
            </div>

            {/* 8. Full-Width Primary CTA: Thêm vào giỏ hàng */}
            <div className="mt-4">
              {selectedSku && !selectedSku.inStock ? (
                <button
                  type="button"
                  data-testid="pdp-back-in-stock-btn"
                  onClick={() => handleOpenBackInStock(selectedSku.id)}
                  className="flex h-[47px] w-full cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-5 text-[14px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Báo tôi khi có hàng lại · Size {selectedSku.sizeCode}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="pdp-add-to-cart-btn"
                  disabled={addingToCart}
                  onClick={() => void handleAddToCart()}
                  className="flex h-[47px] w-full cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-5 text-[14px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {addingToCart ? 'Đang thêm vào giỏ...' : 'Thêm vào giỏ hàng'}
                </button>
              )}

              {guestWishlistPrompt ? (
                <p
                  role="status"
                  className="mt-2.5 border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2 text-[12px] text-[#202020]"
                >
                  Vui lòng{' '}
                  <Link
                    href="/dang-nhap"
                    className="font-semibold text-[#111111] underline underline-offset-4"
                  >
                    đăng nhập
                  </Link>{' '}
                  để lưu sản phẩm vào danh sách yêu thích.
                </p>
              ) : null}

              {cartFeedback ? (
                <p
                  role="status"
                  className={`mt-2.5 border px-3.5 py-2 text-[12.5px] ${
                    cartFeedback.kind === 'success'
                      ? 'border-[#15803D]/30 bg-[#FFFFFF] text-[#15803D]'
                      : 'border-[#C81E1E]/30 bg-[#FFFFFF] text-[#C81E1E]'
                  }`}
                >
                  {cartFeedback.message}
                </p>
              ) : null}
            </div>

            {/* 9. Chọn màu khác: Circular 42×42px Variant Swatches */}
            {product.variants.length > 0 ? (
              <div className="mt-6">
                <p className="text-[13px] text-[#202020]">
                  Chọn màu khác:{' '}
                  <span className="font-medium text-[#000000]">
                    {activeVariant?.colorName}
                  </span>
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-3">
                  {product.variants.map((variant, idx) => {
                    const isActive = idx === selectedVariantIdx;
                    const swatchThumb = normalizeMediaUrl(
                      variant.lookbookMainUrl ||
                        variant.lookbookGalleryUrls?.[0] ||
                        variant.rackBackUrl ||
                        variant.tryonFlatPreviewUrl ||
                        null,
                    );
                    return (
                      <button
                        key={variant.id}
                        type="button"
                        title={variant.colorName}
                        aria-label={`Chọn màu ${variant.colorName}`}
                        aria-pressed={isActive}
                        onClick={() => handleVariantChange(idx)}
                        className={`relative h-[42px] w-[42px] cursor-pointer overflow-hidden rounded-full border border-[#CCCCCC] transition-transform ${
                          isActive
                            ? 'ring-1 ring-[#111111] ring-offset-2'
                            : 'hover:scale-105'
                        }`}
                        style={{
                          backgroundColor: variant.colorHex || '#F4F4F4',
                        }}
                      >
                        {swatchThumb ? (
                          <img
                            src={swatchThumb}
                            alt={variant.colorName}
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* 10. Đặc điểm nổi bật (Dynamic YaMe Category Warranty & 14-Day Exchange) & Câu hỏi thường gặp (FAQ) */}
            <div
              data-testid="pdp-retail-warranty-strip"
              className="mt-6 border-t border-[#202020]/[0.08] pt-5"
            >
              <p className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#111111]">
                Đặc điểm nổi bật &amp; Chính sách hậu mãi
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2.5">
                <div className="rounded-none border border-[#EEEEEE] bg-[#FFFFFF] p-3">
                  <p className="text-[12.5px] font-semibold text-[#111111]">
                    Bảo hành 365 ngày
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#666666]">
                    {itemPolicy.warrantyPolicy === WarrantyPolicy.WARRANTY_365D
                      ? 'Bảo hành 365 ngày đường may, khóa kéo, keo đế & phụ liệu miễn phí'
                      : 'Áp dụng cho Quần áo, Giày & Balo/Ví (Không bảo hành Nước hoa & Đồ lót Boxer)'}
                  </p>
                </div>
                <div className="rounded-none border border-[#EEEEEE] bg-[#FFFFFF] p-3">
                  <p className="text-[12.5px] font-semibold text-[#111111]">
                    Đổi trả 14 ngày
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#666666]">
                    {itemPolicy.exchangePolicy ===
                    ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                      ? 'Sản phẩm vệ sinh / cá nhân (Nước hoa, Boxer, Tất/Vớ): Không áp dụng đổi trả'
                      : itemPolicy.exchangePolicy ===
                          ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY
                        ? 'Sản phẩm ưu đãi ≥ 20%: Hỗ trợ đổi size trong 14 ngày trên cùng mẫu/màu'
                        : 'Đổi size hoặc đổi sang sản phẩm khác trong 14 ngày toàn quốc'}
                  </p>
                </div>
                <div className="rounded-none border border-[#EEEEEE] bg-[#FFFFFF] p-3">
                  <p className="text-[12.5px] font-semibold text-[#111111]">
                    Giữ đồ 0₫ tại cửa hàng
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#666666]">
                    Định vị chi nhánh gần nhất &amp; giữ mẫu 24h không đặt cọc
                  </p>
                </div>
                <div className="rounded-none border border-[#EEEEEE] bg-[#FFFFFF] p-3">
                  <p className="text-[12.5px] font-semibold text-[#111111]">
                    {canUseVton ? 'Thử đồ 3D riêng tư' : 'Freeship từ 50.000₫'}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#666666]">
                    {canUseVton
                      ? 'Ảnh thử đồ cá nhân tự động xóa cứng sau 15 phút'
                      : '100% Miễn phí giao hàng tiêu chuẩn cho mọi đơn từ 50.000₫'}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-5 border-t border-[#202020]/[0.08]">
              <p className="pt-4 pb-2 text-[13px] font-semibold uppercase tracking-[0.06em] text-[#111111]">
                Câu hỏi thường gặp (FAQ)
              </p>
              <details className="group border-b border-[#202020]/[0.08] py-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-[13px] font-medium text-[#202020]">
                  <span>Chính sách miễn phí vận chuyển &amp; đơn tối thiểu thế nào?</span>
                  <span className="ml-2 text-[16px] text-[#666666] transition-transform group-open:rotate-45">
                    +
                  </span>
                </summary>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[#666666]">
                  100% Miễn phí giao hàng tiêu chuẩn toàn quốc cho mọi đơn trực tuyến từ 50.000₫ trở lên (đơn hàng online tối thiểu 50.000₫), hỗ trợ đồng kiểm khi nhận.
                </p>
              </details>
              <details className="group border-b border-[#202020]/[0.08] py-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-[13px] font-medium text-[#202020]">
                  <span>Quy định bảo hành 365 ngày và đổi trả 14 ngày ra sao?</span>
                  <span className="ml-2 text-[16px] text-[#666666] transition-transform group-open:rotate-45">
                    +
                  </span>
                </summary>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[#666666]">
                  Bảo hành 365 ngày áp dụng cho Quần áo, Giày dép, Balo/Túi/Ví/Thắt lưng (không áp dụng cho Nước hoa &amp; Đồ lót Boxer). Đổi trả trong 14 ngày với sản phẩm nguyên tem mác (hàng giảm giá ≥ 20% hỗ trợ đổi size cùng mẫu; không đổi trả Tất/Vớ, Boxer &amp; Nước hoa).
                </p>
              </details>
              <details className="group border-b border-[#202020]/[0.08] py-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-[13px] font-medium text-[#202020]">
                  <span>Tôi có thể phối sẵn cả bộ với thiết kế này không?</span>
                  <span className="ml-2 text-[16px] text-[#666666] transition-transform group-open:rotate-45">
                    +
                  </span>
                </summary>
                <div className="mt-2 space-y-2 text-[12.5px] leading-relaxed text-[#666666]">
                  <p>
                    Bạn có thể mở ngay khung Phối đồ trên Người mẫu bên dưới hoặc chuyển sang Studio thiết kế toàn màn hình.
                  </p>
                  <button
                    type="button"
                    data-testid="pdp-open-model-styling-btn"
                    onClick={handleOpenPdpModelStyling}
                    className="cursor-pointer text-[12.5px] font-medium text-[#111111] underline underline-offset-4"
                  >
                    Mở khung phối bộ ngay tại trang này →
                  </button>
                </div>
              </details>
            </div>
          </div>
        </div>

        {/* BELOW-THE-FOLD 1: Thông tin sản phẩm with Xem thêm / Thu gọn */}
        <section className="mt-14 border-t border-[#EEEEEE] pt-10">
          <h2 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] font-normal text-[#000000] sm:text-[34px]">
            Thông tin sản phẩm
          </h2>

          <div
            className={`relative mt-5 overflow-hidden transition-all ${
              specsExpanded ? 'max-h-none' : 'max-h-[260px]'
            }`}
          >
            <div className="grid grid-cols-1 gap-6 border border-[#E5E5E3] bg-[#FFFFFF] p-6 md:grid-cols-2">
              <div className="space-y-3 text-[14px] leading-relaxed text-[#202020]">
                <p className="text-[12px] font-semibold uppercase tracking-[0.1em] text-[#666666]">
                  Cấu trúc chất liệu &amp; Phom dáng
                </p>
                {product.subtitle ? (
                  <p className="font-medium text-[#111111]">{product.subtitle}</p>
                ) : null}
                <dl className="divide-y divide-[#EEEEEE] text-[13.5px]">
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-[#666666]">Chất liệu</dt>
                    <dd className="text-right font-medium text-[#111111]">
                      {product.fabricCompositionVi || product.fabricComposition}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-[#666666]">Định lượng &amp; Phom</dt>
                    <dd className="text-right font-medium text-[#111111]">
                      {[
                        formatProductFabricWeightLabelVi(product.fabricWeight),
                        formatProductFitLabelVi(product.fitCode, product.fitType),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-[#666666]">Độ co giãn</dt>
                    <dd className="text-right font-medium text-[#111111]">
                      {formatProductStretchLabelVi(product.stretchLevel)}
                    </dd>
                  </div>
                </dl>
                {product.description ? (
                  <p className="text-[13.5px] text-[#454A4C]">
                    {product.description}
                  </p>
                ) : null}
                {product.fitCalibrationNote ? (
                  <p className="border-l-2 border-[#1C2024] bg-[#FCFCFC] px-3.5 py-2 text-[13px] text-[#202020]">
                    <strong>Lưu ý chọn size:</strong> {product.fitCalibrationNote}
                  </p>
                ) : null}
              </div>

              <div className="space-y-3 text-[13.5px] leading-relaxed text-[#202020]">
                <p className="text-[12px] font-semibold uppercase tracking-[0.1em] text-[#666666]">
                  Hướng dẫn giặt &amp; bảo quản
                </p>
                <ul className="space-y-2 text-[#454A4C]">
                  <li>• Giặt nhẹ với nước mát dưới 30°C, lộn trái sản phẩm trước khi giặt.</li>
                  <li>• Không dùng thuốc tẩy mạnh; phơi nơi thoáng gió, tránh nắng gắt trực tiếp.</li>
                  <li>• Ủi nhiệt độ thấp từ mặt trái để giữ phom vai và bề mặt sợi vải bền lâu.</li>
                </ul>
              </div>
            </div>

            {calibratedSizeRows.length > 0 &&
            dynamicSizeChartColumns.length > 0 ? (
              <div
                ref={pdpSizeChartSectionRef}
                className="mt-5 scroll-mt-24 border border-[#E5E5E3] bg-[#FFFFFF] p-5"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[12px] font-semibold uppercase tracking-[0.1em] text-[#666666]">
                    Bảng thông số kích cỡ
                    {product.sizeChart?.name ? ` · ${product.sizeChart.name}` : ''}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedSku ? (
                      <span className="border border-[#1C2024] bg-[#1C2024] px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF]">
                        Đang chọn: Size {selectedSku.sizeCode}
                      </span>
                    ) : null}
                    {sizeResult ? (
                      <span className="border border-[#15803D]/35 bg-[#15803D]/10 px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-[#15803D]">
                        Gợi ý AI: Size {sizeResult.recommendedSize}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="overflow-x-auto w-full">
                  <table
                    data-testid="pdp-size-chart-table"
                    className="w-full min-w-[440px] border-collapse text-left text-[13px]"
                  >
                    <thead className="border-b border-[#E5E5E3] bg-[#F6F6F5] text-[11px] uppercase tracking-[0.08em] text-[#666666]">
                      <tr>
                        <th className="px-4 py-2.5 whitespace-nowrap">Size</th>
                        {dynamicSizeChartColumns.map((col) => (
                          <th
                            key={col.key}
                            className="px-4 py-2.5 whitespace-nowrap"
                          >
                            {col.headerVi}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EEEEEE] tabular-nums text-[#202020]">
                      {calibratedSizeRows.map((row) => {
                        const isSelectedSize = Boolean(
                          selectedSku &&
                            isMatchingSizeCode(
                              row.sizeCode,
                              selectedSku.sizeCode,
                            ),
                        );
                        const isAiRecommended = Boolean(
                          sizeResult &&
                            isMatchingSizeCode(
                              row.sizeCode,
                              sizeResult.recommendedSize,
                            ),
                        );
                        return (
                          <tr
                            key={row.sizeCode}
                            data-active-size={isSelectedSize ? 'true' : 'false'}
                            className={
                              isSelectedSize
                                ? 'bg-[#1C2024]/[0.07] font-semibold'
                                : isAiRecommended
                                  ? 'bg-[#15803D]/[0.06] font-medium'
                                  : undefined
                            }
                          >
                            <td className="px-4 py-2.5 font-semibold whitespace-nowrap text-[#111111]">
                              <span>{row.sizeCode}</span>
                              {isSelectedSize ? (
                                <span className="ml-2 inline-block bg-[#1C2024] px-1.5 py-0.5 text-[10px] font-medium text-[#FFFFFF]">
                                  Đang chọn
                                </span>
                              ) : null}
                              {isAiRecommended ? (
                                <span className="ml-1.5 inline-block border border-[#15803D]/40 bg-[#FFFFFF] px-1.5 py-0.5 text-[10px] font-medium text-[#15803D]">
                                  Gợi ý AI
                                </span>
                              ) : null}
                            </td>
                            {dynamicSizeChartColumns.map((col) => (
                              <td
                                key={col.key}
                                className="px-4 py-2.5 whitespace-nowrap tabular-nums"
                              >
                                {col.render(row) ?? '—'}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {!specsExpanded ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-[#FCFCFC] to-transparent"
              />
            ) : null}
          </div>

          <div className="mt-4 flex justify-center">
            <button
              type="button"
              aria-expanded={specsExpanded}
              onClick={() => setSpecsExpanded((prev) => !prev)}
              className="cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-6 py-2.5 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
            >
              {specsExpanded ? 'Thu gọn' : 'Xem thêm'}
            </button>
          </div>
        </section>

        {/* Inline Outfit Design & Model Styling Drawer */}
        <section
          id="pdp-model-styling"
          ref={pdpStylingSectionRef}
          data-testid="pdp-model-styling-section"
          className="mt-12 scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                STUDIO THIẾT KẾ &amp; PHỐI BỘ
              </p>
              <h2 className="mt-1 text-[20px] font-medium text-[#000000]">
                Phối &ldquo;{product.name}&rdquo; cùng cả bộ trên Người mẫu
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="pdp-toggle-model-styling-btn"
                aria-expanded={pdpStylingExpanded}
                onClick={() => setPdpStylingExpanded((prev) => !prev)}
                className="h-[40px] cursor-pointer rounded-none bg-[#1C2024] px-4 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                {pdpStylingExpanded ? 'Thu gọn Studio' : 'Phối bộ tại đây'}
              </button>
              <Link
                href={`/phoi-do?productId=${encodeURIComponent(product.id)}`}
                className="inline-flex h-[40px] items-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                Mở Studio toàn màn hình →
              </Link>
            </div>
          </div>

          {pdpStylingExpanded ? (
            <div className="mt-6">
              <UnifiedModelStylingWorkspace
                anchorProductId={product.id}
                anchorProductMeta={pdpAnchorMeta}
                embedded
                onOpenBag={() => openQuickBagDrawer(null)}
              />
            </div>
          ) : null}
        </section>

        {/* BELOW-THE-FOLD 2: Có Thể Bạn Sẽ Thích (RetailProductCard Grid + PaginationBar) */}
        {recommendedProducts.length > 0 ? (
          <section
            ref={recommendationsSectionRef}
            data-testid="pdp-similar-products"
            className="mt-14 scroll-mt-28 border-t border-[#EEEEEE] pt-10"
          >
            <div className="flex flex-wrap items-end justify-between gap-3 pb-6">
              <h2 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] font-normal text-[#000000] sm:text-[34px]">
                Có Thể Bạn Sẽ Thích
              </h2>
              <Link
                href={`/bo-suu-tap/${encodeURIComponent(product.categorySlug)}`}
                className="text-[13px] font-medium uppercase tracking-[0.06em] text-[#202020] underline underline-offset-4 hover:text-[#000000]"
              >
                XEM TẤT CẢ
              </Link>
            </div>

            <div className="grid grid-cols-2 gap-[15px] lg:grid-cols-4">
              {recommendationsPagination.pageItems.map((recProduct) => (
                <RetailProductCard
                  key={recProduct.id}
                  product={recProduct}
                  flashItem={findFlashSaleForProduct(recProduct, flashLookup)}
                  recommendedSize={
                    sizeResult?.recommendedSize ??
                    savedBodyProfile?.recommendedSize ??
                    null
                  }
                />
              ))}
            </div>

            <div className="mt-6">
              <PaginationBar
                page={recommendationsPagination.page}
                totalPages={recommendationsPagination.totalPages}
                totalItems={recommendationsPagination.totalItems}
                pageSize={recommendationsPagination.pageSize}
                pageSizeOptions={[12, 24, 48]}
                itemLabel="sản phẩm gợi ý"
                scrollTargetRef={recommendationsSectionRef}
                ariaLabel="Phân trang sản phẩm gợi ý"
                onPageChange={recommendationsPagination.setPage}
                onPageSizeChange={recommendationsPagination.setPageSize}
              />
            </div>
          </section>
        ) : null}

        {/* BELOW-THE-FOLD 3: Đánh giá của Khách hàng (Monochrome #1C2024 + #FFDE59 Stars + PaginationBar) */}
        <section
          id="pdp-reviews"
          ref={reviewsSectionRef}
          data-testid="pdp-reviews"
          className="mt-14 scroll-mt-32 border-t border-[#EEEEEE] pt-10"
        >
          <span id="danh-gia-do-vua" className="scroll-mt-32" />
          <div className="flex flex-wrap items-end justify-between gap-3 pb-6">
            <div>
              <h2 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] font-normal text-[#000000] sm:text-[34px]">
                Đánh giá của Khách hàng
              </h2>
              <p className="mt-1 text-[13px] text-[#666666]">
                Nhận xét xác thực từ đơn hàng đã giao thành công
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            {/* Left Summary Column (4 cols) */}
            <div className="space-y-4 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 lg:col-span-4">
              {reviewsDegraded ? (
                <div className="border border-[#EEEEEE] bg-[#FCFCFC] p-3 text-[12px] text-[#666666]">
                  Dữ liệu đánh giá đang tạm đồng bộ.
                </div>
              ) : null}

              {effectiveFitStats ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between border-b border-[#EEEEEE] pb-4">
                    <div>
                      <div className="flex items-baseline gap-2">
                        <span className="text-[36px] font-bold tabular-nums text-[#1C2024]">
                          {effectiveFitStats.averageRating.toFixed(1)}
                        </span>
                        <span
                          className="text-[18px] tracking-tight text-[#FFDE59]"
                          aria-hidden="true"
                        >
                          ★★★★★
                        </span>
                      </div>
                      <p className="mt-0.5 text-[12px] tabular-nums text-[#666666]">
                        {effectiveFitStats.totalReviews} đánh giá xác thực
                      </p>
                    </div>
                    <span className="rounded-none bg-[#1C2024] px-3 py-1 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF]">
                      {FIT_FEEDBACK_LABELS[effectiveFitStats.dominantFeedback]}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-center text-[12px]">
                    <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-2">
                      <p className="text-[10.5px] font-medium text-[#666666]">
                        Hơi chật
                      </p>
                      <p className="mt-0.5 font-semibold tabular-nums text-[#1C2024]">
                        <AnimatedTelemetryNumber
                          value={effectiveFitStats.runsSmallPct}
                          format="percent"
                        />
                      </p>
                      <div className="mt-1.5">
                        <LiveStreamProgressBar
                          percent={effectiveFitStats.runsSmallPct}
                          tone="crimson"
                          height="xs"
                        />
                      </div>
                    </div>
                    <div className="rounded-none border border-[#1C2024]/25 bg-[#FCFCFC] p-2">
                      <p className="text-[10.5px] font-medium text-[#1C2024]">
                        Chuẩn size
                      </p>
                      <p className="mt-0.5 font-semibold tabular-nums text-[#1C2024]">
                        <AnimatedTelemetryNumber
                          value={effectiveFitStats.trueToSizePct}
                          format="percent"
                        />
                      </p>
                      <div className="mt-1.5">
                        <LiveStreamProgressBar
                          percent={effectiveFitStats.trueToSizePct}
                          tone="espresso"
                          height="xs"
                        />
                      </div>
                    </div>
                    <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-2">
                      <p className="text-[10.5px] font-medium text-[#666666]">
                        Hơi rộng
                      </p>
                      <p className="mt-0.5 font-semibold tabular-nums text-[#1C2024]">
                        <AnimatedTelemetryNumber
                          value={effectiveFitStats.runsLargePct}
                          format="percent"
                        />
                      </p>
                      <div className="mt-1.5">
                        <LiveStreamProgressBar
                          percent={effectiveFitStats.runsLargePct}
                          tone="gold"
                          height="xs"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <p className="text-[13px] text-[#666666]">
                  Chưa có thống kê đánh giá cho sản phẩm này.
                </p>
              )}

              {effectiveSentimentSummary &&
              effectiveSentimentSummary.totalScored > 0 ? (
                <div
                  data-testid="pdp-sentiment-summary"
                  className="space-y-2.5 border-t border-[#EEEEEE] pt-4"
                >
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="text-[#666666]">Mức độ hài lòng</span>
                    <span
                      data-testid="pdp-positive-sentiment-pct"
                      className="font-semibold whitespace-nowrap tabular-nums text-[#1C2024]"
                    >
                      {effectiveSentimentSummary.positivePct}% tích cực
                    </span>
                  </div>
                  <LiveStackedHealthBar
                    showLegend={false}
                    heightClass="h-1.5"
                    segments={[
                      {
                        id: 'positive',
                        label: 'Tích cực',
                        value: effectiveSentimentSummary.positivePct,
                        tone: 'emerald',
                      },
                      {
                        id: 'neutral',
                        label: 'Trung lập',
                        value: effectiveSentimentSummary.neutralPct,
                        tone: 'gold',
                      },
                      {
                        id: 'negative',
                        label: 'Cần lưu ý',
                        value: effectiveSentimentSummary.negativePct,
                        tone: 'crimson',
                      },
                    ]}
                  />
                </div>
              ) : null}
            </div>

            {/* Right Reviews List Column (8 cols) */}
            <div className="space-y-4 lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-3 border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3">
                <button
                  type="button"
                  data-testid="pdp-same-body-filter-btn"
                  onClick={() => void handleToggleSameBody()}
                  aria-pressed={sameBodyOnly}
                  className={`cursor-pointer rounded-none border px-3.5 py-1.5 text-[12px] font-medium transition-colors ${
                    sameBodyOnly
                      ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                      : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                  }`}
                >
                  Cùng vóc dáng ({targetFilterHeight}cm / {targetFilterWeight}kg)
                </button>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleReviewSizeChange('ALL')}
                    className={`cursor-pointer rounded-none border px-2.5 py-1 text-[12px] transition-colors ${
                      selectedReviewSize === 'ALL'
                        ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#666666] hover:border-[#111111]'
                    }`}
                  >
                    Tất cả size
                  </button>
                  {availableSizeCodes.map((size) => (
                    <button
                      key={size}
                      type="button"
                      onClick={() => void handleReviewSizeChange(size)}
                      className={`cursor-pointer rounded-none border px-2.5 py-1 text-[12px] transition-colors ${
                        selectedReviewSize === size
                          ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                          : 'border-[#CCCCCC] bg-[#FFFFFF] text-[#666666] hover:border-[#111111]'
                      }`}
                    >
                      {size}
                    </button>
                  ))}
                </div>
              </div>

              {reviewsError ? (
                <p className="text-[12px] text-[#666666]">{reviewsError}</p>
              ) : null}

              {reviewsLoading ? (
                <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-8 text-center text-[13px] text-[#666666]">
                  Đang tải đánh giá của khách hàng...
                </div>
              ) : reviews.length === 0 ? (
                <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-10 text-center">
                  <p className="text-[16px] font-medium text-[#111111]">
                    Chưa có đánh giá khớp bộ lọc hiện tại
                  </p>
                  <p className="mt-1 text-[13px] text-[#666666]">
                    Thử chọn &ldquo;Tất cả size&rdquo; hoặc tắt lọc vóc dáng để xem toàn bộ nhận xét.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {reviewsPagination.pageItems.map((review) => {
                    const heightLabel = formatHeightMeters(
                      review.reviewerHeightCm,
                    );
                    const snapshotParts = [
                      heightLabel,
                      review.reviewerWeightKg != null
                        ? `${Math.round(review.reviewerWeightKg)}kg`
                        : null,
                      `Size ${review.sizePurchased}`,
                    ].filter(Boolean);
                    const sentimentLabel = resolveReviewSentimentLabel(review);
                    const sentimentBadge = sentimentLabel
                      ? SENTIMENT_BADGE_CONFIG[sentimentLabel]
                      : null;

                    return (
                      <article
                        key={review.id}
                        className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <strong className="text-[14px] font-semibold text-[#1C2024]">
                              {review.reviewerName}
                            </strong>
                            <span
                              className="text-[14px] tracking-tight"
                              aria-label={`${review.rating} trên 5 sao`}
                            >
                              <span className="text-[#FFDE59]">
                                {'★'.repeat(review.rating)}
                              </span>
                              <span className="text-[#DDDDDD]">
                                {'★'.repeat(Math.max(0, 5 - review.rating))}
                              </span>
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {sentimentBadge && sentimentLabel ? (
                              <span
                                data-testid="pdp-review-sentiment-badge"
                                data-sentiment={sentimentLabel}
                                className={`inline-flex items-center gap-1 rounded-none border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${sentimentBadge.badgeClass}`}
                              >
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 rounded-full ${sentimentBadge.dotClass}`}
                                />
                                {sentimentBadge.label}
                              </span>
                            ) : null}
                            <span className="rounded-none border border-[#1C2024]/25 bg-[#FCFCFC] px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-[#1C2024]">
                              {FIT_FEEDBACK_LABELS[review.fitFeedback]}
                            </span>
                          </div>
                        </div>

                        <p className="mt-1 text-[12px] tabular-nums text-[#666666]">
                          {snapshotParts.join(' · ')}
                        </p>

                        <p className="mt-2.5 text-[14px] leading-relaxed text-[#202020]">
                          {review.comment}
                        </p>

                        {Array.isArray(review.photoUrls) &&
                        review.photoUrls.length > 0 ? (
                          <div className="mt-3 flex flex-wrap gap-2">
                            {review.photoUrls.map((photoUrl, pIdx) => {
                              const safePhotoUrl = normalizeMediaUrl(photoUrl);
                              if (!safePhotoUrl) return null;
                              return (
                                <a
                                  key={`${review.id}-photo-${pIdx}`}
                                  href={safePhotoUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="block h-16 w-16 overflow-hidden rounded-none border border-[#E5E5E3] bg-[#F4F4F4]"
                                >
                                  <img
                                    src={safePhotoUrl}
                                    alt={`Ảnh thực tế ${pIdx + 1}`}
                                    loading="lazy"
                                    className="h-full w-full object-cover"
                                  />
                                </a>
                              );
                            })}
                          </div>
                        ) : null}

                        <p className="mt-3 text-[11px] uppercase tracking-[0.08em] tabular-nums text-[#888888]">
                          Đã mua hàng xác thực · {formatReviewDate(review.createdAt)}
                        </p>
                      </article>
                    );
                  })}

                  <PaginationBar
                    page={reviewsPagination.page}
                    totalPages={reviewsPagination.totalPages}
                    totalItems={reviewsPagination.totalItems}
                    pageSize={reviewsPagination.pageSize}
                    pageSizeOptions={[5, 10, 20, 50]}
                    itemLabel="đánh giá"
                    scrollTargetRef={reviewsSectionRef}
                    ariaLabel="Phân trang đánh giá sản phẩm"
                    testId="pdp-reviews-pagination"
                    onPageChange={reviewsPagination.setPage}
                    onPageSizeChange={reviewsPagination.setPageSize}
                  />
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* Back-in-Stock Modal (Sharp YaMe Monochrome) */}
      {bisModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bisModalTitle"
          data-testid="pdp-back-in-stock-modal"
          onClick={() => setBisModalOpen(false)}
          className="fixed inset-0 z-[130] flex items-center justify-center bg-[#000000]/65 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 text-[#202020]"
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#EEEEEE] pb-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#666666]">
                  THÔNG BÁO KHI CÓ HÀNG LẠI
                </p>
                <h2
                  id="bisModalTitle"
                  className="mt-1 text-[18px] font-medium text-[#000000]"
                >
                  {product.name}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setBisModalOpen(false)}
                aria-label="Đóng cửa sổ"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-none border border-[#CCCCCC] text-[18px] text-[#202020] hover:border-[#111111]"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSubmitBackInStock} className="mt-4 space-y-3.5">
              {outOfStockSkus.length > 0 ? (
                <label className="block text-[12px] text-[#666666]">
                  Chọn size cần báo ({activeVariant?.colorName})
                  <select
                    value={bisSkuId}
                    onChange={(e) => setBisSkuId(e.target.value)}
                    className="mt-1 h-[42px] w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 text-[13px] text-[#202020] outline-none focus:border-[#111111]"
                  >
                    {outOfStockSkus.map((sku) => (
                      <option key={sku.id} value={sku.id}>
                        Size {sku.sizeCode} ({sku.skuCode})
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              <label className="block text-[12px] text-[#666666]">
                Email nhận thông báo *
                <input
                  type="email"
                  required
                  value={bisEmail}
                  onChange={(e) => setBisEmail(e.target.value)}
                  placeholder="ten@gmail.com"
                  data-testid="bis-email-input"
                  className="mt-1 h-[42px] w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 text-[13px] text-[#202020] outline-none focus:border-[#111111]"
                />
              </label>

              <label className="block text-[12px] text-[#666666]">
                Số điện thoại (tùy chọn)
                <input
                  type="tel"
                  value={bisPhone}
                  onChange={(e) => setBisPhone(e.target.value)}
                  placeholder="0901234567"
                  data-testid="bis-phone-input"
                  className="mt-1 h-[42px] w-full rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-3 text-[13px] tabular-nums text-[#202020] outline-none focus:border-[#111111]"
                />
              </label>

              {bisFeedback ? (
                <p
                  role="status"
                  data-testid="bis-feedback"
                  className={`border px-3 py-2 text-[12px] ${
                    bisFeedback.kind === 'success'
                      ? 'border-[#15803D]/30 bg-[#FCFCFC] text-[#15803D]'
                      : 'border-[#C81E1E]/30 bg-[#FCFCFC] text-[#C81E1E]'
                  }`}
                >
                  {bisFeedback.text}
                </p>
              ) : null}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setBisModalOpen(false)}
                  className="h-[42px] cursor-pointer rounded-none border border-[#CCCCCC] bg-[#FFFFFF] px-4 text-[13px] text-[#202020] hover:border-[#111111]"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  disabled={bisSubmitting}
                  data-testid="bis-submit-btn"
                  className="h-[42px] cursor-pointer rounded-none bg-[#1C2024] px-5 text-[13px] font-medium text-[#FFFFFF] hover:bg-[#000000] disabled:opacity-50"
                >
                  {bisSubmitting ? 'Đang gửi...' : 'Đăng ký nhận báo'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Fullscreen Sharp Lightbox Zoom Modal */}
      {zoomOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Phóng to hình ảnh sản phẩm"
          onClick={() => setZoomOpen(false)}
          className="fixed inset-0 z-[130] flex items-center justify-center bg-[#000000]/90 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[92vh] w-full max-w-4xl flex-col items-center gap-3"
          >
            <div className="flex w-full items-center justify-between text-[13px] text-[#FFFFFF]">
              <span className="truncate pr-4">{activeGalleryMedia.label}</span>
              <div className="flex items-center gap-2">
                {galleryImages.length > 1 ? (
                  <>
                    <button
                      type="button"
                      aria-label="Ảnh trước"
                      onClick={() =>
                        setActiveGalleryIdx(
                          (prev) =>
                            (prev - 1 + galleryImages.length) %
                            galleryImages.length,
                        )
                      }
                      className="h-9 w-9 cursor-pointer rounded-none border border-white/30 text-[16px] text-[#FFFFFF] hover:border-[#FFFFFF]"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      aria-label="Ảnh sau"
                      onClick={() =>
                        setActiveGalleryIdx(
                          (prev) => (prev + 1) % galleryImages.length,
                        )
                      }
                      className="h-9 w-9 cursor-pointer rounded-none border border-white/30 text-[16px] text-[#FFFFFF] hover:border-[#FFFFFF]"
                    >
                      ›
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  onClick={() => setZoomOpen(false)}
                  className="h-9 cursor-pointer rounded-none border border-white/30 px-4 text-[12px] text-[#FFFFFF] hover:border-[#FFFFFF]"
                >
                  Đóng (ESC)
                </button>
              </div>
            </div>
            <img
              src={normalizeMediaUrl(activeGalleryMedia.url) ?? activeGalleryMedia.url}
              alt={activeGalleryMedia.label}
              className="max-h-[82vh] w-auto rounded-none bg-[#F4F4F4] object-contain"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
