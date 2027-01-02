'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  FitPreference,
  type CartDto,
  type CustomerBodyProfileDto,
  type OutfitOccasion,
  type PackagingOptionDto,
  type ProductSpuDto,
  type TryOnMode,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
  usePrefersReducedMotion,
} from '@atelier/motion-kit';
import {
  AnatomicalFitVisualizer,
  BODY_FIT_PREFERENCE_OPTIONS,
  BODY_PROFILE_UPDATED_EVENT,
  isCanonicalSizeCode,
  loadSharedBodyProfile,
  mapApiFitToProfileFit,
  mapProfileFitToApiFit,
  saveSharedBodyProfile,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { LiveSizeAdvisor } from '@/components/LiveSizeAdvisor';
import { GiftCardPreview } from '@/features/drawer-bag/GiftCardPreview';
import {
  ModelStylingInitialContextProvider,
  UnifiedModelStylingWorkspace,
  type UnifiedWorkspaceSummarySnapshot,
} from '@/features/model-styling/UnifiedModelStylingWorkspace';
import type { AnchorProductMeta } from '@/hooks/useUnifiedModelStyling';
import {
  apiFetch,
  getStoredSession,
  subscribeSession,
} from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  onCartUpdated,
  onRefreshCartCount,
  openQuickBagDrawer,
  openVirtualTryOnModal,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';
import { buildEditorialStoryCopy } from './presets';
import {
  SizeGuideModal,
  loadSavedStudioSizeProfile,
  type StudioSizeProfile,
} from './SizeGuideModal';

export type StudioPanelTabId = 'style' | 'fit' | 'gift' | 'story';

export interface OutfitTryOnItemRef {
  productId: string;
  variantId?: string;
  skuId?: string;
  slug?: string;
  productName?: string;
  imageUrl?: string | null;
}

export interface OpenTryOnFromStudioPayload {
  mode: TryOnMode;
  upper?: OutfitTryOnItemRef | null;
  lower?: OutfitTryOnItemRef | null;
  onePiece?: OutfitTryOnItemRef | null;
  outerwear?: OutfitTryOnItemRef | null;
  accessory?: OutfitTryOnItemRef | null;
}

export interface OutfitStudioProps {
  products: ProductSpuDto[];
  packagingOptions: PackagingOptionDto[];
  initialShareCode?: string | null;
  initialPresetId?: string | null;
  anchorProductId?: string | null;
  anchorProductMeta?: AnchorProductMeta | null;
  initialOccasion?: OutfitOccasion | 'ALL';
  showSizeAdvisor?: boolean;
  onOpenBag?: () => void;
  onOpenTryOn?: (payload: OpenTryOnOptions) => void;
}

const TOP_TABS: readonly { id: StudioPanelTabId; label: string }[] = [
  { id: 'style', label: 'PHỐI ĐỒ' },
  { id: 'fit', label: 'SỐ ĐO & PHOM' },
  { id: 'gift', label: 'QUÀ TẶNG & COMBO' },
  { id: 'story', label: 'CÂU CHUYỆN SET' },
] as const;

type PackagingWithOptionalImage = PackagingOptionDto & {
  imageUrl?: string | null;
};

function resolvePackagingThumbnailUrl(pkg: PackagingOptionDto): string | null {
  const extended = pkg as PackagingWithOptionalImage;
  const candidate =
    extended.imageUrl || pkg.frontAssetUrl || pkg.backAssetUrl || null;
  return normalizeMediaUrl(candidate);
}

function PackagingThumbDark({ pkg }: { pkg: PackagingOptionDto }) {
  const primarySrc = resolvePackagingThumbnailUrl(pkg);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [primarySrc]);

  return (
    <span
      className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[#FFFFFF]/20"
      style={{ backgroundColor: pkg.swatchHex || '#27272A' }}
    >
      {primarySrc && !imgError ? (
        <img
          src={primarySrc}
          alt={pkg.name}
          width={44}
          height={44}
          decoding="async"
          onError={() => setImgError(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span className="font-editorial text-[11px] font-medium tracking-wider text-[#FFFFFF]">
          T&amp;V
        </span>
      )}
    </span>
  );
}

export function OutfitStudio({
  products,
  packagingOptions,
  initialPresetId = null,
  anchorProductId = null,
  anchorProductMeta = null,
  initialOccasion = 'ALL',
  showSizeAdvisor = false,
  onOpenBag,
  onOpenTryOn,
}: OutfitStudioProps) {
  const studioRootRef = useRef<HTMLElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [sizeAdvisorExpanded, setSizeAdvisorExpanded] = useState(false);
  const effectiveOnOpenBag = useCallback(() => {
    if (onOpenBag) onOpenBag();
    else openQuickBagDrawer(null);
  }, [onOpenBag]);
  const effectiveOnOpenTryOn = useCallback(
    (opts: OpenTryOnOptions) => {
      if (onOpenTryOn) onOpenTryOn(opts);
      else openVirtualTryOnModal(opts);
    },
    [onOpenTryOn],
  );

  const [activeTab, setActiveTab] = useState<StudioPanelTabId>('style');
  const [isStudioInViewport, setIsStudioInViewport] = useState(false);
  const [savedDrawerOpen, setSavedDrawerOpen] = useState(false);

  // Live workspace summary mirrored from UnifiedModelStylingWorkspace
  const [workspaceSnapshot, setWorkspaceSnapshot] =
    useState<UnifiedWorkspaceSummarySnapshot | null>(null);

  // Packaging & handwritten Gift Card state (shared across tabs & bundle checkout)
  const defaultPackagingId =
    packagingOptions.find((p) => p.isDefault)?.id ??
    packagingOptions[0]?.id ??
    '';
  const [selectedPkgId, setSelectedPkgId] = useState<string>(defaultPackagingId);
  const [giftNote, setGiftNote] = useState('');

  // Customer session & live header counters
  const [customerName, setCustomerName] = useState<string>('Khách hàng TryVibe');
  const [cartCount, setCartCount] = useState<number>(0);

  // Real Body Profile & Size Advisor (unified on atelier_body_profile_v1)
  const [sizeGuideModalOpen, setSizeGuideModalOpen] = useState(false);
  const [heightCm, setHeightCm] = useState<number>(172);
  const [weightKg, setWeightKg] = useState<number>(66);
  const [bustCm, setBustCm] = useState<string>('');
  const [waistCm, setWaistCm] = useState<string>('');
  const [hipCm, setHipCm] = useState<string>('');
  const [fitPreference, setFitPreference] =
    useState<BodyProfileFitPreference>('TRUE_TO_SIZE');
  const [recommendedSize, setRecommendedSize] = useState<CanonicalSizeCode>('L');
  const [fitPreviewSize, setFitPreviewSize] = useState<CanonicalSizeCode>('L');
  const [sizeRecommendLoading, setSizeRecommendLoading] = useState(false);
  const [sizeRecommendResult, setSizeRecommendResult] =
    useState<ExtendedSizeRecommendResponse | null>(null);
  const [sizeRecommendError, setSizeRecommendError] = useState<string | null>(
    null,
  );

  // Story tab typewriter reveal state (setTimeout only, zero setInterval)
  const [storyVersion, setStoryVersion] = useState(0);
  const [typedStory, setTypedStory] = useState('');
  const [isTypingStory, setIsTypingStory] = useState(false);

  // Track whether #build studio section is visible in viewport so global FABs yield cleanly
  useEffect(() => {
    const rootEl = studioRootRef.current;
    if (!rootEl || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setIsStudioInViewport(entry.isIntersecting);
        }
      },
      { threshold: 0.08 },
    );
    observer.observe(rootEl);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }
    if (isStudioInViewport) {
      document.documentElement.dataset.studioActive = 'true';
    } else {
      delete document.documentElement.dataset.studioActive;
    }
    window.dispatchEvent(
      new CustomEvent('tryvibe:studio-viewport-change', {
        detail: { active: isStudioInViewport },
      }),
    );
  }, [isStudioInViewport]);

  useEffect(() => {
    return () => {
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.studioActive;
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('tryvibe:studio-viewport-change', {
            detail: { active: false },
          }),
        );
      }
    };
  }, []);

  // Keep selected packaging valid when options hydrate
  useEffect(() => {
    if (packagingOptions.length === 0) return;
    setSelectedPkgId((prev) => {
      if (prev && packagingOptions.some((pkg) => pkg.id === prev)) {
        return prev;
      }
      return (
        packagingOptions.find((pkg) => pkg.isDefault)?.id ??
        packagingOptions[0]!.id
      );
    });
  }, [packagingOptions]);

  // Hydrate unified body profile & authenticated customer session
  useEffect(() => {
    const hydrateBodyProfile = () => {
      const shared = loadSharedBodyProfile();
      if (shared) {
        setHeightCm(shared.heightCm);
        setWeightKg(shared.weightKg);
        setBustCm(shared.bustCm ? String(shared.bustCm) : '');
        setWaistCm(shared.waistCm ? String(shared.waistCm) : '');
        setHipCm(shared.hipCm ? String(shared.hipCm) : '');
        setFitPreference(shared.fitPreference);
        if (
          shared.recommendedSize &&
          isCanonicalSizeCode(shared.recommendedSize)
        ) {
          setRecommendedSize(shared.recommendedSize);
          setFitPreviewSize(shared.recommendedSize);
        }
        return true;
      }
      const legacy = loadSavedStudioSizeProfile();
      if (legacy) {
        setHeightCm(legacy.heightCm);
        setWeightKg(legacy.weightKg);
        setBustCm(legacy.bustCm ? String(legacy.bustCm) : '');
        setWaistCm(legacy.waistCm ? String(legacy.waistCm) : '');
        setHipCm(legacy.hipCm ? String(legacy.hipCm) : '');
        setFitPreference(mapApiFitToProfileFit(legacy.fitPreference));
        if (isCanonicalSizeCode(legacy.recommendedSize)) {
          setRecommendedSize(legacy.recommendedSize);
          setFitPreviewSize(legacy.recommendedSize);
        }
        return true;
      }
      return false;
    };

    const hadLocalBody = hydrateBodyProfile();

    const onProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      const latest = detail ?? loadSharedBodyProfile();
      if (!latest) return;
      setHeightCm(latest.heightCm);
      setWeightKg(latest.weightKg);
      setBustCm(latest.bustCm ? String(latest.bustCm) : '');
      setWaistCm(latest.waistCm ? String(latest.waistCm) : '');
      setHipCm(latest.hipCm ? String(latest.hipCm) : '');
      setFitPreference(latest.fitPreference);
      if (
        latest.recommendedSize &&
        isCanonicalSizeCode(latest.recommendedSize)
      ) {
        setRecommendedSize(latest.recommendedSize);
        setFitPreviewSize(latest.recommendedSize);
      }
    };
    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);

    const loadSessionData = async () => {
      const session = getStoredSession();
      if (!session?.accessToken) {
        setCustomerName('Khách hàng TryVibe');
        setCartCount(0);
        return;
      }
      setCustomerName(session.user?.fullName || 'Thành viên TryVibe');

      const [cartRes, bodyRes] = await Promise.all([
        apiFetch<CartDto>('/bff/v1/storefront/cart', {
          skipAuthRefresh: true,
          timeoutMs: 5000,
        }),
        !hadLocalBody
          ? apiFetch<CustomerBodyProfileDto>(
              '/bff/v1/customers/me/body-profile',
              {
                skipAuthRefresh: true,
                timeoutMs: 5000,
              },
            )
          : Promise.resolve(null),
      ]);

      if (cartRes.ok && cartRes.data && typeof cartRes.data.totalQty === 'number') {
        setCartCount(cartRes.data.totalQty);
      }
      if (bodyRes && bodyRes.ok && bodyRes.data) {
        setHeightCm(Math.round(bodyRes.data.heightCm));
        setWeightKg(Math.round(bodyRes.data.weightKg));
        if (bodyRes.data.bustCm) {
          setBustCm(String(Math.round(bodyRes.data.bustCm)));
        }
        if (bodyRes.data.waistCm) {
          setWaistCm(String(Math.round(bodyRes.data.waistCm)));
        }
        if (bodyRes.data.hipCm) {
          setHipCm(String(Math.round(bodyRes.data.hipCm)));
        }
        setFitPreference(mapApiFitToProfileFit(bodyRes.data.fitPreference));
      }
    };

    void loadSessionData();
    const unsubSession = subscribeSession(() => {
      void loadSessionData();
    });
    const unsubCart = onCartUpdated((cart) => {
      if (!getStoredSession()?.accessToken) {
        setCartCount(0);
        return;
      }
      if (cart && typeof cart.totalQty === 'number') {
        setCartCount(cart.totalQty);
      }
    });
    const unsubRefresh = onRefreshCartCount(() => {
      if (!getStoredSession()?.accessToken) return;
      void apiFetch<CartDto>('/bff/v1/storefront/cart', {
        skipAuthRefresh: true,
        timeoutMs: 4000,
      }).then((res) => {
        if (res.ok && res.data && typeof res.data.totalQty === 'number') {
          setCartCount(res.data.totalQty);
        }
      });
    });

    return () => {
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
      unsubSession();
      unsubCart();
      unsubRefresh();
    };
  }, []);

  const activePackaging = useMemo(
    () =>
      packagingOptions.find((pkg) => pkg.id === selectedPkgId) ??
      packagingOptions[0] ??
      null,
    [packagingOptions, selectedPkgId],
  );

  // Derived Combo & Financial Metrics for Tab 3 (QUÀ TẶNG & COMBO)
  const checkedCount = workspaceSnapshot?.checkedBundleSummary.checkedCount ?? 0;
  const checkedSubtotalVnd =
    workspaceSnapshot?.checkedBundleSummary.totalVnd ?? 0;
  const effectiveDiscountPct =
    checkedCount >= 3 ? 10 : checkedCount === 2 ? 5 : 0;
  const effectiveDiscountVnd = Math.round(
    (checkedSubtotalVnd * effectiveDiscountPct) / 100,
  );
  const effectivePackagingPrice = activePackaging?.priceVnd ?? 0;
  const effectiveTotalVnd = Math.max(
    0,
    checkedSubtotalVnd - effectiveDiscountVnd + effectivePackagingPrice,
  );

  const comboProgress = useMemo(() => {
    if (checkedCount >= 3) {
      return {
        pct: 100,
        unlockedMax: true,
        label: 'Đã mở khóa tối đa ưu đãi Combo −10%',
      };
    }
    if (checkedCount === 2) {
      return {
        pct: 67,
        unlockedMax: false,
        label: 'Đã đạt Combo −5% · Chọn thêm 1 món để mở khóa −10%',
      };
    }
    if (checkedCount === 1) {
      return {
        pct: 33,
        unlockedMax: false,
        label: 'Chọn thêm 1 món để mở khóa ưu đãi Combo −5%',
      };
    }
    return {
      pct: 0,
      unlockedMax: false,
      label: 'Chọn từ 2 món còn hàng để mở khóa ưu đãi Combo −5% / −10%',
    };
  }, [checkedCount]);

  // Real 4-Zone Size Recommendation via BFF
  const handleRunSizeRecommend = useCallback(async () => {
    setSizeRecommendLoading(true);
    setSizeRecommendError(null);

    const parsedBust = bustCm.trim() ? Number(bustCm) : undefined;
    const parsedWaist = waistCm.trim() ? Number(waistCm) : undefined;
    const parsedHip = hipCm.trim() ? Number(hipCm) : undefined;
    const targetProductId =
      workspaceSnapshot?.slotCards[0]?.productId ?? products[0]?.id ?? '';

    const apiFitPreference = mapProfileFitToApiFit(fitPreference);
    const res = await apiFetch<ExtendedSizeRecommendResponse>(
      '/bff/v1/storefront/size-recommend',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          ...(targetProductId ? { productId: targetProductId } : {}),
          heightCm,
          weightKg,
          ...(parsedBust && Number.isFinite(parsedBust)
            ? { bustCm: parsedBust }
            : {}),
          ...(parsedWaist && Number.isFinite(parsedWaist)
            ? { waistCm: parsedWaist }
            : {}),
          ...(parsedHip && Number.isFinite(parsedHip)
            ? { hipCm: parsedHip }
            : {}),
          fitPreference: apiFitPreference,
        }),
      },
    );
    setSizeRecommendLoading(false);

    if (res.ok && res.data) {
      setSizeRecommendResult(res.data);
      const nextRec: CanonicalSizeCode = isCanonicalSizeCode(
        res.data.recommendedSize,
      )
        ? res.data.recommendedSize
        : recommendedSize;
      setRecommendedSize(nextRec);
      setFitPreviewSize(nextRec);

      saveSharedBodyProfile({
        heightCm,
        weightKg,
        ...(parsedBust && Number.isFinite(parsedBust) ? { bustCm: parsedBust } : {}),
        ...(parsedWaist && Number.isFinite(parsedWaist)
          ? { waistCm: parsedWaist }
          : {}),
        ...(parsedHip && Number.isFinite(parsedHip) ? { hipCm: parsedHip } : {}),
        fitPreference,
        recommendedSize: nextRec,
        updatedAt: Date.now(),
      });
      showAtelierToast(
        `Đã phân tích số đo và lưu Size ${nextRec} vào hồ sơ của bạn.`,
        'success',
      );
    } else {
      setSizeRecommendError(
        res.error?.message ||
          'Chưa thể kết nối máy chủ tính size lúc này. Bạn có thể mở Bảng quy đổi Size bên dưới.',
      );
    }
  }, [
    bustCm,
    fitPreference,
    heightCm,
    hipCm,
    products,
    recommendedSize,
    waistCm,
    weightKg,
    workspaceSnapshot?.slotCards,
  ]);

  const handleSaveSizeGuideModal = useCallback((profile: StudioSizeProfile) => {
    setHeightCm(profile.heightCm);
    setWeightKg(profile.weightKg);
    setBustCm(String(profile.bustCm));
    setWaistCm(String(profile.waistCm));
    setHipCm(String(profile.hipCm));
    const mappedFit = mapApiFitToProfileFit(profile.fitPreference);
    setFitPreference(mappedFit);
    if (isCanonicalSizeCode(profile.recommendedSize)) {
      setRecommendedSize(profile.recommendedSize);
      setFitPreviewSize(profile.recommendedSize);
      saveSharedBodyProfile({
        heightCm: profile.heightCm,
        weightKg: profile.weightKg,
        bustCm: profile.bustCm,
        waistCm: profile.waistCm,
        hipCm: profile.hipCm,
        fitPreference: mappedFit,
        recommendedSize: profile.recommendedSize,
        updatedAt: Date.now(),
      });
    }
    showAtelierToast(
      `Đã lưu hồ sơ số đo · Size khuyến nghị ${profile.recommendedSize}.`,
      'success',
    );
  }, []);

  const initialModalProfile = useMemo<StudioSizeProfile>(
    () => ({
      heightCm,
      weightKg,
      bustCm: Number(bustCm) || 96,
      waistCm: Number(waistCm) || 80,
      hipCm: Number(hipCm) || 95,
      fitPreference:
        mapProfileFitToApiFit(fitPreference) === FitPreference.SLIM
          ? FitPreference.SLIM
          : mapProfileFitToApiFit(fitPreference) === FitPreference.RELAXED
            ? FitPreference.RELAXED
            : FitPreference.REGULAR,
      recommendedSize,
      updatedAt: new Date().toISOString(),
    }),
    [bustCm, fitPreference, heightCm, hipCm, recommendedSize, waistCm, weightKg],
  );

  const activeFitZones = useMemo(() => {
    if (!sizeRecommendResult) return [];
    const bySize = sizeRecommendResult.allSizesFitZones?.[fitPreviewSize];
    if (Array.isArray(bySize) && bySize.length > 0) return bySize;
    return sizeRecommendResult.fitZones ?? [];
  }, [fitPreviewSize, sizeRecommendResult]);

  // Editorial Story copy built from live worn garments & real customer body measurements
  const storyFullText = useMemo(() => {
    const wornCards = workspaceSnapshot?.slotCards ?? [];
    const fabricHighlights = wornCards
      .map((card) => card.fabricCompositionVi ?? '')
      .filter(Boolean);
    const slotNames = wornCards.map((card) =>
      card.selectedColorName
        ? `${card.title} (${card.selectedColorName})`
        : card.title,
    );

    return buildEditorialStoryCopy({
      customerName:
        customerName === 'Khách hàng TryVibe' ? null : customerName,
      heightCm,
      weightKg,
      fitPreference,
      activeLookLabel:
        workspaceSnapshot?.activePresetTitle ?? 'Bản Phối TryVibe Fashion Store',
      occasionLabel:
        workspaceSnapshot?.activeOccasionLabel ?? 'Không gian đương đại',
      slotNames,
      fabricHighlights,
      comboDiscountPct: effectiveDiscountPct,
      variationSeed: storyVersion,
    });
  }, [
    customerName,
    effectiveDiscountPct,
    fitPreference,
    heightCm,
    storyVersion,
    weightKg,
    workspaceSnapshot?.activeOccasionLabel,
    workspaceSnapshot?.activePresetTitle,
    workspaceSnapshot?.slotCards,
  ]);

  // Smooth typewriter reveal for Tab 4 (uses setTimeout recursively, strictly zero setInterval)
  useEffect(() => {
    if (activeTab !== 'story') {
      return;
    }
    if (reducedMotion) {
      setTypedStory(storyFullText);
      setIsTypingStory(false);
      return;
    }

    let cancelled = false;
    let index = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    setTypedStory('');
    setIsTypingStory(true);

    const step = () => {
      if (cancelled) return;
      index = Math.min(storyFullText.length, index + 6);
      setTypedStory(storyFullText.slice(0, index));
      if (index < storyFullText.length) {
        timerId = setTimeout(step, 18);
      } else {
        setIsTypingStory(false);
      }
    };

    timerId = setTimeout(step, 30);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [activeTab, reducedMotion, storyFullText]);

  const handleCopyStory = useCallback(async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(storyFullText);
        showAtelierToast('Đã sao chép câu chuyện bộ phối.', 'gold');
        return;
      } catch {
        // Fallback notice below
      }
    }
    showAtelierToast('Trình duyệt không hỗ trợ sao chép tự động.', 'warning');
  }, [storyFullText]);

  const handleWorkspaceOpenVirtualTryOn = useMemo(
    () => (_garments: unknown, tryOnOptions: OpenTryOnOptions) => {
      effectiveOnOpenTryOn(tryOnOptions);
    },
    [effectiveOnOpenTryOn],
  );

  const isStyleTab = activeTab === 'style';

  return (
    <section
      ref={studioRootRef}
      id="build"
      data-nav-theme="dark"
      data-testid="vell-outfit-studio"
      className="relative w-full overflow-x-clip bg-gradient-to-b from-[#111214] via-[#18181B] to-[#111214] text-[#FFFFFF]"
    >
      <div
        style={
          isStyleTab
            ? ({ '--studio-top-tabs-h': '46px' } as CSSProperties)
            : undefined
        }
        // SiteHeader is sticky in normal flow (--storefront-header-h already occupied), so pt-0 avoids duplicate top gap.
        className={`mx-auto flex w-full flex-col ${
          isStyleTab
            ? 'max-w-none gap-0 px-0 pt-0 pb-0'
            : 'max-w-[1440px] gap-4 px-4 pt-4 pb-10 sm:px-6 lg:px-8'
        }`}
      >
        {/* Top Studio Navigation Bar: Brand Emblem + 4 Master Tabs + Quick Counters */}
        <header
          data-testid="outfit-studio-top-tabs"
          className={`flex flex-wrap items-center justify-between gap-2 backdrop-blur-md ${
            isStyleTab
              ? 'border-b border-[#27272A] bg-[#111214]/94 px-3 py-1 sm:px-5'
              : 'rounded-[22px] border border-[#27272A] bg-[#18181B]/94 px-4 py-2.5 shadow-[0_14px_32px_-22px_rgba(0,0,0,0.75)]'
          }`}
        >
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#FFFFFF] shadow-[0_0_10px_rgba(255,255,255,0.75)]"
            />
            <p className="font-editorial text-[12.5px] font-medium tracking-[0.14em] whitespace-nowrap text-[#FFFFFF] sm:text-[13.5px]">
              TryVibe <span className="text-[#E5E5E5]">· FASHION STORE</span>
            </p>
          </div>

          <nav
            role="tablist"
            aria-label="Khu vực Phòng Phối Đồ TryVibe"
            className="flex flex-wrap items-center gap-1"
          >
            {TOP_TABS.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`studio-top-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-semibold tracking-[0.13em] uppercase whitespace-nowrap transition-all sm:px-3 sm:py-1 ${
                    selected
                      ? 'border-[#FFFFFF] bg-[#FFFFFF]/16 text-[#FFFFFF] shadow-[0_0_16px_-4px_rgba(255,255,255,0.28)]'
                      : 'border-[#FFFFFF]/14 bg-[#111214]/70 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/40 hover:text-[#FFFFFF]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="studio-library-toggle-btn"
              onClick={() => {
                setActiveTab('style');
                setSavedDrawerOpen(true);
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#FFFFFF]/22 bg-[#111214]/80 px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF]"
            >
              <span>Tủ đồ</span>
              <span className="rounded-full bg-[#FFFFFF]/16 px-1.5 py-0.25 font-mono text-[9.5px] text-[#FFFFFF] tabular-nums">
                {workspaceSnapshot?.savedOutfitsCount ?? 0}
              </span>
            </button>

            <button
              type="button"
              data-testid="studio-top-bag-btn"
              onClick={effectiveOnOpenBag}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#FFFFFF]/22 bg-[#111214]/80 px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF] transition-colors hover:border-[#FFFFFF]"
            >
              <span>Giỏ hàng</span>
              <span className="rounded-full bg-[#FFFFFF]/16 px-1.5 py-0.25 font-mono text-[9.5px] text-[#FFFFFF] tabular-nums">
                {cartCount}
              </span>
            </button>
          </div>
        </header>

        {/* TAB 1: PHỐI ĐỒ — Full-Bleed Studio Hall (kept mounted to preserve swaps) */}
        <div className={activeTab === 'style' ? 'w-full' : 'hidden'}>
          <ModelStylingInitialContextProvider initialPresetId={initialPresetId}>
            <UnifiedModelStylingWorkspace
              anchorProductId={anchorProductId}
              anchorProductMeta={anchorProductMeta}
              initialOccasion={initialOccasion}
              packagingOptionId={selectedPkgId}
              giftNote={giftNote}
              embedded
              savedOutfitsOpen={savedDrawerOpen}
              onSavedOutfitsOpenChange={setSavedDrawerOpen}
              onOpenBag={effectiveOnOpenBag}
              onOpenVirtualTryOn={handleWorkspaceOpenVirtualTryOn}
              onStateSnapshot={setWorkspaceSnapshot}
            />
          </ModelStylingInitialContextProvider>
        </div>

        {/* TAB 2: SỐ ĐO & PHOM — Real 4-Zone Size Advisor + SizeGuideModal */}
        {activeTab === 'fit' ? (
          <div
            data-testid="studio-tab-panel-fit"
            className="mx-auto grid w-full max-w-5xl gap-5 rounded-[28px] border border-[#27272A] bg-[#18181B]/95 p-5 sm:p-7 lg:grid-cols-2"
          >
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-[10px] font-semibold tracking-[0.22em] uppercase text-[#E5E5E5]">
                    Hồ sơ số đo cá nhân · 4 vùng phom
                  </p>
                  <h2 className="font-editorial mt-1 text-3xl font-light text-[#FFFFFF]">
                    Phân tích độ vừa chuẩn rập TryVibe
                  </h2>
                </div>
                <button
                  type="button"
                  data-testid="studio-open-size-guide-modal-btn"
                  onClick={() => setSizeGuideModalOpen(true)}
                  className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214] px-3.5 py-1.5 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  Bảng thông số chuẩn
                </button>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-2xl border border-[#27272A] bg-[#111214]/80 p-3.5">
                  <div className="flex items-center justify-between text-xs">
                    <label
                      htmlFor="studio-fit-height"
                      className="text-[#E5E5E5]/80"
                    >
                      Chiều cao
                    </label>
                    <span className="font-mono font-semibold text-[#FFFFFF] tabular-nums">
                      {heightCm} cm
                    </span>
                  </div>
                  <input
                    id="studio-fit-height"
                    type="range"
                    min={145}
                    max={190}
                    value={heightCm}
                    onChange={(e) => setHeightCm(Number(e.target.value))}
                    className="mt-2.5 w-full accent-[#FFFFFF]"
                  />
                </div>

                <div className="rounded-2xl border border-[#27272A] bg-[#111214]/80 p-3.5">
                  <div className="flex items-center justify-between text-xs">
                    <label
                      htmlFor="studio-fit-weight"
                      className="text-[#E5E5E5]/80"
                    >
                      Cân nặng
                    </label>
                    <span className="font-mono font-semibold text-[#FFFFFF] tabular-nums">
                      {weightKg} kg
                    </span>
                  </div>
                  <input
                    id="studio-fit-weight"
                    type="range"
                    min={38}
                    max={110}
                    value={weightKg}
                    onChange={(e) => setWeightKg(Number(e.target.value))}
                    className="mt-2.5 w-full accent-[#FFFFFF]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <label className="rounded-xl border border-[#27272A] bg-[#111214]/75 p-2.5 text-[10.5px] text-[#E5E5E5]/75">
                  Ngực (cm)
                  <input
                    type="number"
                    min={60}
                    max={145}
                    placeholder="Tự ước tính"
                    value={bustCm}
                    onChange={(e) => setBustCm(e.target.value)}
                    className="mt-1.5 w-full rounded-lg border border-[#3F3F46] bg-[#18181B] px-2.5 py-1.5 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                  />
                </label>
                <label className="rounded-xl border border-[#27272A] bg-[#111214]/75 p-2.5 text-[10.5px] text-[#E5E5E5]/75">
                  Eo (cm)
                  <input
                    type="number"
                    min={45}
                    max={135}
                    placeholder="Tự ước tính"
                    value={waistCm}
                    onChange={(e) => setWaistCm(e.target.value)}
                    className="mt-1.5 w-full rounded-lg border border-[#3F3F46] bg-[#18181B] px-2.5 py-1.5 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                  />
                </label>
                <label className="rounded-xl border border-[#27272A] bg-[#111214]/75 p-2.5 text-[10.5px] text-[#E5E5E5]/75">
                  Hông (cm)
                  <input
                    type="number"
                    min={65}
                    max={155}
                    placeholder="Tự ước tính"
                    value={hipCm}
                    onChange={(e) => setHipCm(e.target.value)}
                    className="mt-1.5 w-full rounded-lg border border-[#3F3F46] bg-[#18181B] px-2.5 py-1.5 font-mono text-xs text-[#FFFFFF] outline-none focus:border-[#FFFFFF]"
                  />
                </label>
              </div>

              <div className="space-y-1.5">
                <p className="text-[10px] font-semibold tracking-[0.16em] uppercase text-[#E5E5E5]">
                  Gu mặc ưu tiên
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {BODY_FIT_PREFERENCE_OPTIONS.map((opt) => {
                    const active = fitPreference === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setFitPreference(opt.value)}
                        className={`cursor-pointer rounded-xl border px-2.5 py-2 text-center text-[11px] font-medium transition-all ${
                          active
                            ? 'border-[#FFFFFF] bg-[#FFFFFF]/16 text-[#FFFFFF]'
                            : 'border-[#27272A] bg-[#111214]/75 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/45'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                data-testid="studio-calc-size-btn"
                disabled={sizeRecommendLoading}
                onClick={() => void handleRunSizeRecommend()}
                className="w-full cursor-pointer rounded-full border border-[#FFFFFF] bg-[#FFFFFF] py-2.5 text-[11.5px] font-semibold tracking-[0.14em] uppercase text-[#111111] transition-opacity hover:opacity-92 disabled:opacity-55"
              >
                {sizeRecommendLoading
                  ? 'Đang phân tích 4 vùng phom...'
                  : 'Phân tích & Lưu hồ sơ số đo'}
              </button>

              {sizeRecommendError ? (
                <p className="rounded-xl border border-[#C81E1E]/50 bg-[#C81E1E]/15 px-3 py-2 text-xs text-[#FECACA]">
                  {sizeRecommendError}
                </p>
              ) : null}
            </div>

            <div className="space-y-3 rounded-2xl border border-[#27272A] bg-[#111214]/85 p-4">
              {sizeRecommendResult ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <span className="text-[10px] font-semibold tracking-[0.16em] uppercase text-[#E5E5E5]">
                        Kích cỡ đề xuất từ bảng thông số
                      </span>
                      <p
                        data-testid="studio-recommended-size-value"
                        className="font-editorial text-3xl leading-none text-[#FFFFFF]"
                      >
                        Size {sizeRecommendResult.recommendedSize}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveTab('style')}
                      className="cursor-pointer rounded-full border border-[#FFFFFF] bg-[#FFFFFF]/14 px-3.5 py-1.5 text-[11px] font-semibold text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
                    >
                      Quay lại Phối đồ →
                    </button>
                  </div>

                  {activeFitZones.length > 0 ? (
                    <div className="grid grid-cols-2 gap-1.5">
                      {activeFitZones.map((zone) => (
                        <div
                          key={zone.zone}
                          className="flex items-center justify-between rounded-xl border border-[#27272A] bg-[#18181B]/90 px-2.5 py-1.5 text-[10.5px]"
                        >
                          <span className="text-[#FFFFFF]/85">
                            {zone.labelVi}
                          </span>
                          <span className="font-mono text-[#FFFFFF] tabular-nums">
                            {zone.easeCm > 0 ? '+' : ''}
                            {zone.easeCm.toFixed(1)}cm · {zone.statusVi}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <AnatomicalFitVisualizer
                    recommendedSize={
                      isCanonicalSizeCode(sizeRecommendResult.recommendedSize)
                        ? sizeRecommendResult.recommendedSize
                        : recommendedSize
                    }
                    selectedSize={fitPreviewSize}
                    onSelectSize={setFitPreviewSize}
                    fitZones={sizeRecommendResult.fitZones}
                    allSizesFitZones={sizeRecommendResult.allSizesFitZones}
                    estimatedMeasurements={
                      sizeRecommendResult.estimatedMeasurements
                    }
                    rationaleVi={sizeRecommendResult.rationaleVi}
                    crowdAdjusted={Boolean(sizeRecommendResult.crowdAdjusted)}
                    crowdAdjustmentReason={
                      sizeRecommendResult.crowdAdjustmentReason ?? null
                    }
                    theme="dark"
                    compact
                  />
                </>
              ) : (
                <div className="flex h-full flex-col justify-between gap-4 p-2">
                  <div className="space-y-2">
                    <p className="text-[10px] font-semibold tracking-[0.2em] uppercase text-[#E5E5E5]">
                      Kích cỡ ưu tiên hiện tại
                    </p>
                    <p className="font-editorial text-4xl text-[#FFFFFF]">
                      Size {recommendedSize}
                    </p>
                    <p className="text-xs leading-relaxed text-[#E5E5E5]/75">
                      Nhấn &ldquo;Phân tích &amp; Lưu hồ sơ số đo&rdquo; để hệ
                      thống đối chiếu độ dư thực tế tại 4 vùng Vai · Ngực · Eo ·
                      Hông theo bảng rập TryVibe.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSizeGuideModalOpen(true)}
                    className="w-full cursor-pointer rounded-none border border-[#FFFFFF]/45 py-2 text-xs font-medium text-[#FFFFFF] hover:bg-[#FFFFFF]/14"
                  >
                    Mở Bảng đo dáng Nam &amp; Quy đổi S–XXL / 29–36
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : null}

        {/* TAB 3: QUÀ TẶNG & COMBO — LiveStreamProgressBar + AnimatedTelemetryNumber + Packaging + GiftCardPreview */}
        {activeTab === 'gift' ? (
          <div
            data-testid="studio-tab-panel-gift"
            className="mx-auto grid w-full max-w-5xl gap-5 rounded-[28px] border border-[#27272A] bg-[#18181B]/95 p-5 sm:p-7 lg:grid-cols-2"
          >
            <div className="space-y-4">
              {/* Live Combo Unlock Progress Bar */}
              <div
                data-testid="combo-unlock-bar"
                data-combo-pct={comboProgress.pct}
                className="rounded-2xl border border-[#27272A] bg-[#111214]/85 px-4 py-3.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs leading-snug text-[#FFFFFF]">
                  <span
                    className={
                      comboProgress.unlockedMax
                        ? 'font-semibold text-[#FFFFFF]'
                        : ''
                    }
                  >
                    {comboProgress.unlockedMax ? '✦ ' : ''}
                    {comboProgress.label}
                  </span>
                  <span className="shrink-0 font-mono text-xs font-semibold text-[#FFFFFF] tabular-nums">
                    <AnimatedTelemetryNumber
                      value={comboProgress.pct}
                      format="percent"
                    />
                  </span>
                </div>
                <div className="mt-2.5">
                  <LiveStreamProgressBar
                    percent={comboProgress.pct}
                    tone={comboProgress.unlockedMax ? 'emerald' : 'gold'}
                    height="xs"
                    ariaLabel={comboProgress.label}
                  />
                </div>
                <div className="mt-2.5 flex items-center justify-between text-[11px] text-[#E5E5E5]/75 tabular-nums">
                  <span>Giá trị bản phối đã chọn ({checkedCount} món)</span>
                  <span className="font-mono font-semibold text-[#FFFFFF]">
                    <AnimatedTelemetryNumber
                      value={effectiveTotalVnd}
                      format="vnd"
                    />
                  </span>
                </div>
              </div>

              {/* Signature Packaging Options */}
              <div className="space-y-2.5">
                <p className="text-[10.5px] font-semibold tracking-[0.2em] uppercase text-[#E5E5E5]">
                  Đóng gói Signature TryVibe
                </p>
                {packagingOptions.length > 0 ? (
                  <div
                    role="radiogroup"
                    aria-label="Chọn kiểu đóng gói Signature"
                    className="space-y-2"
                  >
                    {packagingOptions.map((pkg) => {
                      const selected = pkg.id === activePackaging?.id;
                      return (
                        <button
                          key={pkg.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-testid={`studio-packaging-${pkg.code}`}
                          onClick={() => setSelectedPkgId(pkg.id)}
                          className={`flex w-full cursor-pointer items-center gap-3 rounded-2xl border p-3 text-left transition-all ${
                            selected
                              ? 'border-[#FFFFFF] bg-[#FFFFFF]/12 shadow-[0_0_18px_rgba(255,255,255,0.12)]'
                              : 'border-[#27272A] bg-[#111214]/75 hover:border-[#FFFFFF]/45'
                          }`}
                        >
                          <PackagingThumbDark pkg={pkg} />
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-[#FFFFFF]">
                              {pkg.name}
                            </span>
                            <span className="mt-0.5 block font-mono text-[11px] font-medium text-[#E5E5E5] tabular-nums">
                              {pkg.priceVnd > 0
                                ? `+${FORMAT_VND(pkg.priceVnd)}`
                                : 'Miễn phí (0₫)'}
                            </span>
                          </div>
                          <span
                            aria-hidden="true"
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                              selected
                                ? 'border-[#FFFFFF] bg-[#FFFFFF]'
                                : 'border-[#FFFFFF]/40'
                            }`}
                          >
                            {selected ? (
                              <span className="h-1.5 w-1.5 rounded-full bg-[#111111]" />
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="rounded-2xl border border-[#27272A] bg-[#111214]/70 p-3 text-xs text-[#E5E5E5]/75">
                    Hộp giấy mỹ thuật tiêu chuẩn TryVibe được tặng kèm miễn phí
                    cho mọi đơn phối bộ.
                  </p>
                )}
              </div>
            </div>

            <div className="space-y-4">
              <div className="rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 text-[#111111]">
                <GiftCardPreview note={giftNote} onChange={setGiftNote} />
              </div>

              {/* Financial Breakdown & Direct Bundle Action */}
              <div className="space-y-2 rounded-2xl border border-[#27272A] bg-[#111214]/85 p-4 text-xs text-[#E5E5E5]/85 tabular-nums">
                <div className="flex justify-between gap-2">
                  <span>Tạm tính ({checkedCount} món đã chọn)</span>
                  <span className="font-mono text-[#FFFFFF]">
                    {FORMAT_VND(checkedSubtotalVnd)}
                  </span>
                </div>
                {checkedCount >= 2 && effectiveDiscountPct > 0 ? (
                  <div className="flex justify-between gap-2 font-medium text-[#FFFFFF]">
                    <span>Ưu đãi Combo (−{effectiveDiscountPct}%)</span>
                    <span className="font-mono">
                      −{FORMAT_VND(effectiveDiscountVnd)}
                    </span>
                  </div>
                ) : null}
                <div className="flex justify-between gap-2">
                  <span>Đóng gói Signature</span>
                  <span className="font-mono text-[#FFFFFF]">
                    {effectivePackagingPrice > 0
                      ? `+${FORMAT_VND(effectivePackagingPrice)}`
                      : 'Miễn phí'}
                  </span>
                </div>
                <div className="flex justify-between gap-2 border-t border-[#27272A] pt-2 text-sm font-semibold text-[#FFFFFF]">
                  <span>Tổng ước tính</span>
                  <span className="font-mono text-[#FFFFFF]">
                    {FORMAT_VND(effectiveTotalVnd)}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap gap-2.5">
                <button
                  type="button"
                  disabled={
                    checkedCount === 0 ||
                    Boolean(workspaceSnapshot?.isAddingBundleToCart)
                  }
                  onClick={() => {
                    void workspaceSnapshot?.addCheckedBundleToCart({
                      packagingOptionId: selectedPkgId || null,
                      giftNote: giftNote.trim() || null,
                    });
                  }}
                  className="flex-1 cursor-pointer rounded-full bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold text-[#111111] transition-all hover:bg-[#E5E5E5] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {workspaceSnapshot?.isAddingBundleToCart
                    ? 'Đang thêm vào giỏ...'
                    : `Thêm ${checkedCount} món kèm hộp quà vào giỏ`}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('style')}
                  className="cursor-pointer rounded-full border border-[#FFFFFF]/40 px-4 py-2.5 text-xs font-medium text-[#FFFFFF] hover:bg-[#FFFFFF]/12"
                >
                  Chỉnh bộ phối
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* TAB 4: CÂU CHUYỆN SET — Minimalist Editorial Stylist Note */}
        {activeTab === 'story' ? (
          <div
            data-testid="studio-tab-panel-story"
            className="mx-auto w-full max-w-3xl space-y-4 rounded-[28px] border border-[#27272A] bg-[#18181B]/95 p-6 sm:p-8"
          >
            <div>
              <p className="text-[10px] font-semibold tracking-[0.22em] uppercase text-[#E5E5E5]">
                NHẬT KÝ STYLIST · TRYVIBE FASHION STORE
              </p>
              <h2 className="font-editorial mt-1 text-3xl font-light italic text-[#FFFFFF]">
                {workspaceSnapshot?.activePresetTitle ??
                  'Bản Phối TryVibe Fashion Store'}
              </h2>
              {workspaceSnapshot?.activeOccasionLabel ? (
                <p className="mt-1 text-xs text-[#E5E5E5]/85">
                  Dịp mặc: {workspaceSnapshot.activeOccasionLabel}
                </p>
              ) : null}
            </div>

            <div className="min-h-[210px] rounded-2xl border border-[#27272A] bg-[#111214]/85 p-5">
              <p
                data-testid="studio-story-typewriter"
                className="font-editorial whitespace-pre-line text-[20px] leading-relaxed text-[#FFFFFF]"
              >
                {typedStory}
                {isTypingStory ? (
                  <span
                    aria-hidden="true"
                    className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-[#FFFFFF] align-middle"
                  />
                ) : null}
              </p>
            </div>

            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                data-testid="studio-story-regen-btn"
                onClick={() => setStoryVersion((v) => v + 1)}
                className="flex-1 cursor-pointer rounded-full border border-[#FFFFFF]/40 bg-[#111214]/80 px-4 py-2.5 text-xs font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF]/14"
              >
                ✦ Viết lại cảm hứng
              </button>
              <button
                type="button"
                data-testid="studio-story-copy-btn"
                onClick={() => void handleCopyStory()}
                className="flex-1 cursor-pointer rounded-full border border-[#FFFFFF] bg-[#FFFFFF] px-4 py-2.5 text-xs font-semibold text-[#111111] transition-opacity hover:opacity-92"
              >
                Sao chép chia sẻ
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('style')}
                className="cursor-pointer rounded-full border border-[#FFFFFF]/30 px-4 py-2.5 text-xs font-medium text-[#E5E5E5] hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
              >
                ← Về Phối đồ
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Reference Size Guide Modal */}
      <SizeGuideModal
        open={sizeGuideModalOpen}
        initialProfile={initialModalProfile}
        onClose={() => setSizeGuideModalOpen(false)}
        onSaveProfile={handleSaveSizeGuideModal}
      />

      {showSizeAdvisor ? (
        <div
          data-nav-theme="light"
          className="border-t border-[#EEEEEE] bg-[#FFFFFF] px-5 py-6 text-[#202020] lg:px-10"
        >
          <div className="mx-auto max-w-[1400px]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 text-[13px]">
                <span className="inline-flex items-center rounded-none bg-[#1C2024] px-3 py-1 text-[11px] font-medium uppercase tracking-[0.12em] text-[#FFFFFF]">
                  TRẠM ĐO PHOM NAM F1–F5
                </span>
                <span className="text-[#666666]">
                  Đối chiếu bảng thông số Vai · Ngực · Lưng quần (29–36) · Giày Nam (39–45) cho toàn bộ thiết kế
                </span>
              </div>

              <button
                type="button"
                data-testid="bridge-toggle-size-advisor-btn"
                aria-expanded={sizeAdvisorExpanded}
                onClick={() => setSizeAdvisorExpanded((prev) => !prev)}
                className="h-[40px] cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[12px] font-medium uppercase tracking-[0.08em] text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
              >
                {sizeAdvisorExpanded
                  ? 'Thu gọn Trạm đo phom'
                  : 'Mở Trạm đo phom đầy đủ'}
              </button>
            </div>

            {sizeAdvisorExpanded ? (
              <div className="mt-5 overflow-hidden rounded-none border border-[#E5E5E3]">
                <LiveSizeAdvisor products={products} />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
