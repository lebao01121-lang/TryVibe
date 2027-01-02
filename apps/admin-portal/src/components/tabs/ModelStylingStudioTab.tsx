'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  LookbookPresetStatus,
  Role,
  formatRoleLabelVi,
  type StudioModelDto,
} from '@atelier/contracts';
import {
  listCatalogProductsForStyling,
  listLookbookPresets,
  listModelOutfitCombos,
  listStudioModels,
  type AdminLookbookPresetDto,
  type AdminModelOutfitComboDto,
  type StudioCatalogProductItem,
} from '@/lib/admin-model-styling-api';
import {
  buildStorefrontLiveUrl,
  getAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';
import { emitPortalToast } from '@/components/PortalToastBanner';
import { StudioModelsAnchorsPanel } from './model-styling/StudioModelsAnchorsPanel';
import { LookbookPresetBuilderPanel } from './model-styling/LookbookPresetBuilderPanel';
import { PrebakeMatrixCombosPanel } from './model-styling/PrebakeMatrixCombosPanel';
import { canAccessModelStylingStudio } from './model-styling/model-styling-utils';

export interface ModelStylingStudioNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface ModelStylingStudioTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: ModelStylingStudioNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type StudioSubView = 'models-anchors' | 'preset-builder' | 'prebake-combos';

const SUB_VIEW_TABS: readonly {
  key: StudioSubView;
  step: string;
  label: string;
  desc: string;
}[] = [
  {
    key: 'models-anchors',
    step: '01',
    label: 'Hồ sơ Người mẫu & Điểm neo',
    desc: 'Ảnh 3:4, mặt nạ bàn tay PNG, 4 điểm neo & đồ nền mặc định',
  },
  {
    key: 'preset-builder',
    step: '02',
    label: 'Thiết kế Bộ phối Lookbook',
    desc: 'Kéo thả điểm chạm sản phẩm, 6 khe trang phục & kiểm duyệt xuất bản',
  },
  {
    key: 'prebake-combos',
    step: '03',
    label: 'Kết xuất sẵn bộ phối & Kho tổ hợp',
    desc: 'Kết xuất sẵn tự động (tự cập nhật tiến độ mỗi 6 giây) & thư viện bộ phối đã lưu',
  },
] as const;

export function ModelStylingStudioTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: ModelStylingStudioTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const allowed = canAccessModelStylingStudio(roles);

  const notify = useCallback(
    (payload: ModelStylingStudioNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [activeSubView, setActiveSubView] =
    useState<StudioSubView>('models-anchors');
  const [prebakePresetId, setPrebakePresetId] = useState<string | null>(null);

  const [models, setModels] = useState<StudioModelDto[]>([]);
  const [presets, setPresets] = useState<AdminLookbookPresetDto[]>([]);
  const [combos, setCombos] = useState<AdminModelOutfitComboDto[]>([]);
  const [products, setProducts] = useState<StudioCatalogProductItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const res = await listStudioModels(signal);
    if (res.ok && res.data) {
      setModels(res.data);
    }
    return res;
  }, []);

  const loadPresets = useCallback(async (signal?: AbortSignal) => {
    const res = await listLookbookPresets({ limit: 100 }, signal);
    if (res.ok && res.data) {
      setPresets(res.data);
    }
    return res;
  }, []);

  const loadCombos = useCallback(async (signal?: AbortSignal) => {
    const res = await listModelOutfitCombos(
      { sortBy: 'hit_count_desc', limit: 100 },
      signal,
    );
    if (res.ok && res.data) {
      setCombos(res.data);
    }
    return res;
  }, []);

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      const [modelsRes, presetsRes, combosRes, productsRes] = await Promise.all([
        listStudioModels(signal),
        listLookbookPresets({ limit: 100 }, signal),
        listModelOutfitCombos({ sortBy: 'hit_count_desc', limit: 100 }, signal),
        listCatalogProductsForStyling(signal),
      ]);

      if (signal?.aborted) return;

      const errors: string[] = [];
      if (modelsRes.ok && modelsRes.data) setModels(modelsRes.data);
      else if (modelsRes.error) errors.push(modelsRes.error.message);

      if (presetsRes.ok && presetsRes.data) setPresets(presetsRes.data);
      else if (presetsRes.error) errors.push(presetsRes.error.message);

      if (combosRes.ok && combosRes.data) setCombos(combosRes.data);
      else if (combosRes.error) errors.push(combosRes.error.message);

      if (productsRes.ok && productsRes.data) setProducts(productsRes.data);
      else if (productsRes.error) errors.push(productsRes.error.message);

      if (errors.length > 0) {
        setLoadError(errors[0] ?? 'Không thể tải dữ liệu Trạm Phối đồ Người mẫu.');
      }
      setLoading(false);
    },
    [],
  );

  useEffect(() => {
    if (!allowed) {
      setLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => {
      controller.abort();
    };
  }, [allowed, loadAll]);

  const handleJumpToPrebake = useCallback((presetId: string) => {
    setPrebakePresetId(presetId);
    setActiveSubView('prebake-combos');
  }, []);

  const handleModelsChanged = useCallback(async () => {
    await loadModels();
    onRefreshOverview?.();
  }, [loadModels, onRefreshOverview]);

  const handlePresetsChanged = useCallback(async () => {
    await Promise.all([loadPresets(), loadCombos()]);
    onRefreshOverview?.();
  }, [loadPresets, loadCombos, onRefreshOverview]);

  const handleCombosChanged = useCallback(async () => {
    await Promise.all([loadCombos(), loadPresets()]);
  }, [loadCombos, loadPresets]);

  const handlePresetPromoted = useCallback(async () => {
    await Promise.all([loadPresets(), loadCombos()]);
    onRefreshOverview?.();
  }, [loadPresets, loadCombos, onRefreshOverview]);

  const publishedPresetCount = useMemo(
    () =>
      presets.filter((p) => p.status === LookbookPresetStatus.PUBLISHED).length,
    [presets],
  );
  const verifiedComboCount = useMemo(
    () => combos.filter((c) => c.isVerified).length,
    [combos],
  );

  // Strict RBAC v9.0 defense-in-depth inside tab (SUPER_ADMIN | CATALOG_AI_OPERATOR only)
  if (!allowed) {
    return (
      <section
        role="alert"
        aria-live="assertive"
        className="mx-auto my-8 max-w-2xl rounded-2xl border border-rose-500/35 bg-rose-500/15 p-6 text-[var(--adm-text)] shadow-sm"
      >
        <div className="flex items-center gap-3">
          <span className="rounded-full bg-rose-600 px-3 py-1 text-xs font-semibold text-white">
            Không đủ quyền
          </span>
          <span className="text-xs font-semibold text-rose-700 dark:text-rose-300">
            Phân quyền quản trị · Phối đồ &amp; Lookbook
          </span>
        </div>
        <h2 className="mt-3 text-xl font-semibold">
          Vai trò {roles.map(formatRoleLabelVi).join(', ') || 'hiện tại'} không
          có quyền mở trang Phối đồ &amp; Lookbook
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-[var(--adm-text-muted)]">
          Khu vực quản lý hồ sơ người mẫu, thiết kế bộ phối Lookbook và kết xuất
          ảnh thử đồ chỉ dành cho{' '}
          <strong>{formatRoleLabelVi(Role.SUPER_ADMIN)}</strong> và{' '}
          <strong>{formatRoleLabelVi(Role.CATALOG_AI_OPERATOR)}</strong>.
        </p>
      </section>
    );
  }

  const surfaceCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const kpiCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]';

  return (
    <div data-testid="model-styling-studio-tab" className="space-y-4">
      {/* Compact 1-Line Header + Inline KPIs + Sub-view Tabs */}
      <section className={`rounded-2xl border px-4 py-3 shadow-sm ${surfaceCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight">
              Phối đồ người mẫu &amp; Bộ sưu tập Lookbook
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${kpiCls}`}>
                Người mẫu: <strong>{models.length}</strong>
              </span>
              <span className="whitespace-nowrap rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-0.5 font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
                Đang hiển thị: <strong>{publishedPresetCount}/{presets.length}</strong>
              </span>
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${kpiCls}`}>
                Tổ hợp đã duyệt: <strong>{verifiedComboCount}/{combos.length}</strong>
              </span>
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${kpiCls}`}>
                Sản phẩm sẵn sàng: <strong>{products.length}</strong>
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={buildStorefrontLiveUrl('/phoi-do')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-view-on-storefront-link"
              className="whitespace-nowrap rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-3 py-1.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              Xem Phối đồ ↗
            </a>
            <a
              href={buildStorefrontLiveUrl('/')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-view-on-storefront-home-link"
              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
            >
              Xem Trang chủ ↗
            </a>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAll()}
              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
        </div>

        {/* 3 Sub-view Navigation Tabs */}
        <div
          role="tablist"
          aria-label="Phân khu Phối đồ Người mẫu"
          className="mt-3 flex flex-wrap gap-2 border-t border-[var(--adm-border)] pt-3"
        >
          {SUB_VIEW_TABS.map((tab) => {
            const isActive = activeSubView === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                title={tab.desc}
                onClick={() => setActiveSubView(tab.key)}
                className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  isActive
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                }`}
              >
                <span className="font-mono text-[10.5px] font-bold opacity-80">
                  {tab.step}
                </span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {loadError ? (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            {loadError}
          </div>
        ) : null}
      </section>

      {/* Active Sub-view Content */}
      {activeSubView === 'models-anchors' ? (
        <StudioModelsAnchorsPanel
          models={models}
          products={products}
          darkMode={darkMode}
          onNotify={notify}
          onModelsChanged={handleModelsChanged}
        />
      ) : null}

      {activeSubView === 'preset-builder' ? (
        <LookbookPresetBuilderPanel
          models={models}
          presets={presets}
          products={products}
          darkMode={darkMode}
          onNotify={notify}
          onPresetsChanged={handlePresetsChanged}
          onJumpToPrebake={handleJumpToPrebake}
        />
      ) : null}

      {activeSubView === 'prebake-combos' ? (
        <PrebakeMatrixCombosPanel
          models={models}
          presets={presets}
          products={products}
          combos={combos}
          preselectedPresetId={prebakePresetId}
          darkMode={darkMode}
          onNotify={notify}
          onCombosChanged={handleCombosChanged}
          onPresetPromoted={handlePresetPromoted}
        />
      ) : null}
    </div>
  );
}
