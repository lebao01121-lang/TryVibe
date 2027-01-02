'use client';

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  GenderSwitchMode,
  ModelGender,
  OutfitOccasion,
  ResolveOutfitAction,
  type AddOutfitBundleResponseDto,
  type CustomerSavedOutfitDto,
  type StudioModelDto,
} from '@atelier/contracts';
import { getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  type PendingServiceIntent,
} from '@/lib/auth-gate';
import { refreshCartCount } from '@/lib/storefront-actions';
import {
  addOutfitBundleToCart,
  createCustomerSavedOutfit,
  deleteCustomerSavedOutfit,
  isModelStylingApiError,
  listCustomerSavedOutfits,
  resolveModelStylingSlots,
  type StorefrontLookbookPresetDto,
} from '../storefront-model-styling-api';
import {
  buildOutfitTryOnPayload,
  buildSnapshotFromSlotsMap,
  computeCheckedBundleSummary,
  evaluateAuthGatePolicy,
  persistActiveStudioSnapshot,
  slotsMapToAssignmentDto,
  type ModelStageSide,
  type ScanContextMeta,
  type ScanZone,
  type UnifiedSlotsMap,
} from '../unified-model-styling-state';

export interface SavedOutfitsLatestView {
  activePreset: StorefrontLookbookPresetDto | null;
  activeStudioModel: StudioModelDto | null;
  genderSwitchMode: GenderSwitchMode;
  activeSide: ModelStageSide;
  slotsMap: UnifiedSlotsMap;
  comboHash: string | null;
  activeFrontImageUrl: string | null;
  isCustomizedFromPreset: boolean;
  isAuthenticated: boolean;
}

export interface UseModelStylingSavedOutfitsParams {
  selectedOccasion: OutfitOccasion | 'ALL';
  latestRef: MutableRefObject<SavedOutfitsLatestView>;
  onCartUpdatedRef: MutableRefObject<
    ((result: AddOutfitBundleResponseDto) => void) | undefined
  >;
  setAuthPromptNoticeVi: Dispatch<SetStateAction<string | null>>;
  requireAuthForService: (intent: PendingServiceIntent) => void;
  beginCardSweepScan: (params: {
    targetScanZone: ScanZone;
    transitionMode?: 'VERTICAL_MASK_WIPE' | 'MODEL_GENDER_CROSS_GLIDE';
    scanningCardProductId?: string | null;
    scanningLabelVi?: string | null;
    actionKind: ScanContextMeta['actionKind'];
  }) => ScanContextMeta;
  executeResolveSlots: (
    payload: Parameters<typeof resolveModelStylingSlots>[0],
    context: {
      markCustomized: boolean;
      scanContext?: ScanContextMeta;
    },
  ) => Promise<unknown>;
  dispatchPersonalTryOnWithTelemetry: (params: {
    targetSlots: UnifiedSlotsMap;
    studioModel: StudioModelDto | null;
    sourcePresetId: string | null;
    comboHash: string | null;
  }) => void;
}

export function useModelStylingSavedOutfits(
  params: UseModelStylingSavedOutfitsParams,
) {
  const {
    selectedOccasion,
    latestRef,
    onCartUpdatedRef,
    setAuthPromptNoticeVi,
    requireAuthForService,
    beginCardSweepScan,
    executeResolveSlots,
    dispatchPersonalTryOnWithTelemetry,
  } = params;

  const [isAddingBundleToCart, setIsAddingBundleToCart] =
    useState<boolean>(false);
  const [lastBundleCartResult, setLastBundleCartResult] =
    useState<AddOutfitBundleResponseDto | null>(null);
  const [bundleCartError, setBundleCartError] = useState<string | null>(null);
  const [savedOutfits, setSavedOutfits] = useState<CustomerSavedOutfitDto[]>(
    [],
  );
  const [isLoadingSavedOutfits, setIsLoadingSavedOutfits] =
    useState<boolean>(false);
  const [isSavingOutfit, setIsSavingOutfit] = useState<boolean>(false);
  const [savedOutfitsError, setSavedOutfitsError] = useState<string | null>(
    null,
  );

  const addCheckedBundleToCart = useCallback(
    async (opts?: {
      packagingOptionId?: string | null;
      giftNote?: string | null;
    }): Promise<AddOutfitBundleResponseDto | null> => {
      const summary = computeCheckedBundleSummary(latestRef.current.slotsMap);
      if (summary.bundleItems.length === 0) {
        setBundleCartError(
          'Vui lòng chọn ít nhất một sản phẩm còn hàng để thêm vào giỏ.',
        );
        return null;
      }

      const buildAddBundleIntent = () => {
        const cur = latestRef.current;
        const snapshot = buildSnapshotFromSlotsMap({
          activePresetId: cur.activePreset?.id ?? null,
          activeStudioModelId: cur.activeStudioModel?.id ?? null,
          activeModelGender: cur.activeStudioModel?.gender ?? ModelGender.MALE,
          genderSwitchMode: cur.genderSwitchMode,
          viewSide: cur.activeSide,
          slotsMap: cur.slotsMap,
        });
        return {
          type: 'MODEL_STYLING_ADD_BUNDLE_CART' as const,
          snapshot,
          comboHash: cur.comboHash,
          ...(opts?.packagingOptionId !== undefined
            ? { packagingOptionId: opts.packagingOptionId }
            : {}),
          ...(opts?.giftNote !== undefined ? { giftNote: opts.giftNote } : {}),
          checkedCount: summary.checkedCount,
          productTitle: cur.activePreset?.titleVi ?? 'Bộ phối TryVibe',
          ...(cur.activeFrontImageUrl
            ? { thumbnailUrl: cur.activeFrontImageUrl }
            : {}),
          modelLabel:
            cur.activeStudioModel?.statsLabelVi ?? 'Người mẫu Nam TryVibe',
          openCartDrawer: true,
          returnPath: snapshot.returnPath,
          createdAt: Date.now(),
        };
      };

      const authed =
        latestRef.current.isAuthenticated ||
        Boolean(getStoredSession()?.accessToken);
      const policy = evaluateAuthGatePolicy({
        action: 'ADD_BUNDLE_TO_CART',
        isAuthenticated: authed,
      });

      if (policy.requiresAuth) {
        setAuthPromptNoticeVi(policy.reasonVi ?? null);
        requireAuthForService(buildAddBundleIntent());
        return null;
      }

      setIsAddingBundleToCart(true);
      setBundleCartError(null);
      try {
        const result = await addOutfitBundleToCart({
          studioModelId: latestRef.current.activeStudioModel?.id,
          comboHash: latestRef.current.comboHash ?? undefined,
          lookbookPresetId:
            !latestRef.current.isCustomizedFromPreset &&
            latestRef.current.activePreset?.id
              ? latestRef.current.activePreset.id
              : undefined,
          items: summary.bundleItems,
          ...(opts?.packagingOptionId !== undefined
            ? { packagingOptionId: opts.packagingOptionId }
            : {}),
          ...(opts?.giftNote !== undefined ? { giftNote: opts.giftNote } : {}),
        });
        setLastBundleCartResult(result);
        refreshCartCount();
        onCartUpdatedRef.current?.(result);
        return result;
      } catch (err) {
        if (
          isModelStylingApiError(err) &&
          (err.status === 401 || err.code === 'AUTH_REQUIRED_FOR_SERVICE')
        ) {
          requireAuthForService(buildAddBundleIntent());
          return null;
        }
        setBundleCartError(
          isModelStylingApiError(err)
            ? err.message
            : 'Không thể thêm bộ phối vào giỏ hàng.',
        );
        return null;
      } finally {
        setIsAddingBundleToCart(false);
      }
    },
    [latestRef, onCartUpdatedRef, requireAuthForService, setAuthPromptNoticeVi],
  );

  const loadSavedOutfits = useCallback(async (): Promise<
    CustomerSavedOutfitDto[]
  > => {
    const authed =
      latestRef.current.isAuthenticated ||
      Boolean(getStoredSession()?.accessToken);
    const policy = evaluateAuthGatePolicy({
      action: 'SAVE_OUTFIT',
      isAuthenticated: authed,
    });
    if (policy.requiresAuth) {
      setAuthPromptNoticeVi(policy.reasonVi ?? null);
      requireAuthForService({
        type: 'OPEN_OUTFIT_BUILDER',
        productTitle: policy.reasonVi ?? 'Tủ đồ phối đã lưu',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return [];
    }

    setIsLoadingSavedOutfits(true);
    setSavedOutfitsError(null);
    try {
      const items = await listCustomerSavedOutfits();
      setSavedOutfits(items);
      return items;
    } catch (err) {
      if (
        isModelStylingApiError(err) &&
        (err.status === 401 || err.code === 'AUTH_REQUIRED_FOR_SERVICE')
      ) {
        requireAuthForService({
          type: 'OPEN_OUTFIT_BUILDER',
          productTitle: 'Tủ đồ phối đã lưu',
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return [];
      }
      setSavedOutfitsError(
        isModelStylingApiError(err)
          ? err.message
          : 'Không thể tải danh sách bộ phối đã lưu.',
      );
      return [];
    } finally {
      setIsLoadingSavedOutfits(false);
    }
  }, [latestRef, requireAuthForService, setAuthPromptNoticeVi]);

  const saveCurrentOutfit = useCallback(
    async (
      titleVi: string,
      noteVi?: string | null,
    ): Promise<CustomerSavedOutfitDto | null> => {
      const model = latestRef.current.activeStudioModel;
      if (!model) return null;

      const trimmedTitle =
        titleVi.trim() ||
        latestRef.current.activePreset?.titleVi ||
        'Bộ phối riêng của tôi';
      const slotsDto = slotsMapToAssignmentDto(latestRef.current.slotsMap);
      const currentOccasion =
        selectedOccasion !== 'ALL'
          ? selectedOccasion
          : (latestRef.current.activePreset?.occasion ?? null);

      const buildSaveOutfitIntent = () => {
        const cur = latestRef.current;
        const snapshot = buildSnapshotFromSlotsMap({
          activePresetId: cur.activePreset?.id ?? null,
          activeStudioModelId: model.id,
          activeModelGender: model.gender,
          genderSwitchMode: cur.genderSwitchMode,
          viewSide: cur.activeSide,
          slotsMap: cur.slotsMap,
        });
        return {
          type: 'MODEL_STYLING_SAVE_OUTFIT' as const,
          snapshot,
          comboHash: cur.comboHash,
          titleVi: trimmedTitle,
          noteVi: noteVi ?? null,
          occasion: currentOccasion,
          previewImageUrl: cur.activeFrontImageUrl,
          productTitle: trimmedTitle,
          ...(cur.activeFrontImageUrl
            ? { thumbnailUrl: cur.activeFrontImageUrl }
            : {}),
          modelLabel:
            model.statsLabelVi ?? 'Người mẫu Nam TryVibe',
          returnPath: snapshot.returnPath,
          createdAt: Date.now(),
        };
      };

      const authed =
        latestRef.current.isAuthenticated ||
        Boolean(getStoredSession()?.accessToken);
      const policy = evaluateAuthGatePolicy({
        action: 'SAVE_OUTFIT',
        isAuthenticated: authed,
      });

      if (policy.requiresAuth) {
        setAuthPromptNoticeVi(policy.reasonVi ?? null);
        requireAuthForService(buildSaveOutfitIntent());
        return null;
      }

      setIsSavingOutfit(true);
      setSavedOutfitsError(null);
      try {
        const created = await createCustomerSavedOutfit({
          titleVi: trimmedTitle,
          occasion: currentOccasion,
          studioModelId: model.id,
          slots: slotsDto,
          previewImageUrl: latestRef.current.activeFrontImageUrl,
          noteVi: noteVi?.trim() || null,
          isPublic: false,
          sourcePresetId: latestRef.current.activePreset?.id,
          modelGender: model.gender,
          isGenderPinned:
            latestRef.current.genderSwitchMode === GenderSwitchMode.PINNED,
        });
        setSavedOutfits((prev) => [
          created,
          ...prev.filter((item) => item.id !== created.id),
        ]);
        return created;
      } catch (err) {
        if (
          isModelStylingApiError(err) &&
          (err.status === 401 || err.code === 'AUTH_REQUIRED_FOR_SERVICE')
        ) {
          requireAuthForService(buildSaveOutfitIntent());
          return null;
        }
        setSavedOutfitsError(
          isModelStylingApiError(err)
            ? err.message
            : 'Không thể lưu bộ phối đồ vào tủ đồ cá nhân.',
        );
        return null;
      } finally {
        setIsSavingOutfit(false);
      }
    },
    [latestRef, requireAuthForService, selectedOccasion, setAuthPromptNoticeVi],
  );

  const applySavedOutfit = useCallback(
    async (outfit: CustomerSavedOutfitDto) => {
      const targetModelId =
        outfit.studioModelId || latestRef.current.activeStudioModel?.id;
      if (!targetModelId) return;

      const scanContext = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningCardProductId: outfit.id,
        scanningLabelVi: outfit.titleVi?.trim() || 'Bộ phối đã lưu',
        actionKind: 'SWITCH_MODEL',
      });

      await executeResolveSlots(
        {
          action: ResolveOutfitAction.SWITCH_MODEL,
          activeStudioModelId: targetModelId,
          targetStudioModelId: targetModelId,
          ...(outfit.modelGender ? { targetGender: outfit.modelGender } : {}),
          genderSwitchMode: latestRef.current.genderSwitchMode,
          currentSlots: outfit.slots,
          allowAutoFill: false,
        },
        { markCustomized: true, scanContext },
      );
    },
    [beginCardSweepScan, executeResolveSlots, latestRef],
  );

  const deleteSavedOutfit = useCallback(
    async (id: string): Promise<boolean> => {
      const authed =
        latestRef.current.isAuthenticated ||
        Boolean(getStoredSession()?.accessToken);
      const policy = evaluateAuthGatePolicy({
        action: 'SAVE_OUTFIT',
        isAuthenticated: authed,
      });
      if (policy.requiresAuth) {
        requireAuthForService({
          type: 'OPEN_OUTFIT_BUILDER',
          productTitle: 'Quản lý bộ phối đã lưu',
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return false;
      }

      setSavedOutfitsError(null);
      try {
        await deleteCustomerSavedOutfit(id);
        setSavedOutfits((prev) => prev.filter((item) => item.id !== id));
        return true;
      } catch (err) {
        setSavedOutfitsError(
          isModelStylingApiError(err)
            ? err.message
            : 'Không thể xóa bộ phối đã lưu.',
        );
        return false;
      }
    },
    [latestRef, requireAuthForService],
  );

  const openPersonalVirtualTryOn = useCallback(() => {
    const cur = latestRef.current;
    const currentSlots = cur.slotsMap;
    const payload = buildOutfitTryOnPayload(currentSlots, {
      studioModelId: cur.activeStudioModel?.id ?? null,
      studioModelGender: cur.activeStudioModel?.gender ?? ModelGender.MALE,
      sourcePresetId: cur.activePreset?.id ?? null,
      comboHash: cur.comboHash,
    });
    persistActiveStudioSnapshot(currentSlots);

    const authed =
      cur.isAuthenticated || Boolean(getStoredSession()?.accessToken);
    const policy = evaluateAuthGatePolicy({
      action: 'OPEN_PERSONAL_VTON',
      isAuthenticated: authed,
    });

    if (policy.requiresAuth) {
      setAuthPromptNoticeVi(policy.reasonVi ?? null);
      const snapshot = buildSnapshotFromSlotsMap({
        activePresetId: cur.activePreset?.id ?? null,
        activeStudioModelId: cur.activeStudioModel?.id ?? null,
        activeModelGender: cur.activeStudioModel?.gender ?? ModelGender.MALE,
        genderSwitchMode: cur.genderSwitchMode,
        viewSide: cur.activeSide,
        slotsMap: currentSlots,
      });

      requireAuthForService({
        type: 'MODEL_STYLING_PERSONAL_TRYON',
        snapshot,
        comboHash: cur.comboHash,
        itemCount: payload.wearableGarments.length,
        productTitle:
          cur.activePreset?.titleVi ??
          payload.wearableGarments[0]?.title ??
          'Ướm thử cả bộ AI',
        ...(cur.activeFrontImageUrl
          ? { thumbnailUrl: cur.activeFrontImageUrl }
          : {}),
        modelLabel:
          cur.activeStudioModel?.statsLabelVi ?? 'Người mẫu Nam TryVibe',
        returnPath: snapshot.returnPath,
        createdAt: Date.now(),
      });
      return;
    }

    dispatchPersonalTryOnWithTelemetry({
      targetSlots: currentSlots,
      studioModel: cur.activeStudioModel,
      sourcePresetId: cur.activePreset?.id ?? null,
      comboHash: cur.comboHash,
    });
  }, [
    dispatchPersonalTryOnWithTelemetry,
    latestRef,
    requireAuthForService,
    setAuthPromptNoticeVi,
  ]);

  return {
    isAddingBundleToCart,
    setIsAddingBundleToCart,
    lastBundleCartResult,
    setLastBundleCartResult,
    bundleCartError,
    setBundleCartError,
    savedOutfits,
    setSavedOutfits,
    isLoadingSavedOutfits,
    isSavingOutfit,
    setIsSavingOutfit,
    savedOutfitsError,
    setSavedOutfitsError,
    addCheckedBundleToCart,
    loadSavedOutfits,
    saveCurrentOutfit,
    applySavedOutfit,
    deleteSavedOutfit,
    openPersonalVirtualTryOn,
  };
}
