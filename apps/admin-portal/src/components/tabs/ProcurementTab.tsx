'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  InboundMode,
  Role,
  SupplierPayableStatus,
  canReadCostPrice,
  formatRoleLabelVi,
  type CanonicalPoStatus,
  type CatalogSkuDirectoryItemDto,
  type GoodsReceiptDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  consumeAdminNavigateIntent,
  dispatchAdminNavigate,
  nextAdminIntentToken,
  type AdminNavigateIntentDetail,
  type AdminNavigatePoDraftSku,
} from '@/lib/admin-cross-tab-intent';
import { adminFetch, extractList, getAdminSession } from '@/lib/api-client';
import { InboundApVietQrPanel } from './procurement/InboundApVietQrPanel';
import { InboundGrnRtvPanel } from './procurement/InboundGrnRtvPanel';
import { InboundPoQuickGrnPanel } from './procurement/InboundPoQuickGrnPanel';
import { SupplierProposalsInboxDrawer } from './procurement/SupplierProposalsInboxDrawer';
import { SuppliersKycCatalogPanel } from './procurement/SuppliersKycCatalogPanel';
import {
  PROCUREMENT_5STEP_META,
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
  mergeCatalogSkusWithStockLevels,
  resolvePoCanonicalStatus,
  type ExtendedPayable,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement/procurement-utils';

export type ProcurementFocusedPage = 'INBOUND_ORDERS' | 'SUPPLIERS_PAYABLES';

export interface ProcurementTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  focusedPage?: ProcurementFocusedPage;
  onRefreshOverview?: () => void;
}

type ProcurementSubTab =
  | 'QUICK_INBOUND'
  | 'PO_QUICK_GRN'
  | 'GRN_RTV'
  | 'RTV_ONLY'
  | 'AP_VIETQR'
  | 'SUPPLIERS_MOQ_SLA';

const PIPELINE_STAGE_LABELS_VI: Record<
  (typeof PROCUREMENT_5STEP_META)[number]['id'],
  string
> = {
  STEP_1_DRAFT: 'Bản nháp đặt xưởng',
  STEP_2_SENT: 'Đã gửi Zalo xưởng',
  STEP_3_CONFIRMED: 'Xưởng đã chốt & cọc',
  STEP_4_GRN: 'Phiếu kiểm nhận kho',
  STEP_5_AP_VIETQR: 'Chờ thanh toán VietQR',
};

let pendingCrossPageApprovedJump: {
  supplierId: string;
  productId: string;
} | null = null;

export function ProcurementTab({
  roles,
  darkMode = false,
  focusedPage,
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

  const [activeSubTab, setActiveSubTab] = useState<ProcurementSubTab>(
    focusedPage === 'SUPPLIERS_PAYABLES' ? 'SUPPLIERS_MOQ_SLA' : 'PO_QUICK_GRN',
  );
  const [quickDrawerSignal, setQuickDrawerSignal] = useState(0);
  const [plannedDrawerSignal, setPlannedDrawerSignal] = useState(0);
  const [grnDrawerSignal, setGrnDrawerSignal] = useState(0);

  useEffect(() => {
    if (focusedPage === 'SUPPLIERS_PAYABLES') {
      setActiveSubTab((prev) =>
        prev === 'SUPPLIERS_MOQ_SLA' || prev === 'AP_VIETQR'
          ? prev
          : 'SUPPLIERS_MOQ_SLA',
      );
    } else if (focusedPage === 'INBOUND_ORDERS') {
      setActiveSubTab((prev) =>
        prev === 'QUICK_INBOUND' ||
        prev === 'PO_QUICK_GRN' ||
        prev === 'GRN_RTV' ||
        prev === 'RTV_ONLY'
          ? prev
          : 'PO_QUICK_GRN',
      );
    }
  }, [focusedPage]);
  const [preselectedGrnPoId, setPreselectedGrnPoId] = useState<
    string | undefined
  >(undefined);
  const [poStatusFilterFromStepper, setPoStatusFilterFromStepper] = useState<
    'ALL' | CanonicalPoStatus
  >('ALL');
  const [poPrefillDraft, setPoPrefillDraft] = useState<{
    token: number;
    warehouseCode?: string;
    skus: AdminNavigatePoDraftSku[];
  } | null>(null);
  const [poSearchExternal, setPoSearchExternal] = useState<{
    token: number;
    query: string;
  } | null>(null);
  const [rtvPrefillDraft, setRtvPrefillDraft] = useState<{
    token: number;
    warehouseCode?: string;
    skuId?: string;
    skuCode?: string;
    qty?: number;
    reason?: string;
  } | null>(null);
  const [grnSearchExternal, setGrnSearchExternal] = useState<{
    token: number;
    query: string;
  } | null>(null);
  const [focusedPayableFilter, setFocusedPayableFilter] = useState<{
    token: number;
    query: string;
    autoOpenVietQr?: boolean;
  } | null>(null);
  const lastHandledIntentTokenRef = useRef<number | null>(null);

  const [suppliers, setSuppliers] = useState<ExtendedSupplier[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<ExtendedPurchaseOrder[]>(
    [],
  );
  const [goodsReceipts, setGoodsReceipts] = useState<GoodsReceiptDTO[]>([]);
  const [payables, setPayables] = useState<ExtendedPayable[]>([]);
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [proposalsDrawerOpen, setProposalsDrawerOpen] = useState(false);
  const [pendingProposalsCount, setPendingProposalsCount] = useState(0);
  const [approvedProductJump, setApprovedProductJump] = useState<{
    token: number;
    supplierId: string;
    productId: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [supRes, poRes, grnRes, payRes, stockRes, whRes, catDir, propRes] =
      await Promise.all([
        adminFetch<unknown>('/api/v1/admin/procurement/suppliers'),
        adminFetch<unknown>('/api/v1/admin/procurement/purchase-orders'),
        adminFetch<unknown>('/api/v1/admin/procurement/goods-receipts'),
        adminFetch<unknown>('/api/v1/admin/procurement/payables'),
        adminFetch<unknown>('/api/v1/admin/inventory/stock-levels?limit=2400'),
        adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
        fetchAdminCatalogSkuDirectory(),
        adminFetch<unknown>('/api/v1/admin/procurement/proposals'),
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
    setCatalogSkus(catDir);
    if (propRes.ok && propRes.data) {
      const root = propRes.data as Record<string, unknown>;
      if (typeof root.pendingCount === 'number') {
        setPendingProposalsCount(root.pendingCount);
      } else {
        const list = extractList<Record<string, unknown>>(propRes.data, [
          'items',
          'proposals',
          'list',
        ]);
        setPendingProposalsCount(
          list.filter(
            (p) => String(p.status ?? '').toUpperCase() === 'PENDING_REVIEW',
          ).length,
        );
      }
    }

    if (!poRes.ok && !supRes.ok) {
      setError(
        poRes.error?.message ||
          `Chưa thể tải dữ liệu Nhập Hàng & Đặt Xưởng. Kiểm tra quyền ${formatRoleLabelVi(Role.WAREHOUSE_MANAGER)} / ${formatRoleLabelVi(Role.SUPER_ADMIN)}.`,
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const applyIncomingIntent = useCallback(
    (intent: AdminNavigateIntentDetail | null) => {
      if (!intent) return;
      const tok = intent.token ?? nextAdminIntentToken();
      if (lastHandledIntentTokenRef.current === tok) return;
      lastHandledIntentTokenRef.current = tok;

      if (
        intent.inboundModeTab === 'QUICK_GRN' ||
        intent.subTab === 'QUICK_INBOUND'
      ) {
        setActiveSubTab('PO_QUICK_GRN');
        setQuickDrawerSignal((n) => n + 1);
        return;
      }

      if (intent.action === 'CREATE_PO') {
        setActiveSubTab('PO_QUICK_GRN');
        setPoStatusFilterFromStepper('ALL');
        if (pendingCrossPageApprovedJump) {
          const jump = pendingCrossPageApprovedJump;
          pendingCrossPageApprovedJump = null;
          setApprovedProductJump({
            token: tok,
            supplierId: jump.supplierId,
            productId: jump.productId,
          });
        }
        if (intent.skus && intent.skus.length > 0) {
          setPoPrefillDraft({
            token: tok,
            warehouseCode: intent.warehouseCode,
            skus: intent.skus,
          });
        }
        return;
      }

      if (
        intent.action === 'CREATE_RTV' ||
        Boolean(intent.rmaCode && !intent.action)
      ) {
        setActiveSubTab('RTV_ONLY');
        setRtvPrefillDraft({
          token: tok,
          warehouseCode: intent.warehouseCode,
          skuId: intent.skuId,
          skuCode: intent.skuCode,
          qty: intent.qty,
          reason:
            intent.reason ||
            (intent.rmaCode
              ? `Trả xưởng hàng lỗi sản xuất từ phiếu ${intent.rmaCode}${intent.orderCode ? ` (${intent.orderCode})` : ''}`
              : undefined),
        });
        return;
      }

      if (intent.action === 'OPEN_AP_VIETQR' || intent.subTab === 'AP_VIETQR') {
        setActiveSubTab('AP_VIETQR');
        setFocusedPayableFilter({
          token: tok,
          query:
            intent.grnCode ||
            intent.poCode ||
            intent.poNumber ||
            intent.search ||
            '',
          autoOpenVietQr: true,
        });
        return;
      }

      if (intent.subTab === 'SUPPLIERS_MOQ_SLA') {
        setActiveSubTab('SUPPLIERS_MOQ_SLA');
        return;
      }

      if (intent.subTab === 'GRN_RTV' || intent.grnCode || intent.rtvCode) {
        setActiveSubTab(intent.rtvCode ? 'RTV_ONLY' : 'GRN_RTV');
        const q = intent.grnCode || intent.rtvCode || intent.search || '';
        if (q) setGrnSearchExternal({ token: tok, query: q });
        return;
      }

      if (
        intent.inboundModeTab === 'PLANNED_PO' ||
        intent.subTab === 'PO_QUICK_GRN' ||
        intent.poCode ||
        intent.poNumber
      ) {
        setActiveSubTab('PO_QUICK_GRN');
        setPoStatusFilterFromStepper('ALL');
        const q = intent.poCode || intent.poNumber || intent.search || '';
        if (q) setPoSearchExternal({ token: tok, query: q });
      }
    },
    [],
  );

  useEffect(() => {
    const targetTabs =
      focusedPage === 'SUPPLIERS_PAYABLES'
        ? (['suppliers-payables'] as const)
        : focusedPage === 'INBOUND_ORDERS'
          ? (['procurement'] as const)
          : (['procurement', 'suppliers-payables'] as const);

    let handledIntent = false;
    for (const tabKey of targetTabs) {
      const pending = consumeAdminNavigateIntent(tabKey);
      if (pending) {
        applyIncomingIntent(pending);
        handledIntent = true;
        break;
      }
    }
    if (
      !handledIntent &&
      focusedPage !== 'SUPPLIERS_PAYABLES' &&
      pendingCrossPageApprovedJump
    ) {
      const jump = pendingCrossPageApprovedJump;
      pendingCrossPageApprovedJump = null;
      setActiveSubTab('PO_QUICK_GRN');
      setPoStatusFilterFromStepper('ALL');
      setApprovedProductJump({
        token: nextAdminIntentToken(),
        supplierId: jump.supplierId,
        productId: jump.productId,
      });
    }
    if (typeof window === 'undefined') return undefined;
    const onNav = (event: Event) => {
      const detail = (event as CustomEvent<AdminNavigateIntentDetail>).detail;
      if (
        detail?.tab &&
        (targetTabs as readonly string[]).includes(detail.tab)
      ) {
        consumeAdminNavigateIntent(detail.tab);
        applyIncomingIntent(detail);
      }
    };
    window.addEventListener('atelier:admin-navigate', onNav);
    return () => window.removeEventListener('atelier:admin-navigate', onNav);
  }, [applyIncomingIntent, focusedPage]);

  const uniqueSkus = useMemo(
    () =>
      mergeCatalogSkusWithStockLevels(
        catalogSkus,
        stockLevels,
        warehouses[0]?.code || 'CENTRAL_WH',
      ),
    [catalogSkus, stockLevels, warehouses],
  );

  const skuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(catalogSkus, stockLevels),
    [catalogSkus, stockLevels],
  );

  const unpaidPayablesCount = useMemo(
    () =>
      payables.filter(
        (p) =>
          p.status !== SupplierPayableStatus.PAID &&
          (p.balanceDueVnd ?? p.amountPayableVnd) > 0,
      ).length,
    [payables],
  );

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
    () => payables.reduce((sum, p) => sum + Math.max(0, p.amountPayableVnd), 0),
    [payables],
  );

  // floor: never show 100% while something is still owed
  const paidRatioPct = useMemo(() => {
    if (payableTotalVnd <= 0) return payables.length === 0 ? 100 : 0;
    return Math.max(
      0,
      Math.min(100, Math.floor((1 - unpaidTotalVnd / payableTotalVnd) * 100)),
    );
  }, [payableTotalVnd, payables.length, unpaidTotalVnd]);

  const stepperCounts = useMemo(() => {
    let draft = 0;
    let sent = 0;
    let confirmed = 0;
    let partialGrn = 0;
    for (const po of purchaseOrders) {
      if ((po.inboundMode ?? InboundMode.PLANNED_PO) === InboundMode.DIRECT_GRN) {
        continue;
      }
      const st = resolvePoCanonicalStatus(po);
      if (st === 'PO_DRAFT') draft += 1;
      else if (st === 'PO_SENT') sent += 1;
      else if (st === 'PO_CONFIRMED') confirmed += 1;
      else if (st === 'PARTIAL_GRN') partialGrn += 1;
    }
    return {
      STEP_1_DRAFT: draft,
      STEP_2_SENT: sent,
      STEP_3_CONFIRMED: confirmed,
      STEP_4_GRN: goodsReceipts.length + partialGrn,
      STEP_5_AP_VIETQR: unpaidPayablesCount,
    };
  }, [purchaseOrders, goodsReceipts.length, unpaidPayablesCount]);

  const handleRefreshAll = async () => {
    await loadAll();
    onRefreshOverview?.();
  };

  const handleJumpToGrn = (poId: string) => {
    setPreselectedGrnPoId(poId);
    setActiveSubTab('GRN_RTV');
    setGrnDrawerSignal((n) => n + 1);
  };

  const handleJumpToApForPo = (
    po: Pick<ExtendedPurchaseOrder, 'id' | 'poNumber'>,
  ) => {
    if (focusedPage === 'INBOUND_ORDERS') {
      dispatchAdminNavigate({
        tab: 'suppliers-payables',
        action: 'OPEN_AP_VIETQR',
        poNumber: po.poNumber || '',
        search: po.poNumber || '',
      });
      return;
    }
    setFocusedPayableFilter({
      token: nextAdminIntentToken(),
      query: po.poNumber || '',
      autoOpenVietQr: true,
    });
    setActiveSubTab('AP_VIETQR');
  };

  const handleJumpToApForGrn = (grn: GoodsReceiptDTO) => {
    if (focusedPage === 'INBOUND_ORDERS') {
      dispatchAdminNavigate({
        tab: 'suppliers-payables',
        action: 'OPEN_AP_VIETQR',
        grnCode: grn.grnNumber,
        poNumber: grn.poNumber,
        search: grn.grnNumber || grn.poNumber || '',
      });
      return;
    }
    setFocusedPayableFilter({
      token: nextAdminIntentToken(),
      query: grn.grnNumber || grn.poNumber || '',
      autoOpenVietQr: true,
    });
    setActiveSubTab('AP_VIETQR');
  };

  const handleJumpToFifoForGrn = (grn: GoodsReceiptDTO) => {
    dispatchAdminNavigate({
      tab: 'inventory',
      action: 'FOCUS_DOCUMENT',
      subTab: 'STOCK_CARD_VALUATIONS',
      grnCode: grn.grnNumber,
      search: grn.grnNumber || grn.poNumber || '',
    });
  };

  const visibleSubTabs = useMemo(() => {
    const inboundTabs = [
      [
        'PO_QUICK_GRN',
        `Tất cả đơn đặt & nhập (${purchaseOrders.length})`,
      ],
      [
        'GRN_RTV',
        `Phiếu kiểm nhận kho (${goodsReceipts.length})`,
      ],
      [
        'RTV_ONLY',
        'Phiếu trả hàng lỗi',
      ],
    ] as const;
    const supplierTabs = [
      [
        'SUPPLIERS_MOQ_SLA',
        `${focusedPage === 'SUPPLIERS_PAYABLES' ? '1.' : '4.'} Danh bạ Xưởng & Bảng giá sỉ (${suppliers.length})`,
      ],
      [
        'AP_VIETQR',
        `${focusedPage === 'SUPPLIERS_PAYABLES' ? '2.' : '5.'} Thanh toán xưởng · VietQR (${unpaidPayablesCount})`,
      ],
    ] as const;

    if (focusedPage === 'INBOUND_ORDERS') return inboundTabs;
    if (focusedPage === 'SUPPLIERS_PAYABLES') return supplierTabs;
    return [
      ...inboundTabs,
      [
        'AP_VIETQR',
        `Thanh toán xưởng · VietQR (${unpaidPayablesCount})`,
      ] as const,
      [
        'SUPPLIERS_MOQ_SLA',
        `Danh bạ Xưởng & Bảng giá sỉ (${suppliers.length})`,
      ] as const,
    ];
  }, [
    focusedPage,
    purchaseOrders.length,
    goodsReceipts.length,
    suppliers.length,
    unpaidPayablesCount,
  ]);

  const isSuppliersPage = focusedPage === 'SUPPLIERS_PAYABLES';

  return (
    <div data-testid="procurement-tab" className="space-y-4">
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight text-[var(--adm-text)]">
              {isSuppliersPage
                ? 'Danh bạ Xưởng & Thanh toán VietQR'
                : 'Nhập hàng & Đặt xưởng'}
            </h2>
            {isSuppliersPage ? (
              <>
                <span className="rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber value={suppliers.length} /> xưởng &amp; nguồn sỉ
                </span>
                <span className="rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber value={unpaidPayablesCount} /> khoản chờ thanh toán
                </span>
              </>
            ) : (
              <>
                <span className="rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber value={purchaseOrders.length} /> phiếu nhập / đơn đặt
                </span>
                <span className="rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber value={uniqueSkus.length} /> mẫu / cỡ
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {showCostData && (isSuppliersPage || !focusedPage) ? (
              <div className="min-w-[210px] rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-1.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--adm-text-muted)]">
                  <span>Còn nợ xưởng ({unpaidPayablesCount})</span>
                  <strong className="font-mono text-xs tabular-nums text-[var(--adm-text)]">
                    <AnimatedTelemetryNumber
                      value={unpaidTotalVnd}
                      format="vnd"
                    />
                  </strong>
                </div>
                <div className="mt-1">
                  <LiveStreamProgressBar
                    percent={paidRatioPct}
                    tone="emerald"
                    height="xs"
                    label="Đã tất toán"
                    rightText={`${paidRatioPct}%`}
                    ariaLabel="Tỷ lệ đã tất toán công nợ xưởng"
                  />
                </div>
              </div>
            ) : null}

            {!isSuppliersPage ? (
              <>
                <button
                  type="button"
                  data-testid="btn-open-quick-grn-drawer"
                  onClick={() => {
                    setActiveSubTab('PO_QUICK_GRN');
                    setQuickDrawerSignal((n) => n + 1);
                  }}
                  className="rounded-full bg-[#15803D] px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-[#166534]"
                >
                  + Nhập nhanh hàng có sẵn (1 bước)
                </button>
                <button
                  type="button"
                  data-testid="btn-open-planned-po-drawer"
                  onClick={() => {
                    setActiveSubTab('PO_QUICK_GRN');
                    setPlannedDrawerSignal((n) => n + 1);
                  }}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] shadow-xs hover:opacity-90"
                >
                  + Đặt xưởng may giao sau
                </button>
              </>
            ) : null}

            <button
              type="button"
              data-testid="btn-open-supplier-proposals-inbox"
              onClick={() => setProposalsDrawerOpen(true)}
              className={`rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                pendingProposalsCount > 0
                  ? 'border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                  : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
              }`}
            >
              Hàng mới Xưởng chào ({pendingProposalsCount})
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void handleRefreshAll()}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:opacity-90 disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới dữ liệu'}
            </button>
          </div>
        </div>

        {/* Focused Vietnamese Mode Tabs */}
        <div
          role="tablist"
          aria-label={
            isSuppliersPage
              ? 'Danh bạ Xưởng & Công nợ VietQR'
              : 'Nhập Hàng & Đặt Xưởng'
          }
          className="mt-3 flex flex-wrap gap-1.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1.5"
        >
          {visibleSubTabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeSubTab === key}
              data-testid={`procurement-tab-btn-${key.toLowerCase()}`}
              onClick={() => setActiveSubTab(key)}
              className={`rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                activeSubTab === key
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Compact 1-Row Pipeline Filter Strip (shown only on Inbound / Combined view) */}
        {!isSuppliersPage ? (
          <div
            data-testid="procurement-5step-stepper"
            className="mt-2.5 flex flex-wrap items-center gap-1.5"
          >
            <span className="mr-1 text-[11px] font-medium text-[var(--adm-text-muted)]">
              Tiến độ đặt xưởng:
            </span>
            {PROCUREMENT_5STEP_META.map((step, idx) => {
              const count = stepperCounts[step.id];
              const isSelected =
                step.poFilter !== null
                  ? activeSubTab === 'PO_QUICK_GRN' &&
                    poStatusFilterFromStepper === step.poFilter
                  : activeSubTab === step.subTab;
              return (
                <div key={step.id} className="inline-flex items-center gap-1.5">
                  {idx > 0 ? (
                    <span
                      aria-hidden="true"
                      className="text-[10px] text-[var(--adm-text-muted)]"
                    >
                      →
                    </span>
                  ) : null}
                  <button
                    type="button"
                    data-testid={`procurement-step-btn-${step.id.toLowerCase()}`}
                    onClick={() => {
                      if (
                        step.subTab === 'AP_VIETQR' &&
                        focusedPage === 'INBOUND_ORDERS'
                      ) {
                        dispatchAdminNavigate({
                          tab: 'suppliers-payables',
                          action: 'OPEN_AP_VIETQR',
                        });
                        return;
                      }
                      setActiveSubTab(step.subTab);
                      if (step.poFilter !== null) {
                        const targetFilter = step.poFilter;
                        setPoStatusFilterFromStepper((prev) =>
                          prev === targetFilter ? 'ALL' : targetFilter,
                        );
                      }
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                      isSelected
                        ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-border-strong)]'
                    }`}
                  >
                    <span>{PIPELINE_STAGE_LABELS_VI[step.id]}</span>
                    <span
                      className={`rounded-full px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums ${
                        isSelected
                          ? 'bg-[var(--adm-surface)] text-[var(--adm-text)]'
                          : 'bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}

        {error ? (
          <p
            role="alert"
            className="mt-3 rounded-2xl border border-rose-500/35 bg-rose-500/12 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}
      </section>

      {activeSubTab === 'QUICK_INBOUND' ? (
        <InboundPoQuickGrnPanel
          fixedMode="QUICK_GRN"
          darkMode={darkMode}
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          payables={payables}
          warehouses={warehouses}
          uniqueSkus={uniqueSkus}
          rawStockLevels={stockLevels}
          skuLookupMap={skuLookupMap}
          approvedProductJump={approvedProductJump}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
          onJumpToGrnForPo={handleJumpToGrn}
          onJumpToApForPo={handleJumpToApForPo}
          onSwitchInboundMode={(mode) =>
            setActiveSubTab(
              mode === 'QUICK_GRN' ? 'QUICK_INBOUND' : 'PO_QUICK_GRN',
            )
          }
        />
      ) : null}

      {activeSubTab === 'PO_QUICK_GRN' ? (
        <InboundPoQuickGrnPanel
          fixedMode="PLANNED_PO"
          darkMode={darkMode}
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          payables={payables}
          warehouses={warehouses}
          uniqueSkus={uniqueSkus}
          rawStockLevels={stockLevels}
          skuLookupMap={skuLookupMap}
          poStatusFilterExternal={poStatusFilterFromStepper}
          onChangePoStatusFilterExternal={setPoStatusFilterFromStepper}
          poPrefillDraft={poPrefillDraft}
          poSearchExternal={poSearchExternal}
          approvedProductJump={approvedProductJump}
          includeDirectOrdersInTable
          openQuickDrawerSignal={quickDrawerSignal}
          openPlannedDrawerSignal={plannedDrawerSignal}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
          onJumpToGrnForPo={handleJumpToGrn}
          onJumpToApForPo={handleJumpToApForPo}
          onSwitchInboundMode={(mode) => {
            if (mode === 'QUICK_GRN') {
              setQuickDrawerSignal((n) => n + 1);
            } else {
              setPlannedDrawerSignal((n) => n + 1);
            }
          }}
        />
      ) : null}

      {activeSubTab === 'GRN_RTV' || activeSubTab === 'RTV_ONLY' ? (
        <InboundGrnRtvPanel
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          goodsReceipts={goodsReceipts}
          warehouses={warehouses}
          uniqueSkus={uniqueSkus}
          rawStockLevels={stockLevels}
          skuLookupMap={skuLookupMap}
          preselectedPoId={preselectedGrnPoId}
          activeView={activeSubTab === 'RTV_ONLY' ? 'RTV' : 'GRN'}
          onSwitchActiveView={(next) =>
            setActiveSubTab(next === 'RTV' ? 'RTV_ONLY' : 'GRN_RTV')
          }
          openGrnDrawerSignal={grnDrawerSignal}
          rtvPrefillDraft={rtvPrefillDraft}
          grnSearchExternal={grnSearchExternal}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
          onJumpToApForGrn={handleJumpToApForGrn}
          onJumpToFifoForGrn={handleJumpToFifoForGrn}
        />
      ) : null}

      {activeSubTab === 'AP_VIETQR' ? (
        <InboundApVietQrPanel
          suppliers={suppliers}
          purchaseOrders={purchaseOrders}
          payables={payables}
          focusedPayableFilter={focusedPayableFilter}
          showCostData={showCostData}
          onRefresh={handleRefreshAll}
        />
      ) : null}

      {activeSubTab === 'SUPPLIERS_MOQ_SLA' ? (
        <SuppliersKycCatalogPanel
          suppliers={suppliers}
          uniqueSkus={uniqueSkus}
          skuLookupMap={skuLookupMap}
          showCostData={showCostData}
          pendingProposalsCount={pendingProposalsCount}
          onOpenProposalsInbox={() => setProposalsDrawerOpen(true)}
          onRefresh={handleRefreshAll}
        />
      ) : null}

      <SupplierProposalsInboxDrawer
        open={proposalsDrawerOpen}
        darkMode={darkMode}
        suppliers={suppliers}
        showCostData={showCostData}
        onClose={() => setProposalsDrawerOpen(false)}
        onPendingCountChange={setPendingProposalsCount}
        onJumpToSupplierDirectory={() => {
          if (focusedPage === 'INBOUND_ORDERS') {
            dispatchAdminNavigate({
              tab: 'suppliers-payables',
              subTab: 'SUPPLIERS_MOQ_SLA',
            });
          } else {
            setActiveSubTab('SUPPLIERS_MOQ_SLA');
          }
        }}
        onApprovedAndOrderNow={({ supplierId, productId }) => {
          if (focusedPage === 'SUPPLIERS_PAYABLES') {
            pendingCrossPageApprovedJump = { supplierId, productId };
            dispatchAdminNavigate({
              tab: 'procurement',
              action: 'CREATE_PO',
            });
            return;
          }
          setActiveSubTab('PO_QUICK_GRN');
          setApprovedProductJump({
            token: nextAdminIntentToken(),
            supplierId,
            productId,
          });
        }}
        onRefreshParent={handleRefreshAll}
      />
    </div>
  );
}
