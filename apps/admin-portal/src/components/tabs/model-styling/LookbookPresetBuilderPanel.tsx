'use client';

import {
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  LookbookPresetStatus,
  ModelGender,
  OUTFIT_OCCASION_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  ProductStatus,
  deriveDefaultOutfitHotspots,
  validateModelComboForGpuRender,
  type LookbookSuggestedSwapDto,
  type ModelComboRenderJobDto,
  type OutfitHotspotPinDto,
  type StudioModelDto,
} from '@atelier/contracts';
import {
  createLookbookPreset,
  deleteLookbookPreset,
  publishLookbookPreset,
  resolveStudioAssetUrl,
  triggerAdminRenderPreview,
  unpublishLookbookPreset,
  updateLookbookPreset,
  type AdminLookbookPresetDto,
  type PresetLowOrZeroStockWarning,
  type StudioCatalogProductItem,
  type UpsertLookbookPresetPayload,
} from '@/lib/admin-model-styling-api';
import { buildStorefrontLiveUrl } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import { StudioAssetDropzone } from './StudioAssetDropzone';
import {
  ALL_OCCASION_OPTIONS,
  SLOT_DISPLAY_ORDER,
  applyPresetSlotSelection,
  computePointerPercent,
  createEmptyPresetSlotsDraft,
  filterGenderCompatibleProducts,
  formatPresetStatusVi,
  formatPublishGateErrorVi,
  formatVnd,
  getSlotLabelVi,
  slugifyPresetTitleVi,
  type PresetSlotsDraft,
} from './model-styling-utils';

export interface LookbookPresetBuilderPanelProps {
  models: readonly StudioModelDto[];
  presets: readonly AdminLookbookPresetDto[];
  products: readonly StudioCatalogProductItem[];
  darkMode?: boolean;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  onPresetsChanged: () => Promise<void> | void;
  onJumpToPrebake: (presetId: string) => void;
}

interface PresetFormState {
  id: string | null;
  slug: string;
  titleVi: string;
  subtitleVi: string;
  stylistNoteVi: string;
  occasion: OutfitOccasion;
  outfitGroupId: string;
  studioModelId: string;
  heroImageUrl: string;
  backImageUrl: string | null;
  badgeVi: string;
  status: LookbookPresetStatus;
  isFeatured: boolean;
  sortOrder: number;
  slots: PresetSlotsDraft;
  hotspots: OutfitHotspotPinDto[];
  suggestedSwaps: LookbookSuggestedSwapDto[];
}

function createBlankPresetForm(
  models: readonly StudioModelDto[],
): PresetFormState {
  return {
    id: null,
    slug: '',
    titleVi: '',
    subtitleVi: '',
    stylistNoteVi: '',
    occasion: OutfitOccasion.CONG_SO,
    outfitGroupId: '',
    studioModelId: models[0]?.id ?? '',
    heroImageUrl: '/studio-looks/preset-cong-so-ceo.webp',
    backImageUrl: '/studio-looks/model-male-back.webp',
    badgeVi: '',
    status: LookbookPresetStatus.DRAFT,
    isFeatured: false,
    sortOrder: 0,
    slots: createEmptyPresetSlotsDraft(),
    hotspots: [],
    suggestedSwaps: [],
  };
}

function presetToFormState(preset: AdminLookbookPresetDto): PresetFormState {
  return {
    id: preset.id,
    slug: preset.slug,
    titleVi: preset.titleVi,
    subtitleVi: preset.subtitleVi ?? '',
    stylistNoteVi: preset.stylistNoteVi ?? '',
    occasion: preset.occasion,
    outfitGroupId: preset.outfitGroupId ?? '',
    studioModelId: preset.studioModelId,
    heroImageUrl: preset.heroImageUrl,
    backImageUrl: preset.backImageUrl ?? null,
    badgeVi: preset.badgeVi ?? '',
    status: preset.status,
    isFeatured: preset.isFeatured,
    sortOrder: preset.sortOrder,
    slots: {
      topProductId: preset.slots?.topProductId ?? null,
      bottomProductId: preset.slots?.bottomProductId ?? null,
      onePieceProductId: preset.slots?.onePieceProductId ?? null,
      outerwearProductId: preset.slots?.outerwearProductId ?? null,
      footwearProductId: preset.slots?.footwearProductId ?? null,
      accessoryProductId: preset.slots?.accessoryProductId ?? null,
    },
    hotspots: Array.isArray(preset.hotspots)
      ? preset.hotspots.map((pin) => ({ ...pin }))
      : [],
    suggestedSwaps: Array.isArray(preset.suggestedSwaps)
      ? preset.suggestedSwaps.map((swap) => ({ ...swap }))
      : [],
  };
}

function getSlotProductId(
  slots: PresetSlotsDraft,
  slot: OutfitSlot,
): string | null {
  switch (slot) {
    case OutfitSlot.TOP:
      return slots.topProductId;
    case OutfitSlot.BOTTOM:
      return slots.bottomProductId;
    case OutfitSlot.ONE_PIECE:
      return slots.onePieceProductId;
    case OutfitSlot.OUTERWEAR:
      return slots.outerwearProductId;
    case OutfitSlot.FOOTWEAR:
      return slots.footwearProductId ?? null;
    case OutfitSlot.ACCESSORY:
      return slots.accessoryProductId;
    default:
      return null;
  }
}

export function LookbookPresetBuilderPanel({
  models,
  presets,
  products,
  darkMode = false,
  onNotify,
  onPresetsChanged,
  onJumpToPrebake,
}: LookbookPresetBuilderPanelProps) {
  // List filters
  const [searchQuery, setSearchQuery] = useState('');
  const [occasionFilter, setOccasionFilter] = useState<'ALL' | OutfitOccasion>(
    'ALL',
  );
  const [genderFilter, setGenderFilter] = useState<'ALL' | ModelGender>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | LookbookPresetStatus>(
    'ALL',
  );

  // Designer state
  const [form, setForm] = useState<PresetFormState>(() =>
    presets[0] ? presetToFormState(presets[0]) : createBlankPresetForm(models),
  );
  const [stageSide, setStageSide] = useState<'front' | 'back'>('front');
  const [draggingPinIdx, setDraggingPinIdx] = useState<number | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [designerOpen, setDesignerOpen] = useState(false);
  const [renderingCatvton, setRenderingCatvton] = useState(false);
  const [renderJobInfo, setRenderJobInfo] =
    useState<ModelComboRenderJobDto | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [stockWarnings, setStockWarnings] = useState<
    PresetLowOrZeroStockWarning[]
  >([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const modelById = useMemo(() => {
    const map = new Map<string, StudioModelDto>();
    for (const m of models) map.set(m.id, m);
    return map;
  }, [models]);

  const productById = useMemo(() => {
    const map = new Map<string, StudioCatalogProductItem>();
    for (const p of products) map.set(p.id, p);
    return map;
  }, [products]);

  const filteredPresets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return presets.filter((preset) => {
      if (occasionFilter !== 'ALL' && preset.occasion !== occasionFilter) {
        return false;
      }
      if (statusFilter !== 'ALL' && preset.status !== statusFilter) {
        return false;
      }
      if (genderFilter !== 'ALL') {
        const modelGender =
          preset.modelGender ??
          preset.studioModel?.gender ??
          modelById.get(preset.studioModelId)?.gender;
        if (modelGender !== genderFilter) return false;
      }
      if (q) {
        const haystack = `${preset.titleVi} ${preset.slug} ${preset.code ?? ''}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [presets, searchQuery, occasionFilter, genderFilter, statusFilter, modelById]);

  const presetsPagination = usePagination(filteredPresets, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [searchQuery, occasionFilter, genderFilter, statusFilter],
  });

  const activeModel =
    modelById.get(form.studioModelId) ?? models[0] ?? null;

  const compatibleProducts = useMemo(() => {
    if (!activeModel) return [...products];
    return filterGenderCompatibleProducts(products, activeModel.gender);
  }, [products, activeModel]);

  const productsBySlot = useMemo(() => {
    const grouped: Record<OutfitSlot, StudioCatalogProductItem[]> = {
      [OutfitSlot.HEADWEAR]: [],
      [OutfitSlot.TOP]: [],
      [OutfitSlot.BOTTOM]: [],
      [OutfitSlot.ONE_PIECE]: [],
      [OutfitSlot.OUTERWEAR]: [],
      [OutfitSlot.SOCKS]: [],
      [OutfitSlot.FOOTWEAR]: [],
      [OutfitSlot.ACCESSORY]: [],
      [OutfitSlot.COMPANION]: [],
    };
    for (const item of compatibleProducts) {
      (grouped[item.outfitSlot] ?? grouped[OutfitSlot.ACCESSORY]).push(item);
    }
    return grouped;
  }, [compatibleProducts]);

  const syncHotspotsWithSlots = (
    nextSlots: PresetSlotsDraft,
    currentHotspots: readonly OutfitHotspotPinDto[],
    model: StudioModelDto | null,
  ): OutfitHotspotPinDto[] => {
    const resolvedMetas = SLOT_DISPLAY_ORDER.map((slot) => {
      const pid = getSlotProductId(nextSlots, slot);
      if (!pid) return null;
      const prod = productById.get(pid);
      return {
        productId: pid,
        title: prod?.title ?? getSlotLabelVi(slot),
        slug: prod?.slug ?? null,
        priceVnd: prod?.priceVnd ?? null,
        inStock: prod?.inStock ?? true,
        imageUrl: prod?.imageUrl ?? null,
        accessoryCutoutUrl: prod?.accessoryCutoutUrl ?? null,
        physicalWidthCm: prod?.physicalWidthCm ?? null,
      };
    }).filter((x): x is NonNullable<typeof x> => x !== null);

    const defaults = deriveDefaultOutfitHotspots({
      studioModel: model ?? {},
      slots: nextSlots,
      resolvedProducts: resolvedMetas,
    });

    const existingBySlotProduct = new Map<string, OutfitHotspotPinDto>();
    for (const pin of currentHotspots) {
      existingBySlotProduct.set(`${pin.slot}:${pin.productId}`, pin);
    }

    return defaults.map((defPin) => {
      const preserved = existingBySlotProduct.get(
        `${defPin.slot}:${defPin.productId}`,
      );
      return preserved
        ? { ...defPin, pinXPct: preserved.pinXPct, pinYPct: preserved.pinYPct }
        : defPin;
    });
  };

  const handleLoadPresetToEditor = (preset: AdminLookbookPresetDto) => {
    setForm(presetToFormState(preset));
    setGateError(null);
    setStockWarnings(preset.lowOrZeroStockWarnings ?? []);
    setRenderJobInfo(null);
    setStageSide('front');
    setDesignerOpen(true);
  };

  const handleNewPreset = () => {
    setForm(createBlankPresetForm(models));
    setGateError(null);
    setStockWarnings([]);
    setRenderJobInfo(null);
    setStageSide('front');
    setDesignerOpen(true);
  };

  const handleSlotChange = (slot: OutfitSlot, nextProductId: string) => {
    setGateError(null);
    setForm((prev) => {
      const nextSlots = applyPresetSlotSelection(
        prev.slots,
        slot,
        nextProductId || null,
      );
      const model = modelById.get(prev.studioModelId) ?? null;
      const nextHotspots = syncHotspotsWithSlots(
        nextSlots,
        prev.hotspots,
        model,
      );
      return {
        ...prev,
        slots: nextSlots,
        hotspots: nextHotspots,
      };
    });
  };

  const handleModelChange = (nextModelId: string) => {
    const nextModel = modelById.get(nextModelId) ?? null;
    setGateError(null);
    setForm((prev) => {
      let nextSlots = { ...prev.slots };
      // Clear any incompatible garment when switching model gender
      if (nextModel) {
        const compatibleIds = new Set(
          filterGenderCompatibleProducts(products, nextModel.gender).map(
            (p) => p.id,
          ),
        );
        for (const slot of SLOT_DISPLAY_ORDER) {
          const pid = getSlotProductId(nextSlots, slot);
          if (pid && !compatibleIds.has(pid)) {
            nextSlots = applyPresetSlotSelection(nextSlots, slot, null);
          }
        }
      }
      return {
        ...prev,
        studioModelId: nextModelId,
        slots: nextSlots,
        hotspots: syncHotspotsWithSlots(nextSlots, prev.hotspots, nextModel),
      };
    });
  };

  const handleAutoAlignHotspots = () => {
    const resolvedMetas = SLOT_DISPLAY_ORDER.map((slot) => {
      const pid = getSlotProductId(form.slots, slot);
      if (!pid) return null;
      const prod = productById.get(pid);
      return {
        productId: pid,
        title: prod?.title ?? getSlotLabelVi(slot),
        slug: prod?.slug ?? null,
        priceVnd: prod?.priceVnd ?? null,
        inStock: prod?.inStock ?? true,
        imageUrl: prod?.imageUrl ?? null,
        accessoryCutoutUrl: prod?.accessoryCutoutUrl ?? null,
        physicalWidthCm: prod?.physicalWidthCm ?? null,
      };
    }).filter((x): x is NonNullable<typeof x> => x !== null);

    const aligned = deriveDefaultOutfitHotspots({
      studioModel: activeModel ?? {},
      slots: form.slots,
      resolvedProducts: resolvedMetas,
    });

    setForm((prev) => ({ ...prev, hotspots: aligned }));
    onNotify({
      kind: 'info',
      title: 'TỰ CĂN ĐIỂM CHẠM THÔNG MINH',
      message: `Đã tự động căn chỉnh ${aligned.length} điểm chạm sản phẩm theo tỷ lệ hình thể người mẫu.`,
    });
  };

  const updateHotspotFromPointer = (
    pinIndex: number,
    clientX: number,
    clientY: number,
  ) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const { xPct, yPct } = computePointerPercent(clientX, clientY, rect, 2, 98);
    setForm((prev) => ({
      ...prev,
      hotspots: prev.hotspots.map((pin, idx) =>
        idx === pinIndex ? { ...pin, pinXPct: xPct, pinYPct: yPct } : pin,
      ),
    }));
  };

  const handlePinPointerDown = (
    pinIndex: number,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraggingPinIdx(pinIndex);
    updateHotspotFromPointer(pinIndex, event.clientX, event.clientY);
  };

  const handlePinPointerMove = (
    pinIndex: number,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (draggingPinIdx !== pinIndex) return;
    event.stopPropagation();
    updateHotspotFromPointer(pinIndex, event.clientX, event.clientY);
  };

  const handlePinPointerUp = (
    pinIndex: number,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (draggingPinIdx !== pinIndex) return;
    event.stopPropagation();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDraggingPinIdx(null);
  };

  const handleRenderCatvtonPreview = async () => {
    setGateError(null);
    if (!form.studioModelId || !activeModel) {
      setGateError(
        'Vui lòng chọn Người mẫu chụp hình trước khi chạy AI ghép trang phục.',
      );
      return;
    }

    const mainSlotsWithMeta = [
      OutfitSlot.TOP,
      OutfitSlot.BOTTOM,
      OutfitSlot.ONE_PIECE,
      OutfitSlot.OUTERWEAR,
    ]
      .map((slot) => {
        const pid = getSlotProductId(form.slots, slot);
        if (!pid) return null;
        const prod = productById.get(pid);
        return {
          slot,
          productId: pid,
          genderAffinity: prod?.genderAffinity ?? activeModel.gender,
          title: prod?.title ?? null,
          garmentCategory: prod?.categoryName ?? null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const validation = validateModelComboForGpuRender({
      studioModelGender: activeModel.gender,
      slotsWithMeta: mainSlotsWithMeta,
    });
    if (!validation.valid) {
      setGateError(validation.messageVi);
      onNotify({
        kind: 'error',
        title: 'KHÔNG THỂ GHÉP TRANG PHỤC',
        message: validation.messageVi,
      });
      return;
    }

    setRenderingCatvton(true);
    const res = await triggerAdminRenderPreview({
      studioModelId: form.studioModelId,
      topProductId: form.slots.topProductId,
      bottomProductId: form.slots.bottomProductId,
      onePieceProductId: form.slots.onePieceProductId,
      outerwearProductId: form.slots.outerwearProductId,
      accessoryProductId: form.slots.accessoryProductId,
      qualityMode: 'hd',
      forceRerender: false,
    });
    setRenderingCatvton(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setGateError(msg);
      onNotify({
        kind: 'error',
        title: 'AI GHÉP TRANG PHỤC THẤT BẠI',
        message: msg,
      });
      return;
    }

    setRenderJobInfo(res.data);
    if (res.data.resultImageUrl) {
      const renderedUrl = res.data.resultImageUrl;
      setForm((prev) => ({
        ...prev,
        heroImageUrl: renderedUrl,
      }));
      setStageSide('front');
      onNotify({
        kind: 'success',
        title: 'ĐÃ CẬP NHẬT ẢNH AI GHÉP TRANG PHỤC',
        message:
          'Ảnh bộ phối đã được điền trực tiếp vào Mặt trước để hiển thị tức thì.',
      });
    } else {
      onNotify({
        kind: 'info',
        title: 'ĐÃ CHUYỂN VÀO HÀNG CHỜ XỬ LÝ',
        message: `Yêu cầu #${res.data.jobId.slice(0, 8)} đang ở hàng chờ xử lý (vị trí ${res.data.queuePosition ?? 1}) — tự động ưu tiên khách đang thử đồ trực tiếp.`,
      });
    }
  };

  const buildSavePayload = (
    targetStatus: LookbookPresetStatus,
  ): UpsertLookbookPresetPayload | null => {
    if (!form.titleVi.trim() || form.titleVi.trim().length < 2) {
      setGateError('Vui lòng nhập Tên bộ phối Lookbook (ít nhất 2 ký tự).');
      return null;
    }
    if (!form.studioModelId) {
      setGateError('Vui lòng chọn Người mẫu chụp hình.');
      return null;
    }
    if (!form.heroImageUrl.trim()) {
      setGateError(
        'Vui lòng tải lên Ảnh Mặt trước hoặc tạo ảnh bằng AI ghép trang phục trước khi lưu.',
      );
      return null;
    }

    const effectiveSlug =
      form.slug.trim() || slugifyPresetTitleVi(form.titleVi.trim());

    return {
      slug: effectiveSlug,
      titleVi: form.titleVi.trim(),
      subtitleVi: form.subtitleVi.trim() || null,
      stylistNoteVi: form.stylistNoteVi.trim() || null,
      occasion: form.occasion,
      outfitGroupId: form.outfitGroupId.trim() || null,
      studioModelId: form.studioModelId,
      heroImageUrl: form.heroImageUrl.trim(),
      backImageUrl: form.backImageUrl?.trim() || null,
      slots: {
        topProductId: form.slots.topProductId,
        bottomProductId: form.slots.bottomProductId,
        onePieceProductId: form.slots.onePieceProductId,
        outerwearProductId: form.slots.outerwearProductId,
        footwearProductId: form.slots.footwearProductId ?? null,
        accessoryProductId: form.slots.accessoryProductId,
      },
      hotspots: form.hotspots,
      suggestedSwaps: form.suggestedSwaps.map((swap) => ({ ...swap })),
      badgeVi: form.badgeVi.trim() || null,
      status: targetStatus,
      isFeatured: form.isFeatured,
      sortOrder: Number(form.sortOrder) || 0,
    };
  };

  const handleSaveDraft = async (): Promise<AdminLookbookPresetDto | null> => {
    setGateError(null);
    const payload = buildSavePayload(LookbookPresetStatus.DRAFT);
    if (!payload) return null;

    setSaving(true);
    const res = form.id
      ? await updateLookbookPreset(form.id, payload)
      : await createLookbookPreset(payload);
    setSaving(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setGateError(msg);
      onNotify({
        kind: 'error',
        title: 'LƯU NHÁP THẤT BẠI',
        message: msg,
      });
      return null;
    }

    setForm(presetToFormState(res.data));
    onNotify({
      kind: 'success',
      title: 'ĐÃ LƯU BẢN NHÁP LOOKBOOK',
      message: `Bộ phối "${res.data.titleVi}" đã được lưu ở trạng thái bản nháp.`,
    });
    await onPresetsChanged();
    return res.data;
  };

  const handlePublishPreset = async (targetPresetId?: string) => {
    setGateError(null);
    let presetIdToPublish = targetPresetId ?? form.id;

    if (!targetPresetId) {
      // Persist latest edits as DRAFT first before triggering Publish Gate
      const saved = await handleSaveDraft();
      if (!saved) return;
      presetIdToPublish = saved.id;
    }

    if (!presetIdToPublish) return;

    setPublishing(true);
    const res = await publishLookbookPreset(presetIdToPublish);
    setPublishing(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setGateError(msg);
      onNotify({
        kind: 'error',
        title: 'CHƯA ĐẠT ĐIỀU KIỆN XUẤT BẢN',
        message: msg,
      });
      return;
    }

    const warnings = res.data.lowOrZeroStockWarnings ?? [];
    setStockWarnings(warnings);
    if (!targetPresetId || form.id === res.data.preset.id) {
      setForm(presetToFormState(res.data.preset));
    }

    onNotify({
      kind: warnings.length > 0 ? 'info' : 'success',
      title: 'ĐÃ XUẤT BẢN & ĐỒNG BỘ CỬA HÀNG (< 1S)',
      message:
        warnings.length > 0
          ? `Đã xuất bản "${res.data.preset.titleVi}" lên /phoi-do (lưu ý: ${warnings.length} món thành phần hiện tồn kho = 0).`
          : `Bộ phối "${res.data.preset.titleVi}" đã kiểm duyệt xong & đồng bộ tức thời (< 1s) lên Storefront /phoi-do.`,
    });
    setDesignerOpen(false);
    await onPresetsChanged();
  };

  const handleUnpublishPreset = async (targetPresetId: string) => {
    setGateError(null);
    setPublishing(true);
    const res = await unpublishLookbookPreset(targetPresetId);
    setPublishing(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setGateError(msg);
      onNotify({
        kind: 'error',
        title: 'GỠ XUẤT BẢN THẤT BẠI',
        message: msg,
      });
      return;
    }

    if (form.id === res.data.id) {
      setForm(presetToFormState(res.data));
    }
    onNotify({
      kind: 'info',
      title: 'ĐÃ GỠ XUẤT BẢN',
      message: `Bộ phối "${res.data.titleVi}" đã chuyển về trạng thái Bản nháp.`,
    });
    await onPresetsChanged();
  };

  const handleDeletePreset = async (presetId: string) => {
    const res = await deleteLookbookPreset(presetId);
    setConfirmDeleteId(null);
    if (!res.ok) {
      onNotify({
        kind: 'error',
        title: 'XÓA BỘ PHỐI THẤT BẠI',
        message: res.error?.message || 'Không thể xóa bộ phối này.',
      });
      return;
    }
    if (form.id === presetId) {
      handleNewPreset();
    }
    onNotify({
      kind: 'success',
      title: 'ĐÃ XÓA BỘ LOOKBOOK',
      message: 'Đã xóa vĩnh viễn bộ phối khỏi danh sách mẫu sẵn.',
    });
    await onPresetsChanged();
  };

  const stageImageUrl = resolveStudioAssetUrl(
    stageSide === 'back' && form.backImageUrl
      ? form.backImageUrl
      : form.heroImageUrl,
  );

  const surfaceCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subtleCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]';
  const inputCls = 'w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]';

  return (
    <div className="space-y-4">
      {/* Section 1: Paginated Existing Presets Ledger */}
      <section className={`overflow-hidden rounded-2xl border shadow-sm ${surfaceCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <h3 className="text-base font-semibold">
            Danh sách bộ phối Lookbook ({filteredPresets.length})
          </h3>
          <button
            type="button"
            onClick={handleNewPreset}
            className="rounded-lg bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
          >
            + Thiết kế bộ phối mới
          </button>
        </div>

        {/* Filter Bar */}
        <div className="grid grid-cols-1 gap-2.5 border-y border-[var(--adm-border)] px-4 py-3 sm:grid-cols-2 lg:grid-cols-4">
          <input
            type="search"
            value={searchQuery}
            onChange={(ev) => setSearchQuery(ev.target.value)}
            placeholder="Tìm tên bộ phối hoặc đường dẫn..."
            className={inputCls}
          />
          <select
            aria-label="Lọc theo dịp mặc"
            value={occasionFilter}
            onChange={(ev) =>
              setOccasionFilter(ev.target.value as 'ALL' | OutfitOccasion)
            }
            className={inputCls}
          >
            <option value="ALL">Tất cả dịp mặc</option>
            {ALL_OCCASION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Lọc theo giới tính mẫu"
            value={genderFilter}
            onChange={(ev) =>
              setGenderFilter(ev.target.value as 'ALL' | ModelGender)
            }
            className={inputCls}
          >
            <option value="ALL">Tất cả người mẫu nam</option>
            <option value={ModelGender.MALE}>Người mẫu Nam</option>
          </select>
          <select
            aria-label="Lọc theo trạng thái"
            value={statusFilter}
            onChange={(ev) =>
              setStatusFilter(ev.target.value as 'ALL' | LookbookPresetStatus)
            }
            className={inputCls}
          >
            <option value="ALL">Tất cả trạng thái</option>
            <option value={LookbookPresetStatus.PUBLISHED}>Đang hiển thị</option>
            <option value={LookbookPresetStatus.DRAFT}>Bản nháp</option>
            <option value={LookbookPresetStatus.ARCHIVED}>Đã lưu trữ</option>
          </select>
        </div>

        {/* Paginated Table with overflow-x-auto */}
        <div className="overflow-x-auto w-full">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr
                className={`border-b border-[var(--adm-border)] text-[10.5px] uppercase tracking-[0.12em] ${
                  'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                <th className="px-4 py-2.5 font-semibold">Bộ phối</th>
                <th className="px-3 py-2.5 font-semibold">Dịp mặc</th>
                <th className="px-3 py-2.5 font-semibold">Người mẫu</th>
                <th className="px-3 py-2.5 font-semibold">Trạng thái</th>
                <th className="px-3 py-2.5 font-semibold">Tồn kho / Cảnh báo</th>
                <th className="px-4 py-2.5 text-right font-semibold">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {presetsPagination.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                  >
                    Chưa có bộ phối Lookbook nào khớp bộ lọc hiện tại.
                  </td>
                </tr>
              ) : (
                presetsPagination.paginatedItems.map((preset) => {
                  const warnings = preset.lowOrZeroStockWarnings ?? [];
                  const model =
                    preset.studioModel ?? modelById.get(preset.studioModelId);
                  const isEditing = designerOpen && form.id === preset.id;
                  const thumb = resolveStudioAssetUrl(
                    preset.thumbnailUrl || preset.heroImageUrl,
                  );

                  return (
                    <tr
                      key={preset.id}
                      className={
                        isEditing
                          ? 'bg-[var(--adm-surface-subtle)]'
                          : 'hover:bg-[var(--adm-surface-subtle)]'
                      }
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2.5">
                          <div className="h-12 w-9 shrink-0 overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                            {thumb ? (
                              <img
                                src={thumb}
                                alt={preset.titleVi}
                                className="h-full w-full object-cover"
                              />
                            ) : null}
                          </div>
                          <div className="min-w-0">
                            <p
                              title={preset.titleVi}
                              className="max-w-[220px] truncate font-semibold"
                            >
                              {preset.titleVi}
                            </p>
                            <p
                              title={preset.slug}
                              className="max-w-[220px] truncate font-mono text-[10.5px] text-[var(--adm-text-muted)]"
                            >
                              /{preset.slug}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium">
                          {OUTFIT_OCCASION_LABELS_VI[preset.occasion]}
                        </span>
                      </td>
                      <td className="px-3 py-2.5">
                        <p
                          title={model?.displayNameVi ?? preset.studioModelId}
                          className="max-w-[160px] truncate font-medium"
                        >
                          {model?.displayNameVi ?? preset.studioModelId}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                            preset.status === LookbookPresetStatus.PUBLISHED
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : preset.status === LookbookPresetStatus.ARCHIVED
                                ? 'bg-stone-500/15 text-stone-600 dark:text-stone-300'
                                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                          }`}
                        >
                          {formatPresetStatusVi(preset.status)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">
                        {warnings.length > 0 ? (
                          <span
                            title={warnings
                              .map(
                                (w) =>
                                  `${getSlotLabelVi(w.slot)}: ${w.title} (Tồn: ${w.availableQty})`,
                              )
                              .join(' · ')}
                            className="inline-flex items-center gap-1 rounded-full border border-amber-500/45 bg-amber-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-amber-800 dark:text-amber-300"
                          >
                            ⚠ {warnings.length} món hết hàng
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                            ✓ Đủ tồn kho
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                          {preset.status === LookbookPresetStatus.PUBLISHED ? (
                            <a
                              href={buildStorefrontLiveUrl(
                                preset.slug
                                  ? `/phoi-do?preset=${encodeURIComponent(preset.slug)}`
                                  : '/phoi-do',
                              )}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid="admin-view-on-storefront-link"
                              className="whitespace-nowrap rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                            >
                              Xem trên Storefront ↗
                            </a>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => handleLoadPresetToEditor(preset)}
                            className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                          >
                            Thiết kế
                          </button>
                          {preset.status === LookbookPresetStatus.PUBLISHED ? (
                            <button
                              type="button"
                              disabled={publishing}
                              onClick={() =>
                                void handleUnpublishPreset(preset.id)
                              }
                              className="rounded-lg border border-amber-500/40 px-2.5 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/15 dark:text-amber-300"
                            >
                              Tạm ẩn
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={publishing}
                              onClick={() =>
                                void handlePublishPreset(preset.id)
                              }
                              className="rounded-lg border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-300"
                            >
                              Xuất bản
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onJumpToPrebake(preset.id)}
                            className="rounded-lg border border-[var(--adm-text)] bg-[var(--adm-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-surface)] hover:opacity-90"
                          >
                            Kết xuất sẵn →
                          </button>
                          {confirmDeleteId === preset.id ? (
                            <button
                              type="button"
                              onClick={() => void handleDeletePreset(preset.id)}
                              className="rounded-lg bg-rose-700 px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              Xác nhận xóa
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(preset.id)}
                              className="rounded-lg border border-rose-500/35 bg-rose-500/15 px-2 py-1 text-[11px] text-rose-700 hover:bg-rose-500/25 dark:text-rose-300"
                            >
                              Xóa
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          page={presetsPagination.page}
          pageSize={presetsPagination.pageSize}
          totalItems={presetsPagination.totalItems}
          pageSizeOptions={presetsPagination.pageSizeOptions}
          onPageChange={presetsPagination.setPage}
          onPageSizeChange={presetsPagination.setPageSize}
          itemLabel="bộ phối"
        />
      </section>

      {/* Slide-Over Drawer: Lookbook Preset Designer & Hotspot Stage */}
      <AdminModalShell
        open={designerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-5xl"
        eyebrow=""
        ariaLabel={form.id ? 'Thiết kế bộ phối Lookbook' : 'Thiết kế bộ phối mới'}
        title={
          form.id
            ? `Thiết kế bộ phối: ${form.titleVi || 'Chưa đặt tên'}`
            : 'Thiết kế bộ phối mới'
        }
        error={gateError}
        onClose={() => setDesignerOpen(false)}
        footerExtra={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={saving || publishing}
              onClick={() => void handleSaveDraft()}
              className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)] transition disabled:opacity-50"
            >
              {saving ? 'Đang lưu...' : 'Lưu bản nháp'}
            </button>
            {form.id && form.status === LookbookPresetStatus.PUBLISHED ? (
              <button
                type="button"
                disabled={publishing}
                onClick={() => void handleUnpublishPreset(form.id!)}
                className="rounded-lg border border-amber-500/45 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-500/25 dark:text-amber-300"
              >
                Tạm ẩn khỏi cửa hàng
              </button>
            ) : null}
            {form.id ? (
              <button
                type="button"
                onClick={() => {
                  setDesignerOpen(false);
                  onJumpToPrebake(form.id!);
                }}
                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)] transition hover:border-[var(--adm-text)]"
              >
                Tạo lô kết xuất sẵn →
              </button>
            ) : null}
          </div>
        }
        onConfirm={() => void handlePublishPreset()}
        submitLabel="Kiểm duyệt & Xuất bản"
        submittingLabel="Đang kiểm duyệt..."
        submitting={publishing || saving}
      >
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Left Column: Hotspot Stage */}
          <section
            className={`space-y-4 rounded-2xl border p-4 xl:col-span-5 ${surfaceCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-[var(--adm-text)]">
                  Khung kéo thả điểm chạm sản phẩm
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  Kéo từng chấm tròn (◉) đến đúng vị trí món đồ trên ảnh.
                </p>
              </div>
              <div className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setStageSide('front')}
                  className={`rounded-full px-3 py-1 font-medium ${
                    stageSide === 'front'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'text-[var(--adm-text-muted)]'
                  }`}
                >
                  Mặt trước
                </button>
                <button
                  type="button"
                  onClick={() => setStageSide('back')}
                  className={`rounded-full px-3 py-1 font-medium ${
                    stageSide === 'back'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'text-[var(--adm-text-muted)]'
                  }`}
                >
                  Mặt sau
                </button>
              </div>
            </div>

            {/* 3:4 Interactive Hotspot Stage */}
            <div
              ref={stageRef}
              data-testid="preset-hotspot-stage"
              className="relative mx-auto aspect-[3/4] w-full max-w-[360px] select-none overflow-hidden rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] touch-none"
            >
              {stageImageUrl ? (
                <img
                  src={stageImageUrl}
                  alt={form.titleVi || 'Ảnh bộ phối Lookbook'}
                  className="pointer-events-none h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-xs text-[var(--adm-text-muted)]">
                  <p className="font-semibold text-[var(--adm-text)]">
                    {stageSide === 'front'
                      ? 'Chưa có ảnh mặt trước bộ phối'
                      : 'Chưa có ảnh mặt sau bộ phối'}
                  </p>
                  <p className="mt-1">
                    Tải ảnh chụp tại xưởng lên kho ảnh hoặc bấm Kết xuất tự động bằng AI bên dưới.
                  </p>
                </div>
              )}

              {/* Draggable Circular Hotspot Pins */}
              {stageSide === 'front'
                ? form.hotspots.map((pin, idx) => (
                    <button
                      key={`${pin.slot}-${pin.productId}`}
                      type="button"
                      aria-label={`Kéo điểm chạm ${pin.labelVi}`}
                      onPointerDown={(ev) => handlePinPointerDown(idx, ev)}
                      onPointerMove={(ev) => handlePinPointerMove(idx, ev)}
                      onPointerUp={(ev) => handlePinPointerUp(idx, ev)}
                      onPointerCancel={(ev) => handlePinPointerUp(idx, ev)}
                      style={{
                        left: `${pin.pinXPct}%`,
                        top: `${pin.pinYPct}%`,
                      }}
                      className="group absolute z-20 flex -translate-x-1/2 -translate-y-1/2 cursor-grab items-center gap-1.5 rounded-full border border-white/40 bg-[#111214]/92 px-2 py-1 text-[10px] font-semibold text-[#F4F4F5] shadow-lg active:cursor-grabbing"
                    >
                      <span className="text-[#F4F4F5]">◉</span>
                      <span className="max-w-[110px] truncate">{pin.labelVi}</span>
                      <span className="font-mono text-[9.5px] text-[#D4D4D8] tabular-nums">
                        {pin.pinXPct.toFixed(0)}%,{pin.pinYPct.toFixed(0)}%
                      </span>
                    </button>
                  ))
                : null}
            </div>

            {/* Stage Quick Actions */}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleAutoAlignHotspots}
                className="flex-1 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs font-semibold text-[var(--adm-text)] transition"
              >
                ◎ Tự căn vị trí điểm chạm
              </button>
              <button
                type="button"
                disabled={renderingCatvton}
                onClick={() => void handleRenderCatvtonPreview()}
                className="flex-1 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-3 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90 disabled:opacity-50"
              >
                {renderingCatvton
                  ? 'Đang ghép trang phục AI...'
                  : 'AI ghép trang phục bộ này'}
              </button>
            </div>

            {renderJobInfo ? (
              <div className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-[11px]">
                <span className="font-semibold">Tiến độ kết xuất AI: </span>
                <span className="font-mono tabular-nums">
                  #{renderJobInfo.jobId.slice(0, 10)}
                </span>
                {renderJobInfo.resultImageUrl ? (
                  <span className="ml-2 font-semibold text-emerald-700 dark:text-emerald-300">
                    ✓ Đã điền vào ảnh mặt trước
                  </span>
                ) : null}
              </div>
            ) : null}

            {/* Studio Photo Dropzones */}
            <div className="space-y-2.5 border-t border-[var(--adm-border)] pt-3">
              {stageSide === 'front' ? (
                <StudioAssetDropzone
                  label="Tải ảnh mặt trước bộ phối"
                  assetPurpose="lookbook_preset_front"
                  value={form.heroImageUrl}
                  onChange={(url) =>
                    setForm((prev) => ({ ...prev, heroImageUrl: url }))
                  }
                  hintVi="Kéo thả ảnh chụp gốc hoặc dùng nút Kết xuất AI ở trên."
                  darkMode={darkMode}
                  compact
                />
              ) : (
                <StudioAssetDropzone
                  label="Tải ảnh mặt sau bộ phối"
                  assetPurpose="lookbook_preset_back"
                  value={form.backImageUrl}
                  onChange={(url) =>
                    setForm((prev) => ({ ...prev, backImageUrl: url }))
                  }
                  onClear={() =>
                    setForm((prev) => ({ ...prev, backImageUrl: null }))
                  }
                  hintVi="Tùy chọn — hiển thị khi khách xoay góc sau bộ Lookbook."
                  darkMode={darkMode}
                  compact
                />
              )}
            </div>
          </section>

          {/* Right Column: Context + 6 Garment Slots */}
          <section
            className={`space-y-4 rounded-2xl border p-4 xl:col-span-7 ${surfaceCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
              <span className="text-xs font-semibold">
                Thông tin dịp mặc &amp; các món đồ trong bộ phối
              </span>
              <span
                className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  form.status === LookbookPresetStatus.PUBLISHED
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                }`}
              >
                {formatPresetStatusVi(form.status)}
              </span>
            </div>

            {/* Preset Metadata */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className="mb-1 block font-semibold">
                  Người mẫu chụp hình *
                </span>
                <select
                  value={form.studioModelId}
                  onChange={(ev) => handleModelChange(ev.target.value)}
                  className={inputCls}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayNameVi} ({m.gender === ModelGender.MALE ? 'Nam' : 'Nữ'})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className="mb-1 block font-semibold">Dịp mặc *</span>
                <select
                  value={form.occasion}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      occasion: ev.target.value as OutfitOccasion,
                    }))
                  }
                  className={inputCls}
                >
                  {ALL_OCCASION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs sm:col-span-2">
                <span className="mb-1 block font-semibold">Tên bộ phối *</span>
                <input
                  type="text"
                  value={form.titleVi}
                  onChange={(ev) => {
                    const title = ev.target.value;
                    setForm((prev) => ({
                      ...prev,
                      titleVi: title,
                      slug:
                        prev.id || prev.slug
                          ? prev.slug
                          : slugifyPresetTitleVi(title),
                    }));
                  }}
                  placeholder="VD: Set Áo Polo Pique & Quần Tây Nam · Công Sở Tối Giản"
                  className={inputCls}
                />
              </label>

              <label className="text-xs">
                <span className="mb-1 block font-semibold">Đường dẫn tĩnh</span>
                <input
                  type="text"
                  value={form.slug}
                  onChange={(ev) =>
                    setForm((prev) => ({ ...prev, slug: ev.target.value }))
                  }
                  placeholder="set-polo-pique-quan-tay-nam"
                  className={`${inputCls} font-mono`}
                />
              </label>

              <label className="text-xs">
                <span className="mb-1 block font-semibold">
                  Mã nhóm bộ phối
                </span>
                <input
                  type="text"
                  value={form.outfitGroupId}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      outfitGroupId: ev.target.value,
                    }))
                  }
                  placeholder="VD: GRP-THU-DONG-2026"
                  className={`${inputCls} font-mono`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className="mb-1 block font-semibold">
                  Ghi chú gợi ý phối đồ hiển thị ngoài cửa hàng
                </span>
                <input
                  type="text"
                  value={form.stylistNoteVi}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      stylistNoteVi: ev.target.value,
                    }))
                  }
                  placeholder="Phối chuẩn tỷ lệ 1/3 tôn dáng, dễ chuyển đổi từ văn phòng sang tiệc tối."
                  className={inputCls}
                />
              </label>
            </div>

            {/* 6 Garment Slot Pickers */}
            <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
              <div>
                <p className="text-xs font-semibold">
                  6 vị trí trang phục &amp; phụ kiện trong bộ phối
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  Chọn <strong>Bộ đồ nguyên set</strong> sẽ tự động bỏ chọn{' '}
                  <strong>Áo rời + Quần rời</strong> và ngược lại.
                </p>
              </div>

              <div className="space-y-2.5">
                {SLOT_DISPLAY_ORDER.map((slot) => {
                  const selectedId = getSlotProductId(form.slots, slot) ?? '';
                  const selectedProd = selectedId
                    ? productById.get(selectedId)
                    : null;
                  const options = productsBySlot[slot];

                  return (
                    <div
                      key={slot}
                      className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <span className="w-36 shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-[var(--adm-text)]">
                          {getSlotLabelVi(slot)}
                        </span>
                        <select
                          aria-label={`Chọn sản phẩm cho vị trí ${getSlotLabelVi(slot)}`}
                          value={selectedId}
                          onChange={(ev) =>
                            handleSlotChange(slot, ev.target.value)
                          }
                          className={inputCls}
                        >
                          <option value="">
                            — Bỏ trống {getSlotLabelVi(slot)} —
                          </option>
                          {options.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.title} · {formatVnd(item.priceVnd)} · Tồn:{' '}
                              {item.availableQty}
                              {item.fabricCloseupUrl ? ' · ◎ Soi vải' : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      {selectedProd ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                          <span
                            className={`whitespace-nowrap rounded-full px-2 py-0.5 font-mono font-semibold tabular-nums ${
                              selectedProd.availableQty <= 0
                                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : selectedProd.availableQty <= 3
                                  ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                  : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            Tồn kho: {selectedProd.availableQty}
                          </span>

                          {selectedProd.fabricCloseupUrl ? (
                            <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                              ◎ Đã có ảnh soi vải
                            </span>
                          ) : (
                            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border)] px-2 py-0.5 text-[var(--adm-text-muted)]">
                              Chưa có ảnh soi vải
                            </span>
                          )}

                          {selectedProd.status !== ProductStatus.PUBLISHED ? (
                            <span className="whitespace-nowrap rounded-full bg-rose-500/15 px-2 py-0.5 font-semibold text-rose-700 dark:text-rose-300">
                              ⚠ Sản phẩm chưa mở bán
                            </span>
                          ) : null}

                          {selectedProd.isLicenseExpired ? (
                            <span className="whitespace-nowrap rounded-full bg-rose-500/15 px-2 py-0.5 font-semibold text-rose-700 dark:text-rose-300">
                              ⛔ Bản quyền đã hết hạn
                            </span>
                          ) : selectedProd.licenseExpiresAt ? (
                            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border)] px-2 py-0.5 font-mono tabular-nums text-[var(--adm-text-muted)]">
                              Hạn BQ: {selectedProd.licenseExpiresAt.slice(0, 10)}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            {stockWarnings.length > 0 ? (
              <div
                role="status"
                className="rounded-xl border border-amber-500/45 bg-amber-500/15 px-4 py-3 text-xs text-amber-900 dark:text-amber-200"
              >
                <p className="font-semibold">
                  ⚠ Cảnh báo tồn kho sản phẩm trong bộ phối
                </p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {stockWarnings.map((w) => (
                    <li key={`${w.slot}-${w.productId}`}>
                      <strong>{getSlotLabelVi(w.slot)}</strong>: {w.title} — hiện
                      còn <strong className="tabular-nums">{w.availableQty}</strong>{' '}
                      sản phẩm
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        </div>
      </AdminModalShell>
    </div>
  );
}
