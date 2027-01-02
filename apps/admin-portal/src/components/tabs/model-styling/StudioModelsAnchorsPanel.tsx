'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  DEFAULT_ACCESSORY_PX_PER_CM,
  ModelGender,
  OutfitSlot,
  type AccessoryAnchorPoint,
  type AccessoryAnchorsDto,
  type AccessoryOverlayLayerDto,
  type ModelComboRenderJobDto,
  type StudioModelDto,
  type UpsertStudioModelRequestDto,
} from '@atelier/contracts';
import {
  createStudioModel,
  previewStudioAccessory,
  resolveStudioAssetUrl,
  triggerAdminRenderPreview,
  updateStudioModel,
  type StudioCatalogProductItem,
  type StudioCompositePreviewDto,
} from '@/lib/admin-model-styling-api';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import { StudioAssetDropzone } from './StudioAssetDropzone';
import {
  clampPercent,
  computePointerPercent,
  filterGenderCompatibleProducts,
  formatPublishGateErrorVi,
} from './model-styling-utils';

export interface StudioModelsAnchorsPanelProps {
  models: readonly StudioModelDto[];
  products: readonly StudioCatalogProductItem[];
  darkMode?: boolean;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  onModelsChanged: () => Promise<void> | void;
}

type AnchorKey = 'handGrip' | 'shoulder' | 'waist' | 'feet';

interface AnchorMeta {
  key: AnchorKey;
  labelVi: string;
  shortVi: string;
  colorHex: string;
  defaultPoint: { xPct: number; yPct: number; rotationDeg: number };
}

const ANCHOR_DEFINITIONS: readonly AnchorMeta[] = [
  {
    key: 'handGrip',
    labelVi: 'Tay cầm ví / túi',
    shortVi: 'Tay cầm',
    colorHex: '#2563EB',
    defaultPoint: { xPct: 68, yPct: 55, rotationDeg: -6 },
  },
  {
    key: 'shoulder',
    labelVi: 'Vai đeo túi',
    shortVi: 'Vai đeo',
    colorHex: '#15803D',
    defaultPoint: { xPct: 36, yPct: 26, rotationDeg: 4 },
  },
  {
    key: 'waist',
    labelVi: 'Eo / Thắt lưng',
    shortVi: 'Eo',
    colorHex: '#B45309',
    defaultPoint: { xPct: 50, yPct: 45, rotationDeg: 0 },
  },
  {
    key: 'feet',
    labelVi: 'Chân / Giày dép',
    shortVi: 'Chân/Giày',
    colorHex: '#7C3AED',
    defaultPoint: { xPct: 50, yPct: 92, rotationDeg: 0 },
  },
] as const;

interface StudioModelFormState {
  id: string | null;
  code: string;
  displayNameVi: string;
  gender: ModelGender;
  heightCm: number;
  weightKg: number;
  statsLabelVi: string;
  baseFrontImageUrl: string;
  baseBackImageUrl: string | null;
  foregroundHandMaskUrl: string | null;
  defaultCompanionTopId: string | null;
  defaultCompanionBottomId: string | null;
  isDefault: boolean;
  isActive: boolean;
  sortOrder: number;
  pxPerCm: number;
  anchors: Record<AnchorKey, Required<Pick<AccessoryAnchorPoint, 'xPct' | 'yPct' | 'rotationDeg'>>>;
}

function buildAnchorsFromDto(
  dto: AccessoryAnchorsDto | null | undefined,
): StudioModelFormState['anchors'] {
  return {
    handGrip: {
      xPct: dto?.handGrip?.xPct ?? ANCHOR_DEFINITIONS[0].defaultPoint.xPct,
      yPct: dto?.handGrip?.yPct ?? ANCHOR_DEFINITIONS[0].defaultPoint.yPct,
      rotationDeg:
        dto?.handGrip?.rotationDeg ??
        ANCHOR_DEFINITIONS[0].defaultPoint.rotationDeg,
    },
    shoulder: {
      xPct: dto?.shoulder?.xPct ?? ANCHOR_DEFINITIONS[1].defaultPoint.xPct,
      yPct: dto?.shoulder?.yPct ?? ANCHOR_DEFINITIONS[1].defaultPoint.yPct,
      rotationDeg:
        dto?.shoulder?.rotationDeg ??
        ANCHOR_DEFINITIONS[1].defaultPoint.rotationDeg,
    },
    waist: {
      xPct: dto?.waist?.xPct ?? ANCHOR_DEFINITIONS[2].defaultPoint.xPct,
      yPct: dto?.waist?.yPct ?? ANCHOR_DEFINITIONS[2].defaultPoint.yPct,
      rotationDeg:
        dto?.waist?.rotationDeg ??
        ANCHOR_DEFINITIONS[2].defaultPoint.rotationDeg,
    },
    feet: {
      xPct: dto?.feet?.xPct ?? ANCHOR_DEFINITIONS[3].defaultPoint.xPct,
      yPct: dto?.feet?.yPct ?? ANCHOR_DEFINITIONS[3].defaultPoint.yPct,
      rotationDeg:
        dto?.feet?.rotationDeg ?? ANCHOR_DEFINITIONS[3].defaultPoint.rotationDeg,
    },
  };
}

function modelToFormState(model: StudioModelDto): StudioModelFormState {
  return {
    id: model.id,
    code: model.code,
    displayNameVi: model.displayNameVi,
    gender: model.gender,
    heightCm: model.heightCm,
    weightKg: model.weightKg,
    statsLabelVi: model.statsLabelVi,
    baseFrontImageUrl: model.baseFrontImageUrl,
    baseBackImageUrl: model.baseBackImageUrl ?? null,
    foregroundHandMaskUrl: model.foregroundHandMaskUrl ?? null,
    defaultCompanionTopId: model.defaultCompanionTopId ?? null,
    defaultCompanionBottomId: model.defaultCompanionBottomId ?? null,
    isDefault: model.isDefault,
    isActive: model.isActive,
    sortOrder: model.sortOrder,
    pxPerCm: model.accessoryAnchors?.pxPerCm ?? DEFAULT_ACCESSORY_PX_PER_CM,
    anchors: buildAnchorsFromDto(model.accessoryAnchors),
  };
}

function createNewModelFormState(nextIndex: number): StudioModelFormState {
  return {
    id: null,
    code: nextIndex <= 1 ? 'ATELIER_MALE_01' : `ATELIER_MALE_${String(nextIndex).padStart(2, '0')}`,
    displayNameVi: 'Người Mẫu Nam TryVibe',
    gender: ModelGender.MALE,
    heightCm: 177,
    weightKg: 68,
    statsLabelVi: 'NGƯỜI MẪU NAM · 177 CM · 68 KG',
    baseFrontImageUrl: '/studio-looks/model-male-base.webp',
    baseBackImageUrl: '/studio-looks/model-male-back.webp',
    foregroundHandMaskUrl: null,
    defaultCompanionTopId: null,
    defaultCompanionBottomId: null,
    isDefault: false,
    isActive: true,
    sortOrder: nextIndex,
    pxPerCm: DEFAULT_ACCESSORY_PX_PER_CM,
    anchors: buildAnchorsFromDto(null),
  };
}

export function StudioModelsAnchorsPanel({
  models,
  products,
  darkMode = false,
  onNotify,
  onModelsChanged,
}: StudioModelsAnchorsPanelProps) {
  const [selectedModelId, setSelectedModelId] = useState<string | null>(
    models[0]?.id ?? null,
  );
  const [form, setForm] = useState<StudioModelFormState>(() =>
    models[0] ? modelToFormState(models[0]) : createNewModelFormState(1),
  );
  const [stageSide, setStageSide] = useState<'front' | 'back'>('front');
  const [activeAnchorKey, setActiveAnchorKey] = useState<AnchorKey>('handGrip');
  const [draggingAnchorKey, setDraggingAnchorKey] = useState<AnchorKey | null>(
    null,
  );
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);

  // Sample Accessory live overlay preview
  const [previewAccessoryId, setPreviewAccessoryId] = useState<string>('');
  const [previewUseServerComposite, setPreviewUseServerComposite] =
    useState(false);
  const [showHandMaskOverlay, setShowHandMaskOverlay] = useState(true);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewOverlay, setPreviewOverlay] =
    useState<AccessoryOverlayLayerDto | null>(null);
  const [compositePreview, setCompositePreview] =
    useState<StudioCompositePreviewDto | null>(null);

  // Companion Pre-bake (P3)
  const [prebakeLoading, setPrebakeLoading] = useState(false);
  const [companionRenderJob, setCompanionRenderJob] =
    useState<ModelComboRenderJobDto | null>(null);

  const modelsPagination = usePagination(models, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
  });

  // Sync first model automatically when list loads initially
  useEffect(() => {
    if (selectedModelId) {
      const matched = models.find((m) => m.id === selectedModelId);
      if (matched) return;
    }
    if (models[0] && form.id === null && !form.baseFrontImageUrl) {
      setSelectedModelId(models[0].id);
      setForm(modelToFormState(models[0]));
    }
  }, [models, selectedModelId, form.id, form.baseFrontImageUrl]);

  const compatibleProducts = useMemo(
    () => filterGenderCompatibleProducts(products, form.gender),
    [products, form.gender],
  );

  const companionTopOptions = useMemo(
    () =>
      compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.TOP),
    [compatibleProducts],
  );

  const companionBottomOptions = useMemo(
    () =>
      compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.BOTTOM),
    [compatibleProducts],
  );

  const accessoryOptions = useMemo(
    () =>
      products.filter((p) => p.outfitSlot === OutfitSlot.ACCESSORY),
    [products],
  );

  const handleSelectModel = (model: StudioModelDto) => {
    setSelectedModelId(model.id);
    setForm(modelToFormState(model));
    setFormError(null);
    setPreviewOverlay(null);
    setCompositePreview(null);
    setCompanionRenderJob(null);
    setStageSide('front');
    setEditorOpen(true);
  };

  const handleStartNewModel = () => {
    setSelectedModelId(null);
    setForm(createNewModelFormState(models.length + 1));
    setFormError(null);
    setPreviewOverlay(null);
    setCompositePreview(null);
    setCompanionRenderJob(null);
    setStageSide('front');
    setEditorOpen(true);
  };

  const buildAccessoryAnchorsPayload = (): AccessoryAnchorsDto => ({
    pxPerCm: form.pxPerCm,
    handGrip: { ...form.anchors.handGrip, pxPerCm: form.pxPerCm },
    shoulder: { ...form.anchors.shoulder, pxPerCm: form.pxPerCm },
    waist: { ...form.anchors.waist, pxPerCm: form.pxPerCm },
    feet: { ...form.anchors.feet, pxPerCm: form.pxPerCm },
  });

  const updateAnchorPositionFromEvent = (
    key: AnchorKey,
    clientX: number,
    clientY: number,
  ) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const { xPct, yPct } = computePointerPercent(clientX, clientY, rect, 2, 98);
    setForm((prev) => ({
      ...prev,
      anchors: {
        ...prev.anchors,
        [key]: {
          ...prev.anchors[key],
          xPct,
          yPct,
        },
      },
    }));
  };

  const handleStageClick = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingAnchorKey) return;
    if ((event.target as HTMLElement).dataset.anchorPin === 'true') return;
    updateAnchorPositionFromEvent(
      activeAnchorKey,
      event.clientX,
      event.clientY,
    );
  };

  const handleAnchorPointerDown = (
    key: AnchorKey,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setActiveAnchorKey(key);
    setDraggingAnchorKey(key);
    updateAnchorPositionFromEvent(key, event.clientX, event.clientY);
  };

  const handleAnchorPointerMove = (
    key: AnchorKey,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (draggingAnchorKey !== key) return;
    event.stopPropagation();
    updateAnchorPositionFromEvent(key, event.clientX, event.clientY);
  };

  const handleAnchorPointerUp = (
    key: AnchorKey,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (draggingAnchorKey !== key) return;
    event.stopPropagation();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDraggingAnchorKey(null);
  };

  const handleSaveModel = async () => {
    setFormError(null);
    if (!form.code.trim() || !form.displayNameVi.trim()) {
      setFormError('Vui lòng nhập Mã người mẫu và Tên hiển thị tiếng Việt.');
      return;
    }
    if (!form.baseFrontImageUrl.trim()) {
      setFormError(
        'Vui lòng tải lên ảnh người mẫu mặt trước trước khi lưu.',
      );
      return;
    }

    const payload: UpsertStudioModelRequestDto = {
      code: form.code.trim(),
      displayNameVi: form.displayNameVi.trim(),
      gender: form.gender,
      heightCm: Number(form.heightCm) || 177,
      weightKg: Number(form.weightKg) || 68,
      statsLabelVi:
        form.statsLabelVi.trim() ||
        `NGƯỜI MẪU NAM · ${form.heightCm} CM · ${form.weightKg} KG`,
      baseFrontImageUrl: form.baseFrontImageUrl.trim(),
      baseBackImageUrl: form.baseBackImageUrl?.trim() || null,
      foregroundHandMaskUrl: form.foregroundHandMaskUrl?.trim() || null,
      accessoryAnchors: buildAccessoryAnchorsPayload(),
      defaultCompanionTopId: form.defaultCompanionTopId || null,
      defaultCompanionBottomId: form.defaultCompanionBottomId || null,
      isDefault: form.isDefault,
      isActive: form.isActive,
      sortOrder: Number(form.sortOrder) || 0,
    };

    setSaving(true);
    const res = form.id
      ? await updateStudioModel(form.id, payload)
      : await createStudioModel(payload);
    setSaving(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setFormError(msg);
      onNotify({
        kind: 'error',
        title: 'LỖI LƯU HỒ SƠ NGƯỜI MẪU',
        message: msg,
      });
      return;
    }

    setSelectedModelId(res.data.id);
    setForm(modelToFormState(res.data));
    setEditorOpen(false);
    onNotify({
      kind: 'success',
      title: form.id ? 'ĐÃ CẬP NHẬT HỒ SƠ' : 'ĐÃ TẠO NGƯỜI MẪU MỚI',
      message: `Đã lưu "${res.data.displayNameVi}" kèm 4 điểm neo phụ kiện & cấu hình đồ nền mặc định.`,
    });
    await onModelsChanged();
  };

  const handlePreviewAccessory = async () => {
    if (!form.id) {
      onNotify({
        kind: 'info',
        title: 'CẦN LƯU HỒ SƠ TRƯỚC',
        message:
          'Vui lòng lưu hồ sơ người mẫu mới trước khi gọi xem trước phụ kiện từ máy chủ.',
      });
      return;
    }
    if (!previewAccessoryId) {
      onNotify({
        kind: 'info',
        title: 'CHƯA CHỌN PHỤ KIỆN MẪU',
        message: 'Hãy chọn 1 sản phẩm phụ kiện để căn chỉnh điểm neo.',
      });
      return;
    }

    const picked = accessoryOptions.find((p) => p.id === previewAccessoryId);
    setPreviewLoading(true);
    const res = await previewStudioAccessory(form.id, {
      accessoryProductId: previewAccessoryId,
      accessoryCutoutUrl: picked?.accessoryCutoutUrl ?? picked?.imageUrl ?? undefined,
      physicalWidthCm: picked?.physicalWidthCm ?? undefined,
      title: picked?.title,
      anchorOverrides: buildAccessoryAnchorsPayload(),
      renderCompositeImage: previewUseServerComposite,
      format: 'webp',
    });
    setPreviewLoading(false);

    if (!res.ok || !res.data) {
      onNotify({
        kind: 'error',
        title: 'XEM TRƯỚC PHỤ KIỆN THẤT BẠI',
        message:
          res.error?.message ||
          'Không thể tính toán lớp phủ phụ kiện cho người mẫu này.',
      });
      return;
    }

    setPreviewOverlay(res.data.accessoryOverlay);
    setCompositePreview(res.data.compositePreview ?? null);
    setStageSide('front');
    onNotify({
      kind: 'success',
      title: 'ĐÃ CẬP NHẬT LỚP PHỦ PHỤ KIỆN',
      message: `Neo ${res.data.accessoryOverlay.anchorZone} · rộng ${res.data.accessoryOverlay.renderedWidthPct}% · Mặt nạ bàn tay: ${res.data.accessoryOverlay.handOcclusionEnabled ? 'Đang bật' : 'Chưa bật'}.`,
    });
  };

  const handlePrebakeDefaultCompanion = async () => {
    if (!form.id) {
      onNotify({
        kind: 'info',
        title: 'CẦN LƯU NGƯỜI MẪU',
        message:
          'Vui lòng lưu hồ sơ người mẫu trước khi kết xuất sẵn cặp đồ nền.',
      });
      return;
    }
    if (!form.defaultCompanionTopId && !form.defaultCompanionBottomId) {
      onNotify({
        kind: 'error',
        title: 'THIẾU CẶP ĐỒ NỀN',
        message:
          'Vui lòng chọn ít nhất Áo nền hoặc Quần nền mặc định trước khi kết xuất sẵn.',
      });
      return;
    }

    setPrebakeLoading(true);
    const res = await triggerAdminRenderPreview({
      studioModelId: form.id,
      topProductId: form.defaultCompanionTopId,
      bottomProductId: form.defaultCompanionBottomId,
      qualityMode: 'hd',
      forceRerender: false,
    });
    setPrebakeLoading(false);

    if (!res.ok || !res.data) {
      onNotify({
        kind: 'error',
        title: 'KẾT XUẤT SẴN ĐỒ NỀN THẤT BẠI',
        message: formatPublishGateErrorVi(res.error),
      });
      return;
    }

    setCompanionRenderJob(res.data);
    onNotify({
      kind: 'success',
      title: 'ĐÃ XẾP HÀNG KẾT XUẤT SẴN BỘ PHỐI',
      message:
        res.data.status === 'CACHE_HIT'
          ? 'Cặp đồ nền đã có sẵn ảnh hiển thị tức thì.'
          : `Đã chuyển vào hàng chờ xử lý (#${res.data.jobId.slice(0, 8)}) — tự động ưu tiên khách đang thử đồ trực tiếp.`,
    });
  };

  const activeAnchorMeta =
    ANCHOR_DEFINITIONS.find((a) => a.key === activeAnchorKey) ??
    ANCHOR_DEFINITIONS[0];
  const activeAnchorPoint = form.anchors[activeAnchorKey];
  const stageImageUrl = resolveStudioAssetUrl(
    stageSide === 'back' && form.baseBackImageUrl
      ? form.baseBackImageUrl
      : form.baseFrontImageUrl,
  );
  const resolvedHandMaskUrl = resolveStudioAssetUrl(
    previewOverlay?.foregroundHandMaskUrl ?? form.foregroundHandMaskUrl,
  );
  const resolvedOverlayCutoutUrl = resolveStudioAssetUrl(
    previewOverlay?.accessoryCutoutUrl,
  );

  const surfaceCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subtleCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]';
  const inputCls = 'w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]';

  return (
    <div className="space-y-4">
      {/* List-First Model Directory Table */}
      <section className={`overflow-hidden rounded-2xl border shadow-sm ${surfaceCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold">
              Danh sách người mẫu chụp hình ({models.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={handleStartNewModel}
            className="rounded-lg bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
          >
            + Thêm người mẫu mới
          </button>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10.5px] uppercase tracking-[0.1em] text-[var(--adm-text-muted)]">
                <th className="px-4 py-2.5 font-semibold">Người mẫu</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Giới tính</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Số đo chuẩn</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Tỷ lệ khung</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">Trạng thái</th>
                <th className="whitespace-nowrap px-4 py-2.5 text-right font-semibold">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {modelsPagination.paginatedItems.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]">
                    Chưa có hồ sơ người mẫu nào. Nhấn &ldquo;+ Thêm người mẫu mới&rdquo; để tạo.
                  </td>
                </tr>
              ) : (
                modelsPagination.paginatedItems.map((model) => {
                  const thumbUrl = resolveStudioAssetUrl(model.baseFrontImageUrl);
                  return (
                    <tr key={model.id} className="hover:bg-[var(--adm-surface-subtle)]">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-3">
                          <div className="h-12 w-9 shrink-0 overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={model.displayNameVi}
                                className="h-full w-full object-cover"
                              />
                            ) : null}
                          </div>
                          <div className="min-w-0">
                            <p
                              title={model.displayNameVi}
                              className="max-w-[220px] truncate font-semibold"
                            >
                              {model.displayNameVi}
                            </p>
                            <p
                              title={model.code}
                              className="max-w-[220px] truncate font-mono text-[10.5px] text-[var(--adm-text-muted)]"
                            >
                              {model.code}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span
                          className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                            model.gender === ModelGender.MALE
                              ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                              : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {model.gender === ModelGender.MALE ? 'Nam' : 'Nữ'}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                        {model.heightCm} cm · {model.weightKg} kg
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                        {(model.accessoryAnchors?.pxPerCm ?? DEFAULT_ACCESSORY_PX_PER_CM).toFixed(1)} px/cm
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                              model.isActive
                                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                            }`}
                          >
                            {model.isActive ? 'Đang hiển thị' : 'Tạm dừng'}
                          </span>
                          {model.isDefault ? (
                            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-semibold">
                              Mặc định
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => handleSelectModel(model)}
                          className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                        >
                          Chỉnh sửa &amp; Điểm neo
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          page={modelsPagination.page}
          pageSize={modelsPagination.pageSize}
          totalItems={modelsPagination.totalItems}
          pageSizeOptions={modelsPagination.pageSizeOptions}
          onPageChange={modelsPagination.setPage}
          onPageSizeChange={modelsPagination.setPageSize}
          itemLabel="người mẫu"
        />
      </section>

      {/* Slide-Over Drawer: Interactive Anchor & Profile Editor */}
      <AdminModalShell
        open={editorOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-5xl"
        eyebrow=""
        ariaLabel={form.id ? 'Chỉnh sửa hồ sơ người mẫu' : 'Thêm người mẫu mới'}
        title={
          form.id
            ? `Chỉnh sửa hồ sơ: ${form.displayNameVi || 'Người mẫu'}`
            : 'Thêm người mẫu mới'
        }
        error={formError}
        onClose={() => setEditorOpen(false)}
        onConfirm={() => void handleSaveModel()}
        submitLabel={form.id ? 'Lưu hồ sơ & điểm neo' : 'Tạo hồ sơ người mẫu'}
        submittingLabel="Đang lưu..."
        submitting={saving}
      >
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Left: Interactive 3:4 Anchor Canvas */}
          <section
            className={`rounded-2xl border p-4 xl:col-span-5 ${surfaceCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-[var(--adm-text)]">
                  Khung căn chỉnh điểm neo (3:4)
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                  Nhấp trực tiếp hoặc kéo thả 4 chốt điểm neo trên ảnh người mẫu.
                </p>
              </div>
              <div className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setStageSide('front')}
                  className={`rounded-full px-3 py-1 font-medium transition ${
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
                  disabled={!form.baseBackImageUrl}
                  className={`rounded-full px-3 py-1 font-medium transition disabled:opacity-40 ${
                    stageSide === 'back'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'text-[var(--adm-text-muted)]'
                  }`}
                >
                  Mặt sau
                </button>
              </div>
            </div>

            {/* Anchor Selector Pills */}
            <div className="mt-3 flex flex-wrap gap-1.5">
              {ANCHOR_DEFINITIONS.map((anchor) => {
                const isActive = activeAnchorKey === anchor.key;
                const pt = form.anchors[anchor.key];
                return (
                  <button
                    key={anchor.key}
                    type="button"
                    onClick={() => setActiveAnchorKey(anchor.key)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                      isActive
                        ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: anchor.colorHex }}
                    />
                    <span>{anchor.shortVi}</span>
                    <span className="font-mono text-[10px] opacity-80 tabular-nums">
                      {pt.xPct.toFixed(0)}%,{pt.yPct.toFixed(0)}%
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 3:4 Portrait Stage */}
            <div
              ref={stageRef}
              onPointerDown={handleStageClick}
              data-testid="studio-anchor-canvas"
              className="relative mx-auto mt-3 aspect-[3/4] w-full max-w-[360px] select-none overflow-hidden rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] touch-none"
            >
              {compositePreview?.imageBase64 ? (
                <img
                  src={`data:${compositePreview.contentType};base64,${compositePreview.imageBase64}`}
                  alt="Ảnh ghép thử phụ kiện trên máy chủ"
                  className="pointer-events-none h-full w-full object-cover"
                />
              ) : stageImageUrl ? (
                <img
                  src={stageImageUrl}
                  alt={form.displayNameVi}
                  className="pointer-events-none h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-xs text-[var(--adm-text-muted)]">
                  <p className="font-semibold text-[var(--adm-text)]">
                    Chưa có ảnh người mẫu 3:4
                  </p>
                  <p className="mt-1">
                    Tải ảnh mặt trước ở cột bên phải để bắt đầu căn chỉnh 4 điểm neo.
                  </p>
                </div>
              )}

              {!compositePreview &&
              stageSide === 'front' &&
              previewOverlay &&
              resolvedOverlayCutoutUrl ? (
                <img
                  src={resolvedOverlayCutoutUrl}
                  alt="Lớp phủ phụ kiện xem trước"
                  className="pointer-events-none absolute z-10 object-contain"
                  style={{
                    left: `${previewOverlay.anchorXPct}%`,
                    top: `${previewOverlay.anchorYPct}%`,
                    width: `${previewOverlay.renderedWidthPct}%`,
                    transform: `translate(-50%, -50%) rotate(${previewOverlay.rotationDeg}deg)`,
                    filter: previewOverlay.dropShadowCss,
                  }}
                />
              ) : null}

              {!compositePreview &&
              stageSide === 'front' &&
              showHandMaskOverlay &&
              resolvedHandMaskUrl &&
              (previewOverlay?.handOcclusionEnabled ?? Boolean(previewOverlay)) ? (
                <img
                  src={resolvedHandMaskUrl}
                  alt="Mặt nạ bàn tay đè lên quai túi"
                  className="pointer-events-none absolute inset-0 z-20 h-full w-full object-cover"
                />
              ) : null}

              {stageSide === 'front'
                ? ANCHOR_DEFINITIONS.map((anchor) => {
                    const pt = form.anchors[anchor.key];
                    const isActive = activeAnchorKey === anchor.key;
                    return (
                      <button
                        key={anchor.key}
                        type="button"
                        data-anchor-pin="true"
                        aria-label={`Kéo điểm neo ${anchor.labelVi}`}
                        onPointerDown={(ev) =>
                          handleAnchorPointerDown(anchor.key, ev)
                        }
                        onPointerMove={(ev) =>
                          handleAnchorPointerMove(anchor.key, ev)
                        }
                        onPointerUp={(ev) =>
                          handleAnchorPointerUp(anchor.key, ev)
                        }
                        onPointerCancel={(ev) =>
                          handleAnchorPointerUp(anchor.key, ev)
                        }
                        style={{
                          left: `${pt.xPct}%`,
                          top: `${pt.yPct}%`,
                          borderColor: anchor.colorHex,
                        }}
                        className={`absolute z-30 flex -translate-x-1/2 -translate-y-1/2 cursor-grab items-center gap-1 rounded-full border-2 bg-[#111214]/90 px-2 py-0.5 text-[10px] font-semibold text-[#F4F4F5] shadow-lg active:cursor-grabbing ${
                          isActive ? 'ring-2 ring-white/80 scale-105' : 'opacity-90'
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: anchor.colorHex }}
                        />
                        <span className="whitespace-nowrap">{anchor.shortVi}</span>
                      </button>
                    );
                  })
                : null}
            </div>

            {/* Calibration Controls */}
            <div className={`mt-4 space-y-3 rounded-2xl border p-3.5 ${subtleCls}`}>
              <div>
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">Tỷ lệ kích thước thực tế</span>
                  <span className="font-mono font-semibold text-[var(--adm-text)] tabular-nums">
                    {form.pxPerCm.toFixed(1)} px/cm
                  </span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={15}
                  step={0.1}
                  value={form.pxPerCm}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      pxPerCm: Number(ev.target.value),
                    }))
                  }
                  className="mt-1.5 w-full accent-[var(--adm-text)]"
                />
              </div>

              <div className="grid grid-cols-3 gap-2">
                <label className="text-[11px]">
                  <span className="block font-medium text-[var(--adm-text-muted)]">
                    {activeAnchorMeta.shortVi} · Ngang (%)
                  </span>
                  <input
                    type="number"
                    min={2}
                    max={98}
                    step={0.5}
                    value={activeAnchorPoint.xPct}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        anchors: {
                          ...prev.anchors,
                          [activeAnchorKey]: {
                            ...prev.anchors[activeAnchorKey],
                            xPct: clampPercent(Number(ev.target.value)),
                          },
                        },
                      }))
                    }
                    className={`${inputCls} mt-1 tabular-nums`}
                  />
                </label>
                <label className="text-[11px]">
                  <span className="block font-medium text-[var(--adm-text-muted)]">
                    {activeAnchorMeta.shortVi} · Dọc (%)
                  </span>
                  <input
                    type="number"
                    min={2}
                    max={98}
                    step={0.5}
                    value={activeAnchorPoint.yPct}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        anchors: {
                          ...prev.anchors,
                          [activeAnchorKey]: {
                            ...prev.anchors[activeAnchorKey],
                            yPct: clampPercent(Number(ev.target.value)),
                          },
                        },
                      }))
                    }
                    className={`${inputCls} mt-1 tabular-nums`}
                  />
                </label>
                <label className="text-[11px]">
                  <span className="block font-medium text-[var(--adm-text-muted)]">
                    Góc xoay (°)
                  </span>
                  <input
                    type="number"
                    min={-90}
                    max={90}
                    step={1}
                    value={activeAnchorPoint.rotationDeg}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        anchors: {
                          ...prev.anchors,
                          [activeAnchorKey]: {
                            ...prev.anchors[activeAnchorKey],
                            rotationDeg: Math.max(
                              -90,
                              Math.min(90, Number(ev.target.value) || 0),
                            ),
                          },
                        },
                      }))
                    }
                    className={`${inputCls} mt-1 tabular-nums`}
                  />
                </label>
              </div>

              {/* Accessory Live Preview Tester */}
              <div className="border-t border-[var(--adm-border)] pt-3">
                <p className="text-xs font-semibold">
                  Kiểm thử lớp phủ phụ kiện &amp; mặt nạ bàn tay
                </p>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                  <select
                    value={previewAccessoryId}
                    onChange={(ev) => setPreviewAccessoryId(ev.target.value)}
                    className={inputCls}
                  >
                    <option value="">— Chọn 1 phụ kiện mẫu để thử —</option>
                    {accessoryOptions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title}
                        {item.physicalWidthCm
                          ? ` (${item.physicalWidthCm} cm)`
                          : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={previewLoading || !form.id || !previewAccessoryId}
                    onClick={() => void handlePreviewAccessory()}
                    className="shrink-0 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90 disabled:opacity-45"
                  >
                    {previewLoading ? 'Đang tính...' : 'Xem thử phụ kiện'}
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-4 text-[11px]">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={showHandMaskOverlay}
                      onChange={(ev) => setShowHandMaskOverlay(ev.target.checked)}
                      className="accent-[var(--adm-text)]"
                    />
                    <span>Hiển thị lớp mặt nạ bàn tay đè quai túi</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={previewUseServerComposite}
                      onChange={(ev) =>
                        setPreviewUseServerComposite(ev.target.checked)
                      }
                      className="accent-[var(--adm-text)]"
                    />
                    <span>Ghép ảnh xem trước trực tiếp từ máy chủ</span>
                  </label>
                  {previewOverlay || compositePreview ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPreviewOverlay(null);
                        setCompositePreview(null);
                      }}
                      className="text-[var(--adm-text)] underline"
                    >
                      Tắt lớp xem thử
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          </section>

          {/* Right: Studio Model Form, Asset Dropzones & Companion Defaults */}
          <section
            className={`space-y-4 rounded-2xl border p-4 xl:col-span-7 ${surfaceCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3 text-xs">
              <span className="font-semibold">Thông tin hồ sơ người mẫu</span>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={form.isDefault}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        isDefault: ev.target.checked,
                      }))
                    }
                    className="accent-[var(--adm-text)]"
                  />
                  <span>Mẫu mặc định theo giới tính</span>
                </label>
                <label className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={form.isActive}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        isActive: ev.target.checked,
                      }))
                    }
                    className="accent-[var(--adm-text)]"
                  />
                  <span>Đang hiển thị</span>
                </label>
              </div>
            </div>

            {/* Basic Model Metadata */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className="mb-1 block font-semibold">Mã hồ sơ người mẫu *</span>
                <input
                  type="text"
                  value={form.code}
                  onChange={(ev) =>
                    setForm((prev) => ({ ...prev, code: ev.target.value }))
                  }
                  placeholder="ATELIER_MALE_01"
                  className={inputCls}
                />
              </label>
              <label className="text-xs">
                <span className="mb-1 block font-semibold">
                  Tên hiển thị tiếng Việt *
                </span>
                <input
                  type="text"
                  value={form.displayNameVi}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      displayNameVi: ev.target.value,
                    }))
                  }
                  placeholder="Người Mẫu Nam · 177 cm"
                  className={inputCls}
                />
              </label>
              <label className="text-xs">
                <span className="mb-1 block font-semibold">Giới tính mẫu</span>
                <select
                  value={form.gender}
                  onChange={(ev) => {
                    const nextGender = ev.target.value as ModelGender;
                    setForm((prev) => ({
                      ...prev,
                      gender: nextGender,
                      defaultCompanionTopId: null,
                      defaultCompanionBottomId: null,
                      statsLabelVi: `NGƯỜI MẪU NAM · ${prev.heightCm} CM · ${prev.weightKg} KG`,
                    }));
                  }}
                  className={inputCls}
                >
                  <option value={ModelGender.MALE}>Nam</option>
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs">
                  <span className="mb-1 block font-semibold">Chiều cao (cm)</span>
                  <input
                    type="number"
                    min={120}
                    max={220}
                    value={form.heightCm}
                    onChange={(ev) => {
                      const h = Number(ev.target.value) || 177;
                      setForm((prev) => ({
                        ...prev,
                        heightCm: h,
                        statsLabelVi: `NGƯỜI MẪU NAM · ${h} CM · ${prev.weightKg} KG`,
                      }));
                    }}
                    className={`${inputCls} tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="mb-1 block font-semibold">Cân nặng (kg)</span>
                  <input
                    type="number"
                    min={35}
                    max={160}
                    value={form.weightKg}
                    onChange={(ev) => {
                      const w = Number(ev.target.value) || 68;
                      setForm((prev) => ({
                        ...prev,
                        weightKg: w,
                        statsLabelVi: `NGƯỜI MẪU NAM · ${prev.heightCm} CM · ${w} KG`,
                      }));
                    }}
                    className={`${inputCls} tabular-nums`}
                  />
                </label>
              </div>
              <label className="text-xs sm:col-span-2">
                <span className="mb-1 block font-semibold">
                  Nhãn chỉ số hiển thị ngoài cửa hàng
                </span>
                <input
                  type="text"
                  value={form.statsLabelVi}
                  onChange={(ev) =>
                    setForm((prev) => ({
                      ...prev,
                      statsLabelVi: ev.target.value,
                    }))
                  }
                  placeholder="NGƯỜI MẪU NAM · 177 CM · 68 KG"
                  className={inputCls}
                />
              </label>
            </div>

            {/* 3 Asset Dropzones */}
            <div className="space-y-3 border-t border-[var(--adm-border)] pt-3">
              <StudioAssetDropzone
                label="Ảnh người mẫu mặt trước *"
                assetPurpose="studio_model_front"
                value={form.baseFrontImageUrl}
                onChange={(url) =>
                  setForm((prev) => ({ ...prev, baseFrontImageUrl: url }))
                }
                hintVi="Tỷ lệ chuẩn 3:4 (768×1024 hoặc 1024×1365), ánh sáng đều."
                darkMode={darkMode}
                compact
              />

              <StudioAssetDropzone
                label="Ảnh người mẫu mặt sau"
                assetPurpose="studio_model_back"
                value={form.baseBackImageUrl}
                onChange={(url) =>
                  setForm((prev) => ({ ...prev, baseBackImageUrl: url }))
                }
                onClear={() =>
                  setForm((prev) => ({ ...prev, baseBackImageUrl: null }))
                }
                hintVi="Tùy chọn — dùng khi khách bấm xoay mặt sau ngoài cửa hàng."
                darkMode={darkMode}
                compact
              />

              <StudioAssetDropzone
                label="Mặt nạ bàn tay đè quai túi (PNG nền trong suốt)"
                assetPurpose="foreground_hand_mask"
                value={form.foregroundHandMaskUrl}
                onChange={(url) =>
                  setForm((prev) => ({ ...prev, foregroundHandMaskUrl: url }))
                }
                onClear={() =>
                  setForm((prev) => ({ ...prev, foregroundHandMaskUrl: null }))
                }
                accept="image/png,image/webp"
                requireAlphaWarning
                checkerboardPreview
                hintVi="Đồng kích thước với ảnh mặt trước; chỉ phần bàn tay không trong suốt."
                darkMode={darkMode}
                compact
              />
            </div>

            {/* Default Companion Garment Pair */}
            <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold">
                    Cặp trang phục nền mặc định
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                    Liệt kê áo và quần tương thích với người mẫu{' '}
                    {form.gender === ModelGender.MALE ? 'Nam' : 'Nữ'}.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={
                    prebakeLoading ||
                    !form.id ||
                    (!form.defaultCompanionTopId && !form.defaultCompanionBottomId)
                  }
                  onClick={() => void handlePrebakeDefaultCompanion()}
                  className="whitespace-nowrap rounded-lg border border-[var(--adm-text)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] disabled:opacity-45"
                >
                  {prebakeLoading
                    ? 'Đang gửi lệnh kết xuất...'
                    : 'Kết xuất sẵn cặp đồ nền này'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="text-xs">
                  <span className="mb-1 block font-medium">
                    Áo nền mặc định
                  </span>
                  <select
                    value={form.defaultCompanionTopId ?? ''}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        defaultCompanionTopId: ev.target.value || null,
                      }))
                    }
                    className={inputCls}
                  >
                    <option value="">— Không gán áo nền —</option>
                    {companionTopOptions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title} · Tồn: {item.availableQty}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-xs">
                  <span className="mb-1 block font-medium">
                    Quần nền mặc định
                  </span>
                  <select
                    value={form.defaultCompanionBottomId ?? ''}
                    onChange={(ev) =>
                      setForm((prev) => ({
                        ...prev,
                        defaultCompanionBottomId: ev.target.value || null,
                      }))
                    }
                    className={inputCls}
                  >
                    <option value="">— Không gán quần nền —</option>
                    {companionBottomOptions.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.title} · Tồn: {item.availableQty}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {companionRenderJob ? (
                <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3 py-2 text-[11px]">
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                    Tiến độ kết xuất đồ nền:{' '}
                  </span>
                  <span className="font-mono tabular-nums">
                    #{companionRenderJob.jobId.slice(0, 10)}
                  </span>
                  {companionRenderJob.resultImageUrl ? (
                    <span className="ml-2 text-emerald-700 dark:text-emerald-300">
                      ✓ Đã lưu sẵn ảnh kết xuất
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      </AdminModalShell>
    </div>
  );
}
