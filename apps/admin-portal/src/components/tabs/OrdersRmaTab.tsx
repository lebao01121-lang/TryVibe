'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  EInvoiceStatus,
  MediaAssetType,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  Permission,
  Role,
  hasPermission,
  type EInvoiceDTO,
  type MediaAssetDto,
  type OrderDTO,
  type OrderItemDTO,
  type PaymentReceiptDTO,
  type RmaRequestDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  adminFetchBlob,
  adminFetchText,
  buildQueryString,
  extractList,
  extractPaginatedList,
  getAdminSession,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PrinterIcon } from '../AdminIcons';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import {
  EINVOICE_STATUS_META,
  formatInvoiceDisplayNo,
} from './finance/einvoice-utils';
import { CodSettlementPanel } from './orders/CodSettlementPanel';
import { OrderDetailDrawer } from './orders/OrderDetailDrawer';
import {
  OrderEditHistoryDrawer,
  OrderEditModal,
  PartialCancelItemModal,
} from './orders/OrderEditAuditModals';
import { PosOrderCreateModal } from './orders/PosOrderCreateModal';
import { RmaMultiLinePanel } from './orders/RmaMultiLinePanel';
import { ShipmentsAwbPanel } from './orders/ShipmentsAwbPanel';
import {
  FORMAT_VND,
  ORDER_CHANNEL_LABELS,
  ORDER_STATUS_STYLE,
  PACK_PHOTO_ALLOWED_MIMES,
  PACK_PHOTO_MAX_BYTES,
  PAYMENT_METHOD_LABELS,
  buildPrintableInvoiceHtml,
  extractUploadedMediaUrl,
  formatCancelReasonVi,
  formatDateTime,
  getOrderShipments,
  hasValidPackImageMagicBytes,
  parseRealQrSvgToDataUrl,
  resolveOrderPackPhotoUrl,
} from './orders/order-utils';

export interface OrdersRmaTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  onRefreshOverview?: () => void;
}

type OrdersSubView = 'ORDERS' | 'SHIPMENTS' | 'RMA' | 'COD';

const ADMIN_ORDERS_FETCH_LIMIT = 1000;
const ADMIN_RMA_FETCH_LIMIT = 1000;

export function OrdersRmaTab({ roles, onRefreshOverview }: OrdersRmaTabProps) {
  const effectiveRoles = useMemo<readonly Role[]>(
    () =>
      roles && roles.length > 0
        ? roles
        : (getAdminSession()?.user.roles ?? []),
    [roles],
  );
  const canCreatePos = hasPermission(
    effectiveRoles,
    Permission.ORDER_CREATE_POS,
  );
  const canEditOrder = hasPermission(effectiveRoles, Permission.ORDER_EDIT);
  const canReadEInvoice =
    effectiveRoles.includes(Role.SUPER_ADMIN) ||
    hasPermission(effectiveRoles, Permission.EINVOICE_READ);

  const [activeSubView, setActiveSubView] = useState<OrdersSubView>('ORDERS');

  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [ordersServerTotal, setOrdersServerTotal] = useState<number>(0);
  const [serverFilteredOrders, setServerFilteredOrders] = useState<
    OrderDTO[] | null
  >(null);
  const [serverOrdersLoading, setServerOrdersLoading] = useState(false);
  const [rmas, setRmas] = useState<RmaRequestDTO[]>([]);
  const [rmasServerTotal, setRmasServerTotal] = useState<number>(0);
  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);
  const [orderReceipts, setOrderReceipts] = useState<PaymentReceiptDTO[]>([]);
  const [orderEInvoices, setOrderEInvoices] = useState<EInvoiceDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Filters & Workflow Guide
  const [statusFilter, setStatusFilter] = useState<'ALL' | OrderStatus>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [showGuide, setShowGuide] = useState(false);

  // Stage 6 Modals & Drawers
  const [selectedOrderCode, setSelectedOrderCode] = useState<string | null>(
    null,
  );
  const [showPosCreateModal, setShowPosCreateModal] = useState(false);
  const [editingOrder, setEditingOrder] = useState<OrderDTO | null>(null);
  const [historyOrderCode, setHistoryOrderCode] = useState<string | null>(null);
  const [partialCancelTarget, setPartialCancelTarget] = useState<{
    order: OrderDTO;
    item: OrderItemDTO;
  } | null>(null);

  // Inline Pack Photo & MinIO Upload state
  const [packingOrderCode, setPackingOrderCode] = useState<string | null>(null);
  const [packPhotoUrl, setPackPhotoUrl] = useState('');
  const [packPhotoUploading, setPackPhotoUploading] = useState(false);
  const [packPhotoProgress, setPackPhotoProgress] = useState(0);
  const [packPhotoPreviewUrl, setPackPhotoPreviewUrl] = useState<string | null>(
    null,
  );
  const [packPhotoMeta, setPackPhotoMeta] = useState<{
    fileName: string;
    sizeKb: number;
  } | null>(null);
  const [packPhotoError, setPackPhotoError] = useState<string | null>(null);
  const packPhotoObjectUrlRef = useRef<string | null>(null);

  // Cancel Order Modal state
  const [cancellingOrder, setCancellingOrder] = useState<OrderDTO | null>(null);
  const [cancelOrderReason, setCancelOrderReason] = useState('');

  // Printable Invoice / Delivery Slip Overlay state (with REAL ISO/IEC 18004 QR from BFF)
  const [invoiceOrder, setInvoiceOrder] = useState<OrderDTO | null>(null);
  const [invoiceRealQrUrl, setInvoiceRealQrUrl] = useState<string | null>(null);
  const [invoiceQrLoading, setInvoiceQrLoading] = useState(false);

  useEffect(() => {
    return () => {
      if (packPhotoObjectUrlRef.current) {
        URL.revokeObjectURL(packPhotoObjectUrlRef.current);
      }
    };
  }, []);

  // Load real ISO/IEC 18004 QR SVG from BFF when printable invoice overlay opens
  useEffect(() => {
    if (!invoiceOrder) {
      setInvoiceRealQrUrl(null);
      setInvoiceQrLoading(false);
      return;
    }
    const primaryShipment = getOrderShipments(invoiceOrder)[0];
    if (!primaryShipment?.id) {
      setInvoiceRealQrUrl(null);
      setInvoiceQrLoading(false);
      return;
    }
    let cancelled = false;
    setInvoiceQrLoading(true);
    void adminFetchText(
      `/api/v1/admin/shipments/${encodeURIComponent(primaryShipment.id)}/qr-svg`,
    ).then((res) => {
      if (cancelled) return;
      if (res.ok && res.data) {
        setInvoiceRealQrUrl(parseRealQrSvgToDataUrl(res.data));
      } else {
        setInvoiceRealQrUrl(null);
      }
      setInvoiceQrLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [invoiceOrder]);

  const resetPackPhotoUploadState = useCallback(() => {
    if (packPhotoObjectUrlRef.current) {
      URL.revokeObjectURL(packPhotoObjectUrlRef.current);
      packPhotoObjectUrlRef.current = null;
    }
    setPackPhotoUploading(false);
    setPackPhotoProgress(0);
    setPackPhotoPreviewUrl(null);
    setPackPhotoMeta(null);
    setPackPhotoError(null);
  }, []);

  const handlePackPhotoFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setPackPhotoError(null);

    if (!PACK_PHOTO_ALLOWED_MIMES.has(file.type)) {
      setPackPhotoError(
        'Chỉ chấp nhận ảnh định dạng JPEG, PNG hoặc WebP (image/jpeg, image/png, image/webp).',
      );
      event.target.value = '';
      return;
    }

    if (file.size > PACK_PHOTO_MAX_BYTES) {
      setPackPhotoError(
        `Tệp ảnh vượt quá giới hạn 10MB (hiện tại ${(file.size / (1024 * 1024)).toFixed(2)}MB).`,
      );
      event.target.value = '';
      return;
    }

    const validMagic = await hasValidPackImageMagicBytes(file);
    if (!validMagic) {
      setPackPhotoError(
        'Tệp ảnh không đạt kiểm định Magic Bytes (chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thực).',
      );
      event.target.value = '';
      return;
    }

    if (packPhotoObjectUrlRef.current) {
      URL.revokeObjectURL(packPhotoObjectUrlRef.current);
    }
    const localPreviewUrl = URL.createObjectURL(file);
    packPhotoObjectUrlRef.current = localPreviewUrl;
    setPackPhotoPreviewUrl(localPreviewUrl);
    setPackPhotoMeta({
      fileName: file.name,
      sizeKb: Math.max(1, Math.round(file.size / 1024)),
    });
    setPackPhotoUploading(true);
    setPackPhotoProgress(35);

    const progressTimer = window.setTimeout(() => {
      setPackPhotoProgress(78);
    }, 320);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('assetType', MediaAssetType.LOOKBOOK_PHOTO);

      const res = await adminFetch<MediaAssetDto>(
        '/api/v1/admin/media/upload',
        {
          method: 'POST',
          body: formData,
          timeoutMs: 30_000,
        },
      );

      window.clearTimeout(progressTimer);

      if (res.ok && res.data) {
        const uploadedUrl = extractUploadedMediaUrl(res.data);
        if (uploadedUrl) {
          setPackPhotoUrl(uploadedUrl);
          setPackPhotoPreviewUrl(uploadedUrl);
          setPackPhotoProgress(100);
          setFeedback({
            kind: 'success',
            message: `Đã tải ảnh hộp quà "${file.name}" lên MinIO và tự động điền URL.`,
          });
        } else {
          setPackPhotoProgress(0);
          setPackPhotoError(
            'Tải ảnh thành công nhưng không nhận được URL MinIO công khai.',
          );
        }
      } else {
        setPackPhotoProgress(0);
        setPackPhotoError(
          res.error?.message ||
            'Không thể tải ảnh đóng gói lên MinIO. Kiểm tra tệp ảnh và quyền tải media.',
        );
      }
    } catch (err) {
      window.clearTimeout(progressTimer);
      setPackPhotoProgress(0);
      setPackPhotoError(
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối khi tải ảnh đóng gói.',
      );
    } finally {
      setPackPhotoUploading(false);
      event.target.value = '';
    }
  };

  const loadData = useCallback(async () => {
    setLoading(true);
    const ordersQs = buildQueryString({ limit: ADMIN_ORDERS_FETCH_LIMIT });
    const rmaQs = buildQueryString({ limit: ADMIN_RMA_FETCH_LIMIT });
    const [ordersRes, rmaRes, whRes, stockRes, receiptsRes, einvoicesRes] =
      await Promise.all([
        adminFetch<unknown>(`/api/v1/admin/orders${ordersQs}`),
        adminFetch<unknown>(`/api/v1/admin/rma${rmaQs}`),
        adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
        adminFetch<unknown>('/api/v1/admin/inventory/stock-levels'),
        canReadEInvoice
          ? adminFetch<unknown>('/api/v1/admin/receipts?limit=200')
          : Promise.resolve(null),
        canReadEInvoice
          ? adminFetch<unknown>('/api/v1/admin/einvoices?limit=200')
          : Promise.resolve(null),
      ]);

    if (ordersRes.ok) {
      const parsedOrders = extractPaginatedList<OrderDTO>(
        ordersRes.data,
        ['items', 'orders', 'list'],
        ADMIN_ORDERS_FETCH_LIMIT,
      );
      setOrders(parsedOrders.items);
      setOrdersServerTotal(parsedOrders.pagination.total);
      setServerFilteredOrders(null);
    }
    if (rmaRes.ok) {
      const parsedRmas = extractPaginatedList<RmaRequestDTO>(
        rmaRes.data,
        ['items', 'rmas', 'requests', 'list'],
        ADMIN_RMA_FETCH_LIMIT,
      );
      setRmas(parsedRmas.items);
      setRmasServerTotal(parsedRmas.pagination.total);
    }
    if (whRes.ok) {
      setWarehouses(
        extractList<WarehouseDto>(whRes.data, ['items', 'warehouses', 'list']),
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
    if (receiptsRes?.ok) {
      setOrderReceipts(
        extractList<PaymentReceiptDTO>(receiptsRes.data, [
          'items',
          'receipts',
          'list',
        ]),
      );
    }
    if (einvoicesRes?.ok) {
      setOrderEInvoices(
        extractList<EInvoiceDTO>(einvoicesRes.data, [
          'items',
          'einvoices',
          'invoices',
          'list',
        ]),
      );
    }
    if (!ordersRes.ok && !rmaRes.ok) {
      setFeedback({
        kind: 'error',
        message:
          ordersRes.error?.message ||
          'Chưa thể tải danh sách đơn hàng & đổi trả. Vui lòng kiểm tra quyền truy cập và kết nối máy chủ.',
      });
    }
    setLoading(false);
  }, [canReadEInvoice]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const latePaymentOrders = useMemo(
    () =>
      orders.filter(
        (order) => order.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      ),
    [orders],
  );

  const totalShipmentsCount = useMemo(
    () => orders.reduce((acc, o) => acc + getOrderShipments(o).length, 0),
    [orders],
  );

  const receiptsByOrderCode = useMemo(() => {
    const map = new Map<string, PaymentReceiptDTO[]>();
    for (const r of orderReceipts) {
      const list = map.get(r.orderCode) ?? [];
      list.push(r);
      map.set(r.orderCode, list);
    }
    return map;
  }, [orderReceipts]);

  const einvoicesByOrderCode = useMemo(() => {
    const map = new Map<string, EInvoiceDTO[]>();
    for (const inv of orderEInvoices) {
      const list = map.get(inv.orderCode) ?? [];
      list.push(inv);
      map.set(inv.orderCode, list);
    }
    return map;
  }, [orderEInvoices]);

  const ordersHitFetchCap =
    ordersServerTotal > orders.length ||
    orders.length >= ADMIN_ORDERS_FETCH_LIMIT;

  // When the store has >= 1000 orders, query BFF server-side with `status` & `q` so older rows remain searchable
  useEffect(() => {
    const trimmedQ = searchQuery.trim();
    const hasFilter = statusFilter !== 'ALL' || trimmedQ.length > 0;
    if (!ordersHitFetchCap || !hasFilter) {
      setServerFilteredOrders(null);
      setServerOrdersLoading(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setServerOrdersLoading(true);
      const qs = buildQueryString({
        limit: ADMIN_ORDERS_FETCH_LIMIT,
        status: statusFilter !== 'ALL' ? statusFilter : undefined,
        q: trimmedQ || undefined,
      });
      void adminFetch<unknown>(`/api/v1/admin/orders${qs}`).then((res) => {
        if (cancelled) return;
        if (res.ok) {
          const parsed = extractPaginatedList<OrderDTO>(
            res.data,
            ['items', 'orders', 'list'],
            ADMIN_ORDERS_FETCH_LIMIT,
          );
          setServerFilteredOrders(parsed.items);
        }
        setServerOrdersLoading(false);
      });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [ordersHitFetchCap, statusFilter, searchQuery]);

  const filteredOrders = useMemo(() => {
    const sourceOrders = serverFilteredOrders ?? orders;
    const q = searchQuery.trim().toLowerCase();
    return sourceOrders.filter((order) => {
      if (statusFilter !== 'ALL' && order.status !== statusFilter) {
        return false;
      }
      if (q) {
        const shipments = getOrderShipments(order);
        const hay = [
          order.orderCode,
          order.customerEmail ?? '',
          order.shippingAddress?.recipientName ?? '',
          order.shippingAddress?.phone ?? '',
          order.paymentMethod,
          order.orderChannel ?? '',
          order.parentOrderCode ?? '',
          order.replacementOrderCode ?? '',
          ...shipments.map((s) => s.trackingCode),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [orders, serverFilteredOrders, statusFilter, searchQuery]);

  const ordersPag = usePagination(filteredOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [statusFilter, searchQuery, activeSubView],
  });

  const selectedDetailOrder = useMemo(() => {
    if (!selectedOrderCode) return null;
    return (
      (serverFilteredOrders ?? []).find(
        (o) => o.orderCode === selectedOrderCode,
      ) ??
      orders.find((o) => o.orderCode === selectedOrderCode) ??
      null
    );
  }, [orders, serverFilteredOrders, selectedOrderCode]);

  const latePaymentsPag = usePagination(latePaymentOrders, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
  });

  const handleRefundLatePayment = async (orderCode: string) => {
    setBusyAction(`refund-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/refund-late-payment`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg = `Đã xử lý hoàn tiền thanh toán trễ cho đơn ${orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'HOÀN TIỀN TRỄ', message: msg });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể hoàn tiền thanh toán trễ cho đơn ${orderCode}.`,
      });
    }
    setBusyAction(null);
  };

  const handlePackOrder = async (orderCode: string) => {
    const trimmedPackPhotoUrl = packPhotoUrl.trim();
    if (!trimmedPackPhotoUrl) {
      setPackPhotoError(
        'Vui lòng tải lên ảnh hộp quà thực tế hoặc nhập URL ảnh đóng gói trước khi xác nhận.',
      );
      return;
    }
    setBusyAction(`pack-${orderCode}`);
    setFeedback(null);
    setPackPhotoError(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/pack`,
      {
        method: 'POST',
        body: JSON.stringify({
          packPhotoUrl: trimmedPackPhotoUrl,
        }),
      },
    );
    if (res.ok) {
      const msg = `Đơn ${orderCode} đã chuyển trạng thái Đóng gói kèm ảnh hộp quà.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'ĐÓNG GÓI ĐƠN', message: msg });
      setPackingOrderCode(null);
      resetPackPhotoUploadState();
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || `Đóng gói đơn ${orderCode} thất bại.`,
      });
    }
    setBusyAction(null);
  };

  const handleOrderTransition = async (
    orderCode: string,
    step: 'deliver' | 'complete',
  ) => {
    setBusyAction(`${step}-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/${step}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg =
        step === 'deliver'
          ? `Đơn ${orderCode} đã xác nhận giao thành công (DELIVERED).`
          : `Đơn ${orderCode} đã chuyển sang Hoàn tất (COMPLETED).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'VẬN HÀNH ĐƠN', message: msg });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Cập nhật trạng thái đơn ${orderCode} thất bại.`,
      });
    }
    setBusyAction(null);
  };

  const handleConfirmCancelOrder = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!cancellingOrder) return;
    if (cancelOrderReason.trim().length < 2) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập lý do hủy đơn hàng.',
      });
      return;
    }

    setBusyAction(`cancel-${cancellingOrder.orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(cancellingOrder.orderCode)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: cancelOrderReason.trim() }),
      },
    );

    if (res.ok) {
      const msg = `Đã hủy đơn ${cancellingOrder.orderCode} — tồn kho & voucher (nếu có) đã được tự động hoàn trả.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'HỦY ĐƠN HÀNG', message: msg });
      setCancellingOrder(null);
      setCancelOrderReason('');
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể hủy đơn ${cancellingOrder.orderCode}.`,
      });
    }
    setBusyAction(null);
  };

  const handleDownloadInvoiceHtml = (order: OrderDTO) => {
    const html = buildPrintableInvoiceHtml(order, invoiceRealQrUrl);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
    triggerBlobDownload(blob, `phieu-giao-hang-${order.orderCode}.html`);
    emitPortalToast({
      kind: 'success',
      title: 'PHIẾU GIAO HÀNG & HÓA ĐƠN',
      message: `Đã tải phiếu giao hàng ${order.orderCode} kèm mã QR chuẩn ISO/IEC 18004.`,
    });
  };

  const handleDownloadInvoiceAwbPdf = async (order: OrderDTO) => {
    const primaryShipment = getOrderShipments(order)[0];
    if (!primaryShipment) return;
    setBusyAction(`invoice-pdf-${primaryShipment.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/shipments/${encodeURIComponent(primaryShipment.id)}/label-pdf`,
    );
    if (res.ok && res.data) {
      triggerBlobDownload(
        res.data,
        `AWB-${order.orderCode}-${primaryShipment.trackingCode}.pdf`,
      );
      emitPortalToast({
        kind: 'success',
        title: 'TẢI NHÃN AWB PDF',
        message: `Đã tải AWB PDF thật cho vận đơn ${primaryShipment.trackingCode}.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Chưa thể tải nhãn AWB PDF cho vận đơn này.',
      });
    }
    setBusyAction(null);
  };

  const handleJumpToOrderCode = (orderCode: string) => {
    setActiveSubView('ORDERS');
    setStatusFilter('ALL');
    setSearchQuery(orderCode);
    setSelectedOrderCode(orderCode);
  };

  const handleDownloadOrderReceiptPdf = async (receipt: PaymentReceiptDTO) => {
    setBusyAction(`ord-receipt-pdf-${receipt.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/pdf`,
    );
    setBusyAction(null);
    if (res.ok && res.data) {
      triggerBlobDownload(res.data, `${receipt.receiptNumber}.pdf`);
      emitPortalToast({
        kind: 'success',
        title: 'TẢI BIÊN LAI PDF',
        message: `Đã tải biên lai ${receipt.receiptNumber} cho đơn ${receipt.orderCode}.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Chưa thể tải biên lai PDF ${receipt.receiptNumber}.`,
      });
    }
  };

  const handleDownloadOrderEInvoiceDoc = async (
    einvoice: EInvoiceDTO,
    kind: 'pdf' | 'xml',
  ) => {
    setBusyAction(`ord-einvoice-${kind}-${einvoice.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/einvoices/${encodeURIComponent(einvoice.id)}/${kind}`,
      kind === 'xml'
        ? { headers: { Accept: 'application/xml, text/xml, */*' } }
        : undefined,
    );
    setBusyAction(null);
    const displayNo = formatInvoiceDisplayNo(
      einvoice.symbol,
      einvoice.invoiceNumber,
    );
    if (res.ok && res.data) {
      const safeStem = displayNo.replace(/[^A-Za-z0-9_-]/g, '_');
      triggerBlobDownload(res.data, `HDDT-${safeStem}.${kind}`);
      emitPortalToast({
        kind: 'success',
        title: kind === 'pdf' ? 'TẢI HĐĐT PDF' : 'TẢI HĐĐT XML TT 78',
        message: `Đã tải ${kind.toUpperCase()} hóa đơn ${displayNo} của đơn ${einvoice.orderCode}.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Chưa thể tải ${kind.toUpperCase()} hóa đơn ${displayNo}.`,
      });
    }
  };

  return (
    <div data-testid="orders-rma-tab" className="space-y-6">
      {/* Prominent Late-Payment Alert Banner */}
      {latePaymentOrders.length > 0 ? (
        <section
          role="alert"
          className="rounded-3xl border-2 border-[#8B2E2E] bg-[#FFF5F4] p-6 shadow-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="font-mono text-[11px] font-bold uppercase tracking-[0.18em] text-[#8B2E2E]">
                CẢNH BÁO THANH TOÁN TRỄ · LATE_PAYMENT_NEEDS_REFUND (
                {latePaymentOrders.length})
              </p>
              <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
                Phát hiện giao dịch thanh toán sau khi đơn đã hết hạn 15 phút
              </h2>
              <p className="mt-1 text-xs text-[#5C4B41]">
                Kho đã tự động nhả giữ chỗ. Vui lòng hoàn tiền ngay cho khách
                hàng bằng thao tác 1 chạm bên dưới để tránh ghi nhận doanh thu
                sai lệch.
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-2.5">
            {latePaymentsPag.paginatedItems.map((order) => (
              <div
                key={order.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#8B2E2E]/35 bg-white px-4 py-3 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-[#8B2E2E]">
                      {order.orderCode}
                    </span>
                    <span className="rounded-full bg-[#FFF5F4] px-2.5 py-0.5 font-mono text-[10px] text-[#8B2E2E]">
                      {order.paymentMethod}
                    </span>
                    <span className="font-mono font-semibold text-[#1C1410]">
                      {FORMAT_VND(order.totalAmountVnd)}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#7A6A5B]">
                    {order.shippingAddress?.recipientName} ·{' '}
                    {order.customerEmail || order.shippingAddress?.phone} · Tạo
                    lúc {formatDateTime(order.createdAt)}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={busyAction === `refund-${order.orderCode}`}
                  onClick={() => void handleRefundLatePayment(order.orderCode)}
                  className="rounded-full bg-[#8B2E2E] px-5 py-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {busyAction === `refund-${order.orderCode}`
                    ? 'Đang hoàn tiền...'
                    : 'Hoàn tiền thanh toán trễ'}
                </button>
              </div>
            ))}
          </div>
          {latePaymentsPag.totalPages > 1 ? (
            <PaginationBar
              compact
              page={latePaymentsPag.page}
              pageSize={latePaymentsPag.pageSize}
              totalItems={latePaymentsPag.totalItems}
              onPageChange={latePaymentsPag.setPage}
              onPageSizeChange={latePaymentsPag.setPageSize}
              pageSizeOptions={latePaymentsPag.pageSizeOptions}
              itemLabel="đơn TT trễ"
              className="mt-3 rounded-2xl"
            />
          ) : null}
        </section>
      ) : null}

      {/* Top OMS Overview Header & 4-View Sub-Tab Switcher */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Quản lý Đơn bán · Giao vận · Đổi / Trả hàng · Đối soát thu hộ COD
            </p>
            <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Đơn hàng &amp; Đổi / Trả hàng (
              <AnimatedTelemetryNumber
                value={Math.max(orders.length, ordersServerTotal)}
              />{' '}
              đơn ·{' '}
              <AnimatedTelemetryNumber
                value={Math.max(rmas.length, rmasServerTotal)}
              />{' '}
              phiếu đổi trả)
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowGuide((prev) => !prev)}
              className={`rounded-full border px-3.5 py-2 text-xs font-medium transition-colors ${
                showGuide
                  ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                  : 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#8A672C] hover:bg-[#F4EBDA]'
              }`}
            >
              ? Quy trình xử lý
            </button>
            {canCreatePos ? (
              <button
                type="button"
                data-testid="btn-open-pos-create"
                onClick={() => setShowPosCreateModal(true)}
                className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-medium uppercase tracking-[0.12em] text-[#EBCF8F] hover:opacity-90"
              >
                + Tạo đơn tại quầy
              </button>
            ) : null}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadData()}
              className="rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-4 py-2 text-xs text-[#1C1410] hover:bg-[#F4EBDA] disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
        </div>

        {/* Collapsible 4-Step Business Workflow Guide */}
        {showGuide ? (
          <div className="mt-4 grid gap-2.5 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl bg-white p-3">
              <p className="font-semibold text-[#8A672C]">1. Đơn hàng</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[#5C4B41]">
                Quản lý đơn từ Web, tại quầy &amp; Zalo: xác nhận, đóng gói kèm ảnh hộp quà, in phiếu giao, hoàn tất hoặc hủy đơn.
              </p>
            </div>
            <div className="rounded-xl bg-white p-3">
              <p className="font-semibold text-[#8A672C]">2. Giao vận &amp; Mã vận đơn</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[#5C4B41]">
                Tách kiện theo từng kho, bàn giao cho GHN / GHTK / AhaMove / ViettelPost, tải nhãn dán PDF kèm mã QR &amp; phiếu nhặt hàng.
              </p>
            </div>
            <div className="rounded-xl bg-white p-3">
              <p className="font-semibold text-[#8A672C]">3. Đổi / Trả hàng</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[#5C4B41]">
                Xử lý khi khách đã nhận hàng muốn đổi size, đổi màu hoặc trả hoàn tiền: duyệt phiếu, kiểm định 3 tiêu chí tại kho &amp; tạo đơn đổi.
              </p>
            </div>
            <div className="rounded-xl bg-white p-3">
              <p className="font-semibold text-[#8A672C]">4. Đối soát thu hộ COD</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[#5C4B41]">
                Nạp bảng kê từ hãng vận chuyển để tự khớp tiền shipper đã thu hộ, phát hiện đơn lệch tiền và chốt về sổ quỹ.
              </p>
            </div>
          </div>
        ) : null}

        {/* Live Telemetry Health Bar */}
        <div className="mt-4 rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF]/80 px-4 py-3">
          <LiveStackedHealthBar
            segments={[
              {
                id: 'completed',
                label: 'Đã giao / Hoàn tất',
                value: orders.filter(
                  (o) =>
                    o.status === OrderStatus.DELIVERED ||
                    o.status === OrderStatus.COMPLETED,
                ).length,
                tone: 'emerald',
              },
              {
                id: 'processing',
                label: 'Đang xử lý / Giao vận',
                value: orders.filter(
                  (o) =>
                    o.status === OrderStatus.CONFIRMED ||
                    o.status === OrderStatus.PACKING ||
                    o.status === OrderStatus.SHIPPED ||
                    o.status === OrderStatus.AWAITING_PAYMENT,
                ).length,
                tone: 'amber',
              },
              {
                id: 'rma-alerts',
                label: 'Đổi trả & Thanh toán trễ',
                value: rmas.length + latePaymentOrders.length,
                tone: 'crimson',
              },
            ]}
          />
        </div>

        {/* 4 Clean Sub-View Tabs */}
        <div
          role="tablist"
          aria-label="Phân hệ quản trị Đơn hàng và Đổi trả"
          className="mt-5 inline-flex flex-wrap gap-1.5 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-1"
        >
          {(
            [
              ['ORDERS', `1. Đơn hàng (${orders.length})`],
              [
                'SHIPMENTS',
                `2. Giao vận & Mã vận đơn (${totalShipmentsCount})`,
              ],
              ['RMA', `3. Đổi / Trả hàng (${rmas.length})`],
              ['COD', '4. Đối soát thu hộ COD'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeSubView === key}
              data-testid={`orders-subtab-${key.toLowerCase()}`}
              onClick={() => setActiveSubView(key)}
              className={`rounded-xl px-4 py-2 text-xs font-semibold transition-colors ${
                activeSubView === key
                  ? 'bg-[#1C1410] text-[#EBCF8F] shadow-sm'
                  : 'text-[#5C4B41] hover:text-[#1C1410]'
              }`}
            >
              {label}
            </button>
          ))}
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
      </section>

      {/* SUB-VIEW 1: ĐƠN HÀNG (BẢNG GỌN + PHÂN TRANG RÕ RÀNG + NGĂN CHI TIẾT) */}
      {activeSubView === 'ORDERS' ? (
        <section className="overflow-hidden rounded-3xl border border-[#B08A4A]/30 bg-white">
          {/* Filter & Search Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 p-5">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm mã đơn, mã vận đơn, tên khách, SĐT..."
              className="w-72 rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-1.5 text-xs text-[#1C1410] outline-none focus:border-[#1C1410]"
            />

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'Tất cả'],
                  [OrderStatus.CONFIRMED, 'Đã xác nhận'],
                  [OrderStatus.PACKING, 'Đóng gói'],
                  [OrderStatus.SHIPPED, 'Đang giao'],
                  [OrderStatus.DELIVERED, 'Đã giao'],
                  [OrderStatus.COMPLETED, 'Hoàn tất'],
                  [OrderStatus.AWAITING_PAYMENT, 'Chờ TT'],
                  [OrderStatus.CANCELLED, 'Đã hủy'],
                  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND, 'TT Trễ'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStatusFilter(key)}
                  className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                    statusFilter === key
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#1C1410]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Top Compact Pagination Summary (always visible without scrolling) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/15 bg-[#FBF7EF]/60 px-5 py-2 text-[11px] text-[#5C4B41]">
            <span className="tabular-nums">
              {filteredOrders.length === 0
                ? 'Không có đơn hàng nào khớp bộ lọc'
                : `Hiển thị ${ordersPag.startIndex + 1}–${ordersPag.endIndex} / tổng ${ordersPag.totalItems} đơn hàng · Bấm vào từng dòng để xem chi tiết & chứng từ`}
            </span>
            {ordersPag.totalPages > 1 ? (
              <div className="flex items-center gap-1.5 tabular-nums">
                <button
                  type="button"
                  aria-label="Trang trước"
                  disabled={ordersPag.page <= 1}
                  onClick={() => ordersPag.setPage(ordersPag.page - 1)}
                  className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
                >
                  ← Trước
                </button>
                <span className="font-mono text-[11px] font-semibold text-[#1C1410]">
                  Trang {ordersPag.page}/{ordersPag.totalPages}
                </span>
                <button
                  type="button"
                  aria-label="Trang sau"
                  disabled={ordersPag.page >= ordersPag.totalPages}
                  onClick={() => ordersPag.setPage(ordersPag.page + 1)}
                  className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
                >
                  Sau →
                </button>
              </div>
            ) : null}
          </div>

          {/* Compact 1-Row-Per-Order Table */}
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-xs">
              <thead className="border-b border-[#B08A4A]/20 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                <tr>
                  <th className="whitespace-nowrap px-5 py-3">Mã đơn &amp; Kênh</th>
                  <th className="px-4 py-3">Khách hàng</th>
                  <th className="px-4 py-3">Sản phẩm</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">
                    Tổng tiền &amp; TT
                  </th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">
                    Thao tác
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {filteredOrders.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-6 py-10 text-center text-xs text-[#7A6A5B]"
                    >
                      {loading
                        ? 'Đang tải danh sách đơn hàng...'
                        : 'Chưa có đơn hàng nào khớp bộ lọc.'}
                    </td>
                  </tr>
                ) : (
                  ordersPag.paginatedItems.map((order) => {
                    const badge = ORDER_STATUS_STYLE[order.status] ?? {
                      label: order.status,
                      cls: 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410]',
                    };
                    const shipments = getOrderShipments(order);
                    const firstItem = order.items[0];
                    const extraItemCount = Math.max(0, order.items.length - 1);
                    const totalQty = order.items.reduce(
                      (sum, it) => sum + Math.max(0, it.qty - (it.cancelledQty ?? 0)),
                      0,
                    );
                    const orderRcList =
                      receiptsByOrderCode.get(order.orderCode) ?? [];
                    const orderInvList =
                      einvoicesByOrderCode.get(order.orderCode) ?? [];
                    const hasTaxBadge =
                      canReadEInvoice &&
                      (orderRcList.length > 0 ||
                        orderInvList.length > 0 ||
                        Boolean(order.vatInvoiceRequested));
                    const canCompleteOrder =
                      order.status === OrderStatus.DELIVERED ||
                      order.status === OrderStatus.SHIPPED;

                    const channelLabel =
                      ORDER_CHANNEL_LABELS[
                        order.orderChannel ?? OrderChannel.STOREFRONT
                      ] || order.orderChannel;
                    const paymentLabel =
                      PAYMENT_METHOD_LABELS[order.paymentMethod] ||
                      order.paymentMethod;
                    const locationShort = [
                      order.shippingAddress?.districtName,
                      order.shippingAddress?.provinceName,
                    ]
                      .filter(Boolean)
                      .join(', ');

                    return (
                      <tr
                        key={order.id}
                        onClick={() => setSelectedOrderCode(order.orderCode)}
                        className={`cursor-pointer transition-colors hover:bg-[#FBF7EF] ${
                          selectedOrderCode === order.orderCode
                            ? 'bg-[#F4EBDA]/45'
                            : ''
                        }`}
                      >
                        {/* Col 1: Code, Date, Channel */}
                        <td className="whitespace-nowrap px-5 py-3.5 align-top">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs font-bold text-[#1C1410]">
                              {order.orderCode}
                            </span>
                            {order.parentOrderCode ? (
                              <span
                                title={`Đơn đổi từ ${order.parentOrderCode}`}
                                className="rounded bg-[#FFF8EB] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#8A5A12]"
                              >
                                Đổi hàng
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 font-mono text-[10.5px] tabular-nums text-[#7A6A5B]">
                            {formatDateTime(order.createdAt)} · {channelLabel}
                          </p>
                        </td>

                        {/* Col 2: Customer */}
                        <td className="px-4 py-3.5 align-top">
                          <p
                            className="max-w-[180px] truncate font-medium text-[#1C1410]"
                            title={order.shippingAddress?.recipientName || ''}
                          >
                            {order.shippingAddress?.recipientName || 'Khách lẻ'}
                          </p>
                          <p
                            className="mt-0.5 max-w-[180px] truncate text-[11px] text-[#7A6A5B]"
                            title={`${order.shippingAddress?.phone ?? ''} · ${locationShort}`}
                          >
                            {order.shippingAddress?.phone || '—'}
                            {locationShort ? ` · ${locationShort}` : ''}
                          </p>
                        </td>

                        {/* Col 3: Compact Items Summary */}
                        <td className="px-4 py-3.5 align-top">
                          {firstItem ? (
                            <>
                              <p
                                className="max-w-[230px] truncate font-medium text-[#1C1410]"
                                title={`${firstItem.productName} (${firstItem.colorName} · ${firstItem.sizeCode})`}
                              >
                                {firstItem.productName}
                              </p>
                              <p className="mt-0.5 text-[11px] text-[#7A6A5B] tabular-nums">
                                {firstItem.colorName} · {firstItem.sizeCode}
                                {extraItemCount > 0
                                  ? ` · +${extraItemCount} SP khác`
                                  : ''}{' '}
                                ({totalQty} món)
                              </p>
                            </>
                          ) : (
                            <span className="text-[#7A6A5B]">—</span>
                          )}
                        </td>

                        {/* Col 4: Amount + Payment + Tax Doc Indicator */}
                        <td className="whitespace-nowrap px-4 py-3.5 text-right align-top tabular-nums">
                          <p className="font-mono text-xs font-bold text-[#1C1410]">
                            {FORMAT_VND(order.totalAmountVnd)}
                          </p>
                          <div className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] text-[#7A6A5B]">
                            <span>{paymentLabel}</span>
                            {hasTaxBadge ? (
                              <span
                                title="Có biên lai / chứng từ thuế — mở Chi tiết để tải PDF/XML"
                                className="rounded bg-[#F4EBDA] px-1.5 py-0 text-[9.5px] font-semibold text-[#8A672C]"
                              >
                                {orderInvList.length > 0
                                  ? 'HĐĐT'
                                  : orderRcList.length > 0
                                    ? 'Biên lai'
                                    : 'VAT'}
                              </span>
                            ) : null}
                          </div>
                        </td>

                        {/* Col 5: Status + concise note */}
                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span
                            className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                          {order.cancelReason ? (
                            <p
                              className="mt-1 max-w-[190px] truncate text-[10.5px] text-[#8B2E2E]"
                              title={formatCancelReasonVi(order.cancelReason)}
                            >
                              {formatCancelReasonVi(order.cancelReason)}
                            </p>
                          ) : shipments.length > 0 ? (
                            <p
                              className="mt-1 max-w-[190px] truncate font-mono text-[10.5px] text-[#7A6A5B]"
                              title={shipments
                                .map((s) => s.trackingCode)
                                .join(', ')}
                            >
                              {shipments.length > 1
                                ? `${shipments.length} kiện · `
                                : ''}
                              {shipments[0]?.trackingCode}
                            </p>
                          ) : null}
                        </td>

                        {/* Col 6: Primary Next Action + Detail Button */}
                        <td
                          className="whitespace-nowrap px-5 py-3.5 text-right align-top"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                            {order.status === OrderStatus.CONFIRMED ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedOrderCode(order.orderCode);
                                  setPackingOrderCode(order.orderCode);
                                  setPackPhotoUrl(
                                    resolveOrderPackPhotoUrl(order) ?? '',
                                  );
                                  resetPackPhotoUploadState();
                                }}
                                className="whitespace-nowrap rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F] hover:opacity-90"
                              >
                                Đóng gói
                              </button>
                            ) : null}

                            {order.status === OrderStatus.PACKING ? (
                              <button
                                type="button"
                                onClick={() => setActiveSubView('SHIPMENTS')}
                                className="whitespace-nowrap rounded-full border border-[#1C1410] bg-white px-3 py-1 text-[10.5px] font-semibold text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                              >
                                Giao vận →
                              </button>
                            ) : null}

                            {order.status === OrderStatus.SHIPPED ? (
                              <button
                                type="button"
                                disabled={
                                  busyAction === `deliver-${order.orderCode}`
                                }
                                onClick={() =>
                                  void handleOrderTransition(
                                    order.orderCode,
                                    'deliver',
                                  )
                                }
                                className="whitespace-nowrap rounded-full bg-[#1E4B32] px-3 py-1 text-[10.5px] font-semibold text-white disabled:opacity-50"
                              >
                                {busyAction === `deliver-${order.orderCode}`
                                  ? '...'
                                  : 'Đã giao'}
                              </button>
                            ) : null}

                            {canCompleteOrder &&
                            order.status === OrderStatus.DELIVERED ? (
                              <button
                                type="button"
                                data-testid={`btn-complete-order-${order.orderCode}`}
                                disabled={
                                  busyAction === `complete-${order.orderCode}`
                                }
                                onClick={() =>
                                  void handleOrderTransition(
                                    order.orderCode,
                                    'complete',
                                  )
                                }
                                className="whitespace-nowrap rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                              >
                                {busyAction === `complete-${order.orderCode}`
                                  ? '...'
                                  : 'Hoàn tất'}
                              </button>
                            ) : null}

                            <button
                              type="button"
                              data-testid={`btn-order-detail-${order.orderCode}`}
                              onClick={() =>
                                setSelectedOrderCode(order.orderCode)
                              }
                              className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-3 py-1 text-[10.5px] font-medium text-[#1C1410] hover:border-[#1C1410]"
                            >
                              Chi tiết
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
            page={ordersPag.page}
            pageSize={ordersPag.pageSize}
            totalItems={ordersPag.totalItems}
            onPageChange={ordersPag.setPage}
            onPageSizeChange={ordersPag.setPageSize}
            pageSizeOptions={ordersPag.pageSizeOptions}
            itemLabel="đơn hàng"
            loading={loading || serverOrdersLoading}
          />
        </section>
      ) : null}

      {/* SUB-VIEW 2: VẬN ĐƠN ĐA KHO, IN AWB THẬT & PICKING LIST */}
      {activeSubView === 'SHIPMENTS' ? (
        <ShipmentsAwbPanel
          orders={orders}
          warehouses={warehouses}
          onRefresh={async () => {
            await loadData();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {/* SUB-VIEW 3: RMA ĐA DÒNG, ẢNH CHỨNG CỨ & ĐƠN ĐỔI THAY THẾ */}
      {activeSubView === 'RMA' ? (
        <RmaMultiLinePanel
          rmas={rmas}
          warehouses={warehouses}
          onRefresh={async () => {
            await loadData();
            onRefreshOverview?.();
          }}
          onJumpToOrderCode={handleJumpToOrderCode}
        />
      ) : null}

      {/* SUB-VIEW 4: ĐỐI SOÁT COD VẬN CHUYỂN */}
      {activeSubView === 'COD' ? (
        <CodSettlementPanel
          roles={effectiveRoles}
          onRefreshOrders={async () => {
            await loadData();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {/* SLIDE-OVER ORDER DETAIL DRAWER */}
      <OrderDetailDrawer
        order={selectedDetailOrder}
        warehouses={warehouses}
        receipts={
          selectedDetailOrder
            ? (receiptsByOrderCode.get(selectedDetailOrder.orderCode) ?? [])
            : []
        }
        einvoices={
          selectedDetailOrder
            ? (einvoicesByOrderCode.get(selectedDetailOrder.orderCode) ?? [])
            : []
        }
        canEditOrder={canEditOrder}
        canReadEInvoice={canReadEInvoice}
        busyAction={busyAction}
        isPackingOpen={
          Boolean(selectedDetailOrder) &&
          packingOrderCode === selectedDetailOrder?.orderCode
        }
        packPhotoUrl={packPhotoUrl}
        packPhotoUploading={packPhotoUploading}
        packPhotoProgress={packPhotoProgress}
        packPhotoPreviewUrl={packPhotoPreviewUrl}
        packPhotoMeta={packPhotoMeta}
        packPhotoError={packPhotoError}
        onTogglePacking={() => {
          if (!selectedDetailOrder) return;
          const next =
            packingOrderCode === selectedDetailOrder.orderCode
              ? null
              : selectedDetailOrder.orderCode;
          setPackingOrderCode(next);
          setPackPhotoUrl(resolveOrderPackPhotoUrl(selectedDetailOrder) ?? '');
          resetPackPhotoUploadState();
        }}
        onChangePackPhotoUrl={setPackPhotoUrl}
        onPackPhotoFileChange={(e) => void handlePackPhotoFileChange(e)}
        onResetPackPhoto={() => {
          resetPackPhotoUploadState();
          setPackPhotoUrl('');
        }}
        onConfirmPack={(code) => void handlePackOrder(code)}
        onClose={() => {
          setSelectedOrderCode(null);
          setPackingOrderCode(null);
        }}
        onPrintInvoice={(order) => setInvoiceOrder(order)}
        onEditOrder={(order) => setEditingOrder(order)}
        onOpenEditHistory={(code) => setHistoryOrderCode(code)}
        onGoShipments={() => setActiveSubView('SHIPMENTS')}
        onTransitionOrder={(code, step) => void handleOrderTransition(code, step)}
        onCancelOrder={(order) => {
          setCancellingOrder(order);
          setCancelOrderReason('');
        }}
        onPartialCancelItem={(order, item) =>
          setPartialCancelTarget({ order, item })
        }
        onJumpToOrderCode={handleJumpToOrderCode}
        onDownloadReceiptPdf={(rc) => void handleDownloadOrderReceiptPdf(rc)}
        onDownloadEInvoiceDoc={(inv, kind) =>
          void handleDownloadOrderEInvoiceDoc(inv, kind)
        }
      />

      {/* STAGE 6 MODALS & DRAWERS */}
      <PosOrderCreateModal
        open={showPosCreateModal}
        warehouses={warehouses}
        stockLevels={stockLevels}
        onClose={() => setShowPosCreateModal(false)}
        onCreated={() => {
          void loadData();
          onRefreshOverview?.();
        }}
      />

      <OrderEditModal
        order={editingOrder}
        warehouses={warehouses}
        onClose={() => setEditingOrder(null)}
        onSaved={() => {
          void loadData();
          onRefreshOverview?.();
        }}
      />

      <OrderEditHistoryDrawer
        orderCode={historyOrderCode}
        onClose={() => setHistoryOrderCode(null)}
      />

      <PartialCancelItemModal
        target={partialCancelTarget}
        onClose={() => setPartialCancelTarget(null)}
        onCancelled={() => {
          void loadData();
          onRefreshOverview?.();
        }}
      />

      {/* MODAL: Hủy toàn bộ đơn hàng */}
      {cancellingOrder ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Hủy đơn hàng"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmCancelOrder}
            className="w-full max-w-md rounded-3xl border border-[#8B2E2E]/40 bg-[#FBF7EF] p-6 shadow-2xl"
          >
            <p className="ledger-eyebrow text-[#8B2E2E]">
              Cancel Order · {cancellingOrder.orderCode}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Xác nhận hủy đơn hàng
            </h3>
            <div className="mt-3 rounded-2xl border border-[#B08A4A]/30 bg-white px-3.5 py-2.5 text-xs text-[#5C4B41]">
              Hệ thống sẽ tự động <strong>nhả giữ chỗ / hoàn tồn kho</strong>{' '}
              các SKU và{' '}
              <strong>hoàn lượt sử dụng Voucher</strong> (nếu đơn có áp dụng mã
              giảm giá).
            </div>

            <label className="mt-4 block text-xs">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Lý do hủy đơn (Bắt buộc)
              </span>
              <textarea
                rows={3}
                required
                minLength={2}
                value={cancelOrderReason}
                onChange={(e) => setCancelOrderReason(e.target.value)}
                placeholder="VD: Khách yêu cầu hủy qua hotline trước khi bàn giao vận chuyển..."
                className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-white p-3 text-xs"
              />
            </label>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCancellingOrder(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyAction === `cancel-${cancellingOrder.orderCode}`}
                className="rounded-full bg-[#8B2E2E] px-5 py-2 text-xs font-medium uppercase tracking-[0.14em] text-white disabled:opacity-50"
              >
                {busyAction === `cancel-${cancellingOrder.orderCode}`
                  ? 'Đang hủy đơn...'
                  : 'Xác nhận hủy đơn'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* PRINT-READY OVERLAY: Phiếu giao hàng kiêm Hóa đơn (REAL ISO/IEC 18004 QR & AWB PDF) */}
      {invoiceOrder ? (() => {
        const invoiceShipments = getOrderShipments(invoiceOrder);
        const primaryShipment = invoiceShipments[0] ?? null;
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Phiếu giao hàng kiêm Hóa đơn tóm tắt"
            data-testid="order-invoice-modal"
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
          >
            <style>{`
              @media print {
                body * { visibility: hidden !important; }
                #atelier-printable-invoice, #atelier-printable-invoice * { visibility: visible !important; }
                #atelier-printable-invoice {
                  position: fixed !important;
                  inset: 0 !important;
                  width: 100% !important;
                  max-width: none !important;
                  max-height: none !important;
                  overflow: visible !important;
                  border: none !important;
                  border-radius: 0 !important;
                  box-shadow: none !important;
                  padding: 20px !important;
                  background: #ffffff !important;
                }
                .atelier-no-print { display: none !important; }
              }
            `}</style>

            <div
              id="atelier-printable-invoice"
              className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-3xl border border-[#B08A4A]/50 bg-white p-7 text-[#1C1410] shadow-2xl"
            >
              {/* Screen-only Action Toolbar */}
              <div className="atelier-no-print mb-5 flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/25 pb-4">
                <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#8A672C]">
                  Phiếu giao hàng &amp; AWB ISO/IEC 18004
                </span>
                <div className="flex flex-wrap gap-2">
                  {primaryShipment ? (
                    <button
                      type="button"
                      disabled={
                        busyAction === `invoice-pdf-${primaryShipment.id}`
                      }
                      onClick={() =>
                        void handleDownloadInvoiceAwbPdf(invoiceOrder)
                      }
                      className="rounded-full bg-[#1E4B32] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                    >
                      ↓ Tải AWB PDF thật
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F] hover:opacity-90"
                  >
                    <PrinterIcon size={14} />
                    In phiếu / Lưu PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadInvoiceHtml(invoiceOrder)}
                    className="rounded-full border border-[#1C1410] bg-[#FBF7EF] px-4 py-2 text-xs font-medium text-[#1C1410] hover:bg-[#F4EBDA]"
                  >
                    ↓ Tải Hóa đơn HTML
                  </button>
                  <button
                    type="button"
                    onClick={() => setInvoiceOrder(null)}
                    className="rounded-full border border-[#B08A4A]/40 px-3.5 py-2 text-xs text-[#5C4B41]"
                  >
                    Đóng
                  </button>
                </div>
              </div>

              {/* Screen-only Quick Receipt & E-Invoice Links inside Order Detail Overlay */}
              {canReadEInvoice &&
              ((receiptsByOrderCode.get(invoiceOrder.orderCode)?.length ?? 0) >
                0 ||
                (einvoicesByOrderCode.get(invoiceOrder.orderCode)?.length ??
                  0) > 0 ||
                invoiceOrder.vatInvoiceRequested) ? (
                <div className="atelier-no-print mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-4 py-2.5 text-[11px]">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[#8A672C]">
                    Biên lai &amp; HĐĐT:
                  </span>
                  {(receiptsByOrderCode.get(invoiceOrder.orderCode) ?? []).map(
                    (rc) => (
                      <button
                        key={rc.id}
                        type="button"
                        disabled={busyAction === `ord-receipt-pdf-${rc.id}`}
                        onClick={() => void handleDownloadOrderReceiptPdf(rc)}
                        className="rounded-full border border-[#1C1410] bg-white px-3 py-1 font-mono text-[10px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                      >
                        ↓ Biên lai {rc.receiptNumber} (PDF)
                      </button>
                    ),
                  )}
                  {(einvoicesByOrderCode.get(invoiceOrder.orderCode) ?? []).map(
                    (inv) => {
                      const issued =
                        inv.status !== EInvoiceStatus.REQUESTED &&
                        inv.status !== EInvoiceStatus.DRAFT;
                      const labelNo = formatInvoiceDisplayNo(
                        inv.symbol,
                        inv.invoiceNumber,
                      );
                      return (
                        <span
                          key={inv.id}
                          className="inline-flex items-center gap-1 rounded-full border border-[#B08A4A]/45 bg-white px-2.5 py-0.5 font-mono text-[10px]"
                        >
                          <strong>{labelNo}</strong>
                          {issued ? (
                            <>
                              <button
                                type="button"
                                disabled={
                                  busyAction === `ord-einvoice-pdf-${inv.id}`
                                }
                                onClick={() =>
                                  void handleDownloadOrderEInvoiceDoc(
                                    inv,
                                    'pdf',
                                  )
                                }
                                className="rounded-full bg-[#1E4B32] px-2 py-0.5 text-[9.5px] text-white"
                              >
                                PDF
                              </button>
                              <button
                                type="button"
                                disabled={
                                  busyAction === `ord-einvoice-xml-${inv.id}`
                                }
                                onClick={() =>
                                  void handleDownloadOrderEInvoiceDoc(
                                    inv,
                                    'xml',
                                  )
                                }
                                className="rounded-full border border-[#B08A4A]/50 bg-[#FBF7EF] px-2 py-0.5 text-[9.5px] text-[#5C431C]"
                              >
                                XML
                              </button>
                            </>
                          ) : (
                            <span className="text-[#9A5B13]">
                              ({EINVOICE_STATUS_META[inv.status]?.label ?? inv.status})
                            </span>
                          )}
                        </span>
                      );
                    },
                  )}
                  {invoiceOrder.buyerVatInfo?.taxCode ? (
                    <span className="font-mono text-[10px] text-[#5C4B41]">
                      MST VAT: <strong>{invoiceOrder.buyerVatInfo.taxCode}</strong>
                      {invoiceOrder.buyerVatInfo.companyName
                        ? ` · ${invoiceOrder.buyerVatInfo.companyName}`
                        : ''}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {/* Atelier Brand Header */}
              <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-[#1C1410] pb-4">
                <div className="flex items-start gap-3">
                  <div className="font-editorial flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#1C1410] text-xl font-bold text-[#EBCF8F]">
                    TV
                  </div>
                  <div>
                    <h3 className="font-editorial text-2xl font-semibold tracking-wider text-[#1C1410]">
                      TRYVIBE FASHION ATELIER
                    </h3>
                    <p className="text-[11px] text-[#5C4B41]">
                      Flagship Hà Nội: 28 Tràng Tiền, Hoàn Kiếm · Showroom
                      TP.HCM: 112 Đồng Khởi, Q.1
                    </p>
                    <p className="font-mono text-[10.5px] text-[#7A6A5B]">
                      Hotline: 1900 6868 · support@tryvibeatelier.vn
                    </p>
                  </div>
                </div>

                <div className="text-right">
                  <p className="text-xs font-bold uppercase tracking-[0.14em] text-[#1C1410]">
                    PHIẾU GIAO HÀNG KIÊM HÓA ĐƠN
                  </p>
                  <p className="mt-1 font-mono text-base font-bold text-[#8A672C]">
                    {invoiceOrder.orderCode}
                  </p>
                  <p className="font-mono text-[10.5px] text-[#7A6A5B]">
                    Ngày tạo: {formatDateTime(invoiceOrder.createdAt)}
                  </p>
                </div>
              </div>

              {/* Recipient + Shipping + REAL ISO/IEC 18004 QR Block */}
              <div className="mt-5 grid gap-4 md:grid-cols-[1.2fr_1fr_auto]">
                <div className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-xs">
                  <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                    Người nhận hàng
                  </p>
                  <p className="mt-1.5 text-sm font-semibold text-[#1C1410]">
                    {invoiceOrder.shippingAddress?.recipientName}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] text-[#2B2019]">
                    SĐT: {invoiceOrder.shippingAddress?.phone}
                  </p>
                  <p className="mt-1 text-[11px] leading-relaxed text-[#5C4B41]">
                    {invoiceOrder.shippingAddress?.streetLine},{' '}
                    {invoiceOrder.shippingAddress?.wardName},{' '}
                    {invoiceOrder.shippingAddress?.districtName},{' '}
                    {invoiceOrder.shippingAddress?.provinceName}
                  </p>
                  {invoiceOrder.customerEmail ? (
                    <p className="mt-0.5 font-mono text-[10.5px] text-[#7A6A5B]">
                      {invoiceOrder.customerEmail}
                    </p>
                  ) : null}
                  {invoiceOrder.giftNote ? (
                    <p className="mt-2 rounded-lg bg-white px-2.5 py-1.5 italic text-[11px] text-[#8A672C]">
                      Thiệp tặng: &ldquo;{invoiceOrder.giftNote}&rdquo;
                    </p>
                  ) : null}
                </div>

                <div className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-xs">
                  <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                    Giao vận &amp; Thanh toán
                  </p>
                  <dl className="mt-1.5 space-y-1 text-[11px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#7A6A5B]">Đơn vị vận chuyển:</dt>
                      <dd className="font-semibold">
                        {primaryShipment?.carrier ||
                          invoiceOrder.shippingMethod}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#7A6A5B]">Mã vận đơn:</dt>
                      <dd className="font-mono font-semibold">
                        {primaryShipment?.trackingCode ||
                          invoiceOrder.orderCode}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#7A6A5B]">Kho xuất:</dt>
                      <dd className="font-mono">
                        {invoiceShipments
                          .map((s) => s.warehouseCode)
                          .join(', ') || 'CENTRAL_WH'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#7A6A5B]">Thanh toán:</dt>
                      <dd className="font-mono font-semibold">
                        {invoiceOrder.paymentMethod}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2 border-t border-[#B08A4A]/20 pt-1">
                      <dt className="font-semibold text-[#1C1410]">
                        Thu hộ COD:
                      </dt>
                      <dd className="font-mono font-bold text-[#8B2E2E]">
                        {invoiceOrder.paymentMethod === PaymentMethod.COD
                          ? FORMAT_VND(
                              primaryShipment?.codCollectVnd ??
                                invoiceOrder.totalAmountVnd,
                            )
                          : '0₫ (Đã thanh toán)'}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* REAL ISO/IEC 18004 QR fetched from /api/v1/admin/shipments/:id/qr-svg */}
                <div className="flex flex-col items-center justify-center rounded-2xl border border-[#B08A4A]/30 bg-white p-3">
                  {invoiceQrLoading ? (
                    <div className="flex h-[96px] w-[96px] items-center justify-center rounded border border-[#EBD9B4] bg-[#FBF7EF] text-[10px] text-[#7A6A5B]">
                      Đang tạo QR...
                    </div>
                  ) : invoiceRealQrUrl ? (
                    <img
                      src={invoiceRealQrUrl}
                      alt={`Mã QR ISO/IEC 18004 vận đơn ${primaryShipment?.trackingCode || invoiceOrder.orderCode}`}
                      data-testid="invoice-real-qr-img"
                      width={96}
                      height={96}
                      className="h-[96px] w-[96px] rounded border border-[#EBD9B4] bg-white p-1 object-contain"
                    />
                  ) : (
                    <div className="flex h-[96px] w-[96px] items-center justify-center rounded border border-dashed border-[#B08A4A]/40 bg-[#FBF7EF] p-2 text-center font-mono text-[9.5px] text-[#7A6A5B]">
                      Chưa cấp vận đơn AWB
                    </div>
                  )}
                  <span className="mt-1.5 font-mono text-[9.5px] font-semibold tracking-wider text-[#5C4B41]">
                    {primaryShipment?.trackingCode || invoiceOrder.orderCode}
                  </span>
                  <span className="font-mono text-[8.5px] uppercase text-[#8A672C]">
                    ISO/IEC 18004
                  </span>
                </div>
              </div>

              {/* Line Items Table */}
              <div className="mt-5 overflow-x-auto rounded-2xl border border-[#B08A4A]/30">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F4EBDA] text-[10px] uppercase tracking-[0.12em] text-[#5C4B41]">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2.5 text-center">STT</th>
                      <th className="whitespace-nowrap px-3 py-2.5">Sản phẩm &amp; Phân loại</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-center">SL</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">Đơn giá</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">Giảm phân bổ</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">Thành tiền</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#B08A4A]/20">
                    {invoiceOrder.items.map((item, idx) => (
                      <tr key={item.id}>
                        <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-center font-mono text-[#7A6A5B]">
                          {idx + 1}
                        </td>
                        <td className="px-3 py-2.5">
                          <p
                            className="max-w-[260px] truncate font-semibold text-[#1C1410]"
                            title={item.productName}
                          >
                            {item.productName}
                          </p>
                          <p className="whitespace-nowrap font-mono text-[10.5px] text-[#7A6A5B]">
                            {item.skuCode} · {item.colorName} · Size{' '}
                            {item.sizeCode}
                          </p>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-center font-mono font-semibold">
                          {item.qty}
                          {item.cancelledQty ? ` (-${item.cancelledQty})` : ''}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono">
                          {FORMAT_VND(item.unitPriceVnd)}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono text-[#7A6A5B]">
                          {item.allocatedDiscountVnd > 0
                            ? `-${FORMAT_VND(item.allocatedDiscountVnd)}`
                            : '—'}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold text-[#1C1410]">
                          {FORMAT_VND(
                            item.netRefundableUnitVnd *
                              Math.max(0, item.qty - (item.cancelledQty ?? 0)),
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Totals Block */}
              <div className="mt-4 flex justify-end">
                <div className="w-full max-w-xs space-y-1.5 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-xs">
                  <div className="flex justify-between">
                    <span className="text-[#5C4B41]">Tạm tính:</span>
                    <span className="font-mono">
                      {FORMAT_VND(invoiceOrder.subtotalVnd)}
                    </span>
                  </div>
                  {invoiceOrder.comboDiscountVnd > 0 ? (
                    <div className="flex justify-between text-[#1E4B32]">
                      <span>Ưu đãi Combo Outfit:</span>
                      <span className="font-mono">
                        -{FORMAT_VND(invoiceOrder.comboDiscountVnd)}
                      </span>
                    </div>
                  ) : null}
                  {invoiceOrder.voucherDiscountVnd > 0 ? (
                    <div className="flex justify-between text-[#1E4B32]">
                      <span>
                        Voucher ({invoiceOrder.voucherCode || 'PROMO'}):
                      </span>
                      <span className="font-mono">
                        -{FORMAT_VND(invoiceOrder.voucherDiscountVnd)}
                      </span>
                    </div>
                  ) : null}
                  {invoiceOrder.packagingPriceVnd > 0 ? (
                    <div className="flex justify-between">
                      <span className="text-[#5C4B41]">Hộp quà Atelier:</span>
                      <span className="font-mono">
                        {FORMAT_VND(invoiceOrder.packagingPriceVnd)}
                      </span>
                    </div>
                  ) : null}
                  <div className="flex justify-between">
                    <span className="text-[#5C4B41]">Phí vận chuyển:</span>
                    <span className="font-mono">
                      {FORMAT_VND(invoiceOrder.shippingFeeVnd)}
                    </span>
                  </div>
                  <div className="flex justify-between border-t-2 border-[#1C1410] pt-2 text-sm font-bold text-[#1C1410]">
                    <span>TỔNG THANH TOÁN:</span>
                    <span className="font-mono">
                      {FORMAT_VND(invoiceOrder.totalAmountVnd)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Signature Block */}
              <div className="mt-8 grid grid-cols-2 gap-6 border-t border-dashed border-[#B08A4A]/45 pt-5 text-center text-xs">
                <div>
                  <p className="font-semibold text-[#1C1410]">
                    Người lập phiếu / Đóng gói
                  </p>
                  <p className="text-[10.5px] text-[#7A6A5B]">
                    TryVibe Fashion Atelier
                  </p>
                  <div className="h-14" />
                  <p className="text-[10.5px] text-[#7A6A5B]">
                    (Ký và ghi rõ họ tên)
                  </p>
                </div>
                <div>
                  <p className="font-semibold text-[#1C1410]">
                    Khách hàng / Người nhận hàng
                  </p>
                  <p className="text-[10.5px] text-[#7A6A5B]">
                    Xác nhận hàng nguyên tem mác &amp; đủ số lượng
                  </p>
                  <div className="h-14" />
                  <p className="text-[10.5px] text-[#7A6A5B]">
                    (Ký và ghi rõ họ tên)
                  </p>
                </div>
              </div>
            </div>
          </div>
        );
      })() : null}
    </div>
  );
}
