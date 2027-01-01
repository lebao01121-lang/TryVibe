'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Role,
  SupplierPayableStatus,
  canReadCostPrice,
  formatRoleLabelVi,
  type GoodsReceiptDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch, extractList, getAdminSession } from '@/lib/api-client';
import { InboundApVietQrPanel } from './procurement/InboundApVietQrPanel';
import { InboundGrnRtvPanel } from './procurement/InboundGrnRtvPanel';
import { InboundPoQuickGrnPanel } from './procurement/InboundPoQuickGrnPanel';
import { SuppliersKycCatalogPanel } from './procurement/SuppliersKycCatalogPanel';
import type {
  ExtendedPayable,
  ExtendedPurchaseOrder,
  ExtendedSupplier,
} from './procurement/procurement-utils';

export interface ProcurementTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  onRefreshOverview?: () => void;
}

type ProcurementSubTab =
  | 'PO_QUICK_GRN'
  | 'GRN_RTV'
  | 'AP_VIETQR'
  | 'SUPPLIERS_MOQ_SLA';

export function ProcurementTab({
  roles,
  onRefreshOverview,
}: ProcurementTabProps) {
  const effectiveRoles = useMemo<readonly Role[]>(
    () =>
      roles && roles.length > 0
        ? roles
        : (getAdminSession()?.user.roles ?? []),
    [roles],
  );
  const showCostData = canReadCostPrice(effectiveRoles);

  const [activeSubTab, setActiveSubTab] =
    useState<ProcurementSubTab>('PO_QUICK_GRN');
  const [preselectedGrnPoId, setPreselectedGrnPoId] = useState<
    string | undefined
  >(undefined);

  const [suppliers, setSuppliers] = useState<ExtendedSupplier[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<ExtendedPurchaseOrder[]>(
    [],
  );
  const [goodsReceipts, setGoodsReceipts] = useState<GoodsReceiptDTO[]>([]);
  const [payables, setPayables] = useState<ExtendedPayable[]>([]);
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);
  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [supRes, poRes, grnRes, payRes, stockRes, whRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/suppliers'),
      adminFetch<unknown>('/api/v1/admin/procurement/purchase-orders'),
      adminFetch<unknown>('/api/v1/admin/procurement/goods-receipts'),
      adminFetch<unknown>('/api/v1/admin/procurement/payables'),
      adminFetch<unknown>('/api/v1/admin/inventory/stock-levels'),
      adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
    ]);

    if (supRes.ok) {
      setSuppliers(
        extractList<ExtendedSupplier>(supRes.data, [
          'items',
          'suppliers',
          'list',
        ]),
      );
    }
    if (poRes.ok) {
      setPurchaseOrders(
        extractList<ExtendedPurchaseOrder>(poRes.data, [
          'items',
          'purchaseOrders',
          'list',
        ]),
      );
    }
    if (grnRes.ok) {
      setGoodsReceipts(
        extractList<GoodsReceiptDTO>(grnRes.data, [
          'items',
          'goodsReceipts',
          'list',
        ]),
      );
    }
    if (payRes.ok) {
      setPayables(
        extractList<ExtendedPayable>(payRes.data, ['items', 'payables', 'list']),
      );
    }
    if (stockRes.ok) {
      setStockLevels(
        extractList<StockLevelAdminDto>(stockRes.data, [
          'items',
          'stockLevels',
          'list',
        ]),
      );
    }
    if (whRes.ok) {
      setWarehouses(
        extractList<WarehouseDto>(whRes.data, ['items', 'warehouses', 'list']),
      );
    }

    if (!poRes.ok && !supRes.ok) {
      setError(
        poRes.error?.message ||
          `Chưa thể tải dữ liệu Nhập Hàng Nội Bộ. Kiểm tra quyền ${formatRoleLabelVi(Role.WAREHOUSE_MANAGER)} / ${formatRoleLabelVi(Role.SUPER_ADMIN)}.`,
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const uniqueSkus = useMemo(() => {
    const seen = new Map<string, StockLevelAdminDto>();
    for (const row of stockLevels) {
      if (!seen.has(row.skuId)) seen.set(row.skuId, row);
    }
    return Array.from(seen.values());
  }, [stockLevels]);

  const unpaidTotalVnd = useMemo(
    () =>
      payables
        .filter((p) => p.status !== SupplierPayableStatus.PAID)
        .reduce(
          (sum, p) => sum + (p.balanceDueVnd ?? p.amountPayableVnd),
          0,
        ),
    [payables],
  );
  const payableTotalVnd = useMemo(
    () => payables.reduce((sum, p) => sum + p.amountPayableVnd, 0),
    [payables],
  );
  // floor: never show 100% while something is still owed
  const settledPct = Math.floor((1 - unpaidTotalVnd / payableTotalVnd) * 100);

  const handleRefreshAll = async () => {
    await loadAll();
    onRefreshOverview?.();
  };

  const handleJumpToGrn = (poId: string) => {
    setPreselectedGrnPoId(poId);
    setActiveSubTab('GRN_RTV');
  };

  return (
    <div data-testid="procurement-tab" className="space-y-6">
      {/* Header & 4 Practical Internal-Led Inbound ERP Sub-Tabs */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Internal-Led Inbound ERP (v9.0) · Planned PO / Zalo PDF &amp; Quick
              GRN → GRN / RTV → Đối Soát 2 Chế Độ &amp; VietQR
            </p>
            <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Quản Trị Nhập Hàng &amp; Xưởng Cung Ứng (
              <AnimatedTelemetryNumber value={purchaseOrders.length} /> PO ·{' '}
              <AnimatedTelemetryNumber value={suppliers.length} /> Xưởng/NCC)
            </h2>
            {showCostData ? (
              <p className="mt-1 text-xs text-[#7A6A5B]">
                Công nợ xưởng còn phải thanh toán:{' '}
                <strong className="font-mono text-[#8A672C]">
                  <AnimatedTelemetryNumber value={unpaidTotalVnd} format="vnd" />
                </strong>
              </p>
            ) : null}
            {showCostData && payableTotalVnd > 0 ? (
              <LiveStreamProgressBar
                percent={settledPct}
                tone="emerald"
                height="xs"
                label="Đã tất toán"
                rightText={`${settledPct}%`}
                ariaLabel="Tỷ lệ đã tất toán công nợ xưởng"
                className="mt-2 max-w-xs text-[#7A6A5B]"
              />
            ) : null}
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={() => void handleRefreshAll()}
            className="rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-4 py-2 text-xs text-[#1C1410] hover:bg-[#F4EBDA] disabled:opacity-50"
          >
            {loading ? 'Đang tải...' : 'Làm mới Nhập Hàng'}
          </button>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-4 py-3 text-xs text-[#8B2E2E]"
          >
            {error}
          </p>
        ) : null}

        {/* 4 Practical Internal-Led Inbound Sub-Tabs */}
        <div
          role="tablist"
          aria-label="Phân hệ Nhập Hàng Nội Bộ 4 bước"
          className="mt-5 inline-flex flex-wrap gap-1.5 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-1"
        >
          {(
            [
              [
                'PO_QUICK_GRN',
                `1. Đặt Hàng (PO) & Nhập Nhanh (Quick GRN) (${purchaseOrders.length})`,
              ],
              [
                'GRN_RTV',
                `2. Kiểm Nhận Kho (GRN) & Trả Lỗi (RTV) (${goodsReceipts.length})`,
              ],
              [
                'AP_VIETQR',
                `3. Công Nợ 2 Chế Độ (VAT / Hộ KD) & VietQR (${payables.length})`,
              ],
              [
                'SUPPLIERS_MOQ_SLA',
                `4. Danh Bạ Xưởng/NCC, Giá MOQ & SLA (${suppliers.length})`,
              ],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeSubTab === key}
              data-testid={`procurement-tab-btn-${key.toLowerCase()}`}
              onClick={() => setActiveSubTab(key)}
              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors ${
                activeSubTab === key
                  ? 'bg-[#1C1410] text-[#EBCF8F] shadow-sm'
                  : 'text-[#5C4B41] hover:text-[#1C1410]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {activeSubTab === 'PO_QUICK_GRN' ? (
        <InboundPoQuickGrnPanel
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          warehouses={warehouses}
          uniqueSkus={uniqueSkus}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
          onJumpToGrnForPo={handleJumpToGrn}
        />
      ) : null}

      {activeSubTab === 'GRN_RTV' ? (
        <InboundGrnRtvPanel
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          goodsReceipts={goodsReceipts}
          warehouses={warehouses}
          uniqueSkus={uniqueSkus}
          preselectedPoId={preselectedGrnPoId}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
        />
      ) : null}

      {activeSubTab === 'AP_VIETQR' ? (
        <InboundApVietQrPanel
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          payables={payables}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
        />
      ) : null}

      {activeSubTab === 'SUPPLIERS_MOQ_SLA' ? (
        <SuppliersKycCatalogPanel
          suppliers={suppliers}
          uniqueSkus={uniqueSkus}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
        />
      ) : null}
    </div>
  );
}
