'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  PurchaseOrderCreatedSource,
  PurchaseOrderStatus,
  type PoRevisionDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import { LiveStreamProgressBar } from '@atelier/motion-kit';
import { adminFetch, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  PO_STATUS_BADGES,
  formatDateTime,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement-utils';

export interface PoRevisionsPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly StockLevelAdminDto[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
  onJumpToGrnForPo: (poId: string) => void;
}

interface PoDraftLine {
  rowId: string;
  skuId: string;
  skuCode: string;
  orderedQty: number;
  unitCostVnd: number;
}

function makePoLine(
  skuId = '',
  skuCode = '',
  orderedQty = 20,
  unitCostVnd = 650_000,
): PoDraftLine {
  return {
    rowId: `po-line-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    skuId,
    skuCode,
    orderedQty,
    unitCostVnd,
  };
}

export function PoRevisionsPanel({
  suppliers,
  purchaseOrders,
  warehouses,
  uniqueSkus,
  showCostData,
  onRefresh,
  onJumpToGrnForPo,
}: PoRevisionsPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Create multi-SKU PO builder
  const [showCreatePo, setShowCreatePo] = useState(false);
  const [poSupplierId, setPoSupplierId] = useState(suppliers[0]?.id ?? '');
  const [poWarehouseCode, setPoWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [poExpectedDate, setPoExpectedDate] = useState(() =>
    new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
  );
  const [poItems, setPoItems] = useState<PoDraftLine[]>([
    makePoLine(uniqueSkus[0]?.skuId ?? '', uniqueSkus[0]?.skuCode ?? ''),
  ]);
  const [poRationale, setPoRationale] = useState(
    'Bổ sung định kỳ các size chủ lực cho showroom & kho trung tâm.',
  );

  // Cancel PO modal
  const [cancellingPo, setCancellingPo] =
    useState<ExtendedPurchaseOrder | null>(null);
  const [cancelPoReason, setCancelPoReason] = useState('');

  // PO Revisions / Counter-Offer Negotiation Drawer
  const [revisionPo, setRevisionPo] = useState<ExtendedPurchaseOrder | null>(
    null,
  );
  const [revisions, setRevisions] = useState<PoRevisionDTO[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [decisionNote, setDecisionNote] = useState('');
  const [counterDeliveryDate, setCounterDeliveryDate] = useState('');
  const [counterCostOverride, setCounterCostOverride] = useState('');

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const aiDraftPos = useMemo(
    () =>
      purchaseOrders.filter((p) => p.status === PurchaseOrderStatus.NHAP_AI),
    [purchaseOrders],
  );

  const poBuilderTotals = useMemo(() => {
    let totalQty = 0;
    let grandTotalVnd = 0;
    for (const line of poItems) {
      const qty = Math.max(0, Number(line.orderedQty) || 0);
      const cost = Math.max(0, Number(line.unitCostVnd) || 0);
      totalQty += qty;
      grandTotalVnd += qty * cost;
    }
    return { totalQty, grandTotalVnd };
  }, [poItems]);

  const openRevisionsModal = async (po: ExtendedPurchaseOrder) => {
    setRevisionPo(po);
    setLoadingRevisions(true);
    setDecisionNote('');
    setCounterDeliveryDate(po.expectedDeliveryDate?.slice(0, 10) || '');
    setCounterCostOverride('');
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/revisions`,
    );
    if (res.ok) {
      setRevisions(
        extractList<PoRevisionDTO>(res.data, ['items', 'revisions', 'list']),
      );
    } else {
      setRevisions([]);
    }
    setLoadingRevisions(false);
  };

  const handleDecideRevision = async (
    po: ExtendedPurchaseOrder,
    rev: PoRevisionDTO,
    decision: 'ACCEPT' | 'COUNTER' | 'REJECT',
  ) => {
    setBusyId(`decide-${rev.id}-${decision}`);
    setFeedback(null);
    const overrideCost = Number(counterCostOverride);
    const counterItems =
      decision === 'COUNTER'
        ? rev.items.map((it) => ({
            poItemId: it.poItemId,
            skuId: it.skuId,
            skuCode: it.skuCode,
            proposedQty: it.proposedQty,
            proposedUnitCostVnd:
              overrideCost > 0 ? overrideCost : it.proposedUnitCostVnd,
          }))
        : undefined;

    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/revisions/${encodeURIComponent(rev.id)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision,
          note: decisionNote.trim() || `Admin ${decision} đề xuất #${rev.revisionNo}`,
          counterDeliveryDate:
            decision === 'COUNTER' && counterDeliveryDate
              ? counterDeliveryDate
              : undefined,
          counterItems,
        }),
      },
    );

    if (res.ok) {
      const msg =
        decision === 'ACCEPT'
          ? `Đã CHẤP THUẬN thương lượng #${rev.revisionNo} cho ${po.poNumber} → NCC_DA_XAC_NHAN.`
          : decision === 'COUNTER'
            ? `Đã gửi đề nghị phản hồi (Counter #${rev.revisionNo + 1}) cho ${po.poNumber}.`
            : `Đã TỪ CHỐI đề xuất #${rev.revisionNo} trên ${po.poNumber}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'THƯƠNG LƯỢNG PO', message: msg });
      await openRevisionsModal(po);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Xử lý phiên bản thương lượng thất bại.',
      });
    }
    setBusyId(null);
  };

  const handleSubmitPoToSupplier = async (po: ExtendedPurchaseOrder) => {
    setBusyId(`submit-${po.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/submit`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg = `Đã duyệt đơn nhập hàng ${po.poNumber} (CHO_NCC_XAC_NHAN). Thu mua có thể chốt PO nội bộ (PO_CONFIRMED) để lập GRN.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'DUYỆT PO', message: msg });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể duyệt phát hành ${po.poNumber}.`,
      });
    }
    setBusyId(null);
  };

  const handleConfirmPoInternal = async (po: ExtendedPurchaseOrder) => {
    setBusyId(`confirm-${po.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/confirm`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg = `Thu mua đã chốt nội bộ ${po.poNumber} (PO_CONFIRMED) — sẵn sàng lập phiếu nhập kho GRN.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'CHỐT PO NỘI BỘ', message: msg });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể chốt nội bộ ${po.poNumber}.`,
      });
    }
    setBusyId(null);
  };

  const handleCreateManualPo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const effectiveSupplierId = poSupplierId || suppliers[0]?.id || '';
    const validLines = poItems.filter(
      (l) => (l.skuId.trim() || l.skuCode.trim()) && Number(l.orderedQty) > 0,
    );
    if (!effectiveSupplierId || validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn Nhà cung cấp và ít nhất 1 dòng SKU hợp lệ.',
      });
      return;
    }

    setBusyId('create-po');
    setFeedback(null);

    const payloadItems = validLines.map((line) => {
      const matched = uniqueSkus.find((s) => s.skuId === line.skuId);
      const skuCode = line.skuCode || matched?.skuCode || line.skuId;
      return {
        skuId: line.skuId || skuCode,
        skuCode,
        orderedQty: Number(line.orderedQty),
        unitCostVnd: Number(line.unitCostVnd),
      };
    });

    const res = await adminFetch<ExtendedPurchaseOrder>(
      '/api/v1/admin/procurement/purchase-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          supplierId: effectiveSupplierId,
          warehouseCode: poWarehouseCode,
          expectedDeliveryDate: poExpectedDate,
          rationale: poRationale.trim() || undefined,
          createdSource: PurchaseOrderCreatedSource.USER,
          items: payloadItems,
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã tạo đơn nhập hàng đa SKU ${res.data?.poNumber ?? ''} (${payloadItems.length} dòng).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'TẠO PO MỚI', message: msg });
      setShowCreatePo(false);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Tạo đơn nhập hàng thủ công thất bại.',
      });
    }
    setBusyId(null);
  };

  const handleConfirmCancelPo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!cancellingPo) return;
    if (cancelPoReason.trim().length < 3) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập lý do hủy PO (tối thiểu 3 ký tự).',
      });
      return;
    }

    setBusyId(`cancel-${cancellingPo.id}`);
    setFeedback(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(cancellingPo.id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: cancelPoReason.trim() }),
      },
    );

    if (res.ok) {
      const msg = `Đã hủy đơn đặt hàng ${cancellingPo.poNumber}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'HỦY PO', message: msg });
      setCancellingPo(null);
      setCancelPoReason('');
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể hủy PO ${cancellingPo.poNumber}.`,
      });
    }
    setBusyId(null);
  };

  const poPag = usePagination(purchaseOrders, {
    defaultPageSize: 15,
  });
  const revisionsPag = usePagination(revisions, {
    defaultPageSize: 10,
    resetDeps: [revisionPo?.id],
  });

  return (
    <section
      data-testid="procurement-subtab-po"
      className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="ledger-eyebrow text-[#8A672C]">
            Multi-SKU PO · NHAP_AI HITL · Counter-Offer Revisions (NEGOTIATING)
          </p>
          <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
            Đơn đặt hàng nhập PO &amp; Thương lượng ({purchaseOrders.length})
          </h3>
        </div>
        <button
          type="button"
          data-testid="btn-toggle-multi-sku-po"
          onClick={() => setShowCreatePo((prev) => !prev)}
          className="rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F] hover:opacity-90"
        >
          {showCreatePo ? 'Đóng form PO' : '+ Tạo PO đa SKU'}
        </button>
      </div>

      {feedback ? (
        <div
          role="status"
          className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
              : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {aiDraftPos.length > 0 ? (
        <div className="mt-4 rounded-2xl border border-[#B08A4A] bg-[#1C1410] p-4 text-xs text-[#FBF7EF]">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-[#EBCF8F]">
            NHAP_AI HUMAN-IN-THE-LOOP · {aiDraftPos.length} BẢN NHÁP TỪ AI
            COPILOT ĐANG CHỜ DUYỆT
          </p>
          <p className="mt-1 text-[#FBF7EF]/80">
            Đối tác chưa thể nhìn thấy các đơn này trên Partner Portal cho tới
            khi bạn duyệt phát hành.
          </p>
        </div>
      ) : null}

      {/* Multi-SKU PO Creation Builder */}
      {showCreatePo ? (
        <form
          onSubmit={handleCreateManualPo}
          data-testid="multi-sku-po-form"
          className="mt-5 space-y-4 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-5 text-xs"
        >
          <div className="grid gap-4 md:grid-cols-3">
            <label className="block">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Nhà cung cấp
              </span>
              <select
                value={poSupplierId || suppliers[0]?.id || ''}
                onChange={(e) => setPoSupplierId(e.target.value)}
                required
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.code} · {s.name} (Lead {s.leadTimeDays}d)
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Kho nhận hàng
              </span>
              <select
                value={poWarehouseCode}
                onChange={(e) => setPoWarehouseCode(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              >
                {warehouses.map((wh) => (
                  <option key={wh.code} value={wh.code}>
                    {wh.code} ({wh.name})
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Ngày dự kiến giao
              </span>
              <input
                type="date"
                required
                value={poExpectedDate}
                onChange={(e) => setPoExpectedDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
              />
            </label>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                Danh sách dòng SKU đặt nhập ({poItems.length} dòng)
              </span>
              <button
                type="button"
                data-testid="btn-add-po-line"
                onClick={() => {
                  const next = uniqueSkus[poItems.length % Math.max(1, uniqueSkus.length)];
                  setPoItems((prev) => [
                    ...prev,
                    makePoLine(next?.skuId ?? '', next?.skuCode ?? '', 10, 650_000),
                  ]);
                }}
                className="rounded-full border border-[#1C1410] bg-white px-3 py-1 text-[11px] font-medium text-[#1C1410]"
              >
                + Thêm dòng SKU
              </button>
            </div>

            {poItems.map((line, index) => (
              <div
                key={line.rowId}
                className="grid items-end gap-2.5 rounded-2xl border border-[#B08A4A]/25 bg-white p-3 md:grid-cols-[2.2fr_0.8fr_1fr_auto]"
              >
                <label className="block">
                  <span className="text-[10px] uppercase text-[#8A672C]">
                    Dòng #{index + 1} · SKU
                  </span>
                  <select
                    value={line.skuId}
                    onChange={(e) => {
                      const found = uniqueSkus.find(
                        (s) => s.skuId === e.target.value,
                      );
                      setPoItems((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? {
                                ...x,
                                skuId: e.target.value,
                                skuCode: found?.skuCode || e.target.value,
                              }
                            : x,
                        ),
                      );
                    }}
                    required
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono text-xs"
                  >
                    {uniqueSkus.map((sku) => (
                      <option key={sku.skuId} value={sku.skuId}>
                        {sku.skuCode || sku.skuId} · Avl: {sku.availableQty}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase text-[#8A672C]">
                    SL đặt
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={100_000}
                    required
                    value={line.orderedQty}
                    onChange={(e) =>
                      setPoItems((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? { ...x, orderedQty: Number(e.target.value) }
                            : x,
                        ),
                      )
                    }
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase text-[#8A672C]">
                    Đơn giá nhập (₫ · tự tra MOQ nếu = 0)
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={5000}
                    required
                    value={line.unitCostVnd}
                    onChange={(e) =>
                      setPoItems((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? { ...x, unitCostVnd: Number(e.target.value) }
                            : x,
                        ),
                      )
                    }
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-2 font-mono text-xs"
                  />
                </label>

                <button
                  type="button"
                  disabled={poItems.length <= 1}
                  onClick={() =>
                    setPoItems((prev) =>
                      prev.filter((x) => x.rowId !== line.rowId),
                    )
                  }
                  className="rounded-xl border border-[#8B2E2E]/35 px-3 py-2 text-[#8B2E2E] disabled:opacity-35"
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#B08A4A]/30 bg-white px-4 py-3 font-mono">
            <span>
              Tổng SL: <strong>{poBuilderTotals.totalQty}</strong> sp
            </span>
            {showCostData ? (
              <strong>
                TỔNG GIÁ TRỊ: {FORMAT_VND(poBuilderTotals.grandTotalVnd)}
              </strong>
            ) : null}
          </div>

          <input
            type="text"
            value={poRationale}
            onChange={(e) => setPoRationale(e.target.value)}
            placeholder="Lý do đặt nhập..."
            className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
          />

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreatePo(false)}
              className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={busyId === 'create-po'}
              className="rounded-full bg-[#1C1410] px-6 py-2 font-medium uppercase tracking-[0.16em] text-[#EBCF8F]"
            >
              {busyId === 'create-po' ? 'Đang tạo PO...' : 'Tạo đơn nhập hàng'}
            </button>
          </div>
        </form>
      ) : null}

      {/* PO List */}
      <div className="mt-5 space-y-3">
        {purchaseOrders.length === 0 ? (
          <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-8 text-center text-xs text-[#7A6A5B]">
            Chưa có đơn đặt hàng nhập nào.
          </p>
        ) : (
          poPag.paginatedItems.map((po) => {
            const badge = PO_STATUS_BADGES[po.status] ?? {
              label: po.status,
              cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
            };
            const supplier = supplierMap.get(po.supplierId);
            const isAiDraft = po.status === PurchaseOrderStatus.NHAP_AI;
            const isNegotiating =
              po.status === PurchaseOrderStatus.NEGOTIATING;
            const canConfirmInternal =
              po.status === PurchaseOrderStatus.CHO_NCC_XAC_NHAN ||
              po.status === PurchaseOrderStatus.NEGOTIATING;
            const canReceiveGrn =
              po.status === PurchaseOrderStatus.PO_CONFIRMED ||
              po.status === PurchaseOrderStatus.NCC_DA_XAC_NHAN ||
              po.status === PurchaseOrderStatus.PARTIALLY_SHIPPED ||
              po.status === PurchaseOrderStatus.IN_TRANSIT ||
              po.status === PurchaseOrderStatus.HOAN_TAT_MOT_PHAN;
            const isTerminal =
              po.status === PurchaseOrderStatus.HOAN_TAT ||
              po.status === PurchaseOrderStatus.AP_APPROVED ||
              po.status === PurchaseOrderStatus.DA_HUY ||
              po.status === PurchaseOrderStatus.CANCELLED;

            const totalOrdered = po.items.reduce(
              (s, it) => s + Math.max(0, it.orderedQty),
              0,
            );
            const totalAccepted = po.items.reduce(
              (s, it) => s + Math.max(0, it.acceptedQty),
              0,
            );
            const grnPct =
              totalOrdered > 0
                ? Math.min(
                    100,
                    Math.round((totalAccepted / totalOrdered) * 100),
                  )
                : 0;

            return (
              <article
                key={po.id}
                className={`rounded-2xl border p-4 text-xs ${
                  isAiDraft
                    ? 'border-[#B08A4A] bg-[#FFFDF8] shadow-sm'
                    : isNegotiating
                      ? 'border-[#8A5A12]/60 bg-[#FFF8EB]/70'
                      : 'border-[#B08A4A]/25 bg-[#FBF7EF]/65'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-bold text-[#1C1410]">
                        {po.poNumber}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-medium ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      {po.revisionNo && po.revisionNo > 1 ? (
                        <span className="rounded-full bg-[#F4EBDA] px-2 py-0.5 font-mono text-[10px] text-[#8A672C]">
                          Rev #{po.revisionNo}
                        </span>
                      ) : null}
                      {po.createdSource ===
                      PurchaseOrderCreatedSource.AI_COPILOT ? (
                        <span className="rounded-full border border-[#B08A4A]/45 bg-[#F4EBDA] px-2.5 py-0.5 font-mono text-[10px] text-[#8A672C]">
                          AI_COPILOT
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-[#5C4B41]">
                      NCC:{' '}
                      <strong>
                        {po.supplierName ||
                          supplier?.name ||
                          po.supplierId.slice(0, 12)}
                      </strong>{' '}
                      · Kho: <code>{po.warehouseCode}</code> · Dự kiến giao:{' '}
                      <span className="font-mono">
                        {po.confirmedDeliveryDate || po.expectedDeliveryDate}
                      </span>
                      {showCostData && po.totalCostVnd != null
                        ? ` · Tổng: ${FORMAT_VND(po.totalCostVnd)}`
                        : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {isAiDraft ? (
                      <button
                        type="button"
                        disabled={busyId === `submit-${po.id}`}
                        onClick={() => void handleSubmitPoToSupplier(po)}
                        className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F]"
                      >
                        {busyId === `submit-${po.id}`
                          ? 'Đang duyệt...'
                          : 'Duyệt PO'}
                      </button>
                    ) : null}

                    {canConfirmInternal ? (
                      <button
                        type="button"
                        disabled={busyId === `confirm-${po.id}`}
                        onClick={() => void handleConfirmPoInternal(po)}
                        className="rounded-full border border-[#1E4B32] bg-[#1E4B32] px-4 py-1.5 text-[10.5px] font-medium uppercase tracking-[0.12em] text-white hover:bg-[#163825]"
                      >
                        {busyId === `confirm-${po.id}`
                          ? 'Đang chốt...'
                          : 'Chốt PO nội bộ'}
                      </button>
                    ) : null}

                    <button
                      type="button"
                      data-testid={`btn-po-revisions-${po.id}`}
                      onClick={() => void openRevisionsModal(po)}
                      className={`rounded-full border px-3.5 py-1.5 text-[10.5px] font-medium ${
                        isNegotiating
                          ? 'border-[#8A5A12] bg-[#1C1410] text-[#EBCF8F]'
                          : 'border-[#B08A4A]/45 bg-white text-[#8A672C] hover:bg-[#F4EBDA]'
                      }`}
                    >
                      {isNegotiating
                        ? '⚠ Xem Counter-Offer'
                        : 'Lịch sử thương lượng'}
                    </button>

                    {canReceiveGrn ? (
                      <button
                        type="button"
                        onClick={() => onJumpToGrnForPo(po.id)}
                        className="rounded-full border border-[#1E4B32] bg-[#F2FBF6] px-3.5 py-1.5 text-[10.5px] font-medium text-[#1E4B32] hover:bg-[#1E4B32] hover:text-white"
                      >
                        Lập GRN →
                      </button>
                    ) : null}

                    {!isTerminal ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCancellingPo(po);
                          setCancelPoReason('');
                        }}
                        className="rounded-full border border-[#8B2E2E]/45 bg-white px-3 py-1.5 text-[10.5px] text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
                      >
                        Hủy PO
                      </button>
                    ) : null}
                  </div>
                </div>

                {po.items.length > 0 ? (
                  <div className="mt-3 space-y-2 border-t border-[#B08A4A]/15 pt-2.5">
                    <LiveStreamProgressBar
                      percent={grnPct}
                      tone={
                        grnPct >= 100
                          ? 'emerald'
                          : grnPct > 0
                            ? 'gold'
                            : 'amber'
                      }
                      height="xs"
                      label={`Tiến độ nhập kho PO → GRN (${totalAccepted}/${totalOrdered} sp)`}
                      rightText={`${grnPct}%`}
                    />
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {po.items.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between rounded-xl bg-white px-3 py-1.5 font-mono text-[11px]"
                        >
                          <span>
                            {item.skuCode} · Đặt {item.orderedQty} (Đạt:{' '}
                            {item.acceptedQty})
                          </span>
                          <span className="text-[#8A672C]">
                            {showCostData && item.unitCostVnd != null
                              ? `${FORMAT_VND(item.unitCostVnd)}/sp`
                              : '[RBAC]'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>
      <PaginationBar
        page={poPag.page}
        pageSize={poPag.pageSize}
        totalItems={poPag.totalItems}
        onPageChange={poPag.setPage}
        onPageSizeChange={poPag.setPageSize}
        pageSizeOptions={poPag.pageSizeOptions}
        itemLabel="đơn PO"
        className="mt-4 rounded-2xl border border-[#B08A4A]/20"
      />

      {/* PO REVISIONS / COUNTER-OFFER NEGOTIATION MODAL */}
      {revisionPo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thương lượng phiên bản PO"
          data-testid="po-revisions-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-[#B08A4A]/45 bg-[#FBF7EF] p-6 shadow-2xl text-xs">
            <div className="flex items-start justify-between gap-2 border-b border-[#B08A4A]/25 pb-3">
              <div>
                <p className="ledger-eyebrow text-[#8A672C]">
                  PO Counter-Offer Negotiation · {revisionPo.poNumber}
                </p>
                <h3 className="font-editorial text-3xl text-[#1C1410]">
                  Lịch sử Đề xuất &amp; Thương lượng ({revisions.length})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setRevisionPo(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[#5C4B41]"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 space-y-3">
              {loadingRevisions ? (
                <p className="rounded-2xl bg-white p-6 text-center text-[#7A6A5B]">
                  Đang tải các phiên bản thương lượng...
                </p>
              ) : revisions.length === 0 ? (
                <p className="rounded-2xl bg-white p-6 text-center text-[#7A6A5B]">
                  Chưa có đề xuất counter-offer nào cho PO này.
                </p>
              ) : (
                revisionsPag.paginatedItems.map((rev) => {
                  const isPending = rev.status === 'PENDING';
                  return (
                    <article
                      key={rev.id}
                      className="rounded-2xl border border-[#B08A4A]/30 bg-white p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-mono">
                          <span className="rounded-full bg-[#1C1410] px-2.5 py-0.5 text-[10px] font-bold text-[#EBCF8F]">
                            Revision #{rev.revisionNo}
                          </span>
                          <span className="text-[#8A672C]">
                            Bởi: {rev.proposedByRole}
                          </span>
                          <span className="rounded-full border border-[#B08A4A]/35 px-2 py-0.5 text-[10px]">
                            {rev.status}
                          </span>
                        </div>
                        <span className="font-mono text-[10px] text-[#7A6A5B]">
                          {formatDateTime(rev.createdAt)}
                        </span>
                      </div>
                      <p className="mt-2 font-medium text-[#1C1410]">
                        Lý do: &ldquo;{rev.reason}&rdquo;
                      </p>
                      {rev.proposedDeliveryDate ? (
                        <p className="mt-0.5 font-mono text-[11px] text-[#5C4B41]">
                          Ngày giao đề xuất: {rev.proposedDeliveryDate}
                        </p>
                      ) : null}

                      <div className="mt-2 space-y-1 font-mono text-[11px]">
                        {rev.items.map((it, idx) => (
                          <p
                            key={idx}
                            className="rounded-lg bg-[#FBF7EF] px-2.5 py-1"
                          >
                            {it.skuCode || it.skuId.slice(0, 12)} · SL đề xuất:{' '}
                            <strong>{it.proposedQty}</strong>
                            {showCostData
                              ? ` · Giá đề xuất: ${FORMAT_VND(it.proposedUnitCostVnd)}`
                              : ''}
                          </p>
                        ))}
                      </div>

                      {isPending && rev.proposedByRole === 'SUPPLIER' ? (
                        <div className="mt-3 space-y-2.5 border-t border-[#B08A4A]/20 pt-3">
                          <div className="grid gap-2 sm:grid-cols-3">
                            <input
                              type="text"
                              value={decisionNote}
                              onChange={(e) => setDecisionNote(e.target.value)}
                              placeholder="Ghi chú quyết định..."
                              className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5"
                            />
                            <input
                              type="date"
                              value={counterDeliveryDate}
                              onChange={(e) =>
                                setCounterDeliveryDate(e.target.value)
                              }
                              aria-label="Ngày giao Counter"
                              className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 font-mono"
                            />
                            <input
                              type="number"
                              min={0}
                              step={5000}
                              value={counterCostOverride}
                              onChange={(e) =>
                                setCounterCostOverride(e.target.value)
                              }
                              placeholder="Giá Counter (₫ - tùy chọn)"
                              className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 font-mono"
                            />
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            <button
                              type="button"
                              disabled={Boolean(busyId)}
                              onClick={() =>
                                void handleDecideRevision(
                                  revisionPo,
                                  rev,
                                  'ACCEPT',
                                )
                              }
                              className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[10.5px] font-medium uppercase text-white"
                            >
                              ✓ Chấp thuận (ACCEPT)
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(busyId)}
                              onClick={() =>
                                void handleDecideRevision(
                                  revisionPo,
                                  rev,
                                  'COUNTER',
                                )
                              }
                              className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[10.5px] font-medium uppercase text-[#EBCF8F]"
                            >
                              ⇄ Trả giá (COUNTER)
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(busyId)}
                              onClick={() =>
                                void handleDecideRevision(
                                  revisionPo,
                                  rev,
                                  'REJECT',
                                )
                              }
                              className="rounded-full border border-[#8B2E2E] px-4 py-1.5 text-[10.5px] font-medium uppercase text-[#8B2E2E]"
                            >
                              ✕ Từ chối (REJECT)
                            </button>
                          </div>
                        </div>
                      ) : rev.decisionNote ? (
                        <p className="mt-2 text-[11px] text-[#5C4B41]">
                          Phản hồi: {rev.decisionNote}
                        </p>
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>
            <PaginationBar
              page={revisionsPag.page}
              pageSize={revisionsPag.pageSize}
              totalItems={revisionsPag.totalItems}
              onPageChange={revisionsPag.setPage}
              onPageSizeChange={revisionsPag.setPageSize}
              pageSizeOptions={revisionsPag.pageSizeOptions}
              itemLabel="phiên bản"
              compact
              className="mt-4 rounded-2xl border border-[#B08A4A]/20"
            />
          </div>
        </div>
      ) : null}

      {/* MODAL: Hủy PO */}
      {cancellingPo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Hủy đơn đặt hàng nhập PO"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/70 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmCancelPo}
            className="w-full max-w-md rounded-3xl border border-[#8B2E2E]/40 bg-[#FBF7EF] p-6 shadow-2xl"
          >
            <p className="ledger-eyebrow text-[#8B2E2E]">
              Cancel Purchase Order · {cancellingPo.poNumber}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Xác nhận hủy đơn đặt nhập
            </h3>
            <label className="mt-4 block text-xs">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Lý do hủy PO (Bắt buộc)
              </span>
              <textarea
                rows={3}
                required
                minLength={3}
                value={cancelPoReason}
                onChange={(e) => setCancelPoReason(e.target.value)}
                className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-white p-3 text-xs"
              />
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCancellingPo(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyId === `cancel-${cancellingPo.id}`}
                className="rounded-full bg-[#8B2E2E] px-5 py-2 text-xs font-medium uppercase text-white"
              >
                {busyId === `cancel-${cancellingPo.id}`
                  ? 'Đang hủy PO...'
                  : 'Xác nhận hủy PO'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
