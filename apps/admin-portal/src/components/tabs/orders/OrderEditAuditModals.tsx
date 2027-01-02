'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  ShippingMethod,
  type OrderDTO,
  type OrderEditHistoryDTO,
  type OrderItemDTO,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import type { HumanSkuDisplayMeta } from '../procurement/procurement-utils';
import { OrderGarmentThumb } from './OrderGarmentThumb';
import {
  FORMAT_VND,
  SHIPPING_METHOD_LABELS,
  cleanOrderColorName,
  formatDateTime,
  formatWarehouseLabel,
} from './order-utils';

export interface OrderEditModalProps {
  order: OrderDTO | null;
  warehouses: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  onClose: () => void;
  onSaved: () => void;
}

export function OrderEditModal({
  order,
  warehouses,
  skuLookupMap,
  onClose,
  onSaved,
}: OrderEditModalProps) {
  const [recipientName, setRecipientName] = useState('');
  const [phone, setPhone] = useState('');
  const [streetLine, setStreetLine] = useState('');
  const [wardName, setWardName] = useState('');
  const [districtName, setDistrictName] = useState('');
  const [provinceName, setProvinceName] = useState('');
  const [shippingMethod, setShippingMethod] = useState<ShippingMethod>(
    ShippingMethod.GHN,
  );
  const [giftNote, setGiftNote] = useState('');
  const [assignedWarehouseCode, setAssignedWarehouseCode] = useState('');
  const [itemWarehouseMap, setItemWarehouseMap] = useState<
    Record<string, string>
  >({});
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!order) return;
    setRecipientName(order.shippingAddress?.recipientName || '');
    setPhone(order.shippingAddress?.phone || '');
    setStreetLine(order.shippingAddress?.streetLine || '');
    setWardName(order.shippingAddress?.wardName || '');
    setDistrictName(order.shippingAddress?.districtName || '');
    setProvinceName(order.shippingAddress?.provinceName || '');
    setShippingMethod(order.shippingMethod);
    setGiftNote(order.giftNote || '');
    setAssignedWarehouseCode(order.shipment?.warehouseCode || '');
    const map: Record<string, string> = {};
    for (const item of order.items) {
      map[item.id] =
        item.assignedWarehouseCode || order.shipment?.warehouseCode || '';
    }
    setItemWarehouseMap(map);
    setReason('');
    setError(null);
  }, [order]);

  if (!order) return null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (reason.trim().length < 2) {
      setError('Vui lòng nhập lý do chỉnh sửa đơn hàng (tối thiểu 2 ký tự).');
      return;
    }

    setSaving(true);
    setError(null);

    const itemPatches = order.items
      .map((item) => {
        const nextWarehouse = itemWarehouseMap[item.id];
        if (
          !nextWarehouse ||
          nextWarehouse === (item.assignedWarehouseCode || '')
        ) {
          return null;
        }
        return { orderItemId: item.id, assignedWarehouseCode: nextWarehouse };
      })
      .filter(Boolean);

    const res = await adminFetch<OrderDTO>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          shippingAddress: {
            recipientName: recipientName.trim() || undefined,
            phone: phone.trim() || undefined,
            streetLine: streetLine.trim() || undefined,
            wardName: wardName.trim() || undefined,
            districtName: districtName.trim() || undefined,
            provinceName: provinceName.trim() || undefined,
          },
          customerPhone: phone.trim() || undefined,
          shippingMethod,
          giftNote: giftNote.trim() || null,
          assignedWarehouseCode: assignedWarehouseCode || undefined,
          items: itemPatches.length > 0 ? itemPatches : undefined,
          reason: reason.trim(),
        }),
      },
    );

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'CHỈNH SỬA ĐƠN TRƯỚC ĐÓNG GÓI',
        message: `Đã cập nhật đơn ${order.orderCode} và lưu lịch sử thay đổi (lần sửa #${(order.editVersion ?? 1) + 1}).`,
      });
      onSaved();
      onClose();
    } else {
      setError(
        res.error?.message ||
          `Không thể chỉnh sửa đơn ${order.orderCode}. Đơn đã bàn giao vận chuyển bị khóa chỉnh sửa.`,
      );
    }
    setSaving(false);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Chỉnh sửa đơn hàng trước đóng gói"
      data-testid="order-edit-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <form
        onSubmit={handleSubmit}
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Chỉnh sửa trước đóng gói · {order.orderCode} · Phiên bản #
              {order.editVersion ?? 1}
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
              Chỉnh sửa Địa chỉ, Ghi chú &amp; Kho xuất
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs text-[var(--adm-text-muted)]"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 space-y-4 text-xs">
          <div className="grid gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 sm:grid-cols-2">
            <label className="block">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Người nhận
              </span>
              <input
                type="text"
                value={recipientName}
                onChange={(e) => setRecipientName(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>
            <label className="block">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Số điện thoại
              </span>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Số nhà / Đường
              </span>
              <input
                type="text"
                value={streetLine}
                onChange={(e) => setStreetLine(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>
            <input
              type="text"
              value={wardName}
              onChange={(e) => setWardName(e.target.value)}
              placeholder="Phường / Xã"
              className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            />
            <input
              type="text"
              value={districtName}
              onChange={(e) => setDistrictName(e.target.value)}
              placeholder="Quận / Huyện"
              className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            />
            <input
              type="text"
              value={provinceName}
              onChange={(e) => setProvinceName(e.target.value)}
              placeholder="Tỉnh / TP"
              className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            />
            <label className="block">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Đơn vị vận chuyển
              </span>
              <select
                value={shippingMethod}
                onChange={(e) =>
                  setShippingMethod(e.target.value as ShippingMethod)
                }
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              >
                {Object.values(ShippingMethod).map((sm) => (
                  <option key={sm} value={sm}>
                    {SHIPPING_METHOD_LABELS[sm]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Kho xuất mặc định
              </span>
              <select
                value={assignedWarehouseCode}
                onChange={(e) => setAssignedWarehouseCode(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
              >
                <option value="">Giữ nguyên phân bổ hiện tại</option>
                {warehouses.map((wh) => (
                  <option key={wh.code} value={wh.code}>
                    {formatWarehouseLabel(wh.code, warehouses)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block sm:col-span-2">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Thiệp quà tặng / Ghi chú
              </span>
              <input
                type="text"
                maxLength={140}
                value={giftNote}
                onChange={(e) => setGiftNote(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>
          </div>

          {/* Per-item warehouse assignment */}
          {order.items.length > 0 ? (
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Kho phân bổ theo dòng SKU
              </p>
              <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
                Khách muốn đổi size: hủy món đó rồi tạo đơn mới, để kho xuất
                đúng hàng.
              </p>
              <div className="mt-2.5 space-y-2">
                {order.items.map((item) => {
                  return (
                    <div
                      key={item.id}
                      className="grid items-center gap-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-2.5 sm:grid-cols-[1.9fr_1.35fr]"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <OrderGarmentThumb
                          skuId={item.skuId}
                          skuCode={item.skuCode}
                          alt={item.productName}
                          skuLookupMap={skuLookupMap}
                        />
                        <div className="min-w-0">
                          <p className="truncate font-medium text-[var(--adm-text)]">
                            {item.productName}
                          </p>
                          <p className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                            {item.skuCode} · Size {item.sizeCode} × {item.qty}
                          </p>
                        </div>
                      </div>
                      <select
                        value={itemWarehouseMap[item.id] ?? ''}
                        onChange={(e) =>
                          setItemWarehouseMap((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        aria-label={`Kho xuất của ${item.skuCode}`}
                        className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-xs"
                      >
                        <option value="">Giữ kho hiện tại</option>
                        {warehouses.map((wh) => (
                          <option key={wh.code} value={wh.code}>
                            {formatWarehouseLabel(wh.code, warehouses)}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <label className="block">
            <span className="uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              Lý do chỉnh sửa (Bắt buộc để lưu lịch sử thay đổi) *
            </span>
            <textarea
              rows={2}
              required
              minLength={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="VD: Khách gọi hotline đổi địa chỉ nhận sang văn phòng Quận 1..."
              className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3 text-xs"
            />
          </label>

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-3.5 py-2 text-xs text-[#C81E1E]"
            >
              {error}
            </p>
          ) : null}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={saving}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-medium uppercase tracking-[0.16em] text-[var(--adm-surface)] disabled:opacity-50"
          >
            {saving ? 'Đang lưu...' : 'Lưu thay đổi đơn hàng'}
          </button>
        </div>
      </form>
    </div>
  );
}

export interface OrderEditHistoryDrawerProps {
  orderCode: string | null;
  onClose: () => void;
}

export function OrderEditHistoryDrawer({
  orderCode,
  onClose,
}: OrderEditHistoryDrawerProps) {
  const [history, setHistory] = useState<OrderEditHistoryDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const historyPag = usePagination(history, {
    defaultPageSize: 10,
    resetDeps: [orderCode],
  });

  useEffect(() => {
    if (!orderCode) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/edit-history`,
    ).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setHistory(
          extractList<OrderEditHistoryDTO>(res.data, [
            'items',
            'history',
            'records',
          ]),
        );
      } else {
        setError(
          res.error?.message || 'Chưa thể tải nhật ký chỉnh sửa đơn hàng.',
        );
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [orderCode]);

  if (!orderCode) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Lịch sử chỉnh sửa đơn hàng"
      data-testid="order-edit-history-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[2px]"
    >
      <div className="adm-drawer-enter flex h-full w-full max-w-xl flex-col border-l border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Nhật ký thay đổi thông tin đơn hàng
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
              Lịch sử chỉnh sửa đơn {orderCode}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs text-[var(--adm-text-muted)]"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 flex-1 space-y-3 overflow-y-auto pr-1 text-xs">
          {loading ? (
            <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-center text-[var(--adm-text-muted)]">
              Đang tải lịch sử kiểm toán...
            </p>
          ) : error ? (
            <p className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-4 text-[#C81E1E]">
              {error}
            </p>
          ) : history.length === 0 ? (
            <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-center text-[var(--adm-text-muted)]">
              Đơn hàng này chưa có bản ghi chỉnh sửa nào sau khi khởi tạo.
            </p>
          ) : (
            historyPag.paginatedItems.map((entry) => (
              <article
                key={entry.id}
                className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                    Lần sửa #{entry.versionNo}
                  </span>
                  <span className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                    {formatDateTime(entry.createdAt)}
                  </span>
                </div>
                <p className="mt-2 font-medium text-[var(--adm-text)]">
                  Lý do: &ldquo;{entry.reason}&rdquo;
                </p>
                <p className="mt-0.5 font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                  Người sửa: {entry.editedByEmail || entry.editedBy || 'Quản trị viên'}
                </p>

                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 p-2.5">
                    <p className="font-mono text-[9.5px] font-semibold uppercase text-rose-700 dark:text-rose-300">
                      Trước khi sửa
                    </p>
                    <pre className="mt-1 max-h-32 overflow-auto font-mono text-[10px] text-[var(--adm-text-muted)]">
                      {JSON.stringify(entry.beforeSnapshot, null, 2)}
                    </pre>
                  </div>
                  <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/12 p-2.5">
                    <p className="font-mono text-[9.5px] font-semibold uppercase text-emerald-700 dark:text-emerald-300">
                      Sau khi sửa
                    </p>
                    <pre className="mt-1 max-h-32 overflow-auto font-mono text-[10px] text-[var(--adm-text)]">
                      {JSON.stringify(entry.afterSnapshot, null, 2)}
                    </pre>
                  </div>
                </div>
              </article>
            ))
          )}
        </div>
        <PaginationBar
          compact
          page={historyPag.page}
          pageSize={historyPag.pageSize}
          totalItems={historyPag.totalItems}
          onPageChange={historyPag.setPage}
          onPageSizeChange={historyPag.setPageSize}
          pageSizeOptions={historyPag.pageSizeOptions}
          itemLabel="lịch sử sửa"
          className="mt-3 rounded-2xl"
        />
      </div>
    </div>
  );
}

export interface PartialCancelItemModalProps {
  target: { order: OrderDTO; item: OrderItemDTO } | null;
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  onClose: () => void;
  onCancelled: () => void;
}

export function PartialCancelItemModal({
  target,
  skuLookupMap,
  onClose,
  onCancelled,
}: PartialCancelItemModalProps) {
  const [qty, setQty] = useState(1);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remainingQty = target
    ? Math.max(0, target.item.qty - (target.item.cancelledQty ?? 0))
    : 0;

  useEffect(() => {
    if (!target) return;
    setQty(1);
    setReason('');
    setError(null);
  }, [target]);

  if (!target) return null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (reason.trim().length < 2) {
      setError('Vui lòng nhập lý do hủy dòng sản phẩm.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(target.order.orderCode)}/items/${encodeURIComponent(target.item.id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({
          qty: Math.min(remainingQty, Math.max(1, qty)),
          reason: reason.trim(),
        }),
      },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'info',
        title: 'HỦY MỘT PHẦN DÒNG SKU',
        message: `Đã hủy ${qty} × ${target.item.skuCode} trên đơn ${target.order.orderCode} (tồn kho & hoàn tiền một phần đã tự động xử lý).`,
      });
      onCancelled();
      onClose();
    } else {
      setError(
        res.error?.message ||
          `Không thể hủy dòng ${target.item.skuCode} trên đơn ${target.order.orderCode}.`,
      );
    }
    setBusy(false);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Hủy một phần dòng sản phẩm"
      data-testid="partial-cancel-item-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface-subtle)] p-6 shadow-2xl text-xs"
      >
        <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#C81E1E]">
          Hủy lẻ sản phẩm trong đơn · {target.order.orderCode}
        </p>
        <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
          Hủy dòng {target.item.skuCode}
        </h3>
        <div className="mt-2 flex items-center gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5">
          <OrderGarmentThumb
            skuId={target.item.skuId}
            skuCode={target.item.skuCode}
            alt={target.item.productName}
            skuLookupMap={skuLookupMap}
          />
          <div className="min-w-0">
            <p className="truncate font-medium text-[var(--adm-text)]">
              {target.item.productName}
            </p>
            <p className="text-[11px] text-[var(--adm-text-muted)]">
              {cleanOrderColorName(target.item.colorName)} · Size{' '}
              {target.item.sizeCode} · Đơn giá ròng:{' '}
              <strong className="font-mono">
                {FORMAT_VND(target.item.netRefundableUnitVnd)}
              </strong>
            </p>
            <p className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
              Còn hiệu lực: {remainingQty} / {target.item.qty} chiếc
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          <label className="block">
            <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Số lượng hủy (1 – {Math.max(1, remainingQty)})
            </span>
            <input
              type="number"
              min={1}
              max={Math.max(1, remainingQty)}
              required
              value={qty}
              onChange={(e) => setQty(Number(e.target.value))}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
            />
          </label>
          <label className="block">
            <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Lý do hủy dòng *
            </span>
            <textarea
              rows={2}
              required
              minLength={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="VD: Khách bỏ bớt 1 chiếc áo sơ mi trước khi đóng gói..."
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-2.5 text-xs"
            />
          </label>
          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-3 py-2 text-[#C81E1E]"
            >
              {error}
            </p>
          ) : null}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-[var(--adm-text-muted)]"
          >
            Đóng
          </button>
          <button
            type="submit"
            disabled={busy || remainingQty <= 0}
            className="rounded-full bg-[#C81E1E] px-5 py-2 font-medium uppercase tracking-[0.14em] text-white disabled:opacity-50"
          >
            {busy ? 'Đang hủy dòng...' : 'Xác nhận Hủy dòng'}
          </button>
        </div>
      </form>
    </div>
  );
}
