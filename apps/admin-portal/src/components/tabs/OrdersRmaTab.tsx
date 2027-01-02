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
  InStoreReservationStatus,
  MediaAssetType,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  Permission,
  Role,
  ShippingMethod,
  type CatalogSkuDirectoryItemDto,
  type EInvoiceDTO,
  type EInvoiceSeriesDTO,
  type InStoreReservationResponse,
  type MediaAssetDto,
  type OrderDTO,
  type OrderItemDTO,
  type OrderShipmentDTO,
  type PaymentReceiptDTO,
  type PickingListDTO,
  type RmaRequestDTO,
  type SePaySyncResultDTO,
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
  hasAdminPermission,
  triggerBlobDownload,
} from '@/lib/api-client';
import {
  consumeAdminNavigateIntent,
  dispatchAdminNavigate,
  type AdminNavigateIntentDetail,
} from '@/lib/admin-cross-tab-intent';
import { PrinterIcon, RefreshIcon } from '../AdminIcons';
import { AdminModalShell } from '../AdminModalShell';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import {
  AdminTryVibeReceiptModal,
  maskPhoneForOrderStaff,
  maskStreetAddressForOrderStaff,
} from '../receipts/AdminTryVibeReceiptModal';
import {
  STANDARD_TABLE_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { IssueEInvoiceModal } from './finance/EInvoiceActionModals';
import {
  EINVOICE_STATUS_META,
  formatInvoiceDisplayNo,
} from './finance/einvoice-utils';
import {
  IN_STORE_RESERVATION_STATUS_META,
  normalizeInStoreReservationRow,
} from './inventory/ShowroomGeoManagerPanel';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
} from './procurement/procurement-utils';
import { CodSettlementPanel } from './orders/CodSettlementPanel';
import { OrderDetailDrawer } from './orders/OrderDetailDrawer';
import {
  OrderEditHistoryDrawer,
  OrderEditModal,
  PartialCancelItemModal,
} from './orders/OrderEditAuditModals';
import { OrderGarmentThumb } from './orders/OrderGarmentThumb';
import { PosOrderCreateModal } from './orders/PosOrderCreateModal';
import { RmaMultiLinePanel } from './orders/RmaMultiLinePanel';
import {
  PickingListPrintModal,
  ShipmentsAwbPanel,
} from './orders/ShipmentsAwbPanel';
import {
  FORMAT_VND,
  OMS_PIPELINE_STAGE_META,
  ORDERS_PLATFORM_FILTER_OPTIONS,
  ORDER_CHANNEL_LABELS,
  ORDER_STATUS_STYLE,
  PACK_PHOTO_ALLOWED_MIMES,
  PACK_PHOTO_MAX_BYTES,
  PAYMENT_METHOD_LABELS,
  SHIPPING_METHOD_LABELS,
  buildPrintableInvoiceHtml,
  classifyOrderOmsStage,
  cleanOrderColorName,
  extractUploadedMediaUrl,
  formatCancelReasonVi,
  formatDateTime,
  formatWarehouseLabel,
  getOrderShipments,
  hasValidPackImageMagicBytes,
  isGiftBoxPhotoRequired,
  matchesOrderPlatformFilter,
  parseRealQrSvgToDataUrl,
  resolveOrderChannelBadge,
  resolveOrderPackPhotoUrl,
  shouldMaskOrderStaffCustomerPii,
  type OmsOrderPipelineStageId,
  type OrdersPlatformFilterKey,
} from './orders/order-utils';

export type OrdersFocusedPage =
  | 'ONLINE_ORDERS'
  | 'SHIPMENTS_COD'
  | 'POS_CHECKOUT'
  | 'O2O_RESERVATIONS'
  | 'RMA_WARRANTY';

export interface OrdersRmaExternalOrderFilter {
  orderCode: string;
  focusRma?: boolean;
  token: number;
}

export interface OrdersRmaTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  focusedPage?: OrdersFocusedPage;
  onRefreshOverview?: () => void;
  externalOrderFilter?: OrdersRmaExternalOrderFilter | null;
  onConsumeExternalOrderFilter?: () => void;
}

function normalizeExternalOrderCode(raw?: string | null): string {
  return (raw ?? '').replace(/^#+/, '').trim();
}

function isPosCounterOrder(order: OrderDTO): boolean {
  return (
    order.orderChannel === OrderChannel.SHOWROOM_POS ||
    order.orderChannel === OrderChannel.TELESALE ||
    order.orderChannel === OrderChannel.ZALO_OA ||
    order.shippingMethod === ShippingMethod.PICKUP
  );
}

type OrdersSubView = 'ORDERS' | 'POS' | 'O2O' | 'SHIPMENTS' | 'RMA' | 'COD';
type O2OPosPayMethod = 'CASH' | 'POS_CARD' | 'VIETQR';
type PosChannelScope = 'AUTO' | 'COUNTER' | 'POS_ONLY' | 'ZALO_TELESALE' | 'ALL';

const ADMIN_ORDERS_FETCH_LIMIT = 1000;
const ADMIN_RMA_FETCH_LIMIT = 1000;

function resolveInitialSubView(
  focusedPage?: OrdersFocusedPage,
  externalOrderFilter?: OrdersRmaExternalOrderFilter | null,
): OrdersSubView {
  if (focusedPage === 'POS_CHECKOUT') return 'POS';
  if (focusedPage === 'O2O_RESERVATIONS') return 'O2O';
  if (focusedPage === 'RMA_WARRANTY') return 'RMA';
  if (focusedPage === 'SHIPMENTS_COD') return 'SHIPMENTS';
  if (focusedPage === 'ONLINE_ORDERS') return 'ORDERS';
  return normalizeExternalOrderCode(externalOrderFilter?.orderCode) &&
    externalOrderFilter?.focusRma
    ? 'RMA'
    : 'ORDERS';
}

export function OrdersRmaTab({
  roles,
  darkMode = false,
  focusedPage,
  onRefreshOverview,
  externalOrderFilter,
  onConsumeExternalOrderFilter,
}: OrdersRmaTabProps) {
  const effectiveRoles = useMemo<readonly Role[]>(
    () =>
      roles && roles.length > 0
        ? roles
        : (getAdminSession()?.user.roles ?? []),
    [roles],
  );
  const isSuperAdmin = effectiveRoles.includes(Role.SUPER_ADMIN);
  const shouldMaskOrderStaffPii =
    shouldMaskOrderStaffCustomerPii(effectiveRoles);
  const canCreatePos = hasAdminPermission(
    effectiveRoles,
    Permission.ORDER_CREATE_POS,
  );
  const canEditOrder = hasAdminPermission(effectiveRoles, Permission.ORDER_EDIT);
  const canReadEInvoice =
    isSuperAdmin || hasAdminPermission(effectiveRoles, Permission.EINVOICE_READ);

  const [activeSubView, setActiveSubView] = useState<OrdersSubView>(() =>
    resolveInitialSubView(focusedPage, externalOrderFilter),
  );
  const [posChannelScope, setPosChannelScope] =
    useState<PosChannelScope>('AUTO');
  const [rmaOpenCreateToken, setRmaOpenCreateToken] = useState<number>(0);

  useEffect(() => {
    if (!focusedPage) return;
    if (focusedPage === 'POS_CHECKOUT') {
      setActiveSubView('POS');
    } else if (focusedPage === 'O2O_RESERVATIONS') {
      setActiveSubView('O2O');
    } else if (focusedPage === 'RMA_WARRANTY') {
      setActiveSubView('RMA');
    } else if (focusedPage === 'SHIPMENTS_COD') {
      setActiveSubView((prev) =>
        prev === 'SHIPMENTS' || prev === 'COD' ? prev : 'SHIPMENTS',
      );
    } else {
      setActiveSubView('ORDERS');
    }
  }, [focusedPage]);

  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [ordersServerTotal, setOrdersServerTotal] = useState<number>(0);
  const [serverFilteredOrders, setServerFilteredOrders] = useState<
    OrderDTO[] | null
  >(null);
  const [serverPageOrders, setServerPageOrders] = useState<OrderDTO[] | null>(
    null,
  );
  const [serverOverflowPage, setServerOverflowPage] = useState<number | null>(
    null,
  );
  const [serverOrdersLoading, setServerOrdersLoading] = useState(false);
  const [rmas, setRmas] = useState<RmaRequestDTO[]>([]);
  const [rmasServerTotal, setRmasServerTotal] = useState<number>(0);
  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [orderReceipts, setOrderReceipts] = useState<PaymentReceiptDTO[]>([]);
  const [orderEInvoices, setOrderEInvoices] = useState<EInvoiceDTO[]>([]);
  const [einvoiceSeries, setEinvoiceSeries] = useState<EInvoiceSeriesDTO[]>([]);
  const [o2oReservations, setO2oReservations] = useState<
    InStoreReservationResponse[]
  >([]);
  const [o2oSearch, setO2oSearch] = useState('');
  const [o2oPayMethods, setO2oPayMethods] = useState<
    Record<string, O2OPosPayMethod>
  >({});
  const [selectedOrderCodes, setSelectedOrderCodes] = useState<string[]>([]);
  const [shipmentInitialSearch, setShipmentInitialSearch] = useState('');
  const [rmaAutoCreateOrderCode, setRmaAutoCreateOrderCode] = useState<
    string | null
  >(null);
  const [pipelineStageFilter, setPipelineStageFilter] = useState<
    'ALL' | OmsOrderPipelineStageId
  >('ALL');
  const [drawerPickingList, setDrawerPickingList] =
    useState<PickingListDTO | null>(null);
  const [issueEInvoiceTarget, setIssueEInvoiceTarget] = useState<{
    order: OrderDTO;
    pendingDraftInvoice: EInvoiceDTO | null;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Filters & Workflow Guide
  const [statusFilter, setStatusFilter] = useState<'ALL' | OrderStatus>('ALL');
  const [platformFilter, setPlatformFilter] =
    useState<OrdersPlatformFilterKey>('ALL');
  const [syncingMarketplace, setSyncingMarketplace] = useState(false);
  const [searchQuery, setSearchQuery] = useState(() =>
    normalizeExternalOrderCode(externalOrderFilter?.orderCode),
  );
  const [chatbotOrderBridge, setChatbotOrderBridge] = useState<{
    orderCode: string;
    focusRma: boolean;
  } | null>(() => {
    const initialCode = normalizeExternalOrderCode(
      externalOrderFilter?.orderCode,
    );
    return initialCode
      ? {
          orderCode: initialCode,
          focusRma: Boolean(externalOrderFilter?.focusRma),
        }
      : null;
  });
  const [showGuide, setShowGuide] = useState(false);
  const lastConsumedExternalTokenRef = useRef<number | null>(null);
  const pendingScrollToRmaRef = useRef(false);
  const rmaSectionRef = useRef<HTMLDivElement | null>(null);

  // Modals & Drawers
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

  // Inline Pack Photo Upload state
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

  // Printable Invoice / Delivery Slip Overlay state
  const [invoiceOrder, setInvoiceOrder] = useState<OrderDTO | null>(null);
  const [invoiceRealQrUrl, setInvoiceRealQrUrl] = useState<string | null>(null);
  const [invoiceQrLoading, setInvoiceQrLoading] = useState(false);

  // Branded TryVibe Soft Receipt Preview Modal state
  const [softReceiptModal, setSoftReceiptModal] = useState<{
    order: OrderDTO | null;
    receipts: PaymentReceiptDTO[];
    initialReceiptId: string | null;
  } | null>(null);

  const skuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(catalogSkus, stockLevels),
    [catalogSkus, stockLevels],
  );

  useEffect(() => {
    return () => {
      if (packPhotoObjectUrlRef.current) {
        URL.revokeObjectURL(packPhotoObjectUrlRef.current);
      }
    };
  }, []);

  // Load real QR SVG from BFF when printable invoice overlay opens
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
        'Chỉ chấp nhận ảnh định dạng JPEG, PNG hoặc WebP.',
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
        'Tệp ảnh không đúng định dạng gốc (chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thật).',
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
            message: `Đã tải ảnh đóng gói hộp quà "${file.name}" lên hệ thống.`,
          });
        } else {
          setPackPhotoProgress(0);
          setPackPhotoError(
            'Tải ảnh thành công nhưng chưa nhận được đường dẫn hiển thị.',
          );
        }
      } else {
        setPackPhotoProgress(0);
        setPackPhotoError(
          res.error?.message ||
            'Không thể tải ảnh đóng gói lên hệ thống. Vui lòng kiểm tra tệp ảnh và quyền truy cập.',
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
    const [
      ordersRes,
      rmaRes,
      whRes,
      stockRes,
      skuDirItems,
      receiptsRes,
      einvoicesRes,
      seriesRes,
      o2oRes,
    ] = await Promise.all([
      adminFetch<unknown>(`/api/v1/admin/orders${ordersQs}`),
      adminFetch<unknown>(`/api/v1/admin/rma${rmaQs}`),
      adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
      adminFetch<unknown>('/api/v1/admin/inventory/stock-levels?limit=2000'),
      fetchAdminCatalogSkuDirectory(),
      canReadEInvoice
        ? adminFetch<unknown>('/api/v1/admin/receipts?limit=200')
        : Promise.resolve(null),
      canReadEInvoice
        ? adminFetch<unknown>('/api/v1/admin/einvoices?limit=200')
        : Promise.resolve(null),
      canReadEInvoice
        ? adminFetch<unknown>('/api/v1/admin/einvoices/series')
        : Promise.resolve(null),
      adminFetch<unknown>('/bff/v1/admin/o2o/reservations?limit=100'),
    ]);

    if (skuDirItems.length > 0) {
      setCatalogSkus(skuDirItems);
    }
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
    if (seriesRes?.ok) {
      setEinvoiceSeries(
        extractList<EInvoiceSeriesDTO>(seriesRes.data, [
          'items',
          'series',
          'list',
        ]),
      );
    }
    if (o2oRes.ok) {
      const rawRsv = extractList<unknown>(o2oRes.data, [
        'items',
        'reservations',
        'list',
      ]);
      setO2oReservations(
        rawRsv
          .map((row) => normalizeInStoreReservationRow(row))
          .filter((r): r is InStoreReservationResponse => r !== null),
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

  const posCounterOrdersCount = useMemo(
    () => orders.filter(isPosCounterOrder).length,
    [orders],
  );

  const effectivePosScope: Exclude<PosChannelScope, 'AUTO'> =
    posChannelScope === 'AUTO'
      ? posCounterOrdersCount > 0
        ? 'COUNTER'
        : 'ALL'
      : posChannelScope;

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

  useEffect(() => {
    const trimmedQ = searchQuery.trim();
    const stageStatuses: readonly (OrderStatus | undefined)[] | null =
      statusFilter !== 'ALL'
        ? [statusFilter]
        : pipelineStageFilter === 'STAGE_1_CONFIRM'
          ? [OrderStatus.AWAITING_PAYMENT, OrderStatus.PENDING_RESERVATION]
          : pipelineStageFilter === 'STAGE_2_PACK'
            ? [OrderStatus.CONFIRMED]
            : pipelineStageFilter === 'STAGE_3_AWB_O2O'
              ? [OrderStatus.PACKING]
              : pipelineStageFilter === 'STAGE_4_IN_TRANSIT'
                ? [OrderStatus.SHIPPED]
                : pipelineStageFilter === 'STAGE_5_DELIVERED_TAX'
                  ? [OrderStatus.DELIVERED, OrderStatus.COMPLETED]
                  : null;
    const hasFilter =
      stageStatuses !== null ||
      platformFilter !== 'ALL' ||
      trimmedQ.length > 0;
    const isPhoneDigitLookup = trimmedQ.replace(/\D/g, '').length >= 6;
    if (
      (!ordersHitFetchCap &&
        !isPhoneDigitLookup &&
        platformFilter === 'ALL') ||
      !hasFilter
    ) {
      setServerFilteredOrders(null);
      setServerOrdersLoading(false);
      return;
    }

    let cancelled = false;
    const statusesToQuery = stageStatuses ?? [undefined];
    const timer = window.setTimeout(() => {
      setServerOrdersLoading(true);
      void Promise.all(
        statusesToQuery.map((st) =>
          adminFetch<unknown>(
            `/api/v1/admin/orders${buildQueryString({
              limit: ADMIN_ORDERS_FETCH_LIMIT,
              status: st,
              orderChannel:
                platformFilter !== 'ALL' ? platformFilter : undefined,
              q: trimmedQ || undefined,
            })}`,
          ),
        ),
      ).then((responses) => {
        if (cancelled) return;
        const mergedByCode = new Map<string, OrderDTO>();
        let anyOk = false;
        for (const res of responses) {
          if (!res.ok) continue;
          anyOk = true;
          const parsed = extractPaginatedList<OrderDTO>(
            res.data,
            ['items', 'orders', 'list'],
            ADMIN_ORDERS_FETCH_LIMIT,
          );
          for (const item of parsed.items) {
            mergedByCode.set(item.orderCode, item);
          }
        }
        if (anyOk) {
          setServerFilteredOrders(Array.from(mergedByCode.values()));
        }
        setServerOrdersLoading(false);
      });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    ordersHitFetchCap,
    statusFilter,
    platformFilter,
    pipelineStageFilter,
    searchQuery,
  ]);

  const pipelineCounts = useMemo(() => {
    const counts: Record<
      OmsOrderPipelineStageId | 'STAGE_6_RMA_WARRANTY',
      number
    > = {
      STAGE_1_CONFIRM: 0,
      STAGE_2_PACK: 0,
      STAGE_3_AWB_O2O: 0,
      STAGE_4_IN_TRANSIT: 0,
      STAGE_5_DELIVERED_TAX: 0,
      STAGE_6_RMA_WARRANTY: rmas.length,
    };
    for (const order of orders) {
      const stage = classifyOrderOmsStage(order);
      if (stage) counts[stage] += 1;
    }
    return counts;
  }, [orders, rmas.length]);

  const activeO2oCount = useMemo(
    () =>
      o2oReservations.filter(
        (r) =>
          r.reservationStatus === InStoreReservationStatus.HOLDING ||
          r.reservationStatus === InStoreReservationStatus.CHECKED_IN,
      ).length,
    [o2oReservations],
  );

  const filteredO2oReservations = useMemo(() => {
    const q = o2oSearch.trim().toLowerCase();
    if (!q) return o2oReservations;
    return o2oReservations.filter((r) => {
      const itemsHay = r.items
        .map(
          (it) =>
            `${it.productName} ${it.skuCode} ${it.colorName} ${it.sizeCode}`,
        )
        .join(' ');
      const whLabel = formatWarehouseLabel(r.pickupWarehouseCode, warehouses);
      const hay =
        `${r.orderCode} ${r.customerName} ${r.maskedCustomerPhone} ${whLabel} ${r.pickupWarehouseName} ${itemsHay}`.toLowerCase();
      return hay.includes(q);
    });
  }, [o2oReservations, o2oSearch, warehouses]);

  const o2oPag = usePagination(filteredO2oReservations, {
    defaultPageSize: 10,
    pageSizeOptions: STANDARD_TABLE_PAGE_SIZE_OPTIONS,
    resetDeps: [activeSubView, o2oSearch],
  });

  const filteredOrders = useMemo(() => {
    const sourceOrders = serverFilteredOrders ?? orders;
    const q = searchQuery.trim().toLowerCase();
    return sourceOrders.filter((order) => {
      if (activeSubView === 'POS') {
        if (effectivePosScope === 'COUNTER' && !isPosCounterOrder(order)) {
          return false;
        }
        if (
          effectivePosScope === 'POS_ONLY' &&
          order.orderChannel !== OrderChannel.SHOWROOM_POS &&
          order.shippingMethod !== ShippingMethod.PICKUP
        ) {
          return false;
        }
        if (
          effectivePosScope === 'ZALO_TELESALE' &&
          order.orderChannel !== OrderChannel.ZALO_OA &&
          order.orderChannel !== OrderChannel.TELESALE
        ) {
          return false;
        }
      } else {
        if (!matchesOrderPlatformFilter(order.orderChannel, platformFilter)) {
          return false;
        }
        if (
          pipelineStageFilter !== 'ALL' &&
          classifyOrderOmsStage(order) !== pipelineStageFilter
        ) {
          return false;
        }
      }
      if (statusFilter !== 'ALL' && order.status !== statusFilter) {
        return false;
      }
      if (q) {
        const shipments = getOrderShipments(order);
        const itemsHay = order.items
          .map((it) => `${it.productName} ${it.skuCode}`)
          .join(' ');
        const hay = [
          order.orderCode,
          order.externalOrderSn ?? '',
          order.customerEmail ?? '',
          order.shippingAddress?.recipientName ?? '',
          order.shippingAddress?.phone ?? '',
          PAYMENT_METHOD_LABELS[order.paymentMethod] ?? order.paymentMethod,
          order.parentOrderCode ?? '',
          order.replacementOrderCode ?? '',
          itemsHay,
          ...shipments.map((s) => s.trackingCode),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    orders,
    serverFilteredOrders,
    activeSubView,
    effectivePosScope,
    platformFilter,
    pipelineStageFilter,
    statusFilter,
    searchQuery,
  ]);

  const displayedRmas = useMemo(() => {
    if (!chatbotOrderBridge?.orderCode) {
      return rmas;
    }
    const q = chatbotOrderBridge.orderCode.trim().toLowerCase();
    if (!q) return rmas;
    return rmas.filter((rma) => {
      const hay = [
        rma.rmaCode,
        rma.orderCode ?? '',
        rma.replacementOrderCode ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [rmas, chatbotOrderBridge?.orderCode]);

  const chatbotBridgeOrderCode = chatbotOrderBridge?.orderCode ?? '';
  const ordersPag = usePagination(filteredOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [
      pipelineStageFilter,
      statusFilter,
      platformFilter,
      searchQuery,
      activeSubView,
      effectivePosScope,
      chatbotBridgeOrderCode,
    ],
  });
  const { resetPage: resetOrdersPage } = ordersPag;

  const hasActiveOrderFilter =
    activeSubView === 'POS' ||
    statusFilter !== 'ALL' ||
    platformFilter !== 'ALL' ||
    pipelineStageFilter !== 'ALL' ||
    searchQuery.trim().length > 0;

  useEffect(() => {
    setServerOverflowPage(null);
    setSelectedOrderCodes([]);
  }, [
    pipelineStageFilter,
    statusFilter,
    platformFilter,
    searchQuery,
    activeSubView,
    effectivePosScope,
    ordersPag.pageSize,
    chatbotBridgeOrderCode,
  ]);

  const effectiveOrdersTotal = !hasActiveOrderFilter
    ? Math.max(filteredOrders.length, ordersServerTotal)
    : ordersPag.totalItems;
  const effectiveOrdersTotalPages = Math.max(
    1,
    Math.ceil(effectiveOrdersTotal / ordersPag.pageSize),
  );
  const activeOrdersPage =
    !hasActiveOrderFilter && serverOverflowPage !== null
      ? Math.min(serverOverflowPage, effectiveOrdersTotalPages)
      : ordersPag.page;

  const handleOrdersPageChange = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(
        Math.max(1, nextPage),
        effectiveOrdersTotalPages,
      );
      if (!hasActiveOrderFilter && clamped > ordersPag.totalPages) {
        setServerOverflowPage(clamped);
      } else {
        setServerOverflowPage(null);
        ordersPag.setPage(clamped);
      }
    },
    [effectiveOrdersTotalPages, hasActiveOrderFilter, ordersPag],
  );

  useEffect(() => {
    const needsServerPage =
      !hasActiveOrderFilter &&
      ordersServerTotal > orders.length &&
      (activeOrdersPage - 1) * ordersPag.pageSize >= orders.length;
    if (!needsServerPage) {
      setServerPageOrders(null);
      return;
    }

    let cancelled = false;
    setServerOrdersLoading(true);
    const qs = buildQueryString({
      page: activeOrdersPage,
      limit: ordersPag.pageSize,
    });
    void adminFetch<unknown>(`/api/v1/admin/orders${qs}`).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        const parsed = extractPaginatedList<OrderDTO>(
          res.data,
          ['items', 'orders', 'list'],
          ordersPag.pageSize,
        );
        setServerPageOrders(parsed.items);
      }
      setServerOrdersLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [
    hasActiveOrderFilter,
    ordersServerTotal,
    orders.length,
    activeOrdersPage,
    ordersPag.pageSize,
  ]);

  const displayedOrderRows = serverPageOrders ?? ordersPag.paginatedItems;

  const applyOrdersNavigateIntent = useCallback(
    (intent: AdminNavigateIntentDetail | null) => {
      if (
        !intent ||
        (intent.tab !== 'orders' &&
          intent.tab !== 'shipments-cod' &&
          intent.tab !== 'pos-checkout' &&
          intent.tab !== 'o2o-reservations' &&
          intent.tab !== 'rma-warranty')
      ) {
        return;
      }
      if (
        intent.subTab === 'O2O_RESERVATIONS' ||
        intent.subTab === 'O2O' ||
        intent.tab === 'o2o-reservations'
      ) {
        setActiveSubView('O2O');
        const o2oCode = normalizeExternalOrderCode(
          intent.orderCode || intent.searchQuery,
        );
        if (o2oCode) setO2oSearch(o2oCode);
        return;
      }
      if (intent.tab === 'pos-checkout' || intent.subTab === 'POS') {
        setActiveSubView('POS');
      } else if (intent.subTab === 'COD') {
        setActiveSubView('COD');
      } else if (
        intent.tab === 'shipments-cod' ||
        intent.subTab === 'SHIPMENTS'
      ) {
        setActiveSubView('SHIPMENTS');
      } else if (
        intent.tab === 'rma-warranty' ||
        intent.focusRma ||
        intent.subTab === 'RMA'
      ) {
        setActiveSubView('RMA');
        pendingScrollToRmaRef.current = true;
      } else {
        setActiveSubView('ORDERS');
      }
      const code = normalizeExternalOrderCode(
        intent.orderCode || intent.rmaCode || intent.searchQuery,
      );
      if (intent.subTab === 'SHIPMENTS' && code) {
        setShipmentInitialSearch(code);
      }
      if (
        (intent.tab === 'rma-warranty' ||
          intent.focusRma ||
          intent.subTab === 'RMA') &&
        intent.openCreateRma
      ) {
        setRmaAutoCreateOrderCode(code || '');
      }
      if (code) {
        setStatusFilter('ALL');
        setPlatformFilter('ALL');
        setPipelineStageFilter('ALL');
        setSearchQuery(code);
        setServerOverflowPage(null);
        resetOrdersPage();
      }
    },
    [resetOrdersPage],
  );

  useEffect(() => {
    const consumeTabKey =
      focusedPage === 'POS_CHECKOUT'
        ? 'pos-checkout'
        : focusedPage === 'O2O_RESERVATIONS'
          ? 'o2o-reservations'
          : focusedPage === 'RMA_WARRANTY'
            ? 'rma-warranty'
            : focusedPage === 'SHIPMENTS_COD'
              ? 'shipments-cod'
              : 'orders';
    applyOrdersNavigateIntent(consumeAdminNavigateIntent(consumeTabKey));
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<AdminNavigateIntentDetail>).detail;
      if (
        detail?.tab === 'orders' ||
        detail?.tab === 'shipments-cod' ||
        detail?.tab === 'pos-checkout' ||
        detail?.tab === 'o2o-reservations' ||
        detail?.tab === 'rma-warranty'
      ) {
        consumeAdminNavigateIntent(detail.tab);
        applyOrdersNavigateIntent(detail);
      }
    };
    window.addEventListener('atelier:admin-navigate', onNavigate);
    return () =>
      window.removeEventListener('atelier:admin-navigate', onNavigate);
  }, [applyOrdersNavigateIntent, focusedPage]);

  useEffect(() => {
    const cleanCode = normalizeExternalOrderCode(
      externalOrderFilter?.orderCode,
    );
    if (!externalOrderFilter || !cleanCode) {
      return;
    }
    if (lastConsumedExternalTokenRef.current === externalOrderFilter.token) {
      return;
    }
    lastConsumedExternalTokenRef.current = externalOrderFilter.token;

    const shouldFocusRma = Boolean(externalOrderFilter.focusRma);
    setStatusFilter('ALL');
    setPlatformFilter('ALL');
    setSearchQuery(cleanCode);
    setActiveSubView(shouldFocusRma ? 'RMA' : 'ORDERS');
    setChatbotOrderBridge({
      orderCode: cleanCode,
      focusRma: shouldFocusRma,
    });
    resetOrdersPage();
    if (shouldFocusRma) {
      pendingScrollToRmaRef.current = true;
    }
    onConsumeExternalOrderFilter?.();
  }, [externalOrderFilter, onConsumeExternalOrderFilter, resetOrdersPage]);

  useEffect(() => {
    if (!pendingScrollToRmaRef.current || activeSubView !== 'RMA') {
      return undefined;
    }
    pendingScrollToRmaRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      if (typeof rmaSectionRef.current?.scrollIntoView === 'function') {
        rmaSectionRef.current.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeSubView, chatbotOrderBridge]);

  const handleClearChatbotOrderFilter = useCallback(() => {
    setChatbotOrderBridge(null);
    setSearchQuery('');
    setStatusFilter('ALL');
    setPlatformFilter('ALL');
    setServerOverflowPage(null);
    resetOrdersPage();
  }, [resetOrdersPage]);

  const handleSyncMarketplaceOrders = useCallback(async () => {
    if (syncingMarketplace) return;
    setSyncingMarketplace(true);
    setFeedback(null);
    const res = await adminFetch<{
      syncedCount?: number;
      createdCount?: number;
      updatedCount?: number;
      messageVi?: string;
    }>('/api/v1/admin/omnichannel/orders/sync', {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: 25_000,
    });
    setSyncingMarketplace(false);
    if (res.ok) {
      const syncedCount = Number(res.data?.syncedCount ?? 0);
      const createdCount = Number(res.data?.createdCount ?? 0);
      const updatedCount = Number(res.data?.updatedCount ?? 0);
      const msg =
        res.data?.messageVi?.trim() ||
        (syncedCount > 0
          ? `Đã đồng bộ ${syncedCount} đơn hàng sàn (${createdCount} đơn mới · ${updatedCount} đơn cập nhật).`
          : 'Đã kiểm tra đồng bộ sàn: chưa phát sinh đơn hàng mới hoặc kênh sàn chưa bật kết nối trực tuyến.');
      emitPortalToast({
        kind: syncedCount > 0 ? 'success' : 'info',
        title: 'ĐỒNG BỘ ĐƠN HÀNG SÀN',
        message: msg,
      });
      setFeedback({ kind: 'success', message: msg });
      await loadData();
      onRefreshOverview?.();
    } else {
      const errMsg =
        res.error?.message ||
        'Không thể đồng bộ đơn hàng sàn lúc này. Vui lòng kiểm tra kết nối Shopee / TikTok Shop.';
      emitPortalToast({
        kind: 'error',
        title: 'ĐỒNG BỘ ĐƠN SÀN THẤT BẠI',
        message: errMsg,
      });
      setFeedback({ kind: 'error', message: errMsg });
    }
  }, [loadData, onRefreshOverview, syncingMarketplace]);

  const selectedDetailOrder = useMemo(() => {
    if (!selectedOrderCode) return null;
    return (
      (serverPageOrders ?? []).find((o) => o.orderCode === selectedOrderCode) ??
      (serverFilteredOrders ?? []).find(
        (o) => o.orderCode === selectedOrderCode,
      ) ??
      orders.find((o) => o.orderCode === selectedOrderCode) ??
      null
    );
  }, [orders, serverFilteredOrders, serverPageOrders, selectedOrderCode]);

  const latePaymentsPag = usePagination(latePaymentOrders, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [statusFilter, searchQuery],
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
    const targetOrder =
      orders.find((o) => o.orderCode === orderCode) ?? selectedDetailOrder;
    const trimmedPackPhotoUrl = packPhotoUrl.trim();
    if (isGiftBoxPhotoRequired(targetOrder) && !trimmedPackPhotoUrl) {
      setPackPhotoError(
        'Đơn có tùy chọn Hộp quà bắt buộc tải lên ảnh đóng gói thực tế trước khi xác nhận.',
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
        body: JSON.stringify(
          trimmedPackPhotoUrl ? { packPhotoUrl: trimmedPackPhotoUrl } : {},
        ),
      },
    );
    if (res.ok) {
      const msg = trimmedPackPhotoUrl
        ? `Đơn ${orderCode} đã chuyển trạng thái Đóng gói kèm ảnh xác nhận.`
        : `Đơn ${orderCode} đã đóng gói nhanh thành công — sẵn sàng tạo vận đơn xuất kho.`;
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

  const handleConfirmCodOrder = async (orderCode: string) => {
    setBusyAction(`confirm-cod-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/confirm-cod`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã xác nhận đơn COD ${orderCode} — chuyển sang bước Soạn hàng & Đóng gói.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'XÁC NHẬN COD', message: msg });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || `Xác nhận COD đơn ${orderCode} thất bại.`,
      });
    }
  };

  const selectedOrdersList = useMemo(() => {
    if (selectedOrderCodes.length === 0) return [];
    const byCode = new Map<string, OrderDTO>();
    for (const o of orders) byCode.set(o.orderCode, o);
    for (const o of serverFilteredOrders ?? []) byCode.set(o.orderCode, o);
    for (const o of serverPageOrders ?? []) byCode.set(o.orderCode, o);
    return selectedOrderCodes
      .map((c) => byCode.get(c))
      .filter((o): o is OrderDTO => Boolean(o));
  }, [selectedOrderCodes, orders, serverFilteredOrders, serverPageOrders]);

  const bulkCodEligibleOrders = useMemo(
    () =>
      selectedOrdersList.filter(
        (o) =>
          o.paymentMethod === PaymentMethod.COD &&
          !o.codConfirmedAt &&
          (o.status === OrderStatus.CONFIRMED ||
            o.status === OrderStatus.AWAITING_PAYMENT),
      ),
    [selectedOrdersList],
  );

  const bulkPackEligibleOrders = useMemo(
    () =>
      selectedOrdersList.filter(
        (o) => o.status === OrderStatus.CONFIRMED && !isGiftBoxPhotoRequired(o),
      ),
    [selectedOrdersList],
  );

  const allDisplayedOrdersSelected =
    displayedOrderRows.length > 0 &&
    displayedOrderRows.every((o) => selectedOrderCodes.includes(o.orderCode));

  const handleToggleAllDisplayedOrders = () => {
    const pageCodes = displayedOrderRows.map((o) => o.orderCode);
    if (allDisplayedOrdersSelected) {
      setSelectedOrderCodes((prev) =>
        prev.filter((c) => !pageCodes.includes(c)),
      );
    } else {
      setSelectedOrderCodes((prev) =>
        Array.from(new Set([...prev, ...pageCodes])),
      );
    }
  };

  const handleToggleOrderRowSelect = (orderCode: string) => {
    setSelectedOrderCodes((prev) =>
      prev.includes(orderCode)
        ? prev.filter((c) => c !== orderCode)
        : [...prev, orderCode],
    );
  };

  const handleBulkConfirmCodOrders = async () => {
    if (bulkCodEligibleOrders.length === 0) return;
    setBusyAction('bulk-confirm-cod');
    setFeedback(null);
    let okCount = 0;
    for (const ord of bulkCodEligibleOrders) {
      const res = await adminFetch<unknown>(
        `/api/v1/admin/orders/${encodeURIComponent(ord.orderCode)}/confirm-cod`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (res.ok) okCount += 1;
    }
    setBusyAction(null);
    if (okCount > 0) {
      const msg = `Đã xác nhận COD hàng loạt cho ${okCount}/${bulkCodEligibleOrders.length} đơn.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'XÁC NHẬN COD HÀNG LOẠT',
        message: msg,
      });
      setSelectedOrderCodes([]);
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message: 'Không thể xác nhận COD cho các đơn đã chọn.',
      });
    }
  };

  const handleBulkFastPackOrders = async () => {
    if (bulkPackEligibleOrders.length === 0) return;
    setBusyAction('bulk-fast-pack');
    setFeedback(null);
    let okCount = 0;
    for (const ord of bulkPackEligibleOrders) {
      const res = await adminFetch<unknown>(
        `/api/v1/admin/orders/${encodeURIComponent(ord.orderCode)}/pack`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      if (res.ok) okCount += 1;
    }
    setBusyAction(null);
    if (okCount > 0) {
      const giftSkipped = selectedOrdersList.filter(
        (o) => o.status === OrderStatus.CONFIRMED && isGiftBoxPhotoRequired(o),
      ).length;
      const msg =
        giftSkipped > 0
          ? `Đã đóng gói nhanh ${okCount} đơn (bỏ qua ${giftSkipped} đơn Hộp quà cần tải ảnh đóng gói riêng).`
          : `Đã đóng gói nhanh hàng loạt cho ${okCount} đơn — sẵn sàng tạo vận đơn.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐÓNG GÓI NHANH HÀNG LOẠT',
        message: msg,
      });
      setSelectedOrderCodes([]);
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message: 'Không thể đóng gói nhanh các đơn đã chọn.',
      });
    }
  };

  const handleCheckInO2OReservation = async (orderCode: string) => {
    setBusyAction(`o2o-checkin-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/o2o/reservations/${encodeURIComponent(orderCode)}/check-in`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã ghi nhận khách ghé cửa hàng thử đồ cho phiếu giữ mẫu ${orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'KHÁCH ĐẾN THỬ ĐỒ O2O',
        message: msg,
      });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể ghi nhận khách đến thử cho phiếu ${orderCode}.`,
      });
    }
  };

  const handleSyncSePayForOrders = async () => {
    setBusyAction('sepay-sync');
    const res = await adminFetch<SePaySyncResultDTO>(
      '/api/v1/admin/payments/sepay/sync',
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyAction(null);
    if (res.ok && res.data) {
      const settled = res.data.settledOrderCodes.length;
      const msg =
        settled > 0
          ? `Đã khớp thanh toán SePay cho ${settled} đơn: ${res.data.settledOrderCodes.join(', ')}.`
          : `Đã kiểm tra ${res.data.checkedPendingCount} đơn chờ QR — chưa phát sinh giao dịch mới.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: settled > 0 ? 'success' : 'info',
        title: 'ĐỐI SOÁT SEPAY',
        message: msg,
      });
      if (settled > 0) {
        await loadData();
        onRefreshOverview?.();
      }
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể kiểm tra giao dịch SePay lúc này.',
      });
    }
  };

  const handleOpenPickingListFromDrawer = async (orderCode: string) => {
    setBusyAction(`pick-${orderCode}`);
    const res = await adminFetch<PickingListDTO>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/picking-list`,
    );
    setBusyAction(null);
    if (res.ok && res.data) {
      setDrawerPickingList(res.data);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Chưa thể nạp phiếu nhặt hàng cho đơn ${orderCode}.`,
      });
    }
  };

  const handleSplitShipmentsInline = async (order: OrderDTO) => {
    setBusyAction(`split-${order.orderCode}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}/split-shipments`,
      {
        method: 'POST',
        body: JSON.stringify({
          autoSplitByWarehouse: true,
          carrier: order.shippingMethod,
        }),
      },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã tách kiện theo kho xuất cho đơn ${order.orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'TÁCH KIỆN ĐA KHO', message: msg });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Tách kiện đơn ${order.orderCode} thất bại.`,
      });
    }
  };

  const handleCreateShipmentInline = async (
    order: OrderDTO,
    payload: {
      carrier: ShippingMethod;
      warehouseCode?: string;
      weightGrams: number;
      trackingCodeOverride?: string;
    },
  ) => {
    setBusyAction(`ship-${order.orderCode}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}/ship`,
      {
        method: 'POST',
        body: JSON.stringify({
          carrier: payload.carrier,
          shippingMethod: payload.carrier,
          weightGrams: payload.weightGrams,
          warehouseCode: payload.warehouseCode,
          trackingCodeOverride: payload.trackingCodeOverride,
        }),
      },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã tạo mã vận đơn ${SHIPPING_METHOD_LABELS[payload.carrier]} & xuất kho đơn ${order.orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'XUẤT KHO & TẠO VẬN ĐƠN',
        message: msg,
      });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Tạo mã vận đơn cho đơn ${order.orderCode} thất bại.`,
      });
    }
  };

  const handleDownloadShipmentLabelPdfInline = async (
    orderCode: string,
    shipment: OrderShipmentDTO,
  ) => {
    setBusyAction(`awb-pdf-${shipment.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/shipments/${encodeURIComponent(shipment.id)}/label-pdf`,
    );
    setBusyAction(null);
    if (res.ok && res.data) {
      triggerBlobDownload(
        res.data,
        `Van-don-${orderCode}-${shipment.trackingCode}.pdf`,
      );
      emitPortalToast({
        kind: 'success',
        title: 'TẢI NHÃN VẬN ĐƠN PDF',
        message: `Đã tải nhãn vận đơn ${shipment.trackingCode}.pdf.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể tải nhãn vận đơn PDF ${shipment.trackingCode}.`,
      });
    }
  };

  const handleCompleteO2OPos = async (orderCode: string) => {
    const paymentMethod = o2oPayMethods[orderCode] ?? 'CASH';
    setBusyAction(`o2o-pos-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/o2o/reservations/${encodeURIComponent(orderCode)}/complete-pos`,
      {
        method: 'POST',
        body: JSON.stringify({ paymentMethod }),
      },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã chốt thu tiền tại quầy (${PAYMENT_METHOD_LABELS[paymentMethod as PaymentMethod] ?? paymentMethod}) & xuất kho theo lô nhập trước cho phiếu giữ mẫu ${orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'CHỐT BÁN O2O TẠI QUẦY',
        message: msg,
      });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể chốt thu tiền tại quầy cho phiếu ${orderCode}.`,
      });
    }
  };

  const handleReleaseO2OReservation = async (orderCode: string) => {
    setBusyAction(`o2o-rel-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/o2o/reservations/${encodeURIComponent(orderCode)}/release`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: 'Khách thử đồ tại quầy nhưng không lấy — nhả hàng về kệ',
        }),
      },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã nhả tồn kho giữ mẫu ${orderCode} về lại kệ cửa hàng.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'info',
        title: 'NHẢ HÀNG O2O VỀ KỆ',
        message: msg,
      });
      await loadData();
      onRefreshOverview?.();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể nhả phiếu giữ mẫu ${orderCode}.`,
      });
    }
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
          ? `Đơn ${orderCode} đã xác nhận giao hàng thành công.`
          : `Đơn ${orderCode} đã chuyển sang trạng thái Hoàn tất.`;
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
      const msg = `Đã hủy đơn ${cancellingOrder.orderCode} — tồn kho & mã giảm giá (nếu có) đã được tự động hoàn trả.`;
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
    const html = buildPrintableInvoiceHtml(order, invoiceRealQrUrl, {
      maskCustomerPii: shouldMaskOrderStaffPii,
    });
    const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
    triggerBlobDownload(blob, `phieu-giao-hang-${order.orderCode}.html`);
    emitPortalToast({
      kind: 'success',
      title: 'PHIẾU GIAO HÀNG & HÓA ĐƠN',
      message: `Đã tải phiếu giao hàng ${order.orderCode} kèm mã QR vận đơn.`,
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
        `Van-don-${order.orderCode}-${primaryShipment.trackingCode}.pdf`,
      );
      emitPortalToast({
        kind: 'success',
        title: 'TẢI NHÃN VẬN ĐƠN PDF',
        message: `Đã tải nhãn vận đơn PDF cho kiện ${primaryShipment.trackingCode}.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Chưa thể tải nhãn vận đơn PDF cho kiện này.',
      });
    }
    setBusyAction(null);
  };

  const handleJumpToOrderCode = (orderCode: string) => {
    setActiveSubView(focusedPage === 'POS_CHECKOUT' ? 'POS' : 'ORDERS');
    setStatusFilter('ALL');
    setSearchQuery(orderCode);
    setSelectedOrderCode(orderCode);
  };

  const fetchOrderReceiptsOnDemand = useCallback(
    async (orderCode: string): Promise<PaymentReceiptDTO[]> => {
      const cached = receiptsByOrderCode.get(orderCode) ?? [];
      const res = await adminFetch<unknown>(
        `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/receipts`,
      );
      if (res.ok && res.data) {
        const fetched = extractList<PaymentReceiptDTO>(res.data, [
          'receipts',
          'items',
          'list',
        ]);
        if (fetched.length > 0) {
          setOrderReceipts((prev) => {
            const byId = new Map(prev.map((r) => [r.id, r]));
            for (const item of fetched) byId.set(item.id, item);
            return Array.from(byId.values());
          });
          return fetched;
        }
      }
      if (cached.length > 0) return cached;
      const fallbackRes = await adminFetch<unknown>(
        `/api/v1/admin/receipts?orderCode=${encodeURIComponent(orderCode)}&limit=50`,
      );
      if (fallbackRes.ok && fallbackRes.data) {
        const fetchedFallback = extractList<PaymentReceiptDTO>(
          fallbackRes.data,
          ['items', 'receipts', 'list'],
        );
        if (fetchedFallback.length > 0) {
          setOrderReceipts((prev) => {
            const byId = new Map(prev.map((r) => [r.id, r]));
            for (const item of fetchedFallback) byId.set(item.id, item);
            return Array.from(byId.values());
          });
          return fetchedFallback;
        }
      }
      return cached;
    },
    [receiptsByOrderCode],
  );

  useEffect(() => {
    if (!canReadEInvoice) return;
    const targetOrder = selectedDetailOrder ?? invoiceOrder;
    if (!targetOrder) return;
    const code = targetOrder.orderCode;
    if (
      targetOrder.hasSoftReceipt &&
      (receiptsByOrderCode.get(code)?.length ?? 0) === 0
    ) {
      void fetchOrderReceiptsOnDemand(code);
    }
    if (
      targetOrder.einvoiceStatus &&
      (einvoicesByOrderCode.get(code)?.length ?? 0) === 0
    ) {
      void adminFetch<unknown>(
        `/api/v1/admin/einvoices?q=${encodeURIComponent(code)}&limit=20`,
      ).then((res) => {
        if (!res.ok || !res.data) return;
        const fetched = extractList<EInvoiceDTO>(res.data, [
          'items',
          'invoices',
          'list',
        ]).filter((inv) => inv.orderCode === code);
        if (fetched.length > 0) {
          setOrderEInvoices((prev) => {
            const byId = new Map(prev.map((inv) => [inv.id, inv]));
            for (const item of fetched) byId.set(item.id, item);
            return Array.from(byId.values());
          });
        }
      });
    }
  }, [
    canReadEInvoice,
    selectedDetailOrder,
    invoiceOrder,
    receiptsByOrderCode,
    einvoicesByOrderCode,
    fetchOrderReceiptsOnDemand,
  ]);

  const handleOpenSoftReceiptModal = async (
    order: OrderDTO,
    initialReceiptId?: string,
  ) => {
    setBusyAction(`open-receipt-${order.orderCode}`);
    const list = await fetchOrderReceiptsOnDemand(order.orderCode);
    setBusyAction(null);
    if (list.length === 0) {
      const msg =
        order.paymentMethod === PaymentMethod.COD
          ? `Đơn COD ${order.orderCode} chưa thu tiền COD nên chưa phát hành biên lai.`
          : `Đơn ${order.orderCode} chưa có biên lai thanh toán nào được phát hành.`;
      setFeedback({ kind: 'error', message: msg });
      emitPortalToast({ kind: 'info', title: 'CHƯA CÓ BIÊN LAI', message: msg });
      return;
    }
    setSoftReceiptModal({
      order,
      receipts: list,
      initialReceiptId: initialReceiptId ?? list[0]?.id ?? null,
    });
  };

  const handleDownloadOrderReceiptPdf = async (receipt: PaymentReceiptDTO) => {
    setBusyAction(`receipt-pdf-${receipt.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/pdf`,
    );
    setBusyAction(null);
    if (res.ok && res.data) {
      triggerBlobDownload(
        res.data,
        `Bien-lai-TryVibe-${receipt.receiptNumber}.pdf`,
      );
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

  const handleResendOrderReceiptEmail = async (receipt: PaymentReceiptDTO) => {
    setBusyAction(`receipt-email-${receipt.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/resend-email`,
      {
        method: 'POST',
        body: JSON.stringify({ orderCode: receipt.orderCode }),
      },
    );
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã gửi lại email biên lai ${receipt.receiptNumber} cho khách hàng đơn ${receipt.orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'GỬI LẠI BIÊN LAI EMAIL',
        message: msg,
      });
    } else {
      const errMsg =
        res.error?.message ||
        `Không thể gửi lại email biên lai ${receipt.receiptNumber}.`;
      setFeedback({ kind: 'error', message: errMsg });
      emitPortalToast({
        kind: 'error',
        title: 'LỖI GỬI EMAIL BIÊN LAI',
        message: errMsg,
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
        title: kind === 'pdf' ? 'TẢI HĐĐT PDF' : 'TẢI HĐĐT XML',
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

  const focusedHeaderMeta = useMemo(() => {
    if (!focusedPage) return null;
    if (focusedPage === 'POS_CHECKOUT') {
      return {
        title: 'Bán tại quầy (POS)',
        subtitle:
          'Lên đơn bán lẻ trực tiếp tại cửa hàng, chọn sản phẩm theo ảnh thật, thu tiền mặt / quẹt thẻ / VietQR và xuất biên lai ngay.',
      };
    }
    if (focusedPage === 'O2O_RESERVATIONS') {
      return {
        title: 'Lịch giữ đồ Cửa hàng (O2O)',
        subtitle:
          'Tiếp đón khách ghé cửa hàng thử mẫu đã giữ trực tuyến, chốt thanh toán tại quầy hoặc nhả hàng về kệ.',
      };
    }
    if (focusedPage === 'RMA_WARRANTY') {
      return {
        title: 'Đổi trả & Bảo hành',
        subtitle:
          'Xử lý đổi cỡ / đổi màu 14 ngày, bảo hành đường may 365 ngày, kiểm định chất lượng và hoàn kho.',
      };
    }
    if (focusedPage === 'SHIPMENTS_COD') {
      return {
        title: 'Vận đơn Giao hàng & Đối soát COD',
        subtitle:
          'Tạo mã vận đơn bàn giao hãng vận chuyển, in phiếu soạn hàng và đối soát bảng kê tiền thu hộ COD.',
      };
    }
    return {
      title: 'Đơn giao Online',
      subtitle:
        'Xác nhận đơn bán trực tuyến, đóng gói kèm ảnh thực tế và theo dõi tiến độ giao hàng tới tay khách.',
    };
  }, [focusedPage]);

  const renderPipelineStepper = (compact = false) => (
    <div
      data-testid="oms-pipeline-stepper"
      className={
        compact
          ? 'grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6'
          : 'mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6'
      }
    >
      {OMS_PIPELINE_STAGE_META.map((step) => {
        const count = pipelineCounts[step.id];
        const isRmaStep = step.id === 'STAGE_6_RMA_WARRANTY';
        const isSelected = isRmaStep
          ? focusedPage !== 'ONLINE_ORDERS' && activeSubView === 'RMA'
          : activeSubView === 'ORDERS' && pipelineStageFilter === step.id;
        return (
          <button
            key={step.id}
            type="button"
            data-testid={`oms-stage-btn-${step.id.toLowerCase()}`}
            title={step.shortDesc}
            onClick={() => {
              if (step.id === 'STAGE_6_RMA_WARRANTY') {
                if (focusedPage === 'ONLINE_ORDERS') {
                  dispatchAdminNavigate({ tab: 'rma-warranty' });
                } else {
                  setActiveSubView('RMA');
                }
              } else {
                const stageId = step.id;
                setActiveSubView('ORDERS');
                setStatusFilter('ALL');
                setPipelineStageFilter((prev) =>
                  prev === stageId ? 'ALL' : stageId,
                );
              }
            }}
            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
              isSelected
                ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:border-[var(--adm-border-strong)]'
            }`}
          >
            <div className="min-w-0">
              <span className="block truncate text-[11px] font-semibold leading-snug">
                {step.stepNo}. {step.label}
              </span>
            </div>
            <span
              className={`whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-[10.5px] font-bold tabular-nums ${
                isSelected
                  ? 'bg-[var(--adm-surface)] text-[var(--adm-text)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
              }`}
            >
              {count}
            </span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div data-testid="orders-rma-tab" className="space-y-4">
      {/* Prominent Late-Payment Alert Banner */}
      {latePaymentOrders.length > 0 &&
      (!focusedPage || focusedPage === 'ONLINE_ORDERS') ? (
        <section
          role="alert"
          className="rounded-xl border-2 border-rose-500/60 bg-rose-500/12 p-5 shadow-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="font-mono text-[11px] font-bold uppercase tracking-[0.16em] text-rose-700 dark:text-rose-300">
                CẢNH BÁO THANH TOÁN TRỄ CẦN HOÀN TIỀN ({latePaymentOrders.length})
              </p>
              <h2 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
                Phát hiện giao dịch thanh toán sau khi đơn đã hết hạn giữ chỗ 15 phút
              </h2>
              <p className="mt-1 text-xs text-[var(--adm-text-muted)]">
                Kho đã tự động nhả giữ chỗ. Vui lòng hoàn tiền ngay cho khách
                hàng bằng nút bên dưới để không ghi nhận sai lệch doanh thu.
              </p>
            </div>
          </div>

          <div className="mt-3 space-y-2">
            {latePaymentsPag.paginatedItems.map((order) => (
              <div
                key={order.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/35 bg-[var(--adm-surface)] px-4 py-2.5 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-rose-700 dark:text-rose-300">
                      {order.orderCode}
                    </span>
                    <span className="rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                      {PAYMENT_METHOD_LABELS[order.paymentMethod] ||
                        order.paymentMethod}
                    </span>
                    <span className="font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                      {FORMAT_VND(order.totalAmountVnd)}
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--adm-text-muted)]">
                    {order.shippingAddress?.recipientName} ·{' '}
                    {order.customerEmail || order.shippingAddress?.phone} · Tạo
                    lúc {formatDateTime(order.createdAt)}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={busyAction === `refund-${order.orderCode}`}
                  onClick={() => void handleRefundLatePayment(order.orderCode)}
                  className="rounded-full bg-rose-600 px-4 py-1.5 text-[11px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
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
              itemLabel="đơn thanh toán trễ"
              className="mt-3 rounded-2xl"
            />
          ) : null}
        </section>
      ) : null}

      {/* SINGLE-PURPOSE COMPACT HEADER (~56px) WHEN `focusedPage` IS SET */}
      {focusedPage && focusedHeaderMeta ? (
        <section
          data-testid={`orders-focused-header-${focusedPage.toLowerCase()}`}
          className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-4 py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-base font-bold tracking-tight text-[var(--adm-text)]">
                  {focusedHeaderMeta.title}
                </h2>
                {focusedPage === 'SHIPMENTS_COD' ? (
                  <div className="inline-flex items-center gap-1 rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-0.5 text-xs">
                    {(
                      [
                        [
                          'SHIPMENTS',
                          `1. Vận đơn & Phiếu soạn hàng (${totalShipmentsCount})`,
                        ],
                        ['COD', '2. Đối soát tiền thu hộ COD'],
                      ] as const
                    ).map(([subKey, label]) => (
                      <button
                        key={subKey}
                        type="button"
                        data-testid={`orders-subtab-${subKey.toLowerCase()}`}
                        onClick={() => setActiveSubView(subKey)}
                        className={`whitespace-nowrap rounded-full px-3.5 py-1 font-semibold transition-colors ${
                          activeSubView === subKey
                            ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                            : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <p className="mt-0.5 truncate text-xs text-[var(--adm-text-muted)]">
                {focusedHeaderMeta.subtitle}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {focusedPage === 'ONLINE_ORDERS' ? (
                <>
                  <button
                    type="button"
                    data-testid="orders-sync-marketplace-btn"
                    disabled={syncingMarketplace || loading}
                    onClick={() => void handleSyncMarketplaceOrders()}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)] transition-opacity hover:opacity-85 disabled:opacity-50"
                  >
                    <RefreshIcon size={13} />
                    <span>
                      {syncingMarketplace
                        ? 'Đang đồng bộ sàn...'
                        : 'Đồng bộ đơn sàn'}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="btn-focused-online-shipments"
                    onClick={() =>
                      dispatchAdminNavigate({ tab: 'shipments-cod' })
                    }
                    className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
                  >
                    Mở Vận đơn &amp; Phiếu soạn hàng
                  </button>
                </>
              ) : null}

              {focusedPage === 'SHIPMENTS_COD' ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadData()}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] hover:opacity-85 disabled:opacity-50"
                >
                  {loading ? 'Đang tải...' : 'Làm mới vận đơn'}
                </button>
              ) : null}

              {focusedPage === 'POS_CHECKOUT' && canCreatePos ? (
                <button
                  type="button"
                  data-testid="btn-open-pos-create"
                  onClick={() => setShowPosCreateModal(true)}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
                >
                  + Tạo đơn bán tại quầy
                </button>
              ) : null}

              {focusedPage === 'O2O_RESERVATIONS' ? (
                <button
                  type="button"
                  data-testid="btn-refresh-o2o-reservations"
                  disabled={loading}
                  onClick={() => void loadData()}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {loading ? 'Đang làm mới...' : 'Làm mới lịch giữ đồ'}
                </button>
              ) : null}

              {focusedPage === 'RMA_WARRANTY' ? (
                <button
                  type="button"
                  data-testid="btn-open-create-rma"
                  onClick={() => {
                    setActiveSubView('RMA');
                    setRmaOpenCreateToken((prev) => prev + 1);
                  }}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
                >
                  + Tạo phiếu đổi trả / bảo hành
                </button>
              ) : null}
            </div>
          </div>

          {chatbotOrderBridge ? (
            <div
              role="status"
              data-testid="orders-rma-chatbot-filter-banner"
              className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs text-[var(--adm-text)]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                  CSKH
                </span>
                <span className="font-medium">
                  Đang lọc từ phiên hỗ trợ khách hàng:{' '}
                  <strong
                    data-testid="orders-rma-chatbot-filter-code"
                    className="whitespace-nowrap font-mono font-bold tabular-nums text-[var(--adm-text)]"
                  >
                    #{chatbotOrderBridge.orderCode}
                  </strong>
                </span>
              </div>
              <button
                type="button"
                data-testid="orders-rma-clear-chatbot-filter-btn"
                onClick={handleClearChatbotOrderFilter}
                className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
              >
                Xóa lọc
              </button>
            </div>
          ) : null}

          {feedback ? (
            <div
              role="status"
              className={`mt-3 rounded-xl border px-3.5 py-2 text-xs ${
                feedback.kind === 'success'
                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
              }`}
            >
              {feedback.message}
            </div>
          ) : null}
        </section>
      ) : (
        /* LEGACY STANDALONE MULTI-TAB HEADER (when `focusedPage` is omitted) */
        <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
                Quản lý Đơn bán · Giao vận · Đổi / Trả hàng · Đối soát thu hộ COD
              </p>
              <h2 className="font-editorial mt-1 text-3xl text-[var(--adm-text)]">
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
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                }`}
              >
                ? Quy trình xử lý
              </button>
              {canCreatePos ? (
                <button
                  type="button"
                  data-testid="btn-open-pos-create"
                  onClick={() => setShowPosCreateModal(true)}
                  className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-medium text-[var(--adm-surface)] hover:opacity-90"
                >
                  + Tạo đơn bán tại quầy
                </button>
              ) : null}
              <button
                type="button"
                data-testid="orders-sync-marketplace-btn"
                disabled={syncingMarketplace || loading}
                onClick={() => void handleSyncMarketplaceOrders()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-medium text-[var(--adm-text)] disabled:opacity-50"
              >
                <RefreshIcon size={13} />
                <span>
                  {syncingMarketplace
                    ? 'Đang đồng bộ sàn...'
                    : 'Đồng bộ đơn sàn'}
                </span>
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadData()}
                className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs text-[var(--adm-text)] disabled:opacity-50"
              >
                {loading ? 'Đang tải...' : 'Làm mới'}
              </button>
            </div>
          </div>

          {showGuide ? (
            <div className="mt-4 grid gap-2.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl bg-[var(--adm-surface)] p-3">
                <p className="font-semibold text-[var(--adm-text)]">1. Đơn hàng</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
                  Quản lý đơn từ trang web, tại quầy &amp; Zalo: xác nhận, đóng gói kèm ảnh hộp quà, in phiếu giao, hoàn tất hoặc hủy đơn.
                </p>
              </div>
              <div className="rounded-xl bg-[var(--adm-surface)] p-3">
                <p className="font-semibold text-[var(--adm-text)]">2. Giao vận &amp; Mã vận đơn</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
                  Tách kiện theo từng kho, bàn giao cho GHN / GHTK / AhaMove / Viettel Post, tải nhãn dán PDF kèm mã QR &amp; phiếu nhặt hàng.
                </p>
              </div>
              <div className="rounded-xl bg-[var(--adm-surface)] p-3">
                <p className="font-semibold text-[var(--adm-text)]">3. Đổi trả &amp; Bảo hành</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
                  Xử lý khi khách đã nhận hàng muốn đổi cỡ, đổi màu, bảo hành hoặc trả hoàn tiền: duyệt phiếu, kiểm định 3 tiêu chí tại kho &amp; tạo đơn đổi.
                </p>
              </div>
              <div className="rounded-xl bg-[var(--adm-surface)] p-3">
                <p className="font-semibold text-[var(--adm-text)]">4. Đối soát thu hộ COD</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
                  Nạp bảng kê từ hãng vận chuyển để tự khớp tiền thu hộ, phát hiện đơn lệch tiền và chốt về sổ quỹ.
                </p>
              </div>
            </div>
          ) : null}

          <div className="mt-4 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3">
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

          {renderPipelineStepper(false)}

          <div
            role="tablist"
            aria-label="Phân hệ quản trị Đơn hàng, O2O và Đổi trả"
            className="mt-4 inline-flex flex-wrap gap-1.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1"
          >
            {(
              [
                ['ORDERS', `1. Đơn hàng (${orders.length})`],
                ['POS', `2. Bán tại quầy POS (${posCounterOrdersCount})`],
                ['O2O', `3. Lịch giữ đồ O2O (${activeO2oCount})`],
                ['SHIPMENTS', `4. Giao vận & Mã vận đơn (${totalShipmentsCount})`],
                ['RMA', `5. Đổi trả & Bảo hành (${rmas.length})`],
                ['COD', '6. Đối soát thu hộ COD'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeSubView === key}
                data-testid={`orders-subtab-${key.toLowerCase()}`}
                onClick={() => setActiveSubView(key)}
                className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors ${
                  activeSubView === key
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {chatbotOrderBridge ? (
            <div
              role="status"
              data-testid="orders-rma-chatbot-filter-banner"
              className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2.5 text-xs text-[var(--adm-text)]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                  CSKH
                </span>
                <span className="font-medium">
                  Đang lọc từ phiên hỗ trợ khách hàng:{' '}
                  <strong
                    data-testid="orders-rma-chatbot-filter-code"
                    className="whitespace-nowrap font-mono font-bold tabular-nums text-[var(--adm-text)]"
                  >
                    #{chatbotOrderBridge.orderCode}
                  </strong>
                </span>
                <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                  ({filteredOrders.length} đơn · {displayedRmas.length} phiếu đổi trả)
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {activeSubView !== 'ORDERS' ? (
                  <button
                    type="button"
                    data-testid="orders-rma-chatbot-switch-orders-btn"
                    onClick={() => setActiveSubView('ORDERS')}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)]"
                  >
                    Xem Đơn hàng ({filteredOrders.length})
                  </button>
                ) : null}
                {activeSubView !== 'RMA' ? (
                  <button
                    type="button"
                    data-testid="orders-rma-chatbot-switch-rma-btn"
                    onClick={() => setActiveSubView('RMA')}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)]"
                  >
                    Xem Phiếu đổi trả ({displayedRmas.length})
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="orders-rma-clear-chatbot-filter-btn"
                  onClick={handleClearChatbotOrderFilter}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
                >
                  Xóa lọc
                </button>
              </div>
            </div>
          ) : null}

          {feedback ? (
            <div
              role="status"
              className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
                feedback.kind === 'success'
                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
              }`}
            >
              {feedback.message}
            </div>
          ) : null}
        </section>
      )}

      {/* COMPACT 6-STAGE PIPELINE STRIP ON FOCUSED ONLINE ORDERS PAGE */}
      {focusedPage === 'ONLINE_ORDERS' && activeSubView === 'ORDERS'
        ? renderPipelineStepper(true)
        : null}

      {/* SUB-VIEW 1 & POS: ĐƠN GIAO ONLINE HOẶC ĐƠN BÁN TẠI QUẦY (POS) */}
      {activeSubView === 'ORDERS' || activeSubView === 'POS' ? (
        <section className="overflow-hidden rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
          {/* 7-Platform Quick Filter Strip on /admin/orders */}
          {activeSubView === 'ORDERS' ? (
            <div
              data-testid="orders-platform-filter-bar"
              className="flex flex-wrap items-center gap-1.5 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-2.5"
            >
              <span className="mr-1 whitespace-nowrap text-[11px] font-semibold text-[var(--adm-text-muted)]">
                Nền tảng bán:
              </span>
              {ORDERS_PLATFORM_FILTER_OPTIONS.map((opt) => {
                const isActive = platformFilter === opt.key;
                const count =
                  opt.key === 'ALL'
                    ? orders.length
                    : orders.filter((o) =>
                        matchesOrderPlatformFilter(o.orderChannel, opt.key),
                      ).length;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    data-testid={`orders-platform-pill-${opt.key.toLowerCase()}`}
                    onClick={() => {
                      setPlatformFilter(opt.key);
                      setServerOverflowPage(null);
                      resetOrdersPage();
                    }}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      isActive
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    <span>{opt.label}</span>
                    <span
                      className={`font-mono text-[10px] tabular-nums ${
                        isActive ? 'opacity-90' : 'opacity-70'
                      }`}
                    >
                      ({count})
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Filter & Search Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                data-testid="orders-search-input"
                value={searchQuery}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setSearchQuery(nextVal);
                  if (
                    chatbotOrderBridge &&
                    nextVal.trim().toLowerCase() !==
                      chatbotOrderBridge.orderCode.trim().toLowerCase()
                  ) {
                    setChatbotOrderBridge(null);
                  }
                }}
                placeholder={
                  activeSubView === 'POS'
                    ? 'Tìm mã hóa đơn, tên khách, SĐT, tên áo/quần, SKU...'
                    : 'Tìm mã đơn, mã vận đơn, tên khách, SĐT, SKU...'
                }
                className="w-72 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />

              {activeSubView === 'POS' ? (
                <div className="flex flex-wrap gap-1">
                  {(
                    [
                      ['COUNTER', `Tại quầy & Nhận tại shop (${posCounterOrdersCount})`],
                      ['POS_ONLY', 'Quầy thu ngân POS'],
                      ['ZALO_TELESALE', 'Zalo / Điện thoại'],
                      ['ALL', `Tất cả đơn bán (${orders.length})`],
                    ] as const
                  ).map(([scopeKey, label]) => (
                    <button
                      key={scopeKey}
                      type="button"
                      onClick={() => setPosChannelScope(scopeKey)}
                      className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                        effectivePosScope === scopeKey
                          ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'Tất cả'],
                  [OrderStatus.CONFIRMED, 'Đã xác nhận'],
                  [OrderStatus.PACKING, 'Đóng gói'],
                  [OrderStatus.SHIPPED, 'Đang giao'],
                  [OrderStatus.DELIVERED, 'Đã giao'],
                  [OrderStatus.COMPLETED, 'Hoàn tất'],
                  [OrderStatus.AWAITING_PAYMENT, 'Chờ thanh toán'],
                  [OrderStatus.CANCELLED, 'Đã hủy'],
                  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND, 'Thanh toán trễ'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setStatusFilter(key);
                    if (key !== 'ALL') setPipelineStageFilter('ALL');
                  }}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] transition-colors ${
                    statusFilter === key
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {selectedOrderCodes.length > 0 ? (
            <div
              data-testid="orders-bulk-action-bar"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] bg-blue-500/12 px-4 py-2.5 text-xs text-blue-700 dark:text-blue-300"
            >
              <span className="font-medium">
                Đã chọn <strong>{selectedOrderCodes.length}</strong> đơn hàng
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="btn-bulk-confirm-cod"
                  disabled={
                    bulkCodEligibleOrders.length === 0 ||
                    busyAction === 'bulk-confirm-cod'
                  }
                  onClick={() => void handleBulkConfirmCodOrders()}
                  className="whitespace-nowrap rounded-full bg-[#15803D] px-3.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {busyAction === 'bulk-confirm-cod'
                    ? 'Đang xác nhận COD...'
                    : `✓ Xác nhận COD đã chọn (${bulkCodEligibleOrders.length})`}
                </button>
                <button
                  type="button"
                  data-testid="btn-bulk-fast-pack"
                  disabled={
                    bulkPackEligibleOrders.length === 0 ||
                    busyAction === 'bulk-fast-pack'
                  }
                  onClick={() => void handleBulkFastPackOrders()}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-45"
                >
                  {busyAction === 'bulk-fast-pack'
                    ? 'Đang đóng gói...'
                    : `Đóng gói nhanh (${bulkPackEligibleOrders.length})`}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedOrderCodes([])}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] text-[var(--adm-text-muted)]"
                >
                  Bỏ chọn
                </button>
              </div>
            </div>
          ) : null}

          {/* Visual 1-Row-Per-Order Table (Flush inside 1440×900) */}
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.1em] text-[var(--adm-text-muted)]">
                <tr>
                  <th className="w-8 px-2.5 py-2.5">
                    <input
                      type="checkbox"
                      aria-label="Chọn tất cả đơn hàng trên trang"
                      checked={allDisplayedOrdersSelected}
                      onChange={handleToggleAllDisplayedOrders}
                      className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                    />
                  </th>
                  <th className="whitespace-nowrap px-2.5 py-2.5">Mã đơn &amp; Kênh</th>
                  <th className="px-2.5 py-2.5">Sản phẩm &amp; SKU</th>
                  <th className="px-2.5 py-2.5">Khách hàng</th>
                  <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                    Tổng tiền &amp; TT
                  </th>
                  <th className="whitespace-nowrap px-2.5 py-2.5">Trạng thái</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right">
                    Thao tác
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {displayedOrderRows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-6 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                    >
                      {loading || serverOrdersLoading
                        ? 'Đang tải danh sách đơn hàng...'
                        : activeSubView === 'POS'
                          ? 'Chưa có đơn bán tại quầy nào khớp bộ lọc. Bấm "+ Tạo đơn bán tại quầy" để lên đơn mới.'
                          : 'Chưa có đơn hàng nào khớp bộ lọc.'}
                    </td>
                  </tr>
                ) : (
                  displayedOrderRows.map((order) => {
                    const badge = ORDER_STATUS_STYLE[order.status] ?? {
                      label: order.status,
                      cls: 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
                    };
                    const shipments = getOrderShipments(order);
                    const firstItem = order.items[0];
                    const extraItemCount = Math.max(0, order.items.length - 1);
                    const totalQty = order.items.reduce(
                      (sum, it) =>
                        sum + Math.max(0, it.qty - (it.cancelledQty ?? 0)),
                      0,
                    );
                    const orderRcList =
                      receiptsByOrderCode.get(order.orderCode) ?? [];
                    const orderInvList =
                      einvoicesByOrderCode.get(order.orderCode) ?? [];
                    const hasIssuedOrSavedInvoice =
                      orderInvList.length > 0 ||
                      (Boolean(order.einvoiceStatus) &&
                        order.einvoiceStatus !== EInvoiceStatus.REQUESTED &&
                        order.einvoiceStatus !== EInvoiceStatus.DRAFT);
                    const hasSavedReceipt =
                      orderRcList.length > 0 || Boolean(order.hasSoftReceipt);
                    const hasTaxBadge =
                      canReadEInvoice &&
                      (hasSavedReceipt ||
                        hasIssuedOrSavedInvoice ||
                        Boolean(order.vatInvoiceRequested));
                    const canCompleteOrder =
                      order.status === OrderStatus.DELIVERED ||
                      order.status === OrderStatus.SHIPPED;

                    const channelBadge = resolveOrderChannelBadge(
                      order.orderChannel ?? OrderChannel.STOREFRONT,
                    );
                    const channelLabel =
                      ORDER_CHANNEL_LABELS[
                        order.orderChannel ?? OrderChannel.STOREFRONT
                      ] || channelBadge.label;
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
                        className={`cursor-pointer transition-colors hover:bg-[var(--adm-surface-subtle)] ${
                          selectedOrderCode === order.orderCode
                            ? 'bg-[var(--adm-surface-subtle)]'
                            : ''
                        }`}
                      >
                        <td
                          className="w-8 px-2.5 py-2.5 align-top"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            aria-label={`Chọn đơn ${order.orderCode}`}
                            checked={selectedOrderCodes.includes(
                              order.orderCode,
                            )}
                            onChange={() =>
                              handleToggleOrderRowSelect(order.orderCode)
                            }
                            className="mt-0.5 h-3.5 w-3.5 accent-[var(--adm-text)]"
                          />
                        </td>

                        {/* Col 1: Code, Date, Channel */}
                        <td className="whitespace-nowrap px-2.5 py-2.5 align-top">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs font-bold tabular-nums text-[var(--adm-text)]">
                              {order.orderCode}
                            </span>
                            {order.parentOrderCode ? (
                              <span
                                title={`Đơn đổi từ ${order.parentOrderCode}`}
                                className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300"
                              >
                                Đổi hàng
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 font-mono text-[10.5px] tabular-nums text-[var(--adm-text-muted)]">
                            {formatDateTime(order.createdAt)}
                          </p>
                          <div className="mt-1 flex items-center gap-1">
                            <span
                              data-testid={`order-platform-badge-${order.orderCode}`}
                              title={channelLabel}
                              className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${channelBadge.cls}`}
                            >
                              {channelBadge.label}
                            </span>
                          </div>
                          {order.externalOrderSn ? (
                            <p
                              data-testid={`order-external-sn-${order.orderCode}`}
                              title={`Mã đơn gốc trên sàn: ${order.externalOrderSn}`}
                              className="mt-0.5 max-w-[145px] truncate font-mono text-[10px] tabular-nums text-[var(--adm-text-muted)]"
                            >
                              Mã sàn: {order.externalOrderSn}
                            </p>
                          ) : null}
                        </td>

                        {/* Col 2: Real DB Product Photo + Name + Color/Size & SKU */}
                        <td className="px-2.5 py-2.5 align-top">
                          {firstItem ? (
                            <div className="flex items-center gap-2">
                              <OrderGarmentThumb
                                skuId={firstItem.skuId}
                                skuCode={firstItem.skuCode}
                                fallbackImageUrl={firstItem.imageUrl}
                                alt={firstItem.productName}
                                skuLookupMap={skuLookupMap}
                              />
                              <div className="min-w-0 max-w-[180px]">
                                <p
                                  className="truncate font-medium text-[var(--adm-text)]"
                                  title={`${firstItem.productName} (${cleanOrderColorName(firstItem.colorName)} · Cỡ ${firstItem.sizeCode} · ${firstItem.skuCode})`}
                                >
                                  {firstItem.productName}
                                </p>
                                <p
                                  className="mt-0.5 truncate text-[10.5px] tabular-nums text-[var(--adm-text-muted)]"
                                  title={`${cleanOrderColorName(firstItem.colorName)} · Cỡ ${firstItem.sizeCode} · ${firstItem.skuCode}`}
                                >
                                  {cleanOrderColorName(firstItem.colorName)} · Cỡ{' '}
                                  {firstItem.sizeCode} ·{' '}
                                  <span className="font-mono">
                                    {firstItem.skuCode}
                                  </span>
                                </p>
                                <p className="text-[10px] tabular-nums text-[var(--adm-text-muted)]">
                                  {totalQty} món
                                  {extraItemCount > 0
                                    ? ` (+${extraItemCount} mẫu khác)`
                                    : ''}
                                </p>
                              </div>
                            </div>
                          ) : (
                            <span className="text-[var(--adm-text-muted)]">—</span>
                          )}
                        </td>

                        {/* Col 3: Customer */}
                        <td className="px-2.5 py-2.5 align-top">
                          <p
                            className="max-w-[135px] truncate font-medium text-[var(--adm-text)]"
                            title={order.shippingAddress?.recipientName || ''}
                          >
                            {order.shippingAddress?.recipientName || 'Khách lẻ'}
                          </p>
                          <p
                            className="mt-0.5 max-w-[135px] truncate text-[11px] tabular-nums text-[var(--adm-text-muted)]"
                            title={`${!shouldMaskOrderStaffPii ? (order.shippingAddress?.phone ?? '') : maskPhoneForOrderStaff(order.shippingAddress?.phone)} · ${locationShort}`}
                          >
                            {!shouldMaskOrderStaffPii
                              ? order.shippingAddress?.phone || '—'
                              : maskPhoneForOrderStaff(
                                  order.shippingAddress?.phone,
                                )}
                            {locationShort ? ` · ${locationShort}` : ''}
                          </p>
                        </td>

                        {/* Col 4: Amount + Payment + Tax Doc Indicator */}
                        <td className="whitespace-nowrap px-2.5 py-2.5 text-right align-top tabular-nums">
                          <p className="font-mono text-xs font-bold text-[var(--adm-text)]">
                            {FORMAT_VND(order.totalAmountVnd)}
                          </p>
                          <div className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] text-[var(--adm-text-muted)]">
                            <span
                              className="max-w-[130px] truncate"
                              title={paymentLabel}
                            >
                              {paymentLabel}
                            </span>
                            {hasTaxBadge ? (
                              <span
                                title="Có biên lai / chứng từ thuế — mở Chi tiết để tải PDF/XML"
                                className="rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0 text-[9.5px] font-semibold text-[var(--adm-text)]"
                              >
                                {hasIssuedOrSavedInvoice
                                  ? 'HĐĐT'
                                  : hasSavedReceipt
                                    ? 'Biên lai'
                                    : 'VAT'}
                              </span>
                            ) : null}
                          </div>
                        </td>

                        {/* Col 5: Status + concise note */}
                        <td className="whitespace-nowrap px-2.5 py-2.5 align-top">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                          {order.cancelReason ? (
                            <p
                              className="mt-1 max-w-[135px] truncate text-[10.5px] text-rose-600 dark:text-rose-400"
                              title={formatCancelReasonVi(order.cancelReason)}
                            >
                              {formatCancelReasonVi(order.cancelReason)}
                            </p>
                          ) : shipments.length > 0 ? (
                            <p
                              className="mt-1 max-w-[135px] truncate font-mono text-[10.5px] tabular-nums text-[var(--adm-text-muted)]"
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

                        {/* Col 6: Primary Next Action + Compact Receipt Pills + Detail Button */}
                        <td
                          className="px-3 py-2.5 text-right align-top"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="ml-auto flex max-w-[195px] flex-wrap items-center justify-end gap-1">
                            {order.paymentMethod === PaymentMethod.COD &&
                            !order.codConfirmedAt &&
                            (order.status === OrderStatus.CONFIRMED ||
                              order.status ===
                                OrderStatus.AWAITING_PAYMENT) ? (
                              <button
                                type="button"
                                data-testid={`btn-inline-confirm-cod-${order.orderCode}`}
                                disabled={
                                  busyAction ===
                                  `confirm-cod-${order.orderCode}`
                                }
                                onClick={() =>
                                  void handleConfirmCodOrder(order.orderCode)
                                }
                                className="whitespace-nowrap rounded-full bg-[#15803D] px-2.5 py-0.5 text-[10px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                              >
                                {busyAction === `confirm-cod-${order.orderCode}`
                                  ? '...'
                                  : '✓ Xác nhận COD'}
                              </button>
                            ) : null}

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
                                className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] hover:opacity-90"
                              >
                                Đóng gói
                              </button>
                            ) : null}

                            {order.status === OrderStatus.PACKING ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setShipmentInitialSearch(order.orderCode);
                                  setActiveSubView('SHIPMENTS');
                                }}
                                className="whitespace-nowrap rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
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
                                className="whitespace-nowrap rounded-full bg-[#15803D] px-2.5 py-0.5 text-[10px] font-semibold text-white disabled:opacity-50"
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
                                className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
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
                              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                            >
                              Chi tiết
                            </button>

                            {canReadEInvoice && orderRcList.length > 0 ? (
                              <>
                                <button
                                  type="button"
                                  data-testid={`btn-order-soft-receipt-${order.orderCode}`}
                                  disabled={
                                    busyAction ===
                                    `open-receipt-${order.orderCode}`
                                  }
                                  onClick={() =>
                                    void handleOpenSoftReceiptModal(
                                      order,
                                      orderRcList[0]?.id,
                                    )
                                  }
                                  title={`Xem bản mềm Biên lai (${orderRcList[0]?.receiptNumber})`}
                                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--adm-text-muted)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] disabled:opacity-50"
                                >
                                  Biên lai
                                </button>
                                <button
                                  type="button"
                                  data-testid={`btn-order-receipt-pdf-${order.orderCode}`}
                                  disabled={
                                    busyAction ===
                                    `receipt-pdf-${orderRcList[0]?.id}`
                                  }
                                  onClick={() =>
                                    orderRcList[0] &&
                                    void handleDownloadOrderReceiptPdf(
                                      orderRcList[0],
                                    )
                                  }
                                  title={`Tải PDF Biên lai ${orderRcList[0]?.receiptNumber}`}
                                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                                >
                                  PDF
                                </button>
                                <button
                                  type="button"
                                  data-testid={`btn-order-receipt-email-${order.orderCode}`}
                                  disabled={
                                    busyAction ===
                                    `receipt-email-${orderRcList[0]?.id}`
                                  }
                                  onClick={() =>
                                    orderRcList[0] &&
                                    void handleResendOrderReceiptEmail(
                                      orderRcList[0],
                                    )
                                  }
                                  title={`Gửi lại Biên lai Email (${orderRcList[0]?.receiptNumber})`}
                                  className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-700 hover:text-white disabled:opacity-50 dark:text-emerald-300"
                                >
                                  Email
                                </button>
                              </>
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
            page={activeOrdersPage}
            pageSize={ordersPag.pageSize}
            totalItems={effectiveOrdersTotal}
            onPageChange={handleOrdersPageChange}
            onPageSizeChange={(nextSize) => {
              setServerOverflowPage(null);
              ordersPag.setPageSize(nextSize);
            }}
            pageSizeOptions={ordersPag.pageSizeOptions}
            itemLabel={
              activeSubView === 'POS' ? 'đơn bán tại quầy' : 'đơn hàng'
            }
            loading={loading || serverOrdersLoading}
          />
        </section>
      ) : null}

      {/* SUB-VIEW O2O: LỊCH GIỮ ĐỒ CỬA HÀNG (O2O) */}
      {activeSubView === 'O2O' ? (
        <section
          data-testid="oms-o2o-reservations-section"
          className="overflow-hidden rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3.5">
            {!focusedPage ? (
              <div>
                <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
                  Giữ đồ thử tại cửa hàng · Tiếp đón khách, thu tiền tại quầy hoặc nhả kệ
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
                  Phiếu Giữ Đồ Cửa Hàng ({filteredO2oReservations.length})
                </h3>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                data-testid="o2o-reservations-search-input"
                value={o2oSearch}
                onChange={(e) => setO2oSearch(e.target.value)}
                placeholder="Tìm mã phiếu, tên/SĐT khách, cửa hàng, tên mẫu..."
                className="w-72 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />
              <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
                Đang giữ / Khách đã ghé: <strong>{activeO2oCount}</strong>
              </span>
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                <tr>
                  <th className="whitespace-nowrap px-4 py-3">Mã phiếu &amp; Cửa hàng</th>
                  <th className="px-3 py-3">Sản phẩm giữ kệ</th>
                  <th className="px-3 py-3">Khách hẹn thử</th>
                  <th className="whitespace-nowrap px-3 py-3 text-right">Giá trị dự kiến</th>
                  <th className="whitespace-nowrap px-3 py-3">Trạng thái giữ</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Xử lý tại quầy</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {o2oPag.paginatedItems.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-6 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                    >
                      Chưa có lịch giữ đồ cửa hàng (O2O) nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  o2oPag.paginatedItems.map((rsv) => {
                    const stMeta =
                      IN_STORE_RESERVATION_STATUS_META[rsv.reservationStatus];
                    const canAct =
                      rsv.reservationStatus ===
                        InStoreReservationStatus.HOLDING ||
                      rsv.reservationStatus ===
                        InStoreReservationStatus.CHECKED_IN;
                    const firstIt = rsv.items[0];
                    const extraCount = Math.max(0, rsv.items.length - 1);
                    const itemsText = rsv.items
                      .map(
                        (it) =>
                          `${it.productName} (${cleanOrderColorName(it.colorName)} · Cỡ ${it.sizeCode}) ×${it.qty}`,
                      )
                      .join(', ');
                    const selectedPay =
                      o2oPayMethods[rsv.orderCode] ?? 'CASH';
                    const firstImg = (
                      firstIt as { imageUrl?: string | null } | undefined
                    )?.imageUrl;
                    return (
                      <tr
                        key={rsv.orderCode}
                        className="hover:bg-[var(--adm-surface-subtle)]"
                      >
                        <td className="whitespace-nowrap px-4 py-3 align-top tabular-nums">
                          <p className="font-mono font-bold text-[var(--adm-text)]">
                            {rsv.orderCode}
                          </p>
                          <p
                            className="mt-0.5 max-w-[180px] truncate text-[11px] text-[var(--adm-text-muted)]"
                            title={
                              rsv.pickupWarehouseName ||
                              formatWarehouseLabel(
                                rsv.pickupWarehouseCode,
                                warehouses,
                              )
                            }
                          >
                            {formatWarehouseLabel(
                              rsv.pickupWarehouseCode,
                              warehouses,
                            )}
                          </p>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <div className="flex items-center gap-2.5">
                            <OrderGarmentThumb
                              skuId={firstIt?.skuId}
                              skuCode={firstIt?.skuCode}
                              fallbackImageUrl={firstImg}
                              alt={firstIt?.productName}
                              skuLookupMap={skuLookupMap}
                            />
                            <div className="min-w-0 max-w-[195px]">
                              <p
                                title={itemsText}
                                className="truncate font-medium text-[var(--adm-text)]"
                              >
                                {firstIt ? firstIt.productName : '—'}
                              </p>
                              {firstIt ? (
                                <p className="truncate text-[10.5px] tabular-nums text-[var(--adm-text-muted)]">
                                  {cleanOrderColorName(firstIt.colorName)} · Cỡ{' '}
                                  {firstIt.sizeCode} ·{' '}
                                  <span className="font-mono">
                                    {firstIt.skuCode}
                                  </span>
                                  {extraCount > 0 ? ` (+${extraCount})` : ''}
                                </p>
                              ) : null}
                              <p className="mt-0.5 whitespace-nowrap font-mono text-[10px] tabular-nums text-[var(--adm-text-muted)]">
                                Hạn giữ: {formatDateTime(rsv.reservationExpiresAt)}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <p
                            title={rsv.customerName}
                            className="max-w-[160px] truncate font-medium text-[var(--adm-text)]"
                          >
                            {rsv.customerName}
                          </p>
                          <p className="mt-0.5 whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                            {rsv.maskedCustomerPhone}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono font-bold tabular-nums">
                          {FORMAT_VND(rsv.estimatedTotalVnd)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          <span
                            className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium tabular-nums ${stMeta.badgeCls}`}
                          >
                            {stMeta.labelVi}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                          {canAct ? (
                            <div className="flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
                              {rsv.reservationStatus ===
                              InStoreReservationStatus.HOLDING ? (
                                <button
                                  type="button"
                                  data-testid={`o2o-checkin-btn-${rsv.orderCode}`}
                                  disabled={
                                    busyAction ===
                                    `o2o-checkin-${rsv.orderCode}`
                                  }
                                  onClick={() =>
                                    void handleCheckInO2OReservation(
                                      rsv.orderCode,
                                    )
                                  }
                                  className="whitespace-nowrap rounded-full border border-blue-500/40 bg-blue-500/15 px-2.5 py-1 text-[10.5px] font-semibold text-blue-700 hover:bg-blue-600 hover:text-white disabled:opacity-50 dark:text-blue-300"
                                >
                                  Khách đến thử
                                </button>
                              ) : null}
                              <select
                                aria-label={`Phương thức thu tiền ${rsv.orderCode}`}
                                value={selectedPay}
                                onChange={(e) =>
                                  setO2oPayMethods((prev) => ({
                                    ...prev,
                                    [rsv.orderCode]:
                                      e.target.value as O2OPosPayMethod,
                                  }))
                                }
                                className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[10.5px]"
                              >
                                <option value="CASH">Tiền mặt</option>
                                <option value="POS_CARD">Quẹt thẻ</option>
                                <option value="VIETQR">VietQR</option>
                              </select>
                              <button
                                type="button"
                                data-testid={`o2o-complete-pos-${rsv.orderCode}`}
                                disabled={
                                  busyAction === `o2o-pos-${rsv.orderCode}`
                                }
                                onClick={() =>
                                  void handleCompleteO2OPos(rsv.orderCode)
                                }
                                className="whitespace-nowrap rounded-full bg-[#15803D] px-3 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                              >
                                ✓ Chốt thu tiền tại quầy
                              </button>
                              <button
                                type="button"
                                data-testid={`o2o-release-btn-${rsv.orderCode}`}
                                disabled={
                                  busyAction === `o2o-rel-${rsv.orderCode}`
                                }
                                onClick={() =>
                                  void handleReleaseO2OReservation(
                                    rsv.orderCode,
                                  )
                                }
                                className="whitespace-nowrap rounded-full border border-rose-500/35 bg-rose-500/12 px-2.5 py-1 text-[10.5px] font-semibold text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-50 dark:text-rose-300"
                              >
                                ✕ Nhả kệ
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11px] text-[var(--adm-text-muted)]">
                              Đã khép kín
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <PaginationBar
            page={o2oPag.page}
            pageSize={o2oPag.pageSize}
            totalItems={o2oPag.totalItems}
            onPageChange={o2oPag.setPage}
            onPageSizeChange={o2oPag.setPageSize}
            pageSizeOptions={o2oPag.pageSizeOptions}
            itemLabel="lịch giữ đồ O2O"
            loading={loading}
          />
        </section>
      ) : null}

      {/* SUB-VIEW 2: VẬN ĐƠN ĐA KHO, IN NHÃN PDF & PHIẾU NHẶT HÀNG */}
      {activeSubView === 'SHIPMENTS' ? (
        <ShipmentsAwbPanel
          orders={orders}
          warehouses={warehouses}
          skuLookupMap={skuLookupMap}
          compactHeader={Boolean(focusedPage)}
          roles={effectiveRoles}
          maskCustomerPii={shouldMaskOrderStaffPii}
          initialSearch={shipmentInitialSearch}
          onRefresh={async () => {
            await loadData();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {/* SUB-VIEW 3: ĐỔI TRẢ & BẢO HÀNH */}
      {activeSubView === 'RMA' ? (
        <div ref={rmaSectionRef} data-testid="orders-rma-subview-section">
          <RmaMultiLinePanel
            key={`rma-${chatbotOrderBridge?.orderCode ?? 'all'}`}
            rmas={displayedRmas}
            orders={orders}
            warehouses={warehouses}
            skuLookupMap={skuLookupMap}
            compactHeader={focusedPage === 'RMA_WARRANTY'}
            externalOpenCreateToken={rmaOpenCreateToken}
            initialCreateOrderCode={rmaAutoCreateOrderCode}
            onConsumedCreateOrderCode={() => setRmaAutoCreateOrderCode(null)}
            onRefresh={async () => {
              await loadData();
              onRefreshOverview?.();
            }}
            onJumpToOrderCode={handleJumpToOrderCode}
          />
        </div>
      ) : null}

      {/* SUB-VIEW 4: ĐỐI SOÁT THU HỘ COD */}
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
        skuLookupMap={skuLookupMap}
        roles={effectiveRoles}
        maskCustomerPii={shouldMaskOrderStaffPii}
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
        onGoShipments={() => {
          if (selectedDetailOrder) {
            setShipmentInitialSearch(selectedDetailOrder.orderCode);
          }
          setActiveSubView('SHIPMENTS');
        }}
        onTransitionOrder={(code, step) =>
          void handleOrderTransition(code, step)
        }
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
        onConfirmCod={(code) => void handleConfirmCodOrder(code)}
        onSyncSePay={() => void handleSyncSePayForOrders()}
        onOpenPickingList={(code) => void handleOpenPickingListFromDrawer(code)}
        onSplitShipments={(ord) => void handleSplitShipmentsInline(ord)}
        onCreateShipment={(ord, payload) =>
          void handleCreateShipmentInline(ord, payload)
        }
        onDownloadShipmentLabelPdf={(code, sh) =>
          void handleDownloadShipmentLabelPdfInline(code, sh)
        }
        onIssueEInvoice={(ord, draftInv) =>
          setIssueEInvoiceTarget({
            order: ord,
            pendingDraftInvoice: draftInv ?? null,
          })
        }
      />

      <PickingListPrintModal
        pickingList={drawerPickingList}
        warehouses={warehouses}
        skuLookupMap={skuLookupMap}
        onClose={() => setDrawerPickingList(null)}
      />

      <IssueEInvoiceModal
        mode={
          issueEInvoiceTarget?.pendingDraftInvoice ? 'BY_ID' : 'BY_ORDER'
        }
        invoice={issueEInvoiceTarget?.pendingDraftInvoice}
        initialOrderCode={issueEInvoiceTarget?.order.orderCode}
        initialBuyerVatInfo={issueEInvoiceTarget?.order.buyerVatInfo ?? null}
        open={Boolean(issueEInvoiceTarget)}
        seriesList={einvoiceSeries}
        darkMode={darkMode}
        onClose={() => setIssueEInvoiceTarget(null)}
        onDone={async () => {
          await loadData();
          onRefreshOverview?.();
        }}
        onNotify={(p) =>
          emitPortalToast({
            kind: p.kind,
            title: p.title,
            message: p.message,
          })
        }
      />

      <PosOrderCreateModal
        open={showPosCreateModal}
        warehouses={warehouses}
        stockLevels={stockLevels}
        skuLookupMap={skuLookupMap}
        onClose={() => setShowPosCreateModal(false)}
        onCreated={() => {
          void loadData();
          onRefreshOverview?.();
        }}
      />

      <OrderEditModal
        order={editingOrder}
        warehouses={warehouses}
        skuLookupMap={skuLookupMap}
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
        skuLookupMap={skuLookupMap}
        onClose={() => setPartialCancelTarget(null)}
        onCancelled={() => {
          void loadData();
          onRefreshOverview?.();
        }}
      />

      {/* MODAL: Hủy toàn bộ đơn hàng */}
      <AdminModalShell
        open={Boolean(cancellingOrder)}
        darkMode={darkMode}
        ariaLabel="Hủy đơn hàng"
        maxWidthClassName="max-w-md"
        panelClassName="border-rose-500/35"
        eyebrow=""
        title={`Xác nhận hủy đơn ${cancellingOrder?.orderCode ?? ''}`}
        onClose={() => setCancellingOrder(null)}
        onSubmit={handleConfirmCancelOrder}
        cancelLabel="Đóng"
        submitLabel="Xác nhận hủy đơn"
        submittingLabel="Đang hủy đơn..."
        submitting={
          cancellingOrder
            ? busyAction === `cancel-${cancellingOrder.orderCode}`
            : false
        }
        submitClassName="bg-rose-600 text-white hover:opacity-90"
      >
        <div className="mt-2 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-xs text-[var(--adm-text-muted)]">
          Hệ thống sẽ tự động <strong>nhả giữ chỗ / hoàn tồn kho</strong> các
          sản phẩm và <strong>hoàn lượt sử dụng mã giảm giá</strong> (nếu đơn có
          áp dụng ưu đãi).
        </div>

        <label className="mt-4 block text-xs">
          <span className="font-semibold text-[var(--adm-text)]">
            Lý do hủy đơn (Bắt buộc)
          </span>
          <textarea
            rows={3}
            required
            minLength={2}
            value={cancelOrderReason}
            onChange={(e) => setCancelOrderReason(e.target.value)}
            placeholder="VD: Khách yêu cầu hủy đơn qua điện thoại trước khi xuất kho..."
            className="mt-1.5 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3 text-xs"
          />
        </label>
      </AdminModalShell>

      {/* PRINT-READY OVERLAY: Phiếu giao hàng kiêm Hóa đơn */}
      {invoiceOrder
        ? (() => {
            const invoiceShipments = getOrderShipments(invoiceOrder);
            const primaryShipment = invoiceShipments[0] ?? null;
            const invoiceReceipts =
              receiptsByOrderCode.get(invoiceOrder.orderCode) ?? [];
            const invoiceEInvoices =
              einvoicesByOrderCode.get(invoiceOrder.orderCode) ?? [];
            const originWarehousesLabel =
              invoiceShipments.length > 0
                ? invoiceShipments
                    .map((s) => formatWarehouseLabel(s.warehouseCode, warehouses))
                    .join(', ')
                : formatWarehouseLabel(
                    invoiceOrder.items[0]?.assignedWarehouseCode ||
                      'CENTRAL_WH',
                    warehouses,
                  );
            const carrierLabel =
              SHIPPING_METHOD_LABELS[
                ((primaryShipment?.carrier as ShippingMethod) ||
                  invoiceOrder.shippingMethod) as ShippingMethod
              ] ||
              primaryShipment?.carrier ||
              invoiceOrder.shippingMethod;

            return (
              <AdminModalShell
                open={true}
                darkMode={darkMode}
                ariaLabel="Phiếu giao hàng kiêm Hóa đơn tóm tắt"
                testId="order-invoice-modal"
                maxWidthClassName="max-w-3xl"
                eyebrow=""
                title={`Phiếu giao đơn ${invoiceOrder.orderCode}`}
                onClose={() => setInvoiceOrder(null)}
                headerActions={
                  <div className="atelier-no-print flex flex-wrap gap-2">
                    {primaryShipment ? (
                      <button
                        type="button"
                        disabled={
                          busyAction === `invoice-pdf-${primaryShipment.id}`
                        }
                        onClick={() =>
                          void handleDownloadInvoiceAwbPdf(invoiceOrder)
                        }
                        className="rounded-full bg-[#15803D] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        ↓ Tải nhãn vận đơn PDF
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-surface)] hover:opacity-90"
                    >
                      <PrinterIcon size={14} />
                      In phiếu / Lưu PDF
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadInvoiceHtml(invoiceOrder)}
                      className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-text)]"
                    >
                      ↓ Tải phiếu giao hàng
                    </button>
                  </div>
                }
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
                  className="mt-2 text-[var(--adm-text)]"
                >
                  {canReadEInvoice &&
                  (invoiceReceipts.length > 0 ||
                    invoiceEInvoices.length > 0 ||
                    Boolean(invoiceOrder.hasSoftReceipt) ||
                    Boolean(invoiceOrder.einvoiceStatus) ||
                    invoiceOrder.vatInvoiceRequested) ? (
                    <div className="atelier-no-print mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2.5 text-[11px]">
                      <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                        Biên lai &amp; HĐĐT:
                      </span>
                      {invoiceReceipts.length === 0 &&
                      invoiceOrder.hasSoftReceipt ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handleOpenSoftReceiptModal(invoiceOrder)
                          }
                          className="rounded-full bg-[var(--adm-text)] px-3 py-1 font-mono text-[10px] font-medium text-[var(--adm-surface)] hover:opacity-90"
                        >
                          Xem bản mềm Biên lai{' '}
                          {invoiceOrder.receiptNumber ?? ''}
                        </button>
                      ) : null}
                      {invoiceReceipts.map((rc) => (
                        <span
                          key={rc.id}
                          className="inline-flex flex-wrap items-center gap-1"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void handleOpenSoftReceiptModal(
                                invoiceOrder,
                                rc.id,
                              )
                            }
                            className="rounded-full bg-[var(--adm-text)] px-3 py-1 font-mono text-[10px] font-medium text-[var(--adm-surface)] hover:opacity-90"
                          >
                            Xem bản mềm Biên lai {rc.receiptNumber}
                          </button>
                          <button
                            type="button"
                            disabled={busyAction === `receipt-pdf-${rc.id}`}
                            onClick={() =>
                              void handleDownloadOrderReceiptPdf(rc)
                            }
                            className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-2.5 py-1 font-mono text-[10px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                          >
                            Tải PDF Biên lai
                          </button>
                          <button
                            type="button"
                            disabled={busyAction === `receipt-email-${rc.id}`}
                            onClick={() =>
                              void handleResendOrderReceiptEmail(rc)
                            }
                            className="rounded-full border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 font-mono text-[10px] font-medium text-emerald-700 hover:bg-emerald-700 hover:text-white dark:text-emerald-300"
                          >
                            Gửi lại Biên lai Email
                          </button>
                        </span>
                      ))}
                      {(
                        einvoicesByOrderCode.get(invoiceOrder.orderCode) ?? []
                      ).map((inv) => {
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
                            className="inline-flex items-center gap-1 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 font-mono text-[10px]"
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
                                  className="rounded-full bg-[#15803D] px-2 py-0.5 text-[9.5px] text-white"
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
                                  className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[9.5px] text-[var(--adm-text-muted)]"
                                >
                                  XML
                                </button>
                              </>
                            ) : (
                              <span className="text-amber-700 dark:text-amber-300">
                                ({EINVOICE_STATUS_META[inv.status]?.label ??
                                  inv.status})
                              </span>
                            )}
                          </span>
                        );
                      })}
                      {invoiceOrder.buyerVatInfo?.taxCode ? (
                        <span className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                          MST VAT:{' '}
                          <strong>{invoiceOrder.buyerVatInfo.taxCode}</strong>
                          {invoiceOrder.buyerVatInfo.companyName
                            ? ` · ${invoiceOrder.buyerVatInfo.companyName}`
                            : ''}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Brand Header */}
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-[var(--adm-text)] pb-4">
                    <div className="flex items-start gap-3">
                      <div className="font-editorial flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--adm-text)] text-xl font-bold text-[var(--adm-surface)]">
                        TV
                      </div>
                      <div>
                        <h3 className="font-editorial text-2xl font-semibold tracking-wider text-[var(--adm-text)]">
                          TRYVIBE FASHION STORE
                        </h3>
                        <p className="text-[11px] text-[var(--adm-text-muted)]">
                          Cửa hàng Hà Nội: 28 Tràng Tiền, Hoàn Kiếm · Cửa hàng
                          TP.HCM: 112 Đồng Khởi, Quận 1
                        </p>
                        <p className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                          Điện thoại hỗ trợ: 1900 6868 · support@tryvibefashion.vn
                        </p>
                      </div>
                    </div>

                    <div className="text-right">
                      <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--adm-text)]">
                        PHIẾU GIAO HÀNG KIÊM HÓA ĐƠN
                      </p>
                      <p className="mt-1 font-mono text-base font-bold text-[var(--adm-text)]">
                        {invoiceOrder.orderCode}
                      </p>
                      <p className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                        Ngày tạo: {formatDateTime(invoiceOrder.createdAt)}
                      </p>
                    </div>
                  </div>

                  {/* Recipient + Shipping + QR Block */}
                  <div className="mt-5 grid gap-4 md:grid-cols-[1.2fr_1fr_auto]">
                    <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-xs">
                      <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                        Người nhận hàng
                      </p>
                      <p className="mt-1.5 text-sm font-semibold text-[var(--adm-text)]">
                        {invoiceOrder.shippingAddress?.recipientName}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-[var(--adm-text)]">
                        SĐT:{' '}
                        {shouldMaskOrderStaffPii
                          ? maskPhoneForOrderStaff(
                              invoiceOrder.shippingAddress?.phone,
                            )
                          : invoiceOrder.shippingAddress?.phone || '—'}
                      </p>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
                        {(() => {
                          const rawAddr = [
                            invoiceOrder.shippingAddress?.streetLine,
                            invoiceOrder.shippingAddress?.wardName,
                            invoiceOrder.shippingAddress?.districtName,
                            invoiceOrder.shippingAddress?.provinceName,
                          ]
                            .filter(Boolean)
                            .join(', ');
                          return shouldMaskOrderStaffPii
                            ? maskStreetAddressForOrderStaff(rawAddr)
                            : rawAddr;
                        })()}
                      </p>
                      {invoiceOrder.customerEmail ? (
                        <p className="mt-0.5 font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                          {invoiceOrder.customerEmail}
                        </p>
                      ) : null}
                      {invoiceOrder.giftNote ? (
                        <p className="mt-2 rounded-lg bg-[var(--adm-surface)] px-2.5 py-1.5 italic text-[11px] text-[var(--adm-text)]">
                          Thiệp tặng: &ldquo;{invoiceOrder.giftNote}&rdquo;
                        </p>
                      ) : null}
                    </div>

                    <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-xs">
                      <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                        Giao vận &amp; Thanh toán
                      </p>
                      <dl className="mt-1.5 space-y-1 text-[11px]">
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--adm-text-muted)]">
                            Đơn vị vận chuyển:
                          </dt>
                          <dd className="font-semibold">{carrierLabel}</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--adm-text-muted)]">
                            Mã vận đơn:
                          </dt>
                          <dd className="font-mono font-semibold">
                            {primaryShipment?.trackingCode ||
                              invoiceOrder.orderCode}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--adm-text-muted)]">
                            Kho xuất:
                          </dt>
                          <dd className="text-right font-medium">
                            {originWarehousesLabel}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--adm-text-muted)]">
                            Thanh toán:
                          </dt>
                          <dd className="font-semibold">
                            {PAYMENT_METHOD_LABELS[
                              invoiceOrder.paymentMethod
                            ] || invoiceOrder.paymentMethod}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2 border-t border-[var(--adm-border)] pt-1">
                          <dt className="font-semibold text-[var(--adm-text)]">
                            Thu hộ COD:
                          </dt>
                          <dd className="font-mono font-bold text-rose-600 dark:text-rose-400">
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

                    <div className="flex flex-col items-center justify-center rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3">
                      {invoiceQrLoading ? (
                        <div className="flex h-[96px] w-[96px] items-center justify-center rounded border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] text-[var(--adm-text-muted)]">
                          Đang tạo QR...
                        </div>
                      ) : invoiceRealQrUrl ? (
                        <img
                          src={invoiceRealQrUrl}
                          alt={`Mã QR vận đơn ${primaryShipment?.trackingCode || invoiceOrder.orderCode}`}
                          data-testid="invoice-real-qr-img"
                          width={96}
                          height={96}
                          className="h-[96px] w-[96px] rounded border border-[var(--adm-border)] bg-[var(--adm-surface)] p-1 object-contain"
                        />
                      ) : (
                        <div className="flex h-[96px] w-[96px] items-center justify-center rounded border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-2 text-center text-[9.5px] text-[var(--adm-text-muted)]">
                          Chưa cấp mã vận đơn
                        </div>
                      )}
                      <span className="mt-1.5 font-mono text-[9.5px] font-semibold tracking-wider text-[var(--adm-text-muted)]">
                        {primaryShipment?.trackingCode ||
                          invoiceOrder.orderCode}
                      </span>
                      <span className="font-mono text-[8.5px] uppercase text-[var(--adm-text-muted)]">
                        MÃ QR VẬN ĐƠN
                      </span>
                    </div>
                  </div>

                  {/* Line Items Table */}
                  <div className="mt-5 overflow-x-auto w-full rounded-2xl border border-[var(--adm-border)]">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2.5 text-center">
                            STT
                          </th>
                          <th className="whitespace-nowrap px-3 py-2.5">
                            Sản phẩm &amp; Phân loại
                          </th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-center">
                            SL
                          </th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right">
                            Đơn giá
                          </th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right">
                            Giảm phân bổ
                          </th>
                          <th className="whitespace-nowrap px-3 py-2.5 text-right">
                            Thành tiền
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--adm-border)]">
                        {invoiceOrder.items.map((item, idx) => (
                          <tr key={item.id}>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-center font-mono text-[var(--adm-text-muted)]">
                              {idx + 1}
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-2.5">
                                <OrderGarmentThumb
                                  skuId={item.skuId}
                                  skuCode={item.skuCode}
                                  fallbackImageUrl={item.imageUrl}
                                  alt={item.productName}
                                  skuLookupMap={skuLookupMap}
                                />
                                <div className="min-w-0">
                                  <p
                                    className="max-w-[260px] truncate font-semibold text-[var(--adm-text)]"
                                    title={item.productName}
                                  >
                                    {item.productName}
                                  </p>
                                  <p className="whitespace-nowrap font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                                    {item.skuCode} ·{' '}
                                    {cleanOrderColorName(item.colorName)} · Cỡ{' '}
                                    {item.sizeCode}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-center font-mono font-semibold">
                              {item.qty}
                              {item.cancelledQty
                                ? ` (-${item.cancelledQty})`
                                : ''}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono">
                              {FORMAT_VND(item.unitPriceVnd)}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono text-[var(--adm-text-muted)]">
                              {item.allocatedDiscountVnd > 0
                                ? `-${FORMAT_VND(item.allocatedDiscountVnd)}`
                                : '—'}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold text-[var(--adm-text)]">
                              {FORMAT_VND(
                                item.netRefundableUnitVnd *
                                  Math.max(
                                    0,
                                    item.qty - (item.cancelledQty ?? 0),
                                  ),
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Totals Block */}
                  <div className="mt-4 flex justify-end">
                    <div className="w-full max-w-xs space-y-1.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-xs">
                      <div className="flex justify-between">
                        <span className="text-[var(--adm-text-muted)]">
                          Tạm tính:
                        </span>
                        <span className="font-mono tabular-nums">
                          {FORMAT_VND(invoiceOrder.subtotalVnd)}
                        </span>
                      </div>
                      {invoiceOrder.comboDiscountVnd > 0 ? (
                        <div className="flex justify-between text-emerald-700 dark:text-emerald-300">
                          <span>Ưu đãi mua theo bộ:</span>
                          <span className="font-mono tabular-nums">
                            -{FORMAT_VND(invoiceOrder.comboDiscountVnd)}
                          </span>
                        </div>
                      ) : null}
                      {invoiceOrder.voucherDiscountVnd > 0 ? (
                        <div className="flex justify-between text-emerald-700 dark:text-emerald-300">
                          <span>
                            Mã giảm giá ({invoiceOrder.voucherCode || 'Ưu đãi'}):
                          </span>
                          <span className="font-mono tabular-nums">
                            -{FORMAT_VND(invoiceOrder.voucherDiscountVnd)}
                          </span>
                        </div>
                      ) : null}
                      {invoiceOrder.packagingPriceVnd > 0 ? (
                        <div className="flex justify-between">
                          <span className="text-[var(--adm-text-muted)]">
                            Đóng gói hộp quà:
                          </span>
                          <span className="font-mono tabular-nums">
                            {FORMAT_VND(invoiceOrder.packagingPriceVnd)}
                          </span>
                        </div>
                      ) : null}
                      <div className="flex justify-between">
                        <span className="text-[var(--adm-text-muted)]">
                          Phí vận chuyển:
                        </span>
                        <span className="font-mono tabular-nums">
                          {FORMAT_VND(invoiceOrder.shippingFeeVnd)}
                        </span>
                      </div>
                      <div className="flex justify-between border-t-2 border-[var(--adm-text)] pt-2 text-sm font-bold text-[var(--adm-text)]">
                        <span>TỔNG THANH TOÁN:</span>
                        <span className="font-mono tabular-nums">
                          {FORMAT_VND(invoiceOrder.totalAmountVnd)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Signature Block */}
                  <div className="mt-8 grid grid-cols-2 gap-6 border-t border-dashed border-[var(--adm-border-strong)] pt-5 text-center text-xs">
                    <div>
                      <p className="font-semibold text-[var(--adm-text)]">
                        Người lập phiếu / Đóng gói
                      </p>
                      <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                        TryVibe Fashion Store
                      </p>
                      <div className="h-14" />
                      <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                        (Ký và ghi rõ họ tên)
                      </p>
                    </div>
                    <div>
                      <p className="font-semibold text-[var(--adm-text)]">
                        Khách hàng / Người nhận hàng
                      </p>
                      <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                        Xác nhận hàng nguyên tem mác &amp; đủ số lượng
                      </p>
                      <div className="h-14" />
                      <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                        (Ký và ghi rõ họ tên)
                      </p>
                    </div>
                  </div>
                </div>
              </AdminModalShell>
            );
          })()
        : null}

      {/* Branded TryVibe Soft Receipt Preview Modal */}
      <AdminTryVibeReceiptModal
        open={Boolean(softReceiptModal)}
        receipts={softReceiptModal?.receipts ?? []}
        initialReceiptId={softReceiptModal?.initialReceiptId ?? null}
        order={softReceiptModal?.order ?? null}
        roles={effectiveRoles}
        busyAction={busyAction}
        onDownloadPdf={(rc) => void handleDownloadOrderReceiptPdf(rc)}
        onResendEmail={(rc) => void handleResendOrderReceiptEmail(rc)}
        onClose={() => setSoftReceiptModal(null)}
      />
    </div>
  );
}
