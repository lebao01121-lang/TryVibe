'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  OrderChannel,
  PaymentMethod,
  ShippingMethod,
  type CatalogSkuDirectoryItemDto,
  type OrderDTO,
  type PosVipLookupResultDto,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  fetchAdminCatalogSkuDirectory,
  type HumanSkuDisplayMeta,
} from '../procurement/procurement-utils';
import { OrderGarmentThumb } from './OrderGarmentThumb';
import {
  FORMAT_VND,
  ORDER_CHANNEL_LABELS,
  ORDER_STATUS_STYLE,
  PAYMENT_METHOD_LABELS,
  SHIPPING_METHOD_LABELS,
  cleanOrderColorName,
  formatLoyaltyTierVi,
  formatWarehouseLabel,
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
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  initialChannel?: OrderChannel;
  initialCustomerName?: string;
  initialCustomerPhone?: string;
  onOrderCreatedWithCode?: (orderCode: string) => void;
  onJumpToOrder?: (orderCode: string) => void;
  onClose: () => void;
  onCreated: (order: OrderDTO) => void;
}

let posDraftLineSeq = 0;

function createDraftLine(
  skuId = '',
  warehouseCode = '',
  qty = 1,
): PosOrderLineDraft {
  posDraftLineSeq += 1;
  return {
    rowId: `pos-${Date.now()}-${String(posDraftLineSeq).padStart(4, '0')}`,
    skuId,
    warehouseCode,
    qty,
  };
}

export function PosOrderCreateModal({
  open,
  warehouses,
  stockLevels,
  skuLookupMap,
  initialChannel,
  initialCustomerName,
  initialCustomerPhone,
  onOrderCreatedWithCode,
  onJumpToOrder,
  onClose,
  onCreated,
}: PosOrderCreateModalProps) {
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [skuSearch, setSkuSearch] = useState('');
  const [orderChannel, setOrderChannel] = useState<OrderChannel>(
    initialChannel ?? OrderChannel.SHOWROOM_POS,
  );
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    (initialChannel ?? OrderChannel.SHOWROOM_POS) === OrderChannel.SHOWROOM_POS
      ? PaymentMethod.CASH
      : PaymentMethod.VIETQR,
  );
  const [shippingMethod, setShippingMethod] = useState<ShippingMethod>(
    (initialChannel ?? OrderChannel.SHOWROOM_POS) === OrderChannel.SHOWROOM_POS
      ? ShippingMethod.PICKUP
      : ShippingMethod.GHN,
  );
  const [immediateCounterHandover, setImmediateCounterHandover] = useState(
    (initialChannel ?? OrderChannel.SHOWROOM_POS) === OrderChannel.SHOWROOM_POS,
  );

  const [customerName, setCustomerName] = useState(initialCustomerName ?? '');
  const [customerPhone, setCustomerPhone] = useState(
    initialCustomerPhone ?? '',
  );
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
  const [vipLookupQuery, setVipLookupQuery] = useState('');
  const [vipLookupBusy, setVipLookupBusy] = useState(false);
  const [vipLookupInfo, setVipLookupInfo] =
    useState<PosVipLookupResultDto | null>(null);
  const [vipLookupErr, setVipLookupErr] = useState<string | null>(null);

  const defaultWarehouseCode = useMemo(
    () => warehouses[0]?.code || stockLevels[0]?.warehouseCode || 'CENTRAL_WH',
    [warehouses, stockLevels],
  );

  const uniqueSkus = useMemo(() => {
    const map = new Map<
      string,
      {
        skuId: string;
        skuCode: string;
        productName: string;
        colorName: string;
        sizeCode: string;
        thumbnailUrl: string | null;
        retailPriceVnd: number;
        totalAvailable: number;
      }
    >();
    for (const c of catalogSkus) {
      map.set(c.skuId, {
        skuId: c.skuId,
        skuCode: c.skuCode || c.skuId,
        productName: c.productName || '',
        colorName: c.colorName || '',
        sizeCode: c.sizeCode || '',
        thumbnailUrl: c.thumbnailUrl ?? null,
        retailPriceVnd:
          typeof c.retailPriceVnd === 'number' ? c.retailPriceVnd : 0,
        totalAvailable: 0,
      });
    }
    for (const row of stockLevels) {
      const existing = map.get(row.skuId);
      if (existing) {
        existing.totalAvailable += Math.max(0, row.availableQty);
        if (!existing.skuCode || existing.skuCode === existing.skuId) {
          existing.skuCode = row.skuCode || row.skuId;
        }
      } else {
        map.set(row.skuId, {
          skuId: row.skuId,
          skuCode: row.skuCode || row.skuId,
          productName: '',
          colorName: '',
          sizeCode: '',
          thumbnailUrl: null,
          retailPriceVnd: 0,
          totalAvailable: Math.max(0, row.availableQty),
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const aInStock = a.totalAvailable > 0 ? 1 : 0;
      const bInStock = b.totalAvailable > 0 ? 1 : 0;
      if (aInStock !== bInStock) return bInStock - aInStock;
      return (a.productName || a.skuCode).localeCompare(
        b.productName || b.skuCode,
        'vi',
      );
    });
  }, [catalogSkus, stockLevels]);

  const skuMetaById = useMemo(
    () => new Map(uniqueSkus.map((s) => [s.skuId, s])),
    [uniqueSkus],
  );

  const filteredSkus = useMemo(() => {
    const q = skuSearch.trim().toLowerCase();
    if (!q) return uniqueSkus;
    return uniqueSkus.filter((s) => {
      const hay = `${s.productName} ${s.skuCode} ${s.colorName} ${s.sizeCode}`.toLowerCase();
      return hay.includes(q);
    });
  }, [uniqueSkus, skuSearch]);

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
    const resolvedChannel = initialChannel ?? OrderChannel.SHOWROOM_POS;
    setOrderChannel(resolvedChannel);
    if (resolvedChannel === OrderChannel.SHOWROOM_POS) {
      setPaymentMethod(PaymentMethod.CASH);
      setShippingMethod(ShippingMethod.PICKUP);
      setImmediateCounterHandover(true);
      setStreetLine('Nhận trực tiếp tại Showroom 28 Tràng Tiền');
    } else {
      setPaymentMethod(PaymentMethod.VIETQR);
      setShippingMethod(ShippingMethod.GHN);
      setImmediateCounterHandover(false);
      setStreetLine((prev) =>
        prev === 'Nhận trực tiếp tại Showroom 28 Tràng Tiền' ? '' : prev,
      );
    }
    if (initialCustomerName !== undefined) {
      setCustomerName(initialCustomerName);
    }
    if (initialCustomerPhone !== undefined) {
      setCustomerPhone(initialCustomerPhone);
      setVipLookupQuery(initialCustomerPhone);
    }
    void fetchAdminCatalogSkuDirectory().then((items) => {
      if (items.length > 0) setCatalogSkus(items);
    });
    void adminFetch<unknown>('/api/v1/admin/customers?limit=200').then(
      (res) => {
        if (res.ok) {
          setCustomers(
            extractList<CustomerOption>(res.data, [
              'items',
              'customers',
              'users',
            ]),
          );
        }
      },
    );
  }, [open, initialChannel, initialCustomerName, initialCustomerPhone]);

  useEffect(() => {
    if (!open || lines.length > 0 || uniqueSkus.length === 0) return;
    const firstInStockSku =
      uniqueSkus.find((s) => s.totalAvailable > 0) ?? uniqueSkus[0]!;
    const matchingStockRow = stockLevels.find(
      (s) => s.skuId === firstInStockSku.skuId && s.availableQty > 0,
    );
    setLines([
      createDraftLine(
        firstInStockSku.skuId,
        matchingStockRow?.warehouseCode ?? defaultWarehouseCode,
        1,
      ),
    ]);
  }, [open, lines.length, uniqueSkus, stockLevels, defaultWarehouseCode]);

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter((c) => {
      const hay = [c.fullName, c.name, c.email, c.phone, c.id]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [customers, customerSearch]);

  const customersPag = usePagination(filteredCustomers, {
    defaultPageSize: 100,
    pageSizeOptions: [20, 50, 100],
    resetDeps: [customerSearch, open],
  });
  const vouchersPag = usePagination(vipLookupInfo?.availableVouchers ?? [], {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [vipLookupInfo?.maskedPhone, open],
  });
  const linesPag = usePagination(lines, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [open],
  });

  const estimatedTotals = useMemo(() => {
    let totalQty = 0;
    let subtotalVnd = 0;
    for (const line of lines) {
      if (!line.skuId) continue;
      const qty = Math.max(1, Number(line.qty) || 1);
      const unitPrice = skuMetaById.get(line.skuId)?.retailPriceVnd ?? 0;
      totalQty += qty;
      subtotalVnd += unitPrice * qty;
    }
    const vipPct = vipLookupInfo?.vipDiscountPct ?? 0;
    const vipDiscountVnd =
      vipPct > 0 ? Math.round((subtotalVnd * vipPct) / 100) : 0;
    const grandTotalVnd = Math.max(0, subtotalVnd - vipDiscountVnd);
    return { totalQty, subtotalVnd, vipPct, vipDiscountVnd, grandTotalVnd };
  }, [lines, skuMetaById, vipLookupInfo?.vipDiscountPct]);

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

  const handlePosVipLookup = async () => {
    const q = (vipLookupQuery || customerPhone).trim();
    if (!q) return;
    setVipLookupBusy(true);
    setVipLookupErr(null);
    const qs = q.toUpperCase().startsWith('YMVIP-')
      ? `vipBarcode=${encodeURIComponent(q)}`
      : `phone=${encodeURIComponent(q)}`;
    const res = await adminFetch<PosVipLookupResultDto>(
      `/api/v1/admin/crm/vip-lookup?${qs}`,
    );
    setVipLookupBusy(false);
    if (res.ok && res.data) {
      setVipLookupInfo(res.data);
      setSelectedCustomerId(res.data.userId);
      setCustomerName(res.data.fullName);
      if (!q.toUpperCase().startsWith('YMVIP-') && !customerPhone.trim()) {
        setCustomerPhone(q);
      }
      const match = customers.find((c) => c.id === res.data!.userId);
      if (match?.phone && !customerPhone.trim()) setCustomerPhone(match.phone);
      if (match?.email && !customerEmail.trim()) setCustomerEmail(match.email);
    } else {
      setVipLookupInfo(null);
      setVipLookupErr(
        res.error?.message || 'Không tìm thấy hồ sơ VIP khớp SĐT / mã vạch YMVIP.',
      );
    }
  };

  const handleChannelChange = (nextChannel: OrderChannel) => {
    setOrderChannel(nextChannel);
    if (nextChannel === OrderChannel.SHOWROOM_POS) {
      setPaymentMethod(PaymentMethod.CASH);
      setShippingMethod(ShippingMethod.PICKUP);
      setImmediateCounterHandover(true);
      setStreetLine((prev) =>
        prev.trim() ? prev : 'Nhận trực tiếp tại Showroom 28 Tràng Tiền',
      );
    } else {
      setPaymentMethod(PaymentMethod.VIETQR);
      setShippingMethod(ShippingMethod.GHN);
      setImmediateCounterHandover(false);
      setStreetLine((prev) =>
        prev === 'Nhận trực tiếp tại Showroom 28 Tràng Tiền' ? '' : prev,
      );
    }
  };

  const handleAddLine = () => {
    const nextSku =
      filteredSkus.find(
        (s) =>
          s.totalAvailable > 0 && !lines.some((line) => line.skuId === s.skuId),
      ) ??
      uniqueSkus.find(
        (s) =>
          s.totalAvailable > 0 && !lines.some((line) => line.skuId === s.skuId),
      ) ??
      uniqueSkus[0];
    const matchingRow = nextSku
      ? stockLevels.find(
          (s) => s.skuId === nextSku.skuId && s.availableQty > 0,
        )
      : stockLevels[0];
    setLines((prev) => [
      ...prev,
      createDraftLine(
        nextSku?.skuId ?? '',
        matchingRow?.warehouseCode ?? defaultWarehouseCode,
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
        streetLine: streetLine.trim() || 'Showroom TryVibe Fashion Store',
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
      const rawData = res.data as OrderDTO & { order?: OrderDTO };
      const createdOrder = rawData.orderCode
        ? rawData
        : (rawData.order ?? rawData);
      setCreatedResult(createdOrder);
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ TẠO ĐƠN HÀNG THÀNH CÔNG',
        message: `Đã tạo đơn ${createdOrder.orderCode} (${ORDER_CHANNEL_LABELS[orderChannel]} · ${FORMAT_VND(createdOrder.totalAmountVnd)}).`,
      });
      onCreated(createdOrder);
      if (createdOrder.orderCode) {
        onOrderCreatedWithCode?.(createdOrder.orderCode);
      }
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
      aria-label="Tạo đơn bán tại quầy hoặc đặt qua điện thoại / Zalo"
      data-testid="pos-create-order-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
    >
      <div className="adm-drawer-enter flex h-full w-full max-w-3xl flex-col border-l border-[var(--adm-border-strong)] bg-[var(--adm-surface)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
          <div>
            <h3 className="text-xl font-semibold tracking-tight text-[var(--adm-text)]">
              {initialChannel && initialChannel !== OrderChannel.SHOWROOM_POS
                ? `Lên đơn từ hội thoại (${ORDER_CHANNEL_LABELS[orderChannel] ?? 'Đa kênh'})`
                : 'Tạo đơn bán tại quầy / Đa kênh'}
            </h3>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              Quét mã thành viên VIP, chọn sản phẩm có ảnh thật theo kho xuất và chốt thanh toán ngay
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
          >
            Đóng
          </button>
        </div>

        {createdResult ? (
          <div className="m-6 space-y-4 rounded-2xl border border-emerald-500/35 bg-emerald-500/12 p-5 text-xs text-emerald-800 dark:text-emerald-200">
            <p className="font-mono text-sm font-bold">
              ✓ Đã khởi tạo thành công đơn {createdResult.orderCode} (
              {ORDER_STATUS_STYLE[createdResult.status]?.label ?? 'Đã tạo'})
            </p>
            <p>
              Tổng thanh toán:{' '}
              <strong className="font-mono">
                {FORMAT_VND(createdResult.totalAmountVnd)}
              </strong>{' '}
              · Phương thức:{' '}
              <strong>
                {PAYMENT_METHOD_LABELS[createdResult.paymentMethod] ??
                  'Thanh toán tại quầy'}
              </strong>{' '}
              · Nhận hàng:{' '}
              <strong>
                {SHIPPING_METHOD_LABELS[createdResult.shippingMethod] ??
                  'Nhận tại cửa hàng'}
              </strong>
            </p>
            {paymentLink ? (
              <div className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3.5 text-[var(--adm-text)]">
                <p className="text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  Đường dẫn thanh toán / Mã VietQR gửi khách
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <code className="flex-1 break-all rounded-lg bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 text-[11px]">
                    {paymentLink}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(paymentLink);
                      emitPortalToast({
                        kind: 'info',
                        title: 'ĐÃ SAO CHÉP ĐƯỜNG DẪN',
                        message:
                          'Đã sao chép đường dẫn thanh toán vào bộ nhớ tạm.',
                      });
                    }}
                    className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)]"
                  >
                    Sao chép đường dẫn
                  </button>
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {onJumpToOrder ? (
                <button
                  type="button"
                  data-testid="pos-created-jump-orders-btn"
                  onClick={() => onJumpToOrder(createdResult.orderCode)}
                  className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                >
                  Mở đơn trên Quản lý Đơn hàng
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setCreatedResult(null)}
                className="rounded-full border border-emerald-600/45 bg-[var(--adm-surface)] px-4 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300"
              >
                Tạo đơn tiếp theo
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-medium text-[var(--adm-surface)]"
              >
                Hoàn tất
              </button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleSubmit}
            className="flex min-h-0 flex-1 flex-col text-xs"
          >
            <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {/* Channel Selector */}
            <div>
              <span className="text-[11px] font-semibold text-[var(--adm-text)]">
                1. Kênh bán hàng
              </span>
              <div className="mt-2 flex flex-wrap gap-2">
                {Array.from(
                  new Set<OrderChannel>([
                    OrderChannel.SHOWROOM_POS,
                    OrderChannel.FACEBOOK_MESSENGER,
                    OrderChannel.ZALO_OA,
                    OrderChannel.TELESALE,
                    ...(initialChannel ? [initialChannel] : []),
                  ]),
                ).map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    data-testid={`pos-channel-option-${ch.toLowerCase()}`}
                    onClick={() => handleChannelChange(ch)}
                    className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                      orderChannel === ch
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                    }`}
                  >
                    {ORDER_CHANNEL_LABELS[ch]}
                  </button>
                ))}
              </div>
            </div>

            {/* Customer Lookup or Walk-in + Instant Phone / YMVIP-* Barcode Lookup */}
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  2. Khách hàng &amp; Quét Mã Vạch VIP / SĐT Tại Quầy (Miễn ngưỡng tối thiểu 50K Online)
                </p>
                <span className="rounded-full border border-[#15803D]/30 bg-[#15803D]/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#15803D]">
                  POS miễn chặn &lt; 50.000₫
                </span>
              </div>

              <div
                data-testid="pos-vip-barcode-lookup"
                className="mt-2.5 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={vipLookupQuery}
                    onChange={(e) => setVipLookupQuery(e.target.value)}
                    placeholder="Quét mã vạch động YMVIP-... hoặc nhập SĐT khách..."
                    className="min-w-[220px] flex-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs"
                  />
                  <button
                    type="button"
                    disabled={vipLookupBusy}
                    onClick={() => void handlePosVipLookup()}
                    className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                  >
                    {vipLookupBusy ? 'Đang tra cứu...' : 'Tra cứu VIP & Ví ưu đãi'}
                  </button>
                </div>

                {vipLookupInfo ? (
                  <div className="mt-2.5 space-y-2 rounded-xl border border-emerald-500/35 bg-emerald-500/12 p-2.5 text-[11px] text-emerald-800 dark:text-emerald-200">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong>{vipLookupInfo.fullName}</strong> (
                        {vipLookupInfo.maskedPhone}) ·{' '}
                        <strong>
                          {formatLoyaltyTierVi(vipLookupInfo.currentTier)}
                        </strong>
                      </span>
                      <span className="rounded-full bg-[#15803D] px-2.5 py-0.5 font-mono text-[10.5px] font-bold text-white tabular-nums">
                        Tự áp VIP -{vipLookupInfo.vipDiscountPct}% (hàng nguyên giá / -5%)
                      </span>
                    </div>
                    <p className="text-[10.5px]">
                      Lưu ý chống lỗ kép: Chiết khấu VIP {vipLookupInfo.vipDiscountPct}% tự động bỏ qua các dòng hàng đã giảm sâu (Mới mở bán -20%, Flash Sale, Xả hàng -30%..-63%).
                    </p>
                    {vipLookupInfo.availableVouchers.length > 0 ? (
                      <div className="space-y-1.5 pt-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold">
                            Ví ưu đãi ({vipLookupInfo.availableVouchers.length}):
                          </span>
                          {vouchersPag.paginatedItems.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              onClick={() => setVoucherCode(v.code)}
                              className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                                voucherCode === v.code
                                  ? 'border-[#15803D] bg-[#15803D] text-white'
                                  : 'border-emerald-500/40 bg-[var(--adm-surface)] text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              {v.code} (Mã ưu đãi)
                            </button>
                          ))}
                        </div>
                        <PaginationBar
                          compact
                          page={vouchersPag.page}
                          pageSize={vouchersPag.pageSize}
                          totalItems={vouchersPag.totalItems}
                          onPageChange={vouchersPag.setPage}
                          onPageSizeChange={vouchersPag.setPageSize}
                          pageSizeOptions={vouchersPag.pageSizeOptions}
                          itemLabel="ưu đãi"
                          className="rounded-xl"
                        />
                      </div>
                    ) : null}
                  </div>
                ) : vipLookupErr ? (
                  <p className="mt-1.5 text-[11px] text-[#C81E1E]">{vipLookupErr}</p>
                ) : null}
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Tìm khách hàng hiện có
                  </span>
                  <input
                    type="search"
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="Nhập tên, SĐT hoặc email..."
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Chọn khách đã đăng ký ({filteredCustomers.length})
                  </span>
                  <select
                    value={selectedCustomerId}
                    onChange={(e) => handleSelectCustomer(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                  >
                    <option value="">-- Khách mua lẻ tại quầy --</option>
                    {customersPag.paginatedItems.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName || c.name || c.email || c.id} ·{' '}
                        {c.phone || c.email || ''}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Họ tên người nhận *
                  </span>
                  <input
                    type="text"
                    required
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Nguyễn Minh Châu"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Số điện thoại *
                  </span>
                  <input
                    type="text"
                    required
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="0901234567"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Email (nhận biên lai / mã QR thanh toán)
                  </span>
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="ten@gmail.com"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Địa chỉ giao hàng / Cửa hàng nhận
                  </span>
                  <input
                    type="text"
                    value={streetLine}
                    onChange={(e) => setStreetLine(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                  />
                </label>

                <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Phường / Xã
                    </span>
                    <input
                      type="text"
                      value={wardName}
                      onChange={(e) => setWardName(e.target.value)}
                      placeholder="Phường / Xã"
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Quận / Huyện
                    </span>
                    <input
                      type="text"
                      value={districtName}
                      onChange={(e) => setDistrictName(e.target.value)}
                      placeholder="Quận / Huyện"
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Tỉnh / Thành phố
                    </span>
                    <input
                      type="text"
                      value={provinceName}
                      onChange={(e) => setProvinceName(e.target.value)}
                      placeholder="Tỉnh / TP"
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs"
                    />
                  </label>
                </div>
              </div>
            </div>

            {/* Multi-SKU Warehouse Picker */}
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  3. Chọn Sản phẩm / SKU &amp; Kho xuất ({uniqueSkus.length} biến thể · Tồn khả dụng thời gian thực)
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="search"
                    data-testid="pos-sku-search-input"
                    value={skuSearch}
                    onChange={(e) => setSkuSearch(e.target.value)}
                    placeholder="Tìm tên SP, mã SKU, màu, size..."
                    className="w-60 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                  />
                  <button
                    type="button"
                    data-testid="btn-pos-add-line"
                    onClick={handleAddLine}
                    className="rounded-full border border-[var(--adm-text)] px-3 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                  >
                    + Thêm dòng SKU
                  </button>
                </div>
              </div>

              <div className="mt-3 space-y-2.5">
                {linesPag.paginatedItems.map((line, index) => {
                  const lineNumber =
                    (linesPag.page - 1) * linesPag.pageSize + index + 1;
                  const liveAvl =
                    stockLookup.get(`${line.skuId}::${line.warehouseCode}`) ??
                    0;
                  const selectedMeta = line.skuId
                    ? skuMetaById.get(line.skuId)
                    : undefined;
                  const lineSkuOptions =
                    selectedMeta &&
                    !filteredSkus.some((s) => s.skuId === selectedMeta.skuId)
                      ? [selectedMeta, ...filteredSkus]
                      : filteredSkus;
                  const unitPrice = selectedMeta?.retailPriceVnd ?? 0;
                  const lineSubtotal =
                    unitPrice * Math.max(1, Number(line.qty) || 1);
                  return (
                    <div
                      key={line.rowId}
                      className="grid items-end gap-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3 md:grid-cols-[auto_2.1fr_1.3fr_0.55fr_auto]"
                    >
                      <OrderGarmentThumb
                        skuId={line.skuId}
                        skuCode={selectedMeta?.skuCode}
                        fallbackImageUrl={selectedMeta?.thumbnailUrl}
                        alt={selectedMeta?.productName}
                        skuLookupMap={skuLookupMap}
                      />
                      <label className="block min-w-0">
                        <span className="flex flex-wrap items-center justify-between gap-1 text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                          <span>Dòng #{lineNumber} · Sản phẩm &amp; Kích cỡ</span>
                          {unitPrice > 0 ? (
                            <strong className="font-mono text-[10.5px] text-[var(--adm-text)] tabular-nums">
                              Đơn giá: {FORMAT_VND(unitPrice)} · Thành tiền:{' '}
                              {FORMAT_VND(lineSubtotal)}
                            </strong>
                          ) : null}
                        </span>
                        <select
                          value={line.skuId}
                          onChange={(e) =>
                            handleUpdateLine(line.rowId, {
                              skuId: e.target.value,
                            })
                          }
                          required
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-2 text-xs"
                        >
                          <option value="">-- Chọn sản phẩm / SKU --</option>
                          {lineSkuOptions.map((sku) => {
                            const whQty =
                              stockLookup.get(
                                `${sku.skuId}::${line.warehouseCode}`,
                              ) ?? sku.totalAvailable;
                            const humanTitle = sku.productName
                              ? `${sku.productName} · ${cleanOrderColorName(sku.colorName)}/${sku.sizeCode} (${sku.skuCode})`
                              : sku.skuCode;
                            const priceTag =
                              sku.retailPriceVnd > 0
                                ? ` — ${FORMAT_VND(sku.retailPriceVnd)}`
                                : '';
                            return (
                              <option key={sku.skuId} value={sku.skuId}>
                                {humanTitle}
                                {priceTag} · Tồn sẵn: {whQty} (Tổng:{' '}
                                {sku.totalAvailable})
                              </option>
                            );
                          })}
                        </select>
                      </label>

                      <label className="block">
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                          Kho xuất (Tồn sẵn:{' '}
                          <strong
                            className={
                              liveAvl >= line.qty
                                ? 'text-[#15803D]'
                                : 'text-[#C81E1E]'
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
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-2 text-xs"
                        >
                          {warehouses.map((wh) => {
                            const whQty =
                              stockLookup.get(`${line.skuId}::${wh.code}`) ?? 0;
                            return (
                              <option key={wh.code} value={wh.code}>
                                {formatWarehouseLabel(wh.code, warehouses)} (Tồn
                                sẵn: {whQty})
                              </option>
                            );
                          })}
                        </select>
                      </label>

                      <label className="block">
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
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
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-2 font-mono text-xs"
                        />
                      </label>

                      <button
                        type="button"
                        disabled={lines.length <= 1}
                        onClick={() => handleRemoveLine(line.rowId)}
                        className="rounded-xl border border-[#C81E1E]/35 px-3 py-2 text-xs text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white disabled:opacity-35"
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
              <PaginationBar
                compact
                page={linesPag.page}
                pageSize={linesPag.pageSize}
                totalItems={linesPag.totalItems}
                onPageChange={linesPag.setPage}
                onPageSizeChange={linesPag.setPageSize}
                pageSizeOptions={linesPag.pageSizeOptions}
                itemLabel="dòng SKU"
                className="mt-3 rounded-xl"
              />
            </div>

            {/* Payment & Shipping */}
            <div className="grid gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 sm:grid-cols-3">
              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Phương thức thanh toán
                </span>
                <select
                  value={paymentMethod}
                  onChange={(e) =>
                    setPaymentMethod(e.target.value as PaymentMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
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
                <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Giao vận / Nhận hàng
                </span>
                <select
                  value={shippingMethod}
                  onChange={(e) =>
                    setShippingMethod(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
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
                <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Mã Voucher (tùy chọn)
                </span>
                <input
                  type="text"
                  value={voucherCode}
                  onChange={(e) => setVoucherCode(e.target.value)}
                  placeholder="VD: YMVIP-BDAY50K"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block sm:col-span-2">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Ghi chú nội bộ nhân viên
                </span>
                <input
                  type="text"
                  value={staffNote}
                  onChange={(e) => setStaffNote(e.target.value)}
                  placeholder="VD: Khách quét mã vạch YMVIP tại quầy, nhận túi giấy tối giản..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Thiệp quà tặng
                </span>
                <input
                  type="text"
                  maxLength={140}
                  value={giftNote}
                  onChange={(e) => setGiftNote(e.target.value)}
                  placeholder="Tối đa 140 ký tự"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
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
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                  <span className="font-medium text-[var(--adm-text)]">
                    Bàn giao hàng trực tiếp tại quầy (xác nhận đã thu tiền &amp;
                    trừ tồn kho ngay tại quầy)
                  </span>
                </label>
              ) : null}
            </div>

            {/* Live Order Subtotal & Estimated Grand Total Preview */}
            <div
              data-testid="pos-estimated-total-bar"
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-3 text-xs"
            >
              <div className="flex flex-wrap items-center gap-3 text-[var(--adm-text-muted)]">
                <span>
                  Tổng số lượng:{' '}
                  <strong className="font-mono text-[var(--adm-text)] tabular-nums">
                    {estimatedTotals.totalQty} món
                  </strong>
                </span>
                <span>·</span>
                <span>
                  Tạm tính hàng hóa:{' '}
                  <strong className="font-mono text-[var(--adm-text)] tabular-nums">
                    {FORMAT_VND(estimatedTotals.subtotalVnd)}
                  </strong>
                </span>
                {estimatedTotals.vipDiscountVnd > 0 ? (
                  <span className="rounded-full bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                    Ước tính VIP -{estimatedTotals.vipPct}%: -
                    {FORMAT_VND(estimatedTotals.vipDiscountVnd)}
                  </span>
                ) : null}
              </div>
              <div className="text-right">
                <span className="text-[11px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Tạm tính tổng thanh toán:{' '}
                </span>
                <strong className="font-mono text-base font-bold text-[var(--adm-text)] tabular-nums">
                  {FORMAT_VND(estimatedTotals.grandTotalVnd)}
                </strong>
              </div>
            </div>

            {error ? (
              <p
                role="alert"
                className="rounded-xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300"
              >
                {error}
              </p>
            ) : null}
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={submitting}
                data-testid="btn-pos-submit-order"
                className="rounded-xl bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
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
