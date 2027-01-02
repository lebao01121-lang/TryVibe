'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  KolKpiContractStatus,
  KolKpiScopeType,
  type KolAffiliateDto,
  type KolProductKpiContractDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { LiveStreamProgressBar } from '@atelier/motion-kit';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { formatDateTimeVi, formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { adminFetch } from '@/lib/api-client';
import type { AffiliateReferralNotifyPayload } from '../AffiliateReferralTab';
import {
  KOL_KPI_SCOPE_LABEL_VI,
  KOL_KPI_STATUS_LABEL_VI,
  buildProductVisualMap,
  computeKpiContractProgress,
} from './kol-affiliate-helpers';

export interface CampaignOptionLite {
  id: string;
  name: string;
}

export interface KolKpiContractsPanelProps {
  contracts: readonly KolProductKpiContractDto[];
  affiliates: readonly KolAffiliateDto[];
  products: readonly ProductSpuDto[];
  campaigns: readonly CampaignOptionLite[];
  canManage: boolean;
  darkMode: boolean;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (payload: AffiliateReferralNotifyPayload) => void;
}

interface MilestoneTierDraft {
  targetSoldQty: string;
  bonusVnd: string;
  labelVi: string;
}

const DEFAULT_MILESTONES: MilestoneTierDraft[] = [
  { targetSoldQty: '100', bonusVnd: '2000000', labelVi: 'Đạt mốc 100 chiếc giao thành công' },
  { targetSoldQty: '500', bonusVnd: '10000000', labelVi: 'Đạt mốc 500 chiếc giao thành công' },
];

export function KolKpiContractsPanel({
  contracts,
  affiliates,
  products,
  campaigns,
  canManage,
  darkMode,
  loading,
  onRefresh,
  onNotify,
}: KolKpiContractsPanelProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'FRAUD_HOLD' | KolKpiContractStatus>('ALL');
  const [affiliateFilter, setAffiliateFilter] = useState('ALL');
  const [reconciling, setReconciling] = useState(false);
  const [updatingContractId, setUpdatingContractId] = useState<string | null>(null);

  // Create KPI Contract Slide-Over Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formAffiliateId, setFormAffiliateId] = useState('');
  const [formCampaignId, setFormCampaignId] = useState('');
  const [formTitleVi, setFormTitleVi] = useState('');
  const [formScopeType, setFormScopeType] = useState<KolKpiScopeType>(KolKpiScopeType.PRODUCT);
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [formCategorySlug, setFormCategorySlug] = useState('');
  const [formEscrowDays, setFormEscrowDays] = useState('14');
  const [formStartsAt, setFormStartsAt] = useState('');
  const [formEndsAt, setFormEndsAt] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [milestones, setMilestones] = useState<MilestoneTierDraft[]>(DEFAULT_MILESTONES);

  const productVisualMap = useMemo(() => buildProductVisualMap(products), [products]);

  const affiliateById = useMemo(() => {
    const map = new Map<string, KolAffiliateDto>();
    for (const a of affiliates) map.set(a.id, a);
    return map;
  }, [affiliates]);

  const categoryOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const item of productVisualMap.values()) {
      if (item.categorySlug) {
        seen.set(item.categorySlug, item.categoryName || item.categorySlug);
      }
    }
    return Array.from(seen.entries()).map(([slug, name]) => ({ slug, name }));
  }, [productVisualMap]);

  const filteredProductsForPicker = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    const all = Array.from(productVisualMap.values());
    if (!q) return all;
    return all.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        (p.categoryName ?? '').toLowerCase().includes(q),
    );
  }, [productSearch, productVisualMap]);

  const pickerProductsPag = usePagination(filteredProductsForPicker, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [productSearch, drawerOpen],
  });

  const filteredContracts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return contracts.filter((c) => {
      if (affiliateFilter !== 'ALL' && c.affiliateId !== affiliateFilter) return false;
      if (statusFilter === 'FRAUD_HOLD' && !c.fraudHold) return false;
      if (
        statusFilter !== 'ALL' &&
        statusFilter !== 'FRAUD_HOLD' &&
        c.status !== statusFilter
      ) {
        return false;
      }
      if (!q) return true;
      const aff = affiliateById.get(c.affiliateId);
      const hay = [
        c.contractCode,
        c.titleVi,
        c.affiliateCode ?? aff?.code ?? '',
        c.affiliateName ?? aff?.displayName ?? '',
        aff?.socialHandle ?? '',
        ...(c.targetProductNames ?? []),
        c.targetCategorySlug ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [contracts, affiliateFilter, statusFilter, search, affiliateById]);

  const contractsPag = usePagination(filteredContracts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [search, statusFilter, affiliateFilter],
  });

  const openCreateDrawer = () => {
    const firstAff = affiliates[0] ?? null;
    setFormAffiliateId(firstAff?.id ?? '');
    setFormCampaignId('');
    setFormTitleVi('');
    setFormScopeType(KolKpiScopeType.PRODUCT);
    setSelectedProductIds(products[0] ? [products[0].id] : []);
    setProductSearch('');
    setFormCategorySlug(categoryOptions[0]?.slug ?? '');
    setFormEscrowDays('14');
    setFormStartsAt('');
    setFormEndsAt('');
    setFormNotes('');
    setMilestones(DEFAULT_MILESTONES);
    setDrawerOpen(true);
  };

  const toggleProductSelection = (productId: string) => {
    setSelectedProductIds((prev) =>
      prev.includes(productId)
        ? prev.filter((id) => id !== productId)
        : [...prev, productId],
    );
  };

  const handleReconcile = async () => {
    if (!canManage) return;
    setReconciling(true);
    const res = await adminFetch<Record<string, unknown>>(
      '/api/v1/admin/kol-kpi-contracts/reconcile',
      { method: 'POST', body: JSON.stringify({}) },
    );
    setReconciling(false);
    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'ĐÃ ĐỐI SOÁT TIẾN ĐỘ KPI SẢN LƯỢNG',
        message:
          'Hệ thống đã cập nhật số lượng thực giao qua hạn đổi trả 14 ngày và mở khóa các mốc thưởng đủ điều kiện.',
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'ĐỐI SOÁT THẤT BẠI',
        message: res.error?.message || 'Không thể đối soát lại tiến độ KPI sản lượng.',
      });
    }
  };

  const handlePatchContract = async (
    contract: KolProductKpiContractDto,
    patch: Record<string, unknown>,
    successMsg: string,
  ) => {
    if (!canManage) return;
    setUpdatingContractId(contract.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/kol-kpi-contracts/${encodeURIComponent(contract.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    setUpdatingContractId(null);
    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'ĐÃ CẬP NHẬT HỢP ĐỒNG KPI',
        message: successMsg,
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'CẬP NHẬT THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật hợp đồng KPI sản lượng.',
      });
    }
  };

  const handleCreateContract = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    if (!formAffiliateId) {
      onNotify({
        kind: 'error',
        title: 'CHƯA CHỌN ĐỐI TÁC KOL',
        message: 'Vui lòng chọn đối tác KOL nhận giao chỉ tiêu sản lượng.',
      });
      return;
    }
    if (formTitleVi.trim().length < 2) {
      onNotify({
        kind: 'error',
        title: 'THIẾU TÊN HỢP ĐỒNG KPI',
        message: 'Vui lòng nhập tên hợp đồng giao KPI tối thiểu 2 ký tự.',
      });
      return;
    }
    if (formScopeType === KolKpiScopeType.PRODUCT && selectedProductIds.length === 0) {
      onNotify({
        kind: 'error',
        title: 'CHƯA CHỌN SẢN PHẨM GIAO KPI',
        message: 'Vui lòng tích chọn ít nhất 1 sản phẩm từ danh mục cửa hàng.',
      });
      return;
    }
    if (formScopeType === KolKpiScopeType.CATEGORY && !formCategorySlug.trim()) {
      onNotify({
        kind: 'error',
        title: 'CHƯA CHỌN NHÓM DANH MỤC',
        message: 'Vui lòng chọn nhóm danh mục sản phẩm áp dụng KPI.',
      });
      return;
    }

    const parsedMilestones = milestones
      .map((m, idx) => {
        const qty = Math.max(0, Math.round(Number(m.targetSoldQty || 0)));
        const bonus = Math.max(0, Math.round(Number(m.bonusVnd || 0)));
        return {
          tierOrder: idx + 1,
          targetSoldQty: qty,
          bonusVnd: bonus,
          labelVi:
            m.labelVi.trim() ||
            `Đạt mốc ${qty.toLocaleString('vi-VN')} chiếc giao thành công`,
        };
      })
      .filter((m) => m.targetSoldQty > 0)
      .sort((a, b) => a.targetSoldQty - b.targetSoldQty)
      .map((m, idx) => ({ ...m, tierOrder: idx + 1 }));

    if (parsedMilestones.length === 0) {
      onNotify({
        kind: 'error',
        title: 'THIẾU BẬC THƯỞNG SẢN LƯỢNG',
        message: 'Cần cấu hình ít nhất 1 mốc số lượng mục tiêu lớn hơn 0 chiếc.',
      });
      return;
    }

    const targetProductNames =
      formScopeType === KolKpiScopeType.PRODUCT
        ? selectedProductIds
            .map((id) => productVisualMap.get(id)?.name)
            .filter((n): n is string => Boolean(n))
        : [];

    setSaving(true);
    const res = await adminFetch<KolProductKpiContractDto>(
      '/api/v1/admin/kol-kpi-contracts',
      {
        method: 'POST',
        body: JSON.stringify({
          affiliateId: formAffiliateId,
          campaignId: formCampaignId || null,
          titleVi: formTitleVi.trim(),
          scopeType: formScopeType,
          targetProductIds:
            formScopeType === KolKpiScopeType.PRODUCT ? selectedProductIds : [],
          targetProductNames,
          targetCategorySlug:
            formScopeType === KolKpiScopeType.CATEGORY
              ? formCategorySlug.trim()
              : null,
          milestones: parsedMilestones,
          returnEscrowDays: Math.min(
            60,
            Math.max(0, Math.round(Number(formEscrowDays || 14))),
          ),
          startsAt: formStartsAt ? new Date(formStartsAt).toISOString() : undefined,
          endsAt: formEndsAt ? new Date(formEndsAt).toISOString() : null,
          notes: formNotes.trim() || null,
        }),
      },
    );
    setSaving(false);

    if (res.ok) {
      setDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: 'ĐÃ GIAO HỢP ĐỒNG KPI SẢN LƯỢNG',
        message: `Hợp đồng "${formTitleVi.trim()}" đã kích hoạt theo dõi tự động từ đơn sàn, mã giảm giá và đường dẫn giới thiệu.`,
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU HỢP ĐỒNG KPI THẤT BẠI',
        message: res.error?.message || 'Không thể lưu hợp đồng KPI sản lượng.',
      });
    }
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  return (
    <div data-testid="kol-kpi-contracts-panel" className="space-y-4">
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div>
            <h3 className="text-base font-semibold">
              Hợp đồng giao KPI sản lượng bán thực ({filteredContracts.length}/{contracts.length})
            </h3>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Chỉ tính sản lượng đơn đã giao thành công, vượt qua thời hạn giữ đối soát đổi trả (mặc định 14 ngày) và tự động trừ đơn hủy / hoàn COD / đổi trả.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canManage ? (
              <>
                <button
                  type="button"
                  data-testid="kol-kpi-reconcile-btn"
                  disabled={reconciling}
                  onClick={() => void handleReconcile()}
                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold transition hover:border-[var(--adm-text)] disabled:opacity-50"
                >
                  {reconciling ? 'Đang đối soát...' : 'Đối soát lại tiến độ'}
                </button>
                <button
                  type="button"
                  data-testid="kol-kpi-open-create-drawer-btn"
                  onClick={openCreateDrawer}
                  className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
                >
                  + Giao KPI sản lượng mới
                </button>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              data-testid="kol-kpi-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm mã hợp đồng, tên KOL, sản phẩm..."
              className={`w-60 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            />
            <select
              aria-label="Lọc hợp đồng KPI theo đối tác KOL"
              value={affiliateFilter}
              onChange={(e) => setAffiliateFilter(e.target.value)}
              className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Tất cả đối tác KOL</option>
              {affiliates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} · {a.displayName}
                </option>
              ))}
            </select>
          </div>
          <div className="inline-flex flex-wrap gap-1">
            {(
              [
                ['ALL', 'Tất cả'],
                [KolKpiContractStatus.ACTIVE, 'Đang hiệu lực'],
                ['FRAUD_HOLD', 'Cảnh báo đơn trùng'],
                [KolKpiContractStatus.PAUSED, 'Tạm dừng'],
                [KolKpiContractStatus.COMPLETED, 'Đã hoàn tất'],
              ] as const
            ).map(([st, label]) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  statusFilter === st
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}>
              <tr>
                <th className="px-4 py-3">Đối tác KOL &amp; Kênh</th>
                <th className="px-3 py-3">Sản phẩm / Phạm vi giao KPI</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Đang chờ qua hạn đổi trả
                </th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Hủy / Hoàn COD / Đổi trả
                </th>
                <th className="px-3 py-3">Sản lượng thực đạt / Mốc KPI</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Thưởng KPI mở khóa
                </th>
                <th className="whitespace-nowrap px-4 py-3 text-right">
                  Trạng thái &amp; Kiểm soát
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {filteredContracts.length === 0 ? (
                <tr>
                  <td colSpan={7} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có hợp đồng KPI sản lượng nào. Nhấn &ldquo;+ Giao KPI sản lượng mới&rdquo; để bắt đầu giao chỉ tiêu sản phẩm cho KOL.
                  </td>
                </tr>
              ) : (
                contractsPag.paginatedItems.map((c) => {
                  const aff = affiliateById.get(c.affiliateId);
                  const kolName = c.affiliateName || aff?.displayName || 'Đối tác KOL';
                  const kolCode = c.affiliateCode || aff?.code || '';
                  const progress = computeKpiContractProgress(c);
                  const firstProdId = c.targetProductIds?.[0];
                  const firstProdVisual = firstProdId
                    ? productVisualMap.get(firstProdId)
                    : undefined;
                  const productLabel =
                    c.scopeType === KolKpiScopeType.PRODUCT
                      ? (c.targetProductNames?.length
                          ? c.targetProductNames
                          : c.targetProductIds.map(
                              (id) => productVisualMap.get(id)?.name || 'Sản phẩm kệ hàng',
                            )
                        ).join(', ')
                      : c.scopeType === KolKpiScopeType.CATEGORY
                        ? `Danh mục: ${c.targetCategorySlug || 'Thời trang'}`
                        : 'Toàn bộ kệ hàng TryVibe';

                  return (
                    <tr
                      key={c.id}
                      className={
                        c.fraudHold
                          ? 'bg-rose-500/8 hover:bg-rose-500/12'
                          : 'hover:bg-[var(--adm-surface-subtle)]'
                      }
                    >
                      {/* 1. Đối tác KOL & Kênh */}
                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[var(--adm-surface)]">
                            {kolCode || c.contractCode}
                          </span>
                          <span className={`font-mono text-[10px] ${mutedCls}`}>
                            #{c.contractCode}
                          </span>
                        </div>
                        <p
                          className="mt-1 max-w-[190px] truncate font-semibold"
                          title={kolName}
                        >
                          {kolName}
                        </p>
                        <p className={`max-w-[190px] truncate text-[10.5px] ${mutedCls}`}>
                          {aff?.socialHandle
                            ? `@${aff.socialHandle.replace(/^@/, '')}`
                            : 'Kênh đối tác'}
                        </p>
                      </td>

                      {/* 2. Sản phẩm / Phạm vi giao KPI */}
                      <td className="px-3 py-3 align-top">
                        <div className="flex items-start gap-2.5">
                          {firstProdVisual?.thumbnailUrl ? (
                            <img
                              src={firstProdVisual.thumbnailUrl}
                              alt={firstProdVisual.name}
                              loading="lazy"
                              className="h-11 w-9 shrink-0 rounded-lg border border-[var(--adm-border)] object-cover"
                            />
                          ) : (
                            <div className="flex h-11 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                className={`h-4 w-4 ${mutedCls}`}
                              >
                                <path d="M9 4.5a3 3 0 0 0 6 0l4.5 2.5-2 3.5-2.5-1V19a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V9.5l-2.5 1-2-3.5L9 4.5Z" />
                              </svg>
                            </div>
                          )}
                          <div className="min-w-0">
                            <p
                              className="max-w-[220px] truncate font-semibold"
                              title={c.titleVi}
                            >
                              {c.titleVi}
                            </p>
                            <p
                              className={`mt-0.5 max-w-[220px] truncate text-[11px] ${mutedCls}`}
                              title={productLabel}
                            >
                              {productLabel}
                            </p>
                            <span className="mt-1 inline-block whitespace-nowrap rounded-full border border-[var(--adm-border)] px-2 py-0.5 text-[10px] font-medium">
                              {KOL_KPI_SCOPE_LABEL_VI[c.scopeType] ?? c.scopeType} · Giữ{' '}
                              {c.returnEscrowDays} ngày đổi trả
                            </span>
                          </div>
                        </div>
                      </td>

                      {/* 3. Đang chờ qua hạn đổi trả */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top tabular-nums">
                        <span
                          title={`Số chiếc đang giao hoặc đang trong ${c.returnEscrowDays} ngày chờ qua hạn đổi trả`}
                          className="inline-block whitespace-nowrap rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-800 dark:text-amber-300"
                        >
                          {c.pendingEscrowQty.toLocaleString('vi-VN')} chiếc
                        </span>
                        <p className={`mt-1 text-[10px] ${mutedCls}`}>
                          Chờ giao &amp; qua {c.returnEscrowDays} ngày
                        </p>
                      </td>

                      {/* 4. Hủy / Hoàn COD / Đổi trả */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <span className="font-semibold text-rose-600 dark:text-rose-300">
                          -{c.cancelledOrRmaQty.toLocaleString('vi-VN')} chiếc
                        </span>
                        <p className={`mt-1 font-sans text-[10px] ${mutedCls}`}>
                          Đã loại trừ tự động
                        </p>
                      </td>

                      {/* 5. Sản lượng thực đạt / Mốc KPI */}
                      <td className="min-w-[220px] px-3 py-3 align-top">
                        <LiveStreamProgressBar
                          percent={progress.percent}
                          tone={c.fraudHold ? 'crimson' : progress.percent >= 100 ? 'emerald' : 'gold'}
                          height="xs"
                          isDark={darkMode}
                          label={`${progress.qualifiedQty.toLocaleString('vi-VN')} / ${progress.activeTargetQty.toLocaleString('vi-VN')} chiếc`}
                          rightText={`${progress.percent}%`}
                        />
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {(c.milestones ?? []).map((tier) => {
                            const unlocked = (c.unlockedTiers ?? []).includes(tier.tierOrder);
                            return (
                              <span
                                key={tier.tierOrder}
                                title={tier.labelVi}
                                className={`whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                                  unlocked
                                    ? 'border-emerald-500/45 bg-emerald-500/12 font-semibold text-emerald-700 dark:text-emerald-300'
                                    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                }`}
                              >
                                Mốc {tier.targetSoldQty.toLocaleString('vi-VN')} chiếc →{' '}
                                {FORMAT_VND(tier.bonusVnd)}
                              </span>
                            );
                          })}
                        </div>
                      </td>

                      {/* 6. Thưởng KPI mở khóa */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p className="font-bold text-emerald-600 dark:text-emerald-300">
                          {FORMAT_VND(c.unlockedBonusVnd)}
                        </p>
                        <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                          Đã quyết toán: {FORMAT_VND(c.settledBonusVnd)}
                        </p>
                        <p className={`mt-0.5 font-sans text-[10px] ${mutedCls}`}>
                          {c.endsAt
                            ? `Hạn: ${formatDateTimeVi(c.endsAt, { variant: 'dateOnly' })}`
                            : 'Không giới hạn kỳ'}
                        </p>
                      </td>

                      {/* 7. Trạng thái & Kiểm soát */}
                      <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                        <div className="flex flex-col items-end gap-1.5">
                          {c.fraudHold ? (
                            <span
                              data-testid={`kol-kpi-fraud-badge-${c.id}`}
                              title={
                                c.fraudHoldReasonVi ||
                                'Phát hiện cụm đơn lặp bất thường từ cùng một người mua — Tạm khóa mở thưởng chờ quản trị kiểm duyệt'
                              }
                              className="inline-block whitespace-nowrap rounded-full border border-rose-500/50 bg-rose-500/15 px-2.5 py-0.5 text-[10.5px] font-bold text-rose-700 dark:text-rose-300"
                            >
                              Cảnh báo đơn trùng bất thường
                            </span>
                          ) : (
                            <span
                              className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                                c.status === KolKpiContractStatus.ACTIVE
                                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : c.status === KolKpiContractStatus.COMPLETED
                                    ? 'border-blue-500/45 bg-blue-500/12 text-blue-700 dark:text-blue-300'
                                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                              }`}
                            >
                              {KOL_KPI_STATUS_LABEL_VI[c.status] ?? c.status}
                            </span>
                          )}

                          {canManage ? (
                            <div className="flex shrink-0 items-center justify-end gap-1.5">
                              {c.fraudHold ? (
                                <button
                                  type="button"
                                  disabled={updatingContractId === c.id}
                                  onClick={() =>
                                    void handlePatchContract(
                                      c,
                                      { fraudHold: false, fraudHoldReasonVi: null },
                                      `Đã gỡ khóa cảnh báo cho hợp đồng ${c.contractCode} sau khi kiểm duyệt đơn thực.`,
                                    )
                                  }
                                  className="whitespace-nowrap rounded-lg bg-emerald-700 px-2.5 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                >
                                  Gỡ khóa cảnh báo
                                </button>
                              ) : null}
                              {c.status === KolKpiContractStatus.ACTIVE ? (
                                <button
                                  type="button"
                                  disabled={updatingContractId === c.id}
                                  onClick={() =>
                                    void handlePatchContract(
                                      c,
                                      { status: KolKpiContractStatus.PAUSED },
                                      `Đã tạm dừng hợp đồng ${c.contractCode}.`,
                                    )
                                  }
                                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] disabled:opacity-50"
                                >
                                  Tạm dừng
                                </button>
                              ) : c.status === KolKpiContractStatus.PAUSED ? (
                                <button
                                  type="button"
                                  disabled={updatingContractId === c.id}
                                  onClick={() =>
                                    void handlePatchContract(
                                      c,
                                      { status: KolKpiContractStatus.ACTIVE },
                                      `Đã kích hoạt lại hợp đồng ${c.contractCode}.`,
                                    )
                                  }
                                  className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                                >
                                  Kích hoạt lại
                                </button>
                              ) : null}
                            </div>
                          ) : null}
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
          page={contractsPag.page}
          pageSize={contractsPag.pageSize}
          totalItems={contractsPag.totalItems}
          onPageChange={contractsPag.setPage}
          onPageSizeChange={contractsPag.setPageSize}
          pageSizeOptions={contractsPag.pageSizeOptions}
          itemLabel="hợp đồng KPI sản lượng"
          loading={loading}
        />
      </section>

      {/* Slide-Over Drawer: Create KOL Product Volume KPI Contract */}
      <AdminModalShell
        open={drawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        ariaLabel="Giao hợp đồng KPI sản lượng bán hàng cho KOL"
        title="Giao hợp đồng KPI sản lượng bán thực cho KOL"
        headerExtra={
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Hệ thống tự động ghi nhận sản lượng từ đơn TikTok Shop / Shopee gắn tài khoản nhà sáng tạo, mã ưu đãi riêng và đường dẫn giới thiệu của KOL; chỉ mở khóa thưởng sau khi đơn giao thành công và vượt qua hạn đổi trả.
          </p>
        }
        onClose={() => setDrawerOpen(false)}
        onSubmit={handleCreateContract}
        submitLabel="Lưu & kích hoạt hợp đồng KPI"
        submittingLabel="Đang lưu hợp đồng..."
        submitting={saving}
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Đối tác KOL nhận chỉ tiêu *
              </span>
              <select
                required
                data-testid="kol-kpi-form-affiliate"
                value={formAffiliateId}
                onChange={(e) => setFormAffiliateId(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="">— Chọn đối tác KOL —</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.displayName}
                    {a.socialHandle ? ` (@${a.socialHandle.replace(/^@/, '')})` : ''}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Chiến dịch gắn kèm (tùy chọn)
              </span>
              <select
                value={formCampaignId}
                onChange={(e) => setFormCampaignId(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="">— Áp dụng độc lập mọi chiến dịch —</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Tên hợp đồng giao KPI *
              </span>
              <input
                type="text"
                required
                data-testid="kol-kpi-form-title"
                value={formTitleVi}
                onChange={(e) => setFormTitleVi(e.target.value)}
                placeholder="VD: Thưởng mở bán Áo Sơ Mi Lụa & Quần Âu Thu Đông 2026"
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Phạm vi áp dụng sản lượng *
              </span>
              <select
                data-testid="kol-kpi-form-scope"
                value={formScopeType}
                onChange={(e) => setFormScopeType(e.target.value as KolKpiScopeType)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value={KolKpiScopeType.PRODUCT}>Sản phẩm cụ thể</option>
                <option value={KolKpiScopeType.CATEGORY}>Nhóm danh mục</option>
                <option value={KolKpiScopeType.ALL_CATALOG}>Toàn bộ kệ hàng</option>
              </select>
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Thời hạn giữ đối soát đổi trả (ngày) *
              </span>
              <input
                type="number"
                min={0}
                max={60}
                required
                data-testid="kol-kpi-form-escrow-days"
                value={formEscrowDays}
                onChange={(e) => setFormEscrowDays(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>
          </div>

          {formScopeType === KolKpiScopeType.PRODUCT ? (
            <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold">
                  Chọn sản phẩm áp dụng từ CSDL ({selectedProductIds.length} đã chọn)
                </span>
                <input
                  type="search"
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  placeholder="Tìm tên sản phẩm..."
                  aria-label="Tìm sản phẩm giao KPI"
                  className={`w-52 rounded-lg border px-2.5 py-1 text-xs outline-none ${inputCls}`}
                />
              </div>

              <div className="mt-2.5 space-y-1.5">
                {pickerProductsPag.paginatedItems.length === 0 ? (
                  <p className={`py-4 text-center text-xs ${mutedCls}`}>
                    Không tìm thấy sản phẩm phù hợp.
                  </p>
                ) : (
                  pickerProductsPag.paginatedItems.map((prod) => {
                    const checked = selectedProductIds.includes(prod.id);
                    return (
                      <label
                        key={prod.id}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-xs transition ${
                          checked
                            ? 'border-[var(--adm-text)] bg-[var(--adm-surface)]'
                            : 'border-[var(--adm-border)] bg-[var(--adm-surface)]/60'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleProductSelection(prod.id)}
                          className="h-4 w-4 shrink-0"
                        />
                        {prod.thumbnailUrl ? (
                          <img
                            src={prod.thumbnailUrl}
                            alt={prod.name}
                            loading="lazy"
                            className="h-10 w-8 shrink-0 rounded border border-[var(--adm-border)] object-cover"
                          />
                        ) : (
                          <div className="flex h-10 w-8 shrink-0 items-center justify-center rounded border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px]">
                            SP
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-semibold" title={prod.name}>
                            {prod.name}
                          </p>
                          <p className={`truncate text-[10.5px] ${mutedCls}`}>
                            {prod.categoryName || prod.slug}
                          </p>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>

              {pickerProductsPag.totalItems > 5 ? (
                <div className="mt-2 overflow-hidden rounded-xl border border-[var(--adm-border)]">
                  <PaginationBar
                    page={pickerProductsPag.page}
                    pageSize={pickerProductsPag.pageSize}
                    totalItems={pickerProductsPag.totalItems}
                    onPageChange={pickerProductsPag.setPage}
                    onPageSizeChange={pickerProductsPag.setPageSize}
                    pageSizeOptions={pickerProductsPag.pageSizeOptions}
                    itemLabel="sản phẩm"
                    compact
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {formScopeType === KolKpiScopeType.CATEGORY ? (
            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Chọn nhóm danh mục sản phẩm *
              </span>
              <select
                value={formCategorySlug}
                onChange={(e) => setFormCategorySlug(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                {categoryOptions.map((cat) => (
                  <option key={cat.slug} value={cat.slug}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {/* Multi-tier Volume Milestones */}
          <div className={`space-y-2.5 rounded-2xl border p-3.5 ${subCardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">
                Các mốc sản lượng &amp; mức thưởng thỏa thuận
              </span>
              <button
                type="button"
                onClick={() =>
                  setMilestones((prev) => [
                    ...prev,
                    {
                      targetSoldQty: '1000',
                      bonusVnd: '25000000',
                      labelVi: 'Đạt mốc 1.000 chiếc giao thành công',
                    },
                  ])
                }
                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-semibold"
              >
                + Thêm mốc thưởng
              </button>
            </div>

            {milestones.map((tier, idx) => (
              <div
                key={idx}
                className="grid gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5 sm:grid-cols-12"
              >
                <label className="block text-[11px] sm:col-span-3">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>
                    Số lượng mục tiêu (chiếc)
                  </span>
                  <input
                    type="number"
                    min={1}
                    required
                    value={tier.targetSoldQty}
                    onChange={(e) =>
                      setMilestones((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, targetSoldQty: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                  />
                </label>
                <label className="block text-[11px] sm:col-span-4">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>
                    Mức thưởng thỏa thuận (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    required
                    value={tier.bonusVnd}
                    onChange={(e) =>
                      setMilestones((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, bonusVnd: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                  />
                </label>
                <label className="block text-[11px] sm:col-span-4">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>
                    Mô tả mốc thưởng
                  </span>
                  <input
                    type="text"
                    value={tier.labelVi}
                    onChange={(e) =>
                      setMilestones((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, labelVi: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                  />
                </label>
                <div className="flex items-end justify-end sm:col-span-1">
                  {milestones.length > 1 ? (
                    <button
                      type="button"
                      aria-label={`Xóa mốc thưởng ${idx + 1}`}
                      onClick={() =>
                        setMilestones((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded-lg border border-rose-500/35 px-2 py-1.5 text-xs font-semibold text-rose-600 dark:text-rose-300"
                    >
                      Xóa
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Hiệu lực từ ngày
              </span>
              <input
                type="date"
                value={formStartsAt}
                onChange={(e) => setFormStartsAt(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>
            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Đến ngày (để trống nếu mở)
              </span>
              <input
                type="date"
                value={formEndsAt}
                onChange={(e) => setFormEndsAt(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>
            <label className="block text-xs sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Ghi chú điều khoản hợp đồng
              </span>
              <textarea
                rows={2}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                placeholder="VD: Chỉ tính đơn khách lẻ thực nhận, tự động cộng vào kỳ quyết toán cuối tháng..."
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>
          </div>
        </div>
      </AdminModalShell>
    </div>
  );
}
