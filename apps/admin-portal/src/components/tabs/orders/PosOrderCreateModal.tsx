'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  OrderChannel,
  PaymentMethod,
  ShippingMethod,
  type OrderDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  ORDER_CHANNEL_LABELS,
  PAYMENT_METHOD_LABELS,
  SHIPPING_METHOD_LABELS,
} from './order-utils';

interface CustomerOption {
  id: string;
  email?: string | null;
  fullName?: string | null;
  name?: string | null;
  phone?: string | null;
}

interface PosOrderLineDraft {
  rowId: string;
  skuId: string;
  warehouseCode: string;
  qty: number;
}

export interface PosOrderCreateModalProps {
  open: boolean;
  warehouses: readonly WarehouseDto[];
  stockLevels: readonly StockLevelAdminDto[];
  onClose: () => void;
  onCreated: (order: OrderDTO) => void;
}

function createDraftLine(
  skuId = '',
  warehouseCode = '',
  qty = 1,
): PosOrderLineDraft {
  return {
    rowId: `pos-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    skuId,
    warehouseCode,
    qty,
  };
}

export function PosOrderCreateModal({
  open,
  warehouses,
  stockLevels,
  onClose,
  onCreated,
}: PosOrderCreateModalProps) {
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [orderChannel, setOrderChannel] = useState<OrderChannel>(
    OrderChannel.SHOWROOM_POS,
  );
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    PaymentMethod.CASH,
  );
  const [shippingMethod, setShippingMethod] = useState<ShippingMethod>(
    ShippingMethod.PICKUP,
  );
  const [immediateCounterHandover, setImmediateCounterHandover] =
    useState(true);

  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [provinceName, setProvinceName] = useState('Hà Nội');
  const [districtName, setDistrictName] = useState('Hoàn Kiếm');
  const [wardName, setWardName] = useState('Tràng Tiền');
  const [streetLine, setStreetLine] = useState(
    'Nhận trực tiếp tại Showroom 28 Tràng Tiền',
  );
  const [voucherCode, setVoucherCode] = useState('');
  const [giftNote, setGiftNote] = useState('');
  const [staffNote, setStaffNote] = useState('');

  const [lines, setLines] = useState<PosOrderLineDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<OrderDTO | null>(null);

  const defaultWarehouseCode = useMemo(
    () => warehouses[0]?.code || stockLevels[0]?.warehouseCode || 'CENTRAL_WH',
    [warehouses, stockLevels],
  );

  const uniqueSkus = useMemo(() => {
    const map = new Map<
      string,
      { skuId: string; skuCode: string; totalAvailable: number }
    >();
    for (const row of stockLevels) {
      const existing = map.get(row.skuId);
      if (existing) {
        existing.totalAvailable += Math.max(0, row.availableQty);
      } else {
        map.set(row.skuId, {
          skuId: row.skuId,
          skuCode: row.skuCode || row.skuId,
          totalAvailable: Math.max(0, row.availableQty),
        });
      }
    }
    return Array.from(map.values());
  }, [stockLevels]);

  const stockLookup = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of stockLevels) {
      map.set(`${row.skuId}::${row.warehouseCode}`, row.availableQty);
    }
    return map;
  }, [stockLevels]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCreatedResult(null);
    if (lines.length === 0 && uniqueSkus.length > 0) {
      const firstRow =
        stockLevels.find((s) => s.availableQty > 0) ?? stockLevels[0];
      setLines([
        createDraftLine(
          firstRow?.skuId ?? uniqueSkus[0]!.skuId,
          firstRow?.warehouseCode ?? defaultWarehouseCode,
          1,
        ),
      ]);
    }
    void adminFetch<unknown>('/api/v1/admin/customers').then((res) => {
      if (res.ok) {
        setCustomers(
          extractList<CustomerOption>(res.data, ['items', 'customers', 'users']),
        );
      }
    });
  }, [open, lines.length, uniqueSkus, stockLevels, defaultWarehouseCode]);

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return customers.slice(0, 20);
    return customers
      .filter((c) => {
        const hay = [c.fullName, c.name, c.email, c.phone, c.id]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 20);
  }, [customers, customerSearch]);

  if (!open) return null;

  const handleSelectCustomer = (customerId: string) => {
    setSelectedCustomerId(customerId);
    const found = customers.find((c) => c.id === customerId);
    if (found) {
      setCustomerName(found.fullName || found.name || '');
      setCustomerPhone(found.phone || '');
      setCustomerEmail(found.email || '');
    }
  };

  const handleChannelChange = (nextChannel: OrderChannel) => {
    setOrderChannel(nextChannel);
    if (nextChannel === OrderChannel.SHOWROOM_POS) {
      setPaymentMethod(PaymentMethod.CASH);
      setShippingMethod(ShippingMethod.PICKUP);
      setImmediateCounterHandover(true);
    } else if (
      nextChannel === OrderChannel.TELESALE ||
      nextChannel === OrderChannel.ZALO_OA
    ) {
      setPaymentMethod(PaymentMethod.VIETQR);
      setShippingMethod(ShippingMethod.GHN);
      setImmediateCounterHandover(false);
    } else if (nextChannel === OrderChannel.DRAFT) {
      setPaymentMethod(PaymentMethod.COD);
      setShippingMethod(ShippingMethod.GHN);
      setImmediateCounterHandover(false);
    }
  };

  const handleAddLine = () => {
    const nextRow =
      stockLevels.find(
        (s) =>
          s.availableQty > 0 && !lines.some((line) => line.skuId === s.skuId),
      ) ?? stockLevels[0];
    setLines((prev) => [
      ...prev,
      createDraftLine(
        nextRow?.skuId ?? '',
        nextRow?.warehouseCode ?? defaultWarehouseCode,
        1,
      ),
    ]);
  };

  const handleUpdateLine = (
    rowId: string,
    patch: Partial<Omit<PosOrderLineDraft, 'rowId'>>,
  ) => {
    setLines((prev) =>
      prev.map((item) => (item.rowId === rowId ? { ...item, ...patch } : item)),
    );
  };

  const handleRemoveLine = (rowId: string) => {
    setLines((prev) =>
      prev.length <= 1 ? prev : prev.filter((item) => item.rowId !== rowId),
    );
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validLines = lines.filter((l) => l.skuId.trim() && l.qty > 0);
    if (validLines.length === 0) {
      setError('Vui lòng chọn ít nhất 1 dòng SKU hợp lệ.');
      return;
    }
    if (!customerName.trim() || customerPhone.trim().length < 8) {
      setError('Vui lòng nhập Tên khách hàng và Số điện thoại (tối thiểu 8 ký tự).');
      return;
    }

    setSubmitting(true);
    setError(null);

    const payload = {
      orderChannel,
      customerId: selectedCustomerId || undefined,
      userId: selectedCustomerId || undefined,
      customerName: customerName.trim(),
      customerPhone: customerPhone.trim(),
      customerEmail: customerEmail.trim() || undefined,
      shippingAddress: {
        recipientName: customerName.trim(),
        phone: customerPhone.trim(),
        provinceName: provinceName.trim() || 'Hà Nội',
        districtName: districtName.trim() || 'Hoàn Kiếm',
        wardName: wardName.trim() || 'Tràng Tiền',
        streetLine: streetLine.trim() || 'Showroom TryVibe Atelier',
      },
      shippingMethod,
      paymentMethod,
      immediateCounterHandover:
        orderChannel === OrderChannel.SHOWROOM_POS &&
        (paymentMethod === PaymentMethod.CASH ||
          paymentMethod === PaymentMethod.POS_CARD)
          ? immediateCounterHandover
          : false,
      markPaidImmediately:
        paymentMethod === PaymentMethod.CASH ||
        paymentMethod === PaymentMethod.POS_CARD,
      preferredWarehouseCode: validLines[0]?.warehouseCode || undefined,
      voucherCode: voucherCode.trim() || undefined,
      giftNote: giftNote.trim() || undefined,
      staffNote: staffNote.trim() || undefined,
      items: validLines.map((line) => ({
        skuId: line.skuId,
        qty: Math.max(1, Number(line.qty) || 1),
        warehouseCode: line.warehouseCode || undefined,
      })),
    };

    const res = await adminFetch<OrderDTO>('/api/v1/admin/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (res.ok && res.data) {
      setCreatedResult(res.data);
      emitPortalToast({
        kind: 'success',
        title: 'TẠO ĐƠN POS / TELESALE THÀNH CÔNG',
        message: `Đã tạo đơn ${res.data.orderCode} (${ORDER_CHANNEL_LABELS[orderChannel]} · ${FORMAT_VND(res.data.totalAmountVnd)}).`,
      });
      onCreated(res.data);
    } else {
      setError(
        res.error?.message ||
          'Tạo đơn hàng thất bại. Kiểm tra tồn kho khả dụng tại kho đã chọn.',
      );
    }
    setSubmitting(false);
  };

  const paymentLink =
    createdResult?.paymentIntent?.paymentUrl ||
    createdResult?.paymentIntent?.vietQrImageUrl ||
    createdResult?.paymentIntent?.sepayQrImageUrl ||
    null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Tạo đơn hàng POS / Telesale / Đơn nháp"
      data-testid="pos-create-order-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
    >
      <div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-3xl border border-[#B08A4A]/45 bg-[#FBF7EF] p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/25 pb-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Assisted Order Creation · Showroom POS · Telesale · Zalo OA · Draft
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Tạo Đơn hàng Tại quầy / Telesale
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3.5 py-1.5 text-xs text-[#5C4B41] hover:bg-white"
          >
            Đóng
          </button>
        </div>

        {createdResult ? (
          <div className="mt-5 space-y-4 rounded-2xl border border-[#2E6B47]/40 bg-[#F2FBF6] p-5 text-xs text-[#1E4B32]">
            <p className="font-mono text-sm font-bold">
              ✓ Đã khởi tạo thành công đơn {createdResult.orderCode} (
              {createdResult.status})
            </p>
            <p>
              Tổng thanh toán:{' '}
              <strong className="font-mono">
                {FORMAT_VND(createdResult.totalAmountVnd)}
              </strong>{' '}
              · Phương thức: <strong>{createdResult.paymentMethod}</strong> ·
              Vận chuyển: <strong>{createdResult.shippingMethod}</strong>
            </p>
            {paymentLink ? (
              <div className="rounded-xl border border-[#B08A4A]/35 bg-white p-3.5 text-[#1C1410]">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#8A672C]">
                  Payment Link / VietQR gửi khách Telesale / Zalo OA
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <code className="flex-1 break-all rounded-lg bg-[#FBF7EF] px-2.5 py-1.5 text-[11px]">
                    {paymentLink}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(paymentLink);
                      emitPortalToast({
                        kind: 'info',
                        title: 'ĐÃ SAO CHÉP LINK',
                        message: 'Đã sao chép Payment Link vào bộ nhớ tạm.',
                      });
                    }}
                    className="rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[10px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F]"
                  >
                    Sao chép Link
                  </button>
                </div>
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreatedResult(null)}
                className="rounded-full border border-[#1E4B32] bg-white px-4 py-2 text-xs font-medium text-[#1E4B32]"
              >
                Tạo đơn tiếp theo
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-medium text-[#EBCF8F]"
              >
                Hoàn tất
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-5 text-xs">
            {/* Channel Selector */}
            <div>
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                1. Kênh bán hàng (Order Channel)
              </span>
              <div className="mt-2 flex flex-wrap gap-2">
                {(
                  [
                    OrderChannel.SHOWROOM_POS,
                    OrderChannel.TELESALE,
                    OrderChannel.ZALO_OA,
                    OrderChannel.DRAFT,
                  ] as const
                ).map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => handleChannelChange(ch)}
                    className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                      orderChannel === ch
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/40 bg-white text-[#5C4B41] hover:border-[#1C1410]'
                    }`}
                  >
                    {ORDER_CHANNEL_LABELS[ch]}
                  </button>
                ))}
              </div>
            </div>

            {/* Customer Lookup or Walk-in */}
            <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
              <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                2. Khách hàng (Tìm sẵn hoặc Khách vãng lai Walk-in)
              </p>

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                    Tìm khách hàng hiện có
                  </span>
                  <input
                    type="search"
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="Nhập tên, SĐT hoặc email..."
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                    Chọn khách đã đăng ký ({filteredCustomers.length})
                  </span>
                  <select
                    value={selectedCustomerId}
                    onChange={(e) => handleSelectCustomer(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  >
                    <option value="">-- Khách vãng lai (Walk-in) --</option>
                    {filteredCustomers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName || c.name || c.email || c.id} ·{' '}
                        {c.phone || c.email || ''}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Họ tên người nhận *
                  </span>
                  <input
                    type="text"
                    required
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Nguyễn Minh Châu"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Số điện thoại *
                  </span>
                  <input
                    type="text"
                    required
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="0901234567"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                    Email (nhận hóa đơn / Payment Link)
                  </span>
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="ten@gmail.com"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                    Địa chỉ giao hàng / Showroom
                  </span>
                  <input
                    type="text"
                    value={streetLine}
                    onChange={(e) => setStreetLine(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  />
                </label>

                <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                  <input
                    type="text"
                    value={wardName}
                    onChange={(e) => setWardName(e.target.value)}
                    placeholder="Phường / Xã"
                    className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 text-xs"
                  />
                  <input
                    type="text"
                    value={districtName}
                    onChange={(e) => setDistrictName(e.target.value)}
                    placeholder="Quận / Huyện"
                    className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 text-xs"
                  />
                  <input
                    type="text"
                    value={provinceName}
                    onChange={(e) => setProvinceName(e.target.value)}
                    placeholder="Tỉnh / TP"
                    className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 text-xs"
                  />
                </div>
              </div>
            </div>

            {/* Multi-SKU Warehouse Picker */}
            <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                  3. Chọn SKU &amp; Kho xuất (Tồn khả dụng thời gian thực)
                </p>
                <button
                  type="button"
                  data-testid="btn-pos-add-line"
                  onClick={handleAddLine}
                  className="rounded-full border border-[#1C1410] px-3 py-1 text-[11px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                >
                  + Thêm dòng SKU
                </button>
              </div>

              <div className="mt-3 space-y-2.5">
                {lines.map((line, index) => {
                  const liveAvl =
                    stockLookup.get(`${line.skuId}::${line.warehouseCode}`) ??
                    0;
                  return (
                    <div
                      key={line.rowId}
                      className="grid items-end gap-2.5 rounded-xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-3 md:grid-cols-[2fr_1.4fr_0.7fr_auto]"
                    >
                      <label className="block">
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                          Dòng #{index + 1} · SKU
                        </span>
                        <select
                          value={line.skuId}
                          onChange={(e) =>
                            handleUpdateLine(line.rowId, {
                              skuId: e.target.value,
                            })
                          }
                          required
                          className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-2 font-mono text-xs"
                        >
                          <option value="">-- Chọn SKU --</option>
                          {uniqueSkus.map((sku) => (
                            <option key={sku.skuId} value={sku.skuId}>
                              {sku.skuCode} (Tổng Avl: {sku.totalAvailable})
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="block">
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                          Kho xuất (Avl tại kho:{' '}
                          <strong
                            className={
                              liveAvl >= line.qty
                                ? 'text-[#1E4B32]'
                                : 'text-[#8B2E2E]'
                            }
                          >
                            {liveAvl}
                          </strong>
                          )
                        </span>
                        <select
                          value={line.warehouseCode}
                          onChange={(e) =>
                            handleUpdateLine(line.rowId, {
                              warehouseCode: e.target.value,
                            })
                          }
                          className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-2 font-mono text-xs"
                        >
                          {warehouses.map((wh) => {
                            const whQty =
                              stockLookup.get(`${line.skuId}::${wh.code}`) ?? 0;
                            return (
                              <option key={wh.code} value={wh.code}>
                                {wh.code} · {wh.name} (Avl: {whQty})
                              </option>
                            );
                          })}
                        </select>
                      </label>

                      <label className="block">
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                          SL
                        </span>
                        <input
                          type="number"
                          min={1}
                          max={99}
                          required
                          value={line.qty}
                          onChange={(e) =>
                            handleUpdateLine(line.rowId, {
                              qty: Math.max(1, Number(e.target.value) || 1),
                            })
                          }
                          className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-2 font-mono text-xs"
                        />
                      </label>

                      <button
                        type="button"
                        disabled={lines.length <= 1}
                        onClick={() => handleRemoveLine(line.rowId)}
                        className="rounded-xl border border-[#8B2E2E]/40 px-3 py-2 text-xs text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white disabled:opacity-35"
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Payment & Shipping */}
            <div className="grid gap-3 rounded-2xl border border-[#B08A4A]/25 bg-white p-4 sm:grid-cols-3">
              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Phương thức thanh toán
                </span>
                <select
                  value={paymentMethod}
                  onChange={(e) =>
                    setPaymentMethod(e.target.value as PaymentMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                >
                  {(
                    [
                      PaymentMethod.CASH,
                      PaymentMethod.POS_CARD,
                      PaymentMethod.VIETQR,
                      PaymentMethod.VNPAY,
                      PaymentMethod.MOMO,
                      PaymentMethod.COD,
                    ] as const
                  ).map((pm) => (
                    <option key={pm} value={pm}>
                      {PAYMENT_METHOD_LABELS[pm]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Giao vận / Nhận hàng
                </span>
                <select
                  value={shippingMethod}
                  onChange={(e) =>
                    setShippingMethod(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                >
                  {(
                    [
                      ShippingMethod.PICKUP,
                      ShippingMethod.GHN,
                      ShippingMethod.GHTK,
                      ShippingMethod.AHAMOVE_2H,
                      ShippingMethod.VIETTEL_POST,
                    ] as const
                  ).map((sm) => (
                    <option key={sm} value={sm}>
                      {SHIPPING_METHOD_LABELS[sm]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Mã Voucher (tùy chọn)
                </span>
                <input
                  type="text"
                  value={voucherCode}
                  onChange={(e) => setVoucherCode(e.target.value)}
                  placeholder="VD: ATELIER10"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block sm:col-span-2">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                  Ghi chú nhân viên (staffNote)
                </span>
                <input
                  type="text"
                  value={staffNote}
                  onChange={(e) => setStaffNote(e.target.value)}
                  placeholder="VD: Khách thử tại showroom Hà Nội, lấy hộp lụa cổ điển..."
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                  Thiệp quà tặng
                </span>
                <input
                  type="text"
                  maxLength={140}
                  value={giftNote}
                  onChange={(e) => setGiftNote(e.target.value)}
                  placeholder="Tối đa 140 ký tự"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                />
              </label>

              {orderChannel === OrderChannel.SHOWROOM_POS &&
              (paymentMethod === PaymentMethod.CASH ||
                paymentMethod === PaymentMethod.POS_CARD) ? (
                <label className="flex items-center gap-2 sm:col-span-3">
                  <input
                    type="checkbox"
                    checked={immediateCounterHandover}
                    onChange={(e) =>
                      setImmediateCounterHandover(e.target.checked)
                    }
                    className="h-4 w-4 accent-[#1C1410]"
                  />
                  <span className="font-medium text-[#1C1410]">
                    Bàn giao hàng trực tiếp tại quầy (chốt thanh toán{' '}
                    <code>SUCCEEDED</code> &amp; trừ kho ngay lập tức)
                  </span>
                </label>
              ) : null}
            </div>

            {error ? (
              <p
                role="alert"
                className="rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-4 py-2.5 text-xs text-[#8B2E2E]"
              >
                {error}
              </p>
            ) : null}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={submitting}
                data-testid="btn-pos-submit-order"
                className="rounded-full bg-[#1C1410] px-6 py-2 text-xs font-medium uppercase tracking-[0.16em] text-[#EBCF8F] disabled:opacity-50"
              >
                {submitting ? 'Đang khởi tạo đơn...' : 'Xác nhận Tạo Đơn'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
