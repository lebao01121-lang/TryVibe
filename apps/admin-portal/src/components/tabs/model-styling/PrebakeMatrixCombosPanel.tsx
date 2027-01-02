'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
  AdminPrebakeBatchStatus,
  ModelComboRenderSource,
  ModelGender,
  OUTFIT_OCCASION_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  deriveDefaultOutfitHotspots,
  type AdminPrebakeBatchDto,
  type OutfitHotspotPinDto,
  type StudioModelDto,
} from '@atelier/contracts';
import {
  createPrebakeBatch,
  getPrebakeBatch,
  promoteComboToPreset,
  resolveStudioAssetUrl,
  updateModelOutfitCombo,
  type AdminLookbookPresetDto,
  type AdminModelOutfitComboDto,
  type StudioCatalogProductItem,
} from '@/lib/admin-model-styling-api';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import { StudioAssetDropzone } from './StudioAssetDropzone';
import {
  ALL_OCCASION_OPTIONS,
  STUDIO_PREBAKE_POLL_INTERVAL_MS,
  computePointerPercent,
  computePrebakeMatrixPreview,
  filterGenderCompatibleProducts,
  formatPrebakeStatusVi,
  formatPublishGateErrorVi,
  formatRenderSourceVi,
  isActivePrebakeBatchStatus,
} from './model-styling-utils';

export interface PrebakeMatrixCombosPanelProps {
  models: readonly StudioModelDto[];
  presets: readonly AdminLookbookPresetDto[];
  products: readonly StudioCatalogProductItem[];
  combos: readonly AdminModelOutfitComboDto[];
  preselectedPresetId?: string | null;
  darkMode?: boolean;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  onCombosChanged: () => Promise<void> | void;
  onPresetPromoted: () => Promise<void> | void;
}

export function PrebakeMatrixCombosPanel({
  models,
  presets,
  products,
  combos,
  preselectedPresetId = null,
  darkMode = false,
  onNotify,
  onCombosChanged,
  onPresetPromoted,
}: PrebakeMatrixCombosPanelProps) {
  // --------------------------------------------------------------------------
  // Top Block: Pre-bake Matrix Builder (P3_ADMIN_PREBAKE_BATCH)
  // --------------------------------------------------------------------------
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    preselectedPresetId || presets[0]?.id || '',
  );
  const [candidateTopIds, setCandidateTopIds] = useState<string[]>([]);
  const [candidateBottomIds, setCandidateBottomIds] = useState<string[]>([]);
  const [candidateOnePieceIds, setCandidateOnePieceIds] = useState<string[]>(
    [],
  );
  const [candidateOuterwearIds, setCandidateOuterwearIds] = useState<string[]>(
    [],
  );
  const [qualityMode, setQualityMode] = useState<'hd' | 'fast'>('hd');
  const [maxCombos, setMaxCombos] = useState<number>(
    ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
  );
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [batches, setBatches] = useState<AdminPrebakeBatchDto[]>([]);
  const [activeSubTable, setActiveSubTable] = useState<'COMBOS' | 'BATCHES'>(
    'COMBOS',
  );
  const [batchDrawerOpen, setBatchDrawerOpen] = useState<boolean>(
    Boolean(preselectedPresetId),
  );

  // Sync preselected preset whenever jumped from Sub-view 2
  useEffect(() => {
    if (preselectedPresetId) {
      setSelectedPresetId(preselectedPresetId);
      setCandidateTopIds([]);
      setCandidateBottomIds([]);
      setCandidateOnePieceIds([]);
      setCandidateOuterwearIds([]);
      setBatchDrawerOpen(true);
    } else if (!selectedPresetId && presets[0]?.id) {
      setSelectedPresetId(presets[0].id);
    }
  }, [preselectedPresetId, presets, selectedPresetId]);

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

  const activePreset = useMemo(
    () => presets.find((p) => p.id === selectedPresetId) ?? presets[0] ?? null,
    [presets, selectedPresetId],
  );

  const activeStudioModel = useMemo(() => {
    if (!activePreset) return models[0] ?? null;
    return (
      activePreset.studioModel ??
      modelById.get(activePreset.studioModelId) ??
      models[0] ??
      null
    );
  }, [activePreset, modelById, models]);

  const compatibleProducts = useMemo(() => {
    if (!activeStudioModel) return [...products];
    return filterGenderCompatibleProducts(products, activeStudioModel.gender);
  }, [products, activeStudioModel]);

  const topCandidates = useMemo(
    () => compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.TOP),
    [compatibleProducts],
  );
  const bottomCandidates = useMemo(
    () => compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.BOTTOM),
    [compatibleProducts],
  );
  const onePieceCandidates = useMemo(
    () =>
      compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.ONE_PIECE),
    [compatibleProducts],
  );
  const outerwearCandidates = useMemo(
    () =>
      compatibleProducts.filter((p) => p.outfitSlot === OutfitSlot.OUTERWEAR),
    [compatibleProducts],
  );

  const existingComboHashes = useMemo(
    () => new Set(combos.map((c) => c.comboHash.toLowerCase())),
    [combos],
  );

  const matrixPreview = useMemo(
    () =>
      computePrebakeMatrixPreview({
        studioModelId: activeStudioModel?.id ?? '',
        baseSlots: activePreset?.slots ?? null,
        candidateTopIds,
        candidateBottomIds,
        candidateOnePieceIds,
        candidateOuterwearIds,
        existingComboHashes,
        maxCombos,
      }),
    [
      activeStudioModel?.id,
      activePreset?.slots,
      candidateTopIds,
      candidateBottomIds,
      candidateOnePieceIds,
      candidateOuterwearIds,
      existingComboHashes,
      maxCombos,
    ],
  );

  const onePieceCandidatesPag = usePagination(onePieceCandidates, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [selectedPresetId, activeStudioModel?.id],
  });
  const topCandidatesPag = usePagination(topCandidates, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [selectedPresetId, activeStudioModel?.id],
  });
  const bottomCandidatesPag = usePagination(bottomCandidates, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [selectedPresetId, activeStudioModel?.id],
  });
  const outerwearCandidatesPag = usePagination(outerwearCandidates, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [selectedPresetId, activeStudioModel?.id],
  });

  const batchesPagination = usePagination(batches, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [selectedPresetId],
  });

  // Safe background polling (>= 6000ms) with AbortController & full unmount cleanup
  const activeBatchIdsKey = useMemo(
    () =>
      batches
        .filter((b) => isActivePrebakeBatchStatus(b.status))
        .map((b) => b.batchId)
        .join(','),
    [batches],
  );

  useEffect(() => {
    if (!activeBatchIdsKey) return undefined;
    const activeIds = activeBatchIdsKey.split(',').filter(Boolean);
    let currentController: AbortController | null = null;
    let disposed = false;

    const pollBatches = async () => {
      if (disposed || (typeof document !== 'undefined' && document.hidden)) {
        return;
      }
      currentController?.abort();
      const controller = new AbortController();
      currentController = controller;

      const results = await Promise.all(
        activeIds.map((id) => getPrebakeBatch(id, controller.signal)),
      );
      if (disposed || controller.signal.aborted) return;

      let anyJustFinished = false;
      setBatches((prev) =>
        prev.map((item) => {
          const idx = activeIds.indexOf(item.batchId);
          if (idx === -1) return item;
          const res = results[idx];
          if (!res?.ok || !res.data) return item;
          if (
            isActivePrebakeBatchStatus(item.status) &&
            !isActivePrebakeBatchStatus(res.data.status)
          ) {
            anyJustFinished = true;
          }
          return res.data;
        }),
      );

      if (anyJustFinished) {
        void onCombosChanged();
      }
    };

    // Guaranteed >= 6000ms interval (STUDIO_PREBAKE_POLL_INTERVAL_MS = 6000)
    const timerId = window.setInterval(() => {
      void pollBatches();
    }, STUDIO_PREBAKE_POLL_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearInterval(timerId);
      currentController?.abort();
    };
  }, [activeBatchIdsKey, onCombosChanged]);

  const toggleIdInList = (
    id: string,
    setter: React.Dispatch<React.SetStateAction<string[]>>,
  ) => {
    setter((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleLaunchPrebakeBatch = async () => {
    if (!activeStudioModel) {
      onNotify({
        kind: 'error',
        title: 'THIẾU NGƯỜI MẪU CHỤP HÌNH',
        message: 'Vui lòng chọn bộ phối gốc gắn với người mẫu hợp lệ.',
      });
      return;
    }
    if (matrixPreview.totalValidCombos === 0) {
      onNotify({
        kind: 'info',
        title: 'CHƯA CÓ TỔ HỢP HỢP LỆ',
        message: 'Vui lòng chọn bộ phối gốc hoặc tích thêm các mẫu phối chéo.',
      });
      return;
    }

    setSubmittingBatch(true);
    const res = await createPrebakeBatch({
      presetId: activePreset?.id ?? null,
      studioModelId: activeStudioModel.id,
      baseSlots: activePreset?.slots,
      candidateTopIds: candidateTopIds.length > 0 ? candidateTopIds : undefined,
      candidateBottomIds:
        candidateBottomIds.length > 0 ? candidateBottomIds : undefined,
      candidateOnePieceIds:
        candidateOnePieceIds.length > 0 ? candidateOnePieceIds : undefined,
      candidateOuterwearIds:
        candidateOuterwearIds.length > 0 ? candidateOuterwearIds : undefined,
      maxCombos: Math.min(ADMIN_PREBAKE_MAX_COMBOS_LIMIT, Math.max(1, maxCombos)),
      qualityMode,
    });
    setSubmittingBatch(false);

    if (!res.ok || !res.data) {
      onNotify({
        kind: 'error',
        title: 'KHÔNG THỂ TẠO LÔ KẾT XUẤT SẴN',
        message: formatPublishGateErrorVi(res.error),
      });
      return;
    }

    const createdBatch = res.data;
    setBatches((prev) => [
      createdBatch,
      ...prev.filter((b) => b.batchId !== createdBatch.batchId),
    ]);
    setBatchDrawerOpen(false);
    setActiveSubTable('BATCHES');
    void onCombosChanged();
    onNotify({
      kind: 'success',
      title: 'ĐÃ CHẠY KẾT XUẤT SẴN BỘ PHỐI',
      message: `Lô #${createdBatch.batchId.slice(0, 8)} đã bắt đầu chạy (${createdBatch.totalCombos} bộ phối, bỏ qua ${createdBatch.cachedSkippedCombos} bộ đã hiển thị tức thì).`,
    });
  };

  // --------------------------------------------------------------------------
  // Bottom Block: Model Outfit Combos Cache Library
  // --------------------------------------------------------------------------
  const [comboModelFilter, setComboModelFilter] = useState<string>('ALL');
  const [comboSourceFilter, setComboSourceFilter] = useState<
    'ALL' | ModelComboRenderSource
  >('ALL');
  const [comboSortBy, setComboSortBy] = useState<
    'hit_count_desc' | 'created_at_desc'
  >('hit_count_desc');
  const [comboSearch, setComboSearch] = useState('');
  const [togglingComboId, setTogglingComboId] = useState<string | null>(null);

  // Quick Edit Hotspot & Back Image Modal
  const [editingCombo, setEditingCombo] =
    useState<AdminModelOutfitComboDto | null>(null);
  const [editComboBackUrl, setEditComboBackUrl] = useState<string | null>(null);
  const [editComboHotspots, setEditComboHotspots] = useState<
    OutfitHotspotPinDto[]
  >([]);
  const [savingComboEdit, setSavingComboEdit] = useState(false);
  const [draggingComboPinIdx, setDraggingComboPinIdx] = useState<number | null>(
    null,
  );
  const comboStageRef = useRef<HTMLDivElement | null>(null);

  // Promote Combo to Lookbook Preset Modal
  const [promotingCombo, setPromotingCombo] =
    useState<AdminModelOutfitComboDto | null>(null);
  const [promoteTitleVi, setPromoteTitleVi] = useState('');
  const [promoteOccasion, setPromoteOccasion] = useState<OutfitOccasion>(
    OutfitOccasion.CONG_SO,
  );
  const [promoteSubtitleVi, setPromoteSubtitleVi] = useState('');
  const [promotePublishImmediately, setPromotePublishImmediately] =
    useState(false);
  const [promotingLoading, setPromotingLoading] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);

  const filteredCombos = useMemo(() => {
    const q = comboSearch.trim().toLowerCase();
    const list = combos.filter((combo) => {
      if (comboModelFilter === 'FEMALE' || comboModelFilter === 'MALE') {
        const mGender =
          combo.studioModel?.gender ??
          modelById.get(combo.studioModelId)?.gender;
        if (mGender !== comboModelFilter) return false;
      } else if (
        comboModelFilter !== 'ALL' &&
        combo.studioModelId !== comboModelFilter
      ) {
        return false;
      }
      if (
        comboSourceFilter !== 'ALL' &&
        combo.renderSource !== comboSourceFilter
      ) {
        return false;
      }
      if (q) {
        const titles = [
          combo.comboHash,
          combo.studioModel?.displayNameVi ?? '',
          ...(combo.productsSummary ?? []).map((p) => p.title ?? p.productId),
          productById.get(combo.topProductId ?? '')?.title ?? '',
          productById.get(combo.bottomProductId ?? '')?.title ?? '',
          productById.get(combo.onePieceProductId ?? '')?.title ?? '',
          productById.get(combo.outerwearProductId ?? '')?.title ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!titles.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (comboSortBy === 'hit_count_desc') {
        if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
      }
      const timeA = Date.parse(a.createdAt ?? a.updatedAt ?? '') || 0;
      const timeB = Date.parse(b.createdAt ?? b.updatedAt ?? '') || 0;
      return timeB - timeA;
    });
  }, [
    combos,
    comboModelFilter,
    comboSourceFilter,
    comboSortBy,
    comboSearch,
    modelById,
    productById,
  ]);

  const combosPagination = usePagination(filteredCombos, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [comboModelFilter, comboSourceFilter, comboSortBy, comboSearch],
  });

  const describeComboProducts = (combo: AdminModelOutfitComboDto): string => {
    if (combo.productsSummary && combo.productsSummary.length > 0) {
      return combo.productsSummary
        .map((p) => p.title || p.productId)
        .join(' + ');
    }
    const ids = [
      combo.onePieceProductId,
      combo.topProductId,
      combo.bottomProductId,
      combo.outerwearProductId,
    ].filter((x): x is string => Boolean(x));
    if (ids.length === 0) return 'Tổ hợp mẫu Studio';
    return ids.map((id) => productById.get(id)?.title ?? id.slice(0, 8)).join(' + ');
  };

  const handleToggleVerified = async (combo: AdminModelOutfitComboDto) => {
    setTogglingComboId(combo.id);
    const nextVal = !combo.isVerified;
    const res = await updateModelOutfitCombo(combo.id, {
      isVerified: nextVal,
    });
    setTogglingComboId(null);

    if (!res.ok) {
      onNotify({
        kind: 'error',
        title: 'CẬP NHẬT TRẠNG THÁI HIỂN THỊ THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật trạng thái bộ phối.',
      });
      return;
    }

    onNotify({
      kind: 'success',
      title: nextVal ? 'ĐÃ BẬT HIỂN THỊ TRÊN CỬA HÀNG' : 'ĐÃ ẨN KHỎI CỬA HÀNG',
      message: nextVal
        ? 'Tổ hợp đã được bật hiển thị ngoài cửa hàng.'
        : 'Tổ hợp đã được tạm ẩn khỏi cửa hàng.',
    });
    await onCombosChanged();
  };

  const handleOpenComboEdit = (combo: AdminModelOutfitComboDto) => {
    setEditingCombo(combo);
    setEditComboBackUrl(combo.backImageUrl ?? null);
    if (combo.hotspots && combo.hotspots.length > 0) {
      setEditComboHotspots(combo.hotspots.map((pin) => ({ ...pin })));
    } else {
      const model =
        combo.studioModel ?? modelById.get(combo.studioModelId) ?? {};
      setEditComboHotspots(
        deriveDefaultOutfitHotspots({
          studioModel: model,
          slots: {
            topProductId: combo.topProductId,
            bottomProductId: combo.bottomProductId,
            onePieceProductId: combo.onePieceProductId,
            outerwearProductId: combo.outerwearProductId,
          },
        }),
      );
    }
  };

  const handleComboPinDrag = (
    pinIndex: number,
    clientX: number,
    clientY: number,
  ) => {
    const rect = comboStageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const { xPct, yPct } = computePointerPercent(clientX, clientY, rect, 2, 98);
    setEditComboHotspots((prev) =>
      prev.map((pin, idx) =>
        idx === pinIndex ? { ...pin, pinXPct: xPct, pinYPct: yPct } : pin,
      ),
    );
  };

  const handleSaveComboEdit = async () => {
    if (!editingCombo) return;
    setSavingComboEdit(true);
    const res = await updateModelOutfitCombo(editingCombo.id, {
      backImageUrl: editComboBackUrl,
      hotspots: editComboHotspots,
    });
    setSavingComboEdit(false);

    if (!res.ok) {
      onNotify({
        kind: 'error',
        title: 'LƯU ĐIỂM CHẠM & MẶT SAU THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật bộ phối.',
      });
      return;
    }

    setEditingCombo(null);
    onNotify({
      kind: 'success',
      title: 'ĐÃ CẬP NHẬT BỘ PHỐI',
      message: 'Đã lưu tọa độ điểm chạm và ảnh mặt sau cho bộ phối.',
    });
    await onCombosChanged();
  };

  const handleOpenPromoteModal = (combo: AdminModelOutfitComboDto) => {
    setPromotingCombo(combo);
    setPromoteTitleVi(describeComboProducts(combo).slice(0, 120));
    setPromoteOccasion(OutfitOccasion.CONG_SO);
    setPromoteSubtitleVi('');
    setPromotePublishImmediately(false);
    setPromoteError(null);
  };

  const handleConfirmPromote = async () => {
    if (!promotingCombo) return;
    if (promoteTitleVi.trim().length < 2) {
      setPromoteError('Vui lòng nhập Tên bộ phối mẫu (ít nhất 2 ký tự).');
      return;
    }

    setPromoteError(null);
    setPromotingLoading(true);
    const res = await promoteComboToPreset(promotingCombo.id, {
      titleVi: promoteTitleVi.trim(),
      occasionTag: promoteOccasion,
      occasion: promoteOccasion,
      subtitleVi: promoteSubtitleVi.trim() || null,
      publishImmediately: promotePublishImmediately,
    });
    setPromotingLoading(false);

    if (!res.ok || !res.data) {
      const msg = formatPublishGateErrorVi(res.error);
      setPromoteError(msg);
      return;
    }

    setPromotingCombo(null);
    onNotify({
      kind: 'success',
      title: 'ĐÃ NÂNG CẤP THÀNH BỘ LOOKBOOK',
      message: `Tổ hợp đã trở thành bộ phối "${res.data.titleVi}".`,
    });
    await onPresetPromoted();
  };

  const surfaceCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subtleCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]';
  const inputCls = 'w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]';

  return (
    <div className="space-y-4">
      {/* Single-Table Pill Toggle: Combos Library vs Recent Render Batches */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 shadow-sm ${surfaceCls}`}
      >
        <div
          role="tablist"
          aria-label="Chuyển đổi thư viện bộ phối và tiến độ lô kết xuất"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTable === 'COMBOS'}
            onClick={() => setActiveSubTable('COMBOS')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
              activeSubTable === 'COMBOS'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
            }`}
          >
            1. Thư viện bộ phối kết xuất sẵn ({filteredCombos.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTable === 'BATCHES'}
            onClick={() => setActiveSubTable('BATCHES')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
              activeSubTable === 'BATCHES'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
            }`}
          >
            2. Tiến độ các lô kết xuất gần đây ({batches.length})
          </button>
        </div>

        <button
          type="button"
          onClick={() => setBatchDrawerOpen(true)}
          className="rounded-lg bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
        >
          + Kết xuất sẵn bộ phối mới
        </button>
      </div>

      {/* ====================================================================
       * View 1: Model Outfit Combos Library
       * ==================================================================== */}
      {activeSubTable === 'COMBOS' ? (
      <section className={`overflow-hidden rounded-2xl border shadow-sm ${surfaceCls}`}>
        {/* Filter & Sort Controls */}
        <div className="grid grid-cols-1 gap-2.5 border-b border-[var(--adm-border)] px-4 py-3 sm:grid-cols-2 lg:grid-cols-4">
          <input
            type="search"
            value={comboSearch}
            onChange={(ev) => setComboSearch(ev.target.value)}
            placeholder="Tìm mã tổ hợp hoặc tên sản phẩm..."
            className={inputCls}
          />
          <select
            aria-label="Lọc theo người mẫu"
            value={comboModelFilter}
            onChange={(ev) => setComboModelFilter(ev.target.value)}
            className={inputCls}
          >
            <option value="ALL">Tất cả người mẫu nam</option>
            <option value={ModelGender.MALE}>Người mẫu Nam</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                Mẫu: {m.displayNameVi}
              </option>
            ))}
          </select>
          <select
            aria-label="Lọc theo nguồn ảnh"
            value={comboSourceFilter}
            onChange={(ev) =>
              setComboSourceFilter(
                ev.target.value as 'ALL' | ModelComboRenderSource,
              )
            }
            className={inputCls}
          >
            <option value="ALL">Tất cả nguồn ảnh</option>
            <option value={ModelComboRenderSource.STUDIO_PHOTO}>
              Ảnh chụp xưởng
            </option>
            <option value={ModelComboRenderSource.ADMIN_PREBAKE}>
              Kết xuất sẵn tự động
            </option>
            <option value={ModelComboRenderSource.USER_ONDEMAND_CACHE}>
              Khách tự phối ngoài cửa hàng
            </option>
          </select>
          <select
            aria-label="Sắp xếp tổ hợp"
            value={comboSortBy}
            onChange={(ev) =>
              setComboSortBy(
                ev.target.value as 'hit_count_desc' | 'created_at_desc',
              )
            }
            className={inputCls}
          >
            <option value="hit_count_desc">Lượt xem cao nhất</option>
            <option value="created_at_desc">Mới tạo gần nhất</option>
          </select>
        </div>

        {/* Paginated Combos Table */}
        <div className="overflow-x-auto w-full">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr
                className={`border-b border-[var(--adm-border)] text-[10.5px] uppercase tracking-[0.12em] ${
                  'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                <th className="px-4 py-2.5 font-semibold">Ảnh &amp; Tổ hợp món</th>
                <th className="px-3 py-2.5 font-semibold">Người mẫu</th>
                <th className="px-3 py-2.5 font-semibold">Nguồn ảnh</th>
                <th className="px-3 py-2.5 font-semibold">Lượt xem</th>
                <th className="px-3 py-2.5 font-semibold">Trạng thái hiển thị</th>
                <th className="px-4 py-2.5 text-right font-semibold">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {combosPagination.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                  >
                    Chưa có tổ hợp phối đồ nào phù hợp bộ lọc.
                  </td>
                </tr>
              ) : (
                combosPagination.paginatedItems.map((combo) => {
                  const previewUrl = resolveStudioAssetUrl(combo.frontImageUrl);
                  const model =
                    combo.studioModel ?? modelById.get(combo.studioModelId);
                  const desc = describeComboProducts(combo);

                  return (
                    <tr
                      key={combo.id}
                      className="hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-3">
                          <div className="h-14 w-10 shrink-0 overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                            {previewUrl ? (
                              <img
                                src={previewUrl}
                                alt={desc}
                                className="h-full w-full object-cover"
                              />
                            ) : null}
                          </div>
                          <div className="min-w-0">
                            <p
                              title={desc}
                              className="max-w-[240px] truncate font-semibold"
                            >
                              {desc}
                            </p>
                            <p
                              title={combo.comboHash}
                              className="mt-0.5 max-w-[220px] truncate font-mono text-[10px] text-[var(--adm-text-muted)] tabular-nums"
                            >
                              Mã: {combo.comboHash.slice(0, 16)}… ·{' '}
                              {combo.hotspots?.length ?? 0} điểm chạm
                            </p>
                          </div>
                        </div>
                      </td>

                      <td className="px-3 py-2.5">
                        <p
                          title={model?.displayNameVi ?? combo.studioModelId}
                          className="max-w-[150px] truncate font-medium"
                        >
                          {model?.displayNameVi ?? combo.studioModelId}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10.5px] font-medium">
                          {formatRenderSourceVi(combo.renderSource)}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 font-mono font-semibold tabular-nums">
                        {combo.hitCount.toLocaleString('vi-VN')}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={combo.isVerified}
                          disabled={togglingComboId === combo.id}
                          onClick={() => void handleToggleVerified(combo)}
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10.5px] font-semibold transition disabled:opacity-50 ${
                            combo.isVerified
                              ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              combo.isVerified ? 'bg-emerald-500' : 'bg-stone-400'
                            }`}
                          />
                          {combo.isVerified ? 'Đang hiển thị' : 'Tạm ẩn'}
                        </button>
                      </td>

                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenComboEdit(combo)}
                            className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                          >
                            Sửa điểm chạm / Mặt sau
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenPromoteModal(combo)}
                            className="rounded-lg bg-[var(--adm-text)] px-2.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90"
                          >
                            Tạo bộ Lookbook
                          </button>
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
          page={combosPagination.page}
          pageSize={combosPagination.pageSize}
          totalItems={combosPagination.totalItems}
          pageSizeOptions={combosPagination.pageSizeOptions}
          onPageChange={combosPagination.setPage}
          onPageSizeChange={combosPagination.setPageSize}
          itemLabel="tổ hợp"
        />
      </section>
      ) : (
      /* View 2: Active & Recent Pre-bake Batches Table (Paginated) */
        <section className={`overflow-hidden rounded-2xl border ${surfaceCls}`}>
          <div className="border-b border-[var(--adm-border)] px-4 py-3">
            <h4 className="text-sm font-semibold">
              Tiến độ các lô kết xuất gần đây ({batches.length})
            </h4>
          </div>
          {batches.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]">
              Chưa có lô kết xuất sẵn nào được chạy trong phiên này. Bấm &ldquo;+ Kết xuất sẵn bộ phối mới&rdquo; để tạo.
            </p>
          ) : (
          <>
          <div className="overflow-x-auto w-full">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10.5px] uppercase tracking-[0.1em] text-[var(--adm-text-muted)]">
                  <th className="px-3 py-2 font-semibold">Mã lô</th>
                  <th className="px-3 py-2 font-semibold">Tiến độ kết xuất</th>
                  <th className="px-3 py-2 font-semibold">Hiển thị tức thì</th>
                  <th className="px-3 py-2 font-semibold">Lỗi</th>
                  <th className="px-3 py-2 font-semibold">Trạng thái</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {batchesPagination.paginatedItems.map((batch) => {
                  const pct =
                    batch.totalCombos > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (batch.completedCombos / batch.totalCombos) * 100,
                          ),
                        )
                      : 100;
                  return (
                    <tr key={batch.batchId}>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] tabular-nums">
                        #{batch.batchId.slice(0, 12)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-28 overflow-hidden rounded-full bg-[var(--adm-surface-subtle)]">
                            <div
                              className="h-full rounded-full bg-[var(--adm-text)] transition-all"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="font-mono text-[11px] font-semibold">
                            {batch.completedCombos}/{batch.totalCombos} ({pct}%)
                          </span>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-emerald-600 tabular-nums dark:text-emerald-300">
                        {batch.cachedSkippedCombos}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-rose-600 tabular-nums dark:text-rose-300">
                        {batch.failedCombos}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
                            batch.status === AdminPrebakeBatchStatus.COMPLETED
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : batch.status === AdminPrebakeBatchStatus.FAILED
                                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                          }`}
                        >
                          {formatPrebakeStatusVi(batch.status)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={batchesPagination.page}
            pageSize={batchesPagination.pageSize}
            totalItems={batchesPagination.totalItems}
            pageSizeOptions={batchesPagination.pageSizeOptions}
            onPageChange={batchesPagination.setPage}
            onPageSizeChange={batchesPagination.setPageSize}
            itemLabel="lô kết xuất"
            compact
          />
          </>
          )}
        </section>
      )}

      {/* ====================================================================
       * Slide-Over Drawer: Pre-bake Matrix Builder
       * ==================================================================== */}
      <AdminModalShell
        open={batchDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        ariaLabel="Kết xuất sẵn bộ phối trang phục"
        title="Kết xuất sẵn bộ phối trang phục"
        onClose={() => setBatchDrawerOpen(false)}
        onConfirm={() => void handleLaunchPrebakeBatch()}
        submitLabel="Chạy kết xuất sẵn bộ phối"
        submittingLabel="Đang khởi tạo..."
        submitting={submittingBatch}
        submitDisabled={
          !activeStudioModel || matrixPreview.totalValidCombos === 0
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-4">
            <label className="text-xs lg:col-span-2">
              <span className="mb-1 block font-semibold">
                Chọn bộ phối Lookbook gốc
              </span>
              <select
                value={selectedPresetId}
                onChange={(ev) => {
                  setSelectedPresetId(ev.target.value);
                  setCandidateTopIds([]);
                  setCandidateBottomIds([]);
                  setCandidateOnePieceIds([]);
                  setCandidateOuterwearIds([]);
                }}
                className={inputCls}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.titleVi} · {OUTFIT_OCCASION_LABELS_VI[p.occasion]}
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-semibold">Chất lượng ảnh</span>
              <select
                value={qualityMode}
                onChange={(ev) =>
                  setQualityMode(ev.target.value as 'hd' | 'fast')
                }
                className={inputCls}
              >
                <option value="hd">Sắc nét cao (Khuyến nghị)</option>
                <option value="fast">Nhanh (Xem thử)</option>
              </select>
            </label>

            <label className="text-xs">
              <span className="mb-1 block font-semibold">
                Giới hạn số tổ hợp (1–{ADMIN_PREBAKE_MAX_COMBOS_LIMIT})
              </span>
              <input
                type="number"
                min={1}
                max={ADMIN_PREBAKE_MAX_COMBOS_LIMIT}
                value={maxCombos}
                onChange={(ev) =>
                  setMaxCombos(
                    Math.max(
                      1,
                      Math.min(
                        ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
                        Number(ev.target.value) || ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
                      ),
                    ),
                  )
                }
                className={`${inputCls} tabular-nums`}
              />
            </label>
          </div>

          {/* Multi-Select Cross-Swap Candidates */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {activePreset?.slots?.onePieceProductId ? (
              <div className={`rounded-2xl border p-3 ${subtleCls}`}>
                <p className="text-xs font-semibold">
                  Bộ đồ nguyên set phối chéo ({candidateOnePieceIds.length})
                </p>
                <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1">
                  {onePieceCandidatesPag.paginatedItems.map((item) => (
                    <label
                      key={item.id}
                      className="flex cursor-pointer items-center gap-2 text-[11.5px]"
                    >
                      <input
                        type="checkbox"
                        checked={candidateOnePieceIds.includes(item.id)}
                        onChange={() =>
                          toggleIdInList(item.id, setCandidateOnePieceIds)
                        }
                        className="accent-[var(--adm-text)]"
                      />
                      <span title={item.title} className="truncate">
                        {item.title}
                      </span>
                    </label>
                  ))}
                </div>
                <PaginationBar
                  compact
                  page={onePieceCandidatesPag.page}
                  pageSize={onePieceCandidatesPag.pageSize}
                  totalItems={onePieceCandidatesPag.totalItems}
                  onPageChange={onePieceCandidatesPag.setPage}
                  onPageSizeChange={onePieceCandidatesPag.setPageSize}
                  pageSizeOptions={onePieceCandidatesPag.pageSizeOptions}
                  itemLabel="mẫu"
                  className="mt-2 rounded-xl"
                />
              </div>
            ) : (
              <>
                <div className={`rounded-2xl border p-3 ${subtleCls}`}>
                  <p className="text-xs font-semibold">
                    Áo phối chéo ({candidateTopIds.length})
                  </p>
                  <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1">
                    {topCandidatesPag.paginatedItems.map((item) => (
                      <label
                        key={item.id}
                        className="flex cursor-pointer items-center gap-2 text-[11.5px]"
                      >
                        <input
                          type="checkbox"
                          checked={candidateTopIds.includes(item.id)}
                          onChange={() =>
                            toggleIdInList(item.id, setCandidateTopIds)
                          }
                          className="accent-[var(--adm-text)]"
                        />
                        <span title={item.title} className="truncate">
                          {item.title}
                        </span>
                      </label>
                    ))}
                  </div>
                  <PaginationBar
                    compact
                    page={topCandidatesPag.page}
                    pageSize={topCandidatesPag.pageSize}
                    totalItems={topCandidatesPag.totalItems}
                    onPageChange={topCandidatesPag.setPage}
                    onPageSizeChange={topCandidatesPag.setPageSize}
                    pageSizeOptions={topCandidatesPag.pageSizeOptions}
                    itemLabel="mẫu"
                    className="mt-2 rounded-xl"
                  />
                </div>

                <div className={`rounded-2xl border p-3 ${subtleCls}`}>
                  <p className="text-xs font-semibold">
                    Quần nam phối chéo ({candidateBottomIds.length})
                  </p>
                  <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1">
                    {bottomCandidatesPag.paginatedItems.map((item) => (
                      <label
                        key={item.id}
                        className="flex cursor-pointer items-center gap-2 text-[11.5px]"
                      >
                        <input
                          type="checkbox"
                          checked={candidateBottomIds.includes(item.id)}
                          onChange={() =>
                            toggleIdInList(item.id, setCandidateBottomIds)
                          }
                          className="accent-[var(--adm-text)]"
                        />
                        <span title={item.title} className="truncate">
                          {item.title}
                        </span>
                      </label>
                    ))}
                  </div>
                  <PaginationBar
                    compact
                    page={bottomCandidatesPag.page}
                    pageSize={bottomCandidatesPag.pageSize}
                    totalItems={bottomCandidatesPag.totalItems}
                    onPageChange={bottomCandidatesPag.setPage}
                    onPageSizeChange={bottomCandidatesPag.setPageSize}
                    pageSizeOptions={bottomCandidatesPag.pageSizeOptions}
                    itemLabel="mẫu"
                    className="mt-2 rounded-xl"
                  />
                </div>
              </>
            )}

            <div className={`rounded-2xl border p-3 ${subtleCls}`}>
              <p className="text-xs font-semibold">
                Áo khoác phối chéo ({candidateOuterwearIds.length})
              </p>
              <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto pr-1">
                {outerwearCandidatesPag.paginatedItems.map((item) => (
                  <label
                    key={item.id}
                    className="flex cursor-pointer items-center gap-2 text-[11.5px]"
                  >
                    <input
                      type="checkbox"
                      checked={candidateOuterwearIds.includes(item.id)}
                      onChange={() =>
                        toggleIdInList(item.id, setCandidateOuterwearIds)
                      }
                      className="accent-[var(--adm-text)]"
                    />
                    <span title={item.title} className="truncate">
                      {item.title}
                    </span>
                  </label>
                ))}
              </div>
              <PaginationBar
                compact
                page={outerwearCandidatesPag.page}
                pageSize={outerwearCandidatesPag.pageSize}
                totalItems={outerwearCandidatesPag.totalItems}
                onPageChange={outerwearCandidatesPag.setPage}
                onPageSizeChange={outerwearCandidatesPag.setPageSize}
                pageSizeOptions={outerwearCandidatesPag.pageSizeOptions}
                itemLabel="mẫu"
                className="mt-2 rounded-xl"
              />
            </div>
          </div>

          {/* Pre-Run Matrix Telemetry Summary */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className={`rounded-2xl border p-3.5 ${subtleCls}`}>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Tổng tổ hợp hợp lệ
              </p>
              <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
                {matrixPreview.totalValidCombos}
              </p>
              {matrixPreview.cappedByLimit ? (
                <p className="mt-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                  Đã giới hạn từ {matrixPreview.rawTotalCombos} xuống trần{' '}
                  {matrixPreview.maxCombosLimit}
                </p>
              ) : null}
            </div>

            <div className={`rounded-2xl border p-3.5 ${subtleCls}`}>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Đã có sẵn ảnh kết xuất
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-emerald-600 tabular-nums dark:text-emerald-300">
                {matrixPreview.alreadyCachedCount}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[var(--adm-text-muted)]">
                Tự động bỏ qua không chạy lại
              </p>
            </div>

            <div className={`rounded-2xl border p-3.5 ${subtleCls}`}>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Tổ hợp mới cần kết xuất
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-[var(--adm-text)] tabular-nums">
                {matrixPreview.newQueueCount}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[var(--adm-text-muted)]">
                Tự nhường máy chủ khi có khách đang thử đồ
              </p>
            </div>
          </div>
        </div>
      </AdminModalShell>

      {/* Drawer 2: Quick Edit Hotspot & Back Image */}
      <AdminModalShell
        open={Boolean(editingCombo)}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        ariaLabel="Sửa nhanh điểm chạm và ảnh mặt sau tổ hợp"
        title="Sửa nhanh điểm chạm & ảnh mặt sau"
        onClose={() => setEditingCombo(null)}
        onConfirm={() => void handleSaveComboEdit()}
        submitLabel="Lưu điểm chạm & mặt sau"
        submittingLabel="Đang lưu..."
        submitting={savingComboEdit}
      >
        {editingCombo ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div
              ref={comboStageRef}
              className="relative mx-auto aspect-[3/4] w-full max-w-[300px] select-none overflow-hidden rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] touch-none"
            >
              <img
                src={resolveStudioAssetUrl(editingCombo.frontImageUrl)}
                alt="Ảnh tổ hợp"
                className="pointer-events-none h-full w-full object-cover"
              />
              {editComboHotspots.map((pin, idx) => (
                <button
                  key={`${pin.slot}-${pin.productId}`}
                  type="button"
                  onPointerDown={(ev) => {
                    ev.stopPropagation();
                    ev.currentTarget.setPointerCapture(ev.pointerId);
                    setDraggingComboPinIdx(idx);
                    handleComboPinDrag(idx, ev.clientX, ev.clientY);
                  }}
                  onPointerMove={(ev) => {
                    if (draggingComboPinIdx !== idx) return;
                    handleComboPinDrag(idx, ev.clientX, ev.clientY);
                  }}
                  onPointerUp={(ev) => {
                    if (draggingComboPinIdx !== idx) return;
                    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
                      ev.currentTarget.releasePointerCapture(ev.pointerId);
                    }
                    setDraggingComboPinIdx(null);
                  }}
                  style={{ left: `${pin.pinXPct}%`, top: `${pin.pinYPct}%` }}
                  className="absolute z-20 flex -translate-x-1/2 -translate-y-1/2 cursor-grab items-center gap-1 rounded-full border border-white/40 bg-[#111214]/90 px-2 py-0.5 text-[10px] font-semibold text-[#F4F4F5]"
                >
                  <span className="text-[#F4F4F5]">◉</span>
                  <span className="max-w-[90px] truncate">{pin.labelVi}</span>
                </button>
              ))}
            </div>

            <div className="space-y-4">
              <StudioAssetDropzone
                label="Ảnh mặt sau bộ phối"
                assetPurpose="lookbook_preset_back"
                value={editComboBackUrl}
                onChange={(url) => setEditComboBackUrl(url)}
                onClear={() => setEditComboBackUrl(null)}
                darkMode={darkMode}
                compact
              />

              <div className="space-y-1.5 text-xs">
                <p className="font-semibold">
                  Tọa độ điểm chạm ({editComboHotspots.length})
                </p>
                {editComboHotspots.map((pin) => (
                  <div
                    key={`${pin.slot}-${pin.productId}`}
                    className="flex items-center justify-between rounded-xl border border-[var(--adm-border)] px-3 py-1.5 font-mono text-[11px] tabular-nums"
                  >
                    <span className="truncate">{pin.labelVi}</span>
                    <span>
                      {pin.pinXPct.toFixed(1)}%, {pin.pinYPct.toFixed(1)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* Drawer 3: Promote Combo to Lookbook Preset */}
      <AdminModalShell
        open={Boolean(promotingCombo)}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        ariaLabel="Tạo bộ phối Lookbook từ tổ hợp này"
        title="Tạo bộ phối Lookbook mẫu sẵn"
        error={promoteError}
        onClose={() => setPromotingCombo(null)}
        onConfirm={() => void handleConfirmPromote()}
        submitLabel="Xác nhận tạo bộ Lookbook"
        submittingLabel="Đang xử lý..."
        submitting={promotingLoading}
      >
        <div className="space-y-3">
          <label className="block text-xs">
            <span className="mb-1 block font-semibold">
              Tên bộ phối Lookbook *
            </span>
            <input
              type="text"
              value={promoteTitleVi}
              onChange={(ev) => setPromoteTitleVi(ev.target.value)}
              placeholder="VD: Set Phối Công Sở Nam Tối Giản"
              className={inputCls}
            />
          </label>

          <label className="block text-xs">
            <span className="mb-1 block font-semibold">Dịp mặc *</span>
            <select
              value={promoteOccasion}
              onChange={(ev) =>
                setPromoteOccasion(ev.target.value as OutfitOccasion)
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

          <label className="block text-xs">
            <span className="mb-1 block font-semibold">
              Mô tả ngắn (tùy chọn)
            </span>
            <input
              type="text"
              value={promoteSubtitleVi}
              onChange={(ev) => setPromoteSubtitleVi(ev.target.value)}
              placeholder="Tổ hợp được khách hàng thử nhiều nhất tuần này."
              className={inputCls}
            />
          </label>

          <label className="inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={promotePublishImmediately}
              onChange={(ev) =>
                setPromotePublishImmediately(ev.target.checked)
              }
              className="accent-[var(--adm-text)]"
            />
            <span>
              Kiểm duyệt &amp; hiển thị ngay trên cửa hàng
            </span>
          </label>
        </div>
      </AdminModalShell>
    </div>
  );
}
