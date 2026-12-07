'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  WarehouseTransferStatus,
  type StockLevelAdminDto,
  type WarehouseDto,
  type WarehouseTransferOrderDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { ShieldLockIcon } from '../../AdminIcons';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';

export interface TwoStepTransfersPanelProps {
  warehouses: readonly WarehouseDto[];
  stockLevels: readonly StockLevelAdminDto[];
  canWriteInventory: boolean;
  showCostData: boolean;
  onRefreshInventory: () => Promise<void>;
}

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16);
  }
}

const TRANSFER_STATUS_META: Record<
  WarehouseTransferStatus,
  { label: string; cls: string }
> = {
  [WarehouseTransferStatus.DRAFT]: {
    label: 'DRAFT · Mới tạo',
    cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
  },
  [WarehouseTransferStatus.APPROVED]: {
    label: 'APPROVED · Đã duyệt xuất',
    cls: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  },
  [WarehouseTransferStatus.IN_TRANSIT]: {
    label: 'IN_TRANSIT · Đang đi đường',
    cls: 'border-sky-600/45 bg-sky-50 text-sky-900 font-semibold',
  },
  [WarehouseTransferStatus.RECEIVED_PARTIAL]: {
    label: 'RECEIVED_PARTIAL · Nhận một phần',
    cls: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
  },
  [WarehouseTransferStatus.COMPLETED]: {
    label: 'COMPLETED · Hoàn tất nhập kho',
    cls: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
  },
  [WarehouseTransferStatus.CANCELLED]: {
    label: 'CANCELLED · Đã hủy',
    cls: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
  },
};

interface TransferLineDraft {
  rowId: string;
  skuId: string;
  skuCode: string;
  requestedQty: number;
}

interface ReceiveLineDraft {
  transferItemId: string;
  skuId: string;
  skuCode: string;
  remainingInTransit: number;
  acceptedQty: number;
  damagedQty: number;
}

export function TwoStepTransfersPanel({
  warehouses,
  stockLevels,
  canWriteInventory,
  showCostData,
  onRefreshInventory,
}: TwoStepTransfersPanelProps) {
  const [transfers, setTransfers] = useState<WarehouseTransferOrderDto[]>([]);
  const transfersPag = usePagination(transfers, {
    defaultPageSize: 10,
  });
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Create form
  const [showCreate, setShowCreate] = useState(false);
  const [fromWh, setFromWh] = useState(warehouses[0]?.code || 'CENTRAL_WH');
  const [toWh, setToWh] = useState(
    warehouses[1]?.code || warehouses[0]?.code || 'HN_ATELIER',
  );
  const [expectedArrivalDate, setExpectedArrivalDate] = useState(() =>
    new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
  );
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<TransferLineDraft[]>([
    {
      rowId: 'tr-1',
      skuId: stockLevels[0]?.skuId ?? '',
      skuCode: stockLevels[0]?.skuCode ?? '',
      requestedQty: 5,
    },
  ]);

  // Receive modal state (supports acceptedQty + damagedQty)
  const [receivingOrder, setReceivingOrder] =
    useState<WarehouseTransferOrderDto | null>(null);
  const [receiveLines, setReceiveLines] = useState<ReceiveLineDraft[]>([]);
  const [receiveNote, setReceiveNote] = useState('');

  const uniqueSkus = Array.from(
    new Map(stockLevels.map((s) => [s.skuId, s])).values(),
  );

  useEffect(() => {
    if (warehouses.length >= 2 && fromWh === toWh) {
      setFromWh(warehouses[0]!.code);
      setToWh(warehouses[1]!.code);
    }
  }, [warehouses, fromWh, toWh]);

  useEffect(() => {
    if (lines.length === 1 && !lines[0]?.skuId && uniqueSkus.length > 0) {
      setLines([
        {
          rowId: 'tr-1',
          skuId: uniqueSkus[0]!.skuId,
          skuCode: uniqueSkus[0]!.skuCode || uniqueSkus[0]!.skuId,
          requestedQty: 5,
        },
      ]);
    }
  }, [uniqueSkus, lines]);

  const loadTransfers = useCallback(async () => {
    setLoading(true);
    const res = await adminFetch<unknown>(
      '/api/v1/admin/inventory/transfer-orders',
    );
    if (res.ok) {
      setTransfers(
        extractList<WarehouseTransferOrderDto>(res.data, [
          'items',
          'transferOrders',
          'transfers',
          'list',
        ]),
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadTransfers();
  }, [loadTransfers]);

  const handleCreateTransfer = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canWriteInventory) return;
    if (fromWh === toWh) {
      setFeedback({
        kind: 'error',
        message: 'Kho xuất và Kho nhận phải khác nhau.',
      });
      return;
    }
    const validLines = lines.filter((l) => l.skuId && l.requestedQty > 0);
    if (validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 SKU cần chuyển kho.',
      });
      return;
    }

    setBusyKey('create');
    setFeedback(null);

    const res = await adminFetch<WarehouseTransferOrderDto>(
      '/api/v1/admin/inventory/transfer-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          fromWarehouseCode: fromWh,
          toWarehouseCode: toWh,
          expectedArrivalDate: expectedArrivalDate || undefined,
          note: note.trim() || undefined,
          items: validLines.map((l) => ({
            skuId: l.skuId,
            skuCode: l.skuCode || undefined,
            requestedQty: l.requestedQty,
          })),
        }),
      },
    );

    if (res.ok && res.data) {
      const msg = `Đã tạo phiếu chuyển kho ${res.data.transferCode} (${fromWh} → ${toWh}, trạng thái DRAFT).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'TẠO PHIẾU CHUYỂN KHO 2 BƯỚC',
        message: msg,
      });
      setShowCreate(false);
      setNote('');
      await loadTransfers();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Tạo phiếu chuyển kho thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleStep = async (
    order: WarehouseTransferOrderDto,
    action: 'approve' | 'dispatch' | 'cancel',
  ) => {
    setBusyKey(`${action}-${order.id}`);
    setFeedback(null);
    const res = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(order.id)}/${action}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg =
        action === 'approve'
          ? `Đã duyệt phiếu ${order.transferCode} (APPROVED).`
          : action === 'dispatch'
            ? `Đã xuất chuyển kho ${order.transferCode} → IN_TRANSIT (trừ tồn kho xuất, cộng in_transit kho nhận).`
            : `Đã hủy phiếu chuyển kho ${order.transferCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'CHUYỂN KHO 2 BƯỚC',
        message: msg,
      });
      await Promise.all([loadTransfers(), onRefreshInventory()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Thao tác ${action} cho phiếu ${order.transferCode} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const openReceiveModal = (order: WarehouseTransferOrderDto) => {
    setReceivingOrder(order);
    setReceiveNote('');
    setReceiveLines(
      order.items.map((it) => {
        const rem = Math.max(
          0,
          it.dispatchedQty - it.receivedQty - it.damagedQty,
        );
        return {
          transferItemId: it.id,
          skuId: it.skuId,
          skuCode: it.skuCode || it.skuId.slice(0, 12),
          remainingInTransit: rem,
          acceptedQty: rem,
          damagedQty: 0,
        };
      }),
    );
  };

  const handleSubmitReceive = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!receivingOrder) return;

    setBusyKey(`receive-${receivingOrder.id}`);
    setFeedback(null);
    const res = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(receivingOrder.id)}/receive`,
      {
        method: 'POST',
        body: JSON.stringify({
          note: receiveNote.trim() || undefined,
          items: receiveLines
            .filter((l) => l.acceptedQty > 0 || l.damagedQty > 0)
            .map((l) => ({
              transferItemId: l.transferItemId,
              skuId: l.skuId,
              acceptedQty: Math.max(0, Number(l.acceptedQty) || 0),
              damagedQty: Math.max(0, Number(l.damagedQty) || 0),
            })),
        }),
      },
    );

    if (res.ok && res.data) {
      const msg = `Đã xác nhận nhập kho nhận phiếu ${receivingOrder.transferCode} (${res.data.status}) — tồn kho & WAC kho nhận đã cân đối!`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'XÁC NHẬN NHẬP KHO NHẬN',
        message: msg,
      });
      setReceivingOrder(null);
      await Promise.all([loadTransfers(), onRefreshInventory()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Xác nhận nhập kho nhận phiếu ${receivingOrder.transferCode} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  return (
    <section
      data-testid="inventory-two-step-transfers-panel"
      className="space-y-6 rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="ledger-eyebrow text-[#8A672C]">
            2-Step Inter-Warehouse Transfer Control · DRAFT → APPROVED →
            IN_TRANSIT → COMPLETED
          </p>
          <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
            Phiếu Chuyển Kho 2 Bước (Kiểm soát IN_TRANSIT · {transfers.length})
          </h3>
          <p className="mt-1 text-[#7A6A5B]">
            Tách bạch thời điểm xuất kho nguồn (<code>IN_TRANSIT</code>) và xác
            nhận nhập thực tế tại kho nhận (hỗ trợ ghi nhận hàng hư hỏng khi vận
            chuyển <code>damagedQty</code>).
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {canWriteInventory ? (
            <button
              type="button"
              data-testid="btn-create-2step-transfer"
              onClick={() => setShowCreate((prev) => !prev)}
              className="rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F]"
            >
              {showCreate ? 'Đóng form phiếu' : '+ Tạo phiếu chuyển kho 2 bước'}
            </button>
          ) : null}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadTransfers()}
            className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs text-[#8A672C]"
          >
            {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>
      </div>

      {!showCostData ? (
        <div
          role="note"
          className="flex items-center gap-2.5 rounded-2xl border border-[#B08A4A]/45 bg-[#FFF8EB] px-4 py-2.5 text-[#7A5316]"
        >
          <ShieldLockIcon size={16} className="shrink-0" />
          <span>
            Layer 5 RBAC đang bật: Ẩn cột Đơn giá vốn / Giá trị chuyển kho đối
            với vai trò không có quyền đọc giá vốn.
          </span>
        </div>
      ) : null}

      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 ${
            feedback.kind === 'success'
              ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
              : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {showCreate && canWriteInventory ? (
        <form
          onSubmit={handleCreateTransfer}
          className="space-y-4 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-5"
        >
          <div className="grid gap-3 md:grid-cols-3">
            <label className="block">
              <span className="text-[10px] uppercase text-[#8A672C]">
                Kho xuất (Nguồn)
              </span>
              <select
                value={fromWh}
                onChange={(e) => setFromWh(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
              >
                {warehouses.map((w) => (
                  <option key={w.code} value={w.code}>
                    {w.code} · {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] uppercase text-[#8A672C]">
                Kho nhận (Đích)
              </span>
              <select
                value={toWh}
                onChange={(e) => setToWh(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
              >
                {warehouses.map((w) => (
                  <option key={w.code} value={w.code}>
                    {w.code} · {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] uppercase text-[#8A672C]">
                Ngày dự kiến tới kho nhận
              </span>
              <input
                type="date"
                value={expectedArrivalDate}
                onChange={(e) => setExpectedArrivalDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
              />
            </label>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase text-[#8A672C]">
                Danh sách SKU chuyển kho ({lines.length})
              </span>
              <button
                type="button"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    {
                      rowId: `tr-${Date.now()}`,
                      skuId: uniqueSkus[0]?.skuId ?? '',
                      skuCode: uniqueSkus[0]?.skuCode ?? '',
                      requestedQty: 2,
                    },
                  ])
                }
                className="rounded-full border border-[#1C1410] bg-white px-3 py-1 text-[11px]"
              >
                + Thêm SKU
              </button>
            </div>
            {lines.map((line) => (
              <div
                key={line.rowId}
                className="grid gap-2 rounded-xl border border-[#B08A4A]/20 bg-white p-2.5 sm:grid-cols-[2fr_0.8fr_auto]"
              >
                <select
                  value={line.skuId}
                  onChange={(e) => {
                    const found = uniqueSkus.find(
                      (s) => s.skuId === e.target.value,
                    );
                    setLines((prev) =>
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
                  className="rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1.5 font-mono"
                >
                  {uniqueSkus.map((s) => (
                    <option key={s.skuId} value={s.skuId}>
                      {s.skuCode || s.skuId}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  value={line.requestedQty}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((x) =>
                        x.rowId === line.rowId
                          ? { ...x, requestedQty: Number(e.target.value) }
                          : x,
                      ),
                    )
                  }
                  className="rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1.5 font-mono"
                />
                <button
                  type="button"
                  disabled={lines.length <= 1}
                  onClick={() =>
                    setLines((prev) =>
                      prev.filter((x) => x.rowId !== line.rowId),
                    )
                  }
                  className="rounded-lg border border-[#8B2E2E]/40 px-2.5 text-[#8B2E2E] disabled:opacity-35"
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Ghi chú phiếu điều chuyển..."
            className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
          />

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={busyKey === 'create' || fromWh === toWh}
              className="rounded-full bg-[#1C1410] px-6 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-50"
            >
              {busyKey === 'create' ? 'Đang tạo phiếu...' : 'Tạo phiếu DRAFT'}
            </button>
          </div>
        </form>
      ) : null}

      {/* Transfer Orders List */}
      <div className="space-y-3">
        {transfers.length === 0 ? (
          <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-8 text-center text-[#7A6A5B]">
            {loading
              ? 'Đang tải danh sách phiếu chuyển kho 2 bước...'
              : 'Chưa có phiếu chuyển kho 2 bước nào.'}
          </p>
        ) : (
          transfersPag.paginatedItems.map((tr) => {
            const meta = TRANSFER_STATUS_META[tr.status];
            return (
              <article
                key={tr.id}
                className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-mono text-sm text-[#1C1410]">
                        {tr.transferCode}
                      </strong>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${meta.cls}`}
                      >
                        {meta.label}
                      </span>
                      <span className="rounded-full bg-white px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[#1C1410]">
                        {tr.fromWarehouseCode} → {tr.toWarehouseCode}
                      </span>
                    </div>
                    <p className="font-mono text-[11px] text-[#7A6A5B]">
                      Tạo: {formatDateTime(tr.createdAt)}
                      {tr.expectedArrivalDate
                        ? ` · Dự kiến đến: ${tr.expectedArrivalDate}`
                        : ''}
                      {showCostData && typeof tr.totalValueVnd === 'number'
                        ? ` · Giá trị tồn chuyển: ${FORMAT_VND(tr.totalValueVnd)}`
                        : ''}
                    </p>
                    {tr.note ? (
                      <p className="text-[11px] text-[#5C4B41]">{tr.note}</p>
                    ) : null}
                  </div>

                  {canWriteInventory ? (
                    <div className="flex flex-wrap gap-2">
                      {tr.status === WarehouseTransferStatus.DRAFT ? (
                        <button
                          type="button"
                          disabled={busyKey === `approve-${tr.id}`}
                          onClick={() => void handleStep(tr, 'approve')}
                          className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[10.5px] font-medium uppercase text-[#EBCF8F]"
                        >
                          1. Duyệt phiếu
                        </button>
                      ) : null}
                      {tr.status === WarehouseTransferStatus.APPROVED ? (
                        <button
                          type="button"
                          disabled={busyKey === `dispatch-${tr.id}`}
                          onClick={() => void handleStep(tr, 'dispatch')}
                          className="rounded-full bg-[#8A672C] px-4 py-1.5 text-[10.5px] font-medium uppercase text-white"
                        >
                          2. Xuất chuyển kho (IN_TRANSIT)
                        </button>
                      ) : null}
                      {tr.status === WarehouseTransferStatus.IN_TRANSIT ||
                      tr.status === WarehouseTransferStatus.RECEIVED_PARTIAL ? (
                        <button
                          type="button"
                          data-testid={`btn-receive-transfer-${tr.id}`}
                          onClick={() => openReceiveModal(tr)}
                          className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[10.5px] font-medium uppercase text-white"
                        >
                          3. Xác nhận nhập kho nhận
                        </button>
                      ) : null}
                      {tr.status === WarehouseTransferStatus.DRAFT ||
                      tr.status === WarehouseTransferStatus.APPROVED ? (
                        <button
                          type="button"
                          disabled={busyKey === `cancel-${tr.id}`}
                          onClick={() => void handleStep(tr, 'cancel')}
                          className="rounded-full border border-[#8B2E2E]/45 bg-white px-3 py-1.5 text-[10.5px] text-[#8B2E2E]"
                        >
                          Hủy
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Items Table */}
                {tr.items.length > 0 ? (
                  <div className="mt-3 overflow-x-auto rounded-xl border border-[#B08A4A]/20 bg-white">
                    <table className="w-full text-left text-[11px]">
                      <thead className="border-b border-[#B08A4A]/15 bg-[#F4EBDA]/60 text-[10px] uppercase text-[#8A672C]">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2">SKU</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Yêu cầu</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Đã xuất</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Đã nhận đạt</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Hư hỏng VC</th>
                          {showCostData ? (
                            <th className="whitespace-nowrap px-3 py-2 text-right">
                              WAC chuyển kho
                            </th>
                          ) : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#B08A4A]/10 font-mono">
                        {tr.items.map((it) => (
                          <tr key={it.id}>
                            <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-[#1C1410]">
                              {it.skuCode || it.skuId.slice(0, 14)}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-1.5 text-right">
                              {it.requestedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-1.5 text-right text-sky-900">
                              {it.dispatchedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-1.5 text-right font-semibold text-[#1E4B32]">
                              {it.receivedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-1.5 text-right text-[#8B2E2E]">
                              {it.damagedQty}
                            </td>
                            {showCostData ? (
                              <td className="adm-tabular whitespace-nowrap px-3 py-1.5 text-right text-[#8A672C]">
                                {typeof it.unitCostVnd === 'number'
                                  ? FORMAT_VND(it.unitCostVnd)
                                  : '—'}
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>
      <PaginationBar
        page={transfersPag.page}
        pageSize={transfersPag.pageSize}
        totalItems={transfersPag.totalItems}
        onPageChange={transfersPag.setPage}
        onPageSizeChange={transfersPag.setPageSize}
        pageSizeOptions={transfersPag.pageSizeOptions}
        itemLabel="phiếu chuyển kho"
        className="rounded-2xl"
      />

      {/* RECEIVE MODAL (with acceptedQty + damagedQty) */}
      {receivingOrder ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xác nhận nhập kho nhận phiếu chuyển kho"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleSubmitReceive}
            className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-3xl border border-[#2E6B47]/45 bg-[#FBF7EF] p-6 shadow-2xl text-xs"
          >
            <p className="ledger-eyebrow text-[#1E4B32]">
              Confirm Transfer Receipt · {receivingOrder.transferCode}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Xác nhận Nhập Kho {receivingOrder.toWarehouseCode}
            </h3>
            <p className="mt-1 text-[#5C4B41]">
              Nhập số lượng đạt chuẩn (cộng <code>availableQty</code>) và số
              lượng hư hỏng trong vận chuyển (cộng <code>damagedQty</code>).
            </p>

            <div className="mt-4 space-y-2.5">
              {receiveLines.map((line, idx) => (
                <div
                  key={line.transferItemId}
                  className="grid items-end gap-2 rounded-2xl border border-[#B08A4A]/25 bg-white p-3 sm:grid-cols-3"
                >
                  <div>
                    <p className="font-mono font-semibold text-[#1C1410]">
                      {line.skuCode}
                    </p>
                    <p className="text-[10.5px] text-[#7A6A5B]">
                      Đang đi đường: {line.remainingInTransit} sp
                    </p>
                  </div>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#1E4B32]">
                      Nhận đạt (acceptedQty)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={line.remainingInTransit}
                      value={line.acceptedQty}
                      onChange={(e) => {
                        const acc = Math.max(0, Number(e.target.value) || 0);
                        setReceiveLines((prev) =>
                          prev.map((x, i) =>
                            i === idx
                              ? {
                                  ...x,
                                  acceptedQty: Math.min(
                                    x.remainingInTransit,
                                    acc,
                                  ),
                                }
                              : x,
                          ),
                        );
                      }}
                      className="mt-1 w-full rounded-xl border border-[#2E6B47]/40 bg-[#F2FBF6] px-2.5 py-1.5 font-mono font-semibold text-[#1E4B32]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#8B2E2E]">
                      Hư hỏng VC (damagedQty)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={line.remainingInTransit}
                      value={line.damagedQty}
                      onChange={(e) => {
                        const dmg = Math.max(0, Number(e.target.value) || 0);
                        setReceiveLines((prev) =>
                          prev.map((x, i) =>
                            i === idx
                              ? {
                                  ...x,
                                  damagedQty: Math.min(
                                    x.remainingInTransit,
                                    dmg,
                                  ),
                                }
                              : x,
                          ),
                        );
                      }}
                      className="mt-1 w-full rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-2.5 py-1.5 font-mono font-semibold text-[#8B2E2E]"
                    />
                  </label>
                </div>
              ))}

              <input
                type="text"
                value={receiveNote}
                onChange={(e) => setReceiveNote(e.target.value)}
                placeholder="Ghi chú biên bản giao nhận kho..."
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
              />
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReceivingOrder(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyKey === `receive-${receivingOrder.id}`}
                className="rounded-full bg-[#1E4B32] px-6 py-2 font-medium uppercase tracking-[0.14em] text-white"
              >
                {busyKey === `receive-${receivingOrder.id}`
                  ? 'Đang xác nhận...'
                  : 'Hoàn tất Nhập kho nhận'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
