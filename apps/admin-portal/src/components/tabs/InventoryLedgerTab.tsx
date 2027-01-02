'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  InventoryAgingBucketKey,
  InventoryLedgerReason,
  Permission,
  ReservationStatus,
  WarehouseType,
  canReadCostPrice,
  type BatchCycleCountResponseDto,
  type CatalogSkuDirectoryItemDto,
  type InventoryAgingBucketSummary,
  type InventoryLedgerEntryDto,
  type InventoryValuationsResponseDto,
  type Role,
  type StockCardResponseDto,
  type StockLevelAdminDto,
  type StockReservationAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  consumeAdminNavigateIntent,
  dispatchAdminNavigate,
  extractRecognizedDocumentLinks,
  nextAdminIntentToken,
  type AdminNavigateIntentDetail,
  type RecognizedInventoryDocLink,
} from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  buildQueryString,
  extractList,
  extractPaginatedList,
  getAdminSession,
  hasAdminPermission,
  type PaginationMeta,
} from '@/lib/api-client';
import { formatDateTimeVi, formatIntegerVi, formatVnd } from '@/lib/admin-format';
import { AdminModalShell } from '../AdminModalShell';
import { ShieldLockIcon } from '../AdminIcons';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import { ShowroomGeoManagerPanel } from './inventory/ShowroomGeoManagerPanel';
import { SkuVisualCell } from './procurement/SkuVisualCell';
import {
  buildCatalogSkuLookupMap,
  buildPerWarehouseAvailableMap,
  fetchAdminCatalogSkuDirectory,
  formatFriendlyWarehouseName,
  formatHumanSkuDisplay,
  getSkuWarehouseAvailableQty,
  mergeCatalogSkusWithStockLevels,
} from './procurement/procurement-utils';

export type InventoryFocusedPage = 'STOCK_LEVELS' | 'COUNT_AND_LEDGER';

export interface InventoryLedgerTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  focusedPage?: InventoryFocusedPage;
  onRefreshOverview?: () => void;
}

interface ExtendedStockLevel extends StockLevelAdminDto {
  damagedQty?: number;
  lowStockThreshold?: number;
  isVirtualZeroRow?: boolean;
}

interface ExtendedLedgerEntry extends Omit<InventoryLedgerEntryDto, 'reason'> {
  reason: string;
  movementType?: string;
  skuCode?: string;
  sku?: string;
  reasonCode?: string;
  deltaQty?: number;
  deltaDamaged?: number;
  beforeQty?: number;
  afterQty?: number;
  transferRef?: string | null;
  referenceCode?: string | null;
}

type ChainTriageState = 'NEED_TRANSFER' | 'GLOBAL_LOW_OUT' | 'HEALTHY';

interface ChainWarehouseCell {
  warehouseCode: string;
  friendlyName: string;
  shortName: string;
  isCentral: boolean;
  availableQty: number;
  reservedQty: number;
  committedQty: number;
  damagedQty: number;
  threshold: number;
  row: ExtendedStockLevel | null;
}

interface ChainAggregatedSkuRow {
  id: string;
  skuId: string;
  skuCode: string;
  productId: string;
  totalAvailable: number;
  totalReserved: number;
  totalCommitted: number;
  totalDamaged: number;
  centralCode: string;
  centralAvailable: number;
  safetyThreshold: number;
  triageState: ChainTriageState;
  perWarehouse: ChainWarehouseCell[];
  needyShowrooms: ChainWarehouseCell[];
  primaryNeedyShowroom: ChainWarehouseCell | null;
  suggestedTransferQty: number;
  primaryDamagedRow: ExtendedStockLevel | null;
  primaryRow: ExtendedStockLevel | null;
  updatedAt: string;
}

const formatDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'shortYear' });

function formatSignedDelta(value: number): string {
  if (value > 0) return `+${value}`;
  return String(value);
}

function formatShortPlaceName(
  code: string,
  warehouses: readonly { code: string; name?: string | null; warehouseType?: WarehouseType }[],
): string {
  const full = formatFriendlyWarehouseName(code, warehouses);
  return full
    .replace(/^(?:Kho Trung Tâm|Kho Tổng)\s*Miền Bắc/i, 'Kho Tổng MB')
    .replace(/^(?:Kho Trung Tâm|Kho Tổng)\s*/i, 'Kho Tổng ')
    .replace(
      /^(?:Cửa hàng Flagship|Atelier Flagship|Showroom Flagship|Cửa hàng|Showroom|Atelier)\s*/i,
      'Shop ',
    )
    .replace(/\s*TP\.HCM$/i, ' HCM')
    .trim();
}

const RESERVATION_STATUS_META: Record<
  ReservationStatus,
  { label: string; className: string }
> = {
  [ReservationStatus.ACTIVE]: {
    label: 'Đang giữ giỏ (15 phút)',
    className: 'border-[#F59E0B]/35 bg-[#F59E0B]/10 text-[#D97706]',
  },
  [ReservationStatus.COMMITTED]: {
    label: 'Đã chốt thành đơn',
    className: 'border-[#10B981]/35 bg-[#10B981]/10 text-[#10B981]',
  },
  [ReservationStatus.EXPIRED]: {
    label: 'Hết 15 phút tự nhả',
    className:
      'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  [ReservationStatus.RELEASED]: {
    label: 'Khách bỏ giỏ · Đã hoàn kệ',
    className:
      'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]',
  },
};

const RESERVATION_FILTER_PILLS: ReadonlyArray<{
  key: 'ALL' | ReservationStatus;
  label: string;
}> = [
  { key: 'ALL', label: 'Tất cả' },
  { key: ReservationStatus.ACTIVE, label: 'Đang giữ giỏ' },
  { key: ReservationStatus.COMMITTED, label: 'Đã chốt đơn' },
  { key: ReservationStatus.EXPIRED, label: 'Hết hạn 15p' },
  { key: ReservationStatus.RELEASED, label: 'Đã hoàn kệ' },
];

const LEDGER_REASON_LABELS: Record<string, string> = {
  [InventoryLedgerReason.INITIAL_SEED]: 'Khởi tạo tồn đầu',
  [InventoryLedgerReason.RESERVE]: 'Khách giữ giỏ 15 phút',
  [InventoryLedgerReason.COMMIT]: 'Chốt đơn chờ đóng gói',
  [InventoryLedgerReason.OUTBOUND_SHIP]: 'Xuất kho giao khách',
  [InventoryLedgerReason.RELEASE_EXPIRED]: 'Hết 15 phút tự hoàn kệ',
  [InventoryLedgerReason.CANCEL_RELEASE]: 'Hủy đơn hoàn kệ',
  [InventoryLedgerReason.GRN_INBOUND]: 'Nhập hàng mới về kho',
  [InventoryLedgerReason.RMA_RESTOCK]: 'Nhận lại hàng đổi trả',
  [InventoryLedgerReason.OUTBOUND_RTV]: 'Xuất trả hàng lỗi về xưởng',
  [InventoryLedgerReason.SHRINKAGE_WRITE_OFF]: 'Xuất hủy hàng hỏng / hao hụt',
  [InventoryLedgerReason.ADJUSTMENT]: 'Kiểm đếm / Điều chỉnh kệ',
  [InventoryLedgerReason.TRANSFER_IN_TRANSIT]: 'Đang chuyển giữa các kho',
  [InventoryLedgerReason.TRANSFER_OUT]: 'Xuất chuyển đi nơi khác',
  [InventoryLedgerReason.TRANSFER_IN]: 'Nhận hàng điều chuyển đến',
};

const ADJUSTMENT_REASON_CODES = [
  { code: 'CYCLE_COUNT', label: 'Kiểm đếm thực tế trên kệ' },
  { code: 'DAMAGE_WRITE_OFF', label: 'Ghi nhận hàng lỗi / hư hỏng' },
  { code: 'FOUND_STOCK', label: 'Tìm thấy hàng dư trong kho' },
  { code: 'SAMPLE_PULL', label: 'Xuất mẫu trưng bày / chụp ảnh' },
  { code: 'CORRECTION', label: 'Hiệu chỉnh nhầm lẫn sổ sách' },
] as const;

const LEDGER_TYPE_OPTIONS = [
  { value: 'ALL', label: 'Tất cả biến động' },
  { value: 'GRN_INBOUND', label: 'Nhập hàng mới về kho' },
  { value: 'OUTBOUND_SHIP', label: 'Xuất kho giao khách' },
  { value: 'RESERVE', label: 'Khách giữ giỏ 15 phút' },
  { value: 'COMMIT', label: 'Chốt đơn chờ đóng gói' },
  { value: 'CANCEL_RELEASE', label: 'Hủy giữ giỏ / Hoàn kệ' },
  { value: 'RELEASE_EXPIRED', label: 'Hết 15 phút tự hoàn kệ' },
  { value: 'RMA_RESTOCK', label: 'Nhận lại hàng đổi trả' },
  { value: 'OUTBOUND_RTV', label: 'Xuất trả hàng lỗi về xưởng' },
  { value: 'SHRINKAGE_WRITE_OFF', label: 'Xuất hủy hàng hỏng' },
  { value: 'ADJUSTMENT', label: 'Kiểm đếm / Điều chỉnh kệ' },
  { value: 'TRANSFER_IN_TRANSIT', label: 'Đang chuyển giữa các kho' },
  { value: 'TRANSFER_OUT', label: 'Xuất chuyển đi nơi khác' },
  { value: 'TRANSFER_IN', label: 'Nhận hàng điều chuyển đến' },
] as const;

const AGING_BUCKET_META: Record<
  InventoryAgingBucketKey,
  {
    label: string;
    shortBadge: string;
    tone: 'emerald' | 'gold' | 'amber' | 'crimson';
    badgeCls: string;
  }
> = {
  [InventoryAgingBucketKey.DAYS_0_30]: {
    label: '0 – 30 ngày (Hàng mới lên kệ)',
    shortBadge: '0–30 ngày · Mới nhập',
    tone: 'emerald',
    badgeCls: 'border-[#10B981]/35 bg-[#10B981]/10 text-[#15803D]',
  },
  [InventoryAgingBucketKey.DAYS_31_60]: {
    label: '31 – 60 ngày (Đang bán đều)',
    shortBadge: '31–60 ngày · Bán đều',
    tone: 'gold',
    badgeCls: 'border-[#F59E0B]/35 bg-[#F59E0B]/10 text-[#B45309]',
  },
  [InventoryAgingBucketKey.DAYS_61_90]: {
    label: '61 – 90 ngày (Nên đẩy khuyến mãi)',
    shortBadge: '61–90 ngày · Cần đẩy bán',
    tone: 'amber',
    badgeCls: 'border-[#F59E0B]/40 bg-[#F59E0B]/12 text-[#B45309]',
  },
  [InventoryAgingBucketKey.DAYS_90_PLUS]: {
    label: 'Trên 90 ngày (Tồn lâu nên xả kệ)',
    shortBadge: 'Trên 90 ngày · Tồn lâu',
    tone: 'crimson',
    badgeCls: 'border-[#EF4444]/35 bg-[#EF4444]/10 text-[#C81E1E]',
  },
};

type InventorySubTab =
  | 'OPERATIONS'
  | 'CYCLE_COUNT_BATCH'
  | 'MOVEMENT_LEDGER'
  | 'STOCK_CARD_VALUATIONS'
  | 'SHOWROOMS_O2O';
type CountLedgerPill =
  | 'CYCLE_COUNT'
  | 'MOVEMENT_LEDGER'
  | 'VALUATIONS_AGING';
type ValuationSubMode = 'WAC_BY_SKU' | 'FIFO_AGING_LOTS';
type StockStatusFilter =
  | 'ALL'
  | 'NEED_TRANSFER'
  | 'LOW_OUT'
  | 'LOW'
  | 'OUT'
  | 'HEALTHY'
  | 'RESERVED';
type ReservationStatusFilter = 'ALL' | ReservationStatus;
const INVENTORY_STOCK_FETCH_LIMIT = 2400;

export function InventoryLedgerTab({
  roles,
  darkMode,
  focusedPage,
  onRefreshOverview,
}: InventoryLedgerTabProps) {
  const isStockLevelsPage = focusedPage === 'STOCK_LEVELS';
  const isCountLedgerPage = focusedPage === 'COUNT_AND_LEDGER';

  const effectiveRoles = useMemo<readonly Role[]>(
    () =>
      roles && roles.length > 0
        ? roles
        : (getAdminSession()?.user.roles ?? []),
    [roles],
  );
  const canWriteInventory = hasAdminPermission(
    effectiveRoles,
    Permission.INVENTORY_STOCK_WRITE,
  );
  // Strict Layer-5 RBAC check: hides unit cost / inventory value for non-finance roles
  const showCostData = canReadCostPrice(effectiveRoles);

  const [activeSubTab, setActiveSubTab] = useState<InventorySubTab>(
    focusedPage === 'COUNT_AND_LEDGER' ? 'CYCLE_COUNT_BATCH' : 'OPERATIONS',
  );
  const [countLedgerPill, setCountLedgerPill] =
    useState<CountLedgerPill>('CYCLE_COUNT');
  const [valuationSubMode, setValuationSubMode] =
    useState<ValuationSubMode>('WAC_BY_SKU');
  const [stockCardDrawerOpen, setStockCardDrawerOpen] = useState(false);

  useEffect(() => {
    if (focusedPage === 'STOCK_LEVELS') {
      setActiveSubTab('OPERATIONS');
    } else if (focusedPage === 'COUNT_AND_LEDGER') {
      setActiveSubTab(
        countLedgerPill === 'CYCLE_COUNT'
          ? 'CYCLE_COUNT_BATCH'
          : countLedgerPill === 'MOVEMENT_LEDGER'
            ? 'MOVEMENT_LEDGER'
            : 'STOCK_CARD_VALUATIONS',
      );
    }
  }, [focusedPage, countLedgerPill]);
  const [valuationsData, setValuationsData] =
    useState<InventoryValuationsResponseDto | null>(null);
  const [valuationsLoading, setValuationsLoading] = useState(false);
  const [valuationsSearch, setValuationsSearch] = useState('');
  const [selectedStockCardSku, setSelectedStockCardSku] = useState('');
  const [stockCardDateFrom, setStockCardDateFrom] = useState('');
  const [stockCardDateTo, setStockCardDateTo] = useState('');
  const [stockCardData, setStockCardData] =
    useState<StockCardResponseDto | null>(null);
  const [stockCardLoading, setStockCardLoading] = useState(false);
  const [stockCardError, setStockCardError] = useState<string | null>(null);

  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [stockLevels, setStockLevels] = useState<ExtendedStockLevel[]>([]);
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [reservations, setReservations] = useState<StockReservationAdminDto[]>(
    [],
  );
  const [ledger, setLedger] = useState<ExtendedLedgerEntry[]>([]);
  const [ledgerPagination, setLedgerPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1,
  });

  const [loading, setLoading] = useState(true);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [selectedWarehouseCode, setSelectedWarehouseCode] =
    useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [stockStatusFilter, setStockStatusFilter] =
    useState<StockStatusFilter>('ALL');
  const [reservationFilter, setReservationFilter] =
    useState<ReservationStatusFilter>('ALL');

  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerLimit, setLedgerLimit] = useState(15);
  const [ledgerWarehouseFilter, setLedgerWarehouseFilter] = useState('ALL');
  const [ledgerTypeFilter, setLedgerTypeFilter] = useState('ALL');
  const [ledgerSkuQuery, setLedgerSkuQuery] = useState('');

  // Modal 1: Stock Adjustment (including 1-click Damaged Write-Off)
  const [showAdjustModal, setShowAdjustModal] = useState(false);
  const [adjSkuKey, setAdjSkuKey] = useState('');
  const [adjWarehouseCode, setAdjWarehouseCode] = useState('CENTRAL_WH');
  const [adjDeltaAvailable, setAdjDeltaAvailable] = useState(0);
  const [adjDeltaDamaged, setAdjDeltaDamaged] = useState(0);
  const [adjReasonCode, setAdjReasonCode] = useState<string>('CYCLE_COUNT');
  const [adjNote, setAdjNote] = useState('');

  // Multi-select rows for 1-click PO creation (stores skuId in ALL view or row.id in single-wh view)
  const [selectedPoRowIds, setSelectedPoRowIds] = useState<string[]>([]);

  // Batch Warehouse Cycle-Count state
  const [cycleWarehouseCode, setCycleWarehouseCode] = useState('CENTRAL_WH');
  const [cycleReason, setCycleReason] = useState('CYCLE_COUNT');
  const [cycleNote, setCycleNote] = useState('');
  const [cycleSearchQuery, setCycleSearchQuery] = useState('');
  const [cycleOnlyChanged, setCycleOnlyChanged] = useState(false);
  const [cycleCountInputs, setCycleCountInputs] = useState<
    Record<string, number>
  >({});
  const [lastCycleCountResult, setLastCycleCountResult] =
    useState<BatchCycleCountResponseDto | null>(null);

  const lastHandledIntentTokenRef = useRef<number | null>(null);

  // Modal 2: Warehouse Manager
  const [showWarehouseModal, setShowWarehouseModal] = useState(false);
  const [showWarehouseCreateForm, setShowWarehouseCreateForm] = useState(false);
  const [editingWhCode, setEditingWhCode] = useState<string | null>(null);
  const [whCode, setWhCode] = useState('');
  const [whName, setWhName] = useState('');
  const [whType, setWhType] = useState<WarehouseType>(WarehouseType.SHOWROOM);
  const [whCity, setWhCity] = useState('Hà Nội');
  const [whAddress, setWhAddress] = useState('');
  const [whPriority, setWhPriority] = useState(10);
  const [whIsActive, setWhIsActive] = useState(true);

  const [editingThresholdRowId, setEditingThresholdRowId] = useState<
    string | null
  >(null);
  const [thresholdDraftValue, setThresholdDraftValue] = useState(3);

  const handleSelectWarehouse = useCallback((code: string) => {
    setSelectedWarehouseCode(code);
    setSelectedPoRowIds([]);
    if (code !== 'ALL') {
      setCycleWarehouseCode(code);
    }
  }, []);

  const loadLedger = useCallback(
    async (
      page = ledgerPage,
      limit = ledgerLimit,
      whCodeFilter = ledgerWarehouseFilter,
      typeFilter = ledgerTypeFilter,
      skuFilter = ledgerSkuQuery,
    ) => {
      setLedgerLoading(true);
      const qs = buildQueryString({
        page,
        limit,
        warehouseCode: whCodeFilter !== 'ALL' ? whCodeFilter : undefined,
        movementType: typeFilter !== 'ALL' ? typeFilter : undefined,
        reason: typeFilter !== 'ALL' ? typeFilter : undefined,
        sku: skuFilter.trim() || undefined,
      });

      const res = await adminFetch<unknown>(
        `/api/v1/admin/inventory/ledger${qs}`,
      );
      if (res.ok) {
        const parsed = extractPaginatedList<ExtendedLedgerEntry>(
          res.data,
          ['items', 'ledger', 'rows', 'list'],
          limit,
        );
        if (Array.isArray(res.data) && parsed.items.length > limit) {
          const start = (page - 1) * limit;
          setLedger(parsed.items.slice(start, start + limit));
          setLedgerPagination({
            page,
            limit,
            total: parsed.items.length,
            totalPages: Math.max(1, Math.ceil(parsed.items.length / limit)),
          });
        } else {
          setLedger(parsed.items);
          setLedgerPagination(parsed.pagination);
        }
      }
      setLedgerLoading(false);
    },
    [
      ledgerLimit,
      ledgerPage,
      ledgerSkuQuery,
      ledgerTypeFilter,
      ledgerWarehouseFilter,
    ],
  );

  const loadAllInventoryData = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);

    const stockQs = buildQueryString({ limit: INVENTORY_STOCK_FETCH_LIMIT });
    const [whRes, stockRes, resvRes, catDir] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
      adminFetch<unknown>(`/api/v1/admin/inventory/stock-levels${stockQs}`),
      adminFetch<unknown>('/api/v1/admin/inventory/reservations'),
      fetchAdminCatalogSkuDirectory(),
    ]);

    const failed = [whRes, stockRes, resvRes].find((r) => !r.ok);
    if (failed && !whRes.ok && !stockRes.ok) {
      setErrorMessage(
        failed.error?.message ||
          'Không thể tải dữ liệu tồn kho các nơi. Vui lòng thử làm mới lại trang.',
      );
    }

    const whList = whRes.ok
      ? extractList<WarehouseDto>(whRes.data, ['items', 'warehouses', 'list'])
      : [];
    const stockList = stockRes.ok
      ? extractList<ExtendedStockLevel>(stockRes.data, [
          'items',
          'stockLevels',
          'list',
        ])
      : [];
    const resvList = resvRes.ok
      ? extractList<StockReservationAdminDto>(resvRes.data, [
          'items',
          'reservations',
          'list',
        ])
      : [];

    if (whRes.ok) setWarehouses(whList);
    if (stockRes.ok) setStockLevels(stockList);
    if (resvRes.ok) setReservations(resvList);
    setCatalogSkus(catDir);

    if (stockList.length > 0) {
      const firstKey = stockList[0]!.skuCode || stockList[0]!.skuId;
      setAdjSkuKey((prev) => prev || firstKey);
    }
    if (whList.length > 0) {
      setAdjWarehouseCode((prev) =>
        whList.some((w) => w.code === prev) ? prev : whList[0]!.code,
      );
      setCycleWarehouseCode((prev) =>
        whList.some((w) => w.code === prev) ? prev : whList[0]!.code,
      );
    }

    await loadLedger();
    setLastSyncedAt(new Date().toISOString());
    setLoading(false);
  }, [loadLedger]);

  const loadValuations = useCallback(
    async (whCode = selectedWarehouseCode, searchText = valuationsSearch) => {
      setValuationsLoading(true);
      const qs = buildQueryString({
        warehouseCode: whCode !== 'ALL' ? whCode : undefined,
        search: searchText.trim() || undefined,
      });
      const res = await adminFetch<InventoryValuationsResponseDto>(
        `/api/v1/admin/inventory/valuations${qs}`,
      );
      if (res.ok && res.data) {
        setValuationsData(res.data);
        if (res.data.items.length > 0) {
          setSelectedStockCardSku(
            (prev) => prev || res.data!.items[0]!.skuId,
          );
        }
      }
      setValuationsLoading(false);
    },
    [selectedWarehouseCode, valuationsSearch],
  );

  const loadStockCard = useCallback(
    async (
      skuKey: string,
      whCode = selectedWarehouseCode,
      fromDate = stockCardDateFrom,
      toDate = stockCardDateTo,
    ) => {
      if (!skuKey.trim()) {
        setStockCardData(null);
        return;
      }
      setStockCardLoading(true);
      setStockCardError(null);
      const qs = buildQueryString({
        warehouseCode: whCode !== 'ALL' ? whCode : undefined,
        dateFrom: fromDate || undefined,
        dateTo: toDate || undefined,
      });
      const res = await adminFetch<StockCardResponseDto>(
        `/api/v1/admin/inventory/stock-card/${encodeURIComponent(skuKey.trim())}${qs}`,
      );
      if (res.ok && res.data) {
        setStockCardData(res.data);
      } else {
        setStockCardData(null);
        setStockCardError(
          res.error?.message ||
            'Chưa thể tải lịch sử nhập – xuất chi tiết của mẫu này.',
        );
      }
      setStockCardLoading(false);
    },
    [selectedWarehouseCode, stockCardDateFrom, stockCardDateTo],
  );

  useEffect(() => {
    void loadAllInventoryData();
  }, [loadAllInventoryData]);

  useEffect(() => {
    if (activeSubTab !== 'STOCK_CARD_VALUATIONS') return;
    void loadValuations(selectedWarehouseCode, valuationsSearch);
  }, [activeSubTab, loadValuations, selectedWarehouseCode, valuationsSearch]);

  useEffect(() => {
    if (activeSubTab !== 'STOCK_CARD_VALUATIONS') return;
    const effectiveSku =
      selectedStockCardSku ||
      valuationsData?.items?.[0]?.skuId ||
      stockLevels[0]?.skuId ||
      '';
    if (!effectiveSku) return;
    if (effectiveSku !== selectedStockCardSku) {
      setSelectedStockCardSku(effectiveSku);
      return;
    }
    void loadStockCard(
      effectiveSku,
      selectedWarehouseCode,
      stockCardDateFrom,
      stockCardDateTo,
    );
  }, [
    activeSubTab,
    loadStockCard,
    selectedStockCardSku,
    selectedWarehouseCode,
    stockCardDateFrom,
    stockCardDateTo,
    stockLevels,
    valuationsData?.items,
  ]);

  useEffect(() => {
    void loadLedger(
      ledgerPage,
      ledgerLimit,
      ledgerWarehouseFilter,
      ledgerTypeFilter,
      ledgerSkuQuery,
    );
  }, [
    ledgerPage,
    ledgerLimit,
    ledgerWarehouseFilter,
    ledgerTypeFilter,
    ledgerSkuQuery,
    loadLedger,
  ]);

  const warehouseOptions = useMemo<WarehouseDto[]>(() => {
    if (warehouses.length > 0) return warehouses;
    return [
      {
        id: 'CENTRAL_WH',
        code: 'CENTRAL_WH',
        name: 'Kho Trung Tâm Miền Bắc',
        warehouseType: WarehouseType.CENTRAL,
        city: 'Hà Nội',
        isActive: true,
        priority: 1,
      },
      {
        id: 'HN_ATELIER',
        code: 'HN_ATELIER',
        name: 'Cửa hàng Flagship Hà Nội',
        warehouseType: WarehouseType.SHOWROOM,
        city: 'Hà Nội',
        isActive: true,
        priority: 2,
      },
      {
        id: 'HCM_SHOWROOM',
        code: 'HCM_SHOWROOM',
        name: 'Cửa hàng Thảo Điền TP.HCM',
        warehouseType: WarehouseType.SHOWROOM,
        city: 'TP.HCM',
        isActive: true,
        priority: 3,
      },
    ];
  }, [warehouses]);

  const centralWarehouseCode = useMemo(() => {
    const central =
      warehouseOptions.find(
        (w) =>
          w.warehouseType === WarehouseType.CENTRAL ||
          w.code.toUpperCase() === 'CENTRAL_WH',
      ) ?? warehouseOptions[0];
    return central?.code ?? 'CENTRAL_WH';
  }, [warehouseOptions]);

  const skuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(catalogSkus, stockLevels),
    [catalogSkus, stockLevels],
  );

  const perWarehouseAvailableMap = useMemo(
    () => buildPerWarehouseAvailableMap(stockLevels),
    [stockLevels],
  );

  const mergedCatalogSkus = useMemo(
    () =>
      mergeCatalogSkusWithStockLevels(
        catalogSkus,
        stockLevels,
        centralWarehouseCode,
      ),
    [catalogSkus, stockLevels, centralWarehouseCode],
  );

  const renderSkuMeta = useCallback(
    (skuId: string | null | undefined, skuCode?: string | null) =>
      formatHumanSkuDisplay(skuId, skuLookupMap, skuCode),
    [skuLookupMap],
  );

  const openHistoryForSku = useCallback(
    (skuId: string, skuCode?: string | null) => {
      if (isStockLevelsPage) {
        dispatchAdminNavigate({
          tab: 'stock-count-ledger' as AdminNavigateIntentDetail['tab'],
          subTab: 'STOCK_CARD_VALUATIONS',
          searchQuery: skuCode || skuId,
        });
        return;
      }
      setSelectedStockCardSku(skuId);
      setValuationsSearch(skuCode || skuId);
      setCountLedgerPill('VALUATIONS_AGING');
      setValuationSubMode('WAC_BY_SKU');
      setActiveSubTab('STOCK_CARD_VALUATIONS');
      setStockCardDrawerOpen(true);
    },
    [isStockLevelsPage],
  );

  const applyIncomingIntent = useCallback(
    (intent: AdminNavigateIntentDetail | null) => {
      if (!intent) return;
      const tok = intent.token ?? nextAdminIntentToken();
      if (lastHandledIntentTokenRef.current === tok) return;
      lastHandledIntentTokenRef.current = tok;

      if (intent.subTab === 'TRANSFERS_2STEP' || intent.transferCode) {
        dispatchAdminNavigate({
          tab: 'stock-transfers',
          transferCode: intent.transferCode,
          search: intent.transferCode || intent.search || undefined,
        });
        return;
      }

      if (intent.stockFilter) {
        setActiveSubTab('OPERATIONS');
        setStockStatusFilter(intent.stockFilter);
        if (intent.warehouseCode) {
          handleSelectWarehouse(intent.warehouseCode);
        }
        return;
      }

      if (
        intent.subTab === 'STOCK_CARD_VALUATIONS' ||
        intent.batchCode ||
        intent.grnCode ||
        intent.searchQuery
      ) {
        const q =
          intent.searchQuery ||
          intent.batchCode ||
          intent.grnCode ||
          intent.search ||
          '';
        if (isStockLevelsPage) {
          dispatchAdminNavigate({
            tab: 'stock-count-ledger' as AdminNavigateIntentDetail['tab'],
            subTab: 'STOCK_CARD_VALUATIONS',
            grnCode: intent.grnCode,
            searchQuery: q || undefined,
          });
          return;
        }
        setCountLedgerPill('VALUATIONS_AGING');
        setValuationSubMode(
          intent.batchCode || intent.grnCode ? 'FIFO_AGING_LOTS' : 'WAC_BY_SKU',
        );
        setActiveSubTab('STOCK_CARD_VALUATIONS');
        if (q) setValuationsSearch(q);
      }
    },
    [handleSelectWarehouse, isStockLevelsPage],
  );

  useEffect(() => {
    const targetTabs = isCountLedgerPage
      ? ([
          'stock-count-ledger' as AdminNavigateIntentDetail['tab'],
          'inventory',
        ] as const)
      : (['inventory'] as const);
    for (const tabKey of targetTabs) {
      const pending = consumeAdminNavigateIntent(tabKey);
      if (pending) {
        applyIncomingIntent(pending);
        break;
      }
    }
    if (typeof window === 'undefined') return undefined;
    const onNav = (event: Event) => {
      const detail = (
        event as CustomEvent<AdminNavigateIntentDetail & { batchCode?: string }>
      ).detail;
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
  }, [applyIncomingIntent, isCountLedgerPage]);

  const handleOpenDocumentLink = useCallback(
    (doc: RecognizedInventoryDocLink) => {
      if (
        doc.intent.tab === 'stock-transfers' ||
        doc.intent.subTab === 'TRANSFERS_2STEP'
      ) {
        dispatchAdminNavigate({
          tab: 'stock-transfers',
          transferCode: doc.code,
          search: doc.code,
        });
        return;
      }
      if (doc.intent.tab === 'inventory') {
        if (isStockLevelsPage) {
          dispatchAdminNavigate({
            tab: 'stock-count-ledger' as AdminNavigateIntentDetail['tab'],
            subTab: 'STOCK_CARD_VALUATIONS',
            searchQuery: doc.code,
          });
          return;
        }
        setCountLedgerPill('VALUATIONS_AGING');
        setActiveSubTab('STOCK_CARD_VALUATIONS');
        setValuationsSearch(doc.code);
        return;
      }
      dispatchAdminNavigate(doc.intent);
    },
    [isStockLevelsPage],
  );

  const uniqueSkus = useMemo(() => {
    const map = new Map<
      string,
      { key: string; skuId: string; skuCode: string; productId: string }
    >();
    for (const row of mergedCatalogSkus) {
      const key = row.skuCode || row.skuId;
      if (!map.has(key)) {
        map.set(key, {
          key,
          skuId: row.skuId,
          skuCode: row.skuCode || row.skuId,
          productId: row.productId,
        });
      }
    }
    return Array.from(map.values());
  }, [mergedCatalogSkus]);

  const adjustTargetRow = useMemo(() => {
    return stockLevels.find(
      (r) =>
        (r.skuCode === adjSkuKey || r.skuId === adjSkuKey) &&
        r.warehouseCode === adjWarehouseCode,
    );
  }, [adjSkuKey, adjWarehouseCode, stockLevels]);

  const warehouseStatsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        skuRows: number;
        available: number;
        reserved: number;
        committed: number;
        damaged: number;
      }
    >();

    for (const row of stockLevels) {
      const curr = map.get(row.warehouseCode) ?? {
        skuRows: 0,
        available: 0,
        reserved: 0,
        committed: 0,
        damaged: 0,
      };
      curr.skuRows += 1;
      curr.available += row.availableQty;
      curr.reserved += row.reservedQty;
      curr.committed += row.committedQty;
      curr.damaged += row.damagedQty ?? 0;
      map.set(row.warehouseCode, curr);
    }
    return map;
  }, [stockLevels]);

  // Smart Chain Aggregation (`Toàn chuỗi`: 1 row = 1 distinct SKU, merging 0-stock Catalog SKUs)
  const chainSkuRows = useMemo<ChainAggregatedSkuRow[]>(() => {
    const activeWarehouses = warehouseOptions.filter((w) => w.isActive !== false);
    const whList = activeWarehouses.length > 0 ? activeWarehouses : warehouseOptions;
    const rowsBySkuAndWh = new Map<string, Map<string, ExtendedStockLevel>>();
    const skuCatalogSeed = new Map<
      string,
      { skuId: string; skuCode: string; productId: string; updatedAt: string }
    >();

    for (const cat of mergedCatalogSkus) {
      skuCatalogSeed.set(cat.skuId, {
        skuId: cat.skuId,
        skuCode: cat.skuCode || cat.skuId,
        productId: cat.productId,
        updatedAt: cat.updatedAt,
      });
    }
    for (const st of stockLevels) {
      if (!skuCatalogSeed.has(st.skuId)) {
        skuCatalogSeed.set(st.skuId, {
          skuId: st.skuId,
          skuCode: st.skuCode || st.skuId,
          productId: st.productId,
          updatedAt: st.updatedAt,
        });
      }
      let inner = rowsBySkuAndWh.get(st.skuId);
      if (!inner) {
        inner = new Map<string, ExtendedStockLevel>();
        rowsBySkuAndWh.set(st.skuId, inner);
      }
      inner.set(st.warehouseCode, st);
    }

    const results: ChainAggregatedSkuRow[] = [];
    for (const seed of skuCatalogSeed.values()) {
      const byWh = rowsBySkuAndWh.get(seed.skuId);
      const centralRow = byWh?.get(centralWarehouseCode) ?? null;
      const firstExistingRow =
        centralRow ?? (byWh ? Array.from(byWh.values())[0] ?? null : null);
      const safetyThreshold =
        centralRow?.safetyThreshold ??
        centralRow?.lowStockThreshold ??
        firstExistingRow?.safetyThreshold ??
        firstExistingRow?.lowStockThreshold ??
        3;

      let totalAvailable = 0;
      let totalReserved = 0;
      let totalCommitted = 0;
      let totalDamaged = 0;
      let primaryDamagedRow: ExtendedStockLevel | null = null;
      const perWarehouse: ChainWarehouseCell[] = [];

      for (const wh of whList) {
        const stRow = byWh?.get(wh.code) ?? null;
        const avl = stRow?.availableQty ?? 0;
        const res = stRow?.reservedQty ?? 0;
        const com = stRow?.committedQty ?? 0;
        const dmg = stRow?.damagedQty ?? 0;
        const whThreshold =
          stRow?.safetyThreshold ?? stRow?.lowStockThreshold ?? safetyThreshold;
        const isCentral = wh.code === centralWarehouseCode;

        totalAvailable += avl;
        totalReserved += res;
        totalCommitted += com;
        totalDamaged += dmg;
        if (dmg > 0 && stRow && !primaryDamagedRow) {
          primaryDamagedRow = stRow;
        }

        perWarehouse.push({
          warehouseCode: wh.code,
          friendlyName: formatFriendlyWarehouseName(wh.code, warehouseOptions),
          shortName: formatShortPlaceName(wh.code, warehouseOptions),
          isCentral,
          availableQty: avl,
          reservedQty: res,
          committedQty: com,
          damagedQty: dmg,
          threshold: whThreshold,
          row: stRow,
        });
      }

      const centralAvailable =
        perWarehouse.find((c) => c.isCentral)?.availableQty ?? 0;
      const needyShowrooms = perWarehouse
        .filter((c) => !c.isCentral && c.availableQty <= c.threshold)
        .sort((a, b) => a.availableQty - b.availableQty);

      let triageState: ChainTriageState = 'HEALTHY';
      if (totalAvailable <= safetyThreshold) {
        triageState = 'GLOBAL_LOW_OUT';
      } else if (
        centralAvailable > safetyThreshold &&
        needyShowrooms.length > 0
      ) {
        triageState = 'NEED_TRANSFER';
      }

      const primaryNeedyShowroom = needyShowrooms[0] ?? null;
      const transferableSurplus = Math.max(
        1,
        centralAvailable - safetyThreshold,
      );
      const targetNeed = primaryNeedyShowroom
        ? Math.max(
            2,
            primaryNeedyShowroom.threshold * 2 -
              primaryNeedyShowroom.availableQty,
          )
        : 2;
      const suggestedTransferQty = Math.max(
        1,
        Math.min(transferableSurplus, targetNeed),
      );

      results.push({
        id: `chain-${seed.skuId}`,
        skuId: seed.skuId,
        skuCode: seed.skuCode,
        productId: seed.productId,
        totalAvailable,
        totalReserved,
        totalCommitted,
        totalDamaged,
        centralCode: centralWarehouseCode,
        centralAvailable,
        safetyThreshold,
        triageState,
        perWarehouse,
        needyShowrooms,
        primaryNeedyShowroom,
        suggestedTransferQty,
        primaryDamagedRow,
        primaryRow: firstExistingRow,
        updatedAt: firstExistingRow?.updatedAt ?? seed.updatedAt,
      });
    }

    // Sort: Global Out/Low first -> Needy Showroom Transfer -> Healthy
    const rank = (r: ChainAggregatedSkuRow): number => {
      if (r.triageState === 'GLOBAL_LOW_OUT') {
        return r.totalAvailable === 0 ? 0 : 1;
      }
      if (r.triageState === 'NEED_TRANSFER') return 2;
      return 3;
    };
    return results.sort(
      (a, b) => rank(a) - rank(b) || a.totalAvailable - b.totalAvailable,
    );
  }, [mergedCatalogSkus, stockLevels, warehouseOptions, centralWarehouseCode]);

  // Single-Warehouse view rows (merging 0-stock Catalog SKUs so brand-new designs appear too)
  const singleWarehouseRows = useMemo<ExtendedStockLevel[]>(() => {
    if (selectedWarehouseCode === 'ALL') return [];
    const bySku = new Map<string, ExtendedStockLevel>();
    for (const row of stockLevels) {
      if (row.warehouseCode === selectedWarehouseCode) {
        bySku.set(row.skuId, row);
      }
    }
    const friendlyWh = formatFriendlyWarehouseName(
      selectedWarehouseCode,
      warehouseOptions,
    );
    for (const cat of mergedCatalogSkus) {
      if (!bySku.has(cat.skuId)) {
        bySku.set(cat.skuId, {
          id: `virtual-${selectedWarehouseCode}-${cat.skuId}`,
          isVirtualZeroRow: true,
          skuId: cat.skuId,
          skuCode: cat.skuCode || cat.skuId,
          productId: cat.productId,
          warehouseId: selectedWarehouseCode,
          warehouseCode: selectedWarehouseCode,
          warehouseName: friendlyWh,
          availableQty: 0,
          reservedQty: 0,
          committedQty: 0,
          damagedQty: 0,
          safetyThreshold: cat.safetyThreshold ?? 3,
          lowStockWarning: true,
          updatedAt: cat.updatedAt,
        });
      }
    }
    return Array.from(bySku.values()).sort(
      (a, b) => a.availableQty - b.availableQty,
    );
  }, [selectedWarehouseCode, stockLevels, mergedCatalogSkus, warehouseOptions]);

  const chainTotalAvailable = useMemo(
    () => chainSkuRows.reduce((s, r) => s + r.totalAvailable, 0),
    [chainSkuRows],
  );

  // Diagnostic metrics scoped cleanly to `Toàn chuỗi` (distinct global SKU health) vs Single Warehouse
  const diagnosticSummary = useMemo(() => {
    if (selectedWarehouseCode === 'ALL') {
      let available = 0;
      let reserved = 0;
      let committed = 0;
      let needTransferCount = 0;
      let lowStockCount = 0;
      let outOfStockCount = 0;
      let healthyCount = 0;

      for (const row of chainSkuRows) {
        available += row.totalAvailable;
        reserved += row.totalReserved;
        committed += row.totalCommitted;
        if (row.triageState === 'GLOBAL_LOW_OUT') {
          if (row.totalAvailable === 0) outOfStockCount += 1;
          else lowStockCount += 1;
        } else if (row.triageState === 'NEED_TRANSFER') {
          needTransferCount += 1;
        } else {
          healthyCount += 1;
        }
      }
      return {
        available,
        reserved,
        committed,
        needTransferCount,
        lowStockCount,
        outOfStockCount,
        healthyCount,
      };
    }

    const isShowroom = selectedWarehouseCode !== centralWarehouseCode;
    let available = 0;
    let reserved = 0;
    let committed = 0;
    let needTransferCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    let healthyCount = 0;

    for (const row of singleWarehouseRows) {
      available += row.availableQty;
      reserved += row.reservedQty;
      committed += row.committedQty;
      const threshold = row.safetyThreshold ?? row.lowStockThreshold ?? 3;
      const centralAvl = getSkuWarehouseAvailableQty(
        perWarehouseAvailableMap,
        centralWarehouseCode,
        row.skuId,
        row.skuCode,
      );
      const isLowOrOut = row.availableQty <= threshold || Boolean(row.lowStockWarning);
      if (isShowroom && isLowOrOut && centralAvl > threshold) {
        needTransferCount += 1;
      }
      if (row.availableQty === 0) {
        outOfStockCount += 1;
      } else if (isLowOrOut) {
        lowStockCount += 1;
      } else {
        healthyCount += 1;
      }
    }

    return {
      available,
      reserved,
      committed,
      needTransferCount,
      lowStockCount,
      outOfStockCount,
      healthyCount,
    };
  }, [
    selectedWarehouseCode,
    chainSkuRows,
    singleWarehouseRows,
    centralWarehouseCode,
    perWarehouseAvailableMap,
  ]);

  const filteredChainRows = useMemo(() => {
    if (selectedWarehouseCode !== 'ALL') return [];
    const q = searchQuery.trim().toLowerCase();
    return chainSkuRows.filter((row) => {
      if (
        stockStatusFilter === 'NEED_TRANSFER' &&
        row.triageState !== 'NEED_TRANSFER'
      ) {
        return false;
      }
      if (
        stockStatusFilter === 'LOW_OUT' &&
        row.triageState !== 'GLOBAL_LOW_OUT'
      ) {
        return false;
      }
      if (
        stockStatusFilter === 'OUT' &&
        !(row.triageState === 'GLOBAL_LOW_OUT' && row.totalAvailable === 0)
      ) {
        return false;
      }
      if (
        stockStatusFilter === 'LOW' &&
        !(row.triageState === 'GLOBAL_LOW_OUT' && row.totalAvailable >= 1)
      ) {
        return false;
      }
      if (stockStatusFilter === 'HEALTHY' && row.triageState !== 'HEALTHY') {
        return false;
      }
      if (stockStatusFilter === 'RESERVED' && row.totalReserved <= 0) {
        return false;
      }
      if (q) {
        const human = renderSkuMeta(row.skuId, row.skuCode);
        const whNames = row.perWarehouse.map((w) => w.friendlyName).join(' ');
        const hay = `${row.skuCode} ${row.skuId} ${human.fullLabel} ${whNames}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    selectedWarehouseCode,
    chainSkuRows,
    stockStatusFilter,
    searchQuery,
    renderSkuMeta,
  ]);

  const filteredSingleRows = useMemo(() => {
    if (selectedWarehouseCode === 'ALL') return [];
    const q = searchQuery.trim().toLowerCase();
    const isShowroom = selectedWarehouseCode !== centralWarehouseCode;
    return singleWarehouseRows.filter((row) => {
      const threshold = row.safetyThreshold ?? row.lowStockThreshold ?? 3;
      const isLowOrOut =
        row.availableQty <= threshold || Boolean(row.lowStockWarning);
      const centralAvl = getSkuWarehouseAvailableQty(
        perWarehouseAvailableMap,
        centralWarehouseCode,
        row.skuId,
        row.skuCode,
      );

      if (
        stockStatusFilter === 'NEED_TRANSFER' &&
        !(isShowroom && isLowOrOut && centralAvl > threshold)
      ) {
        return false;
      }
      if (stockStatusFilter === 'LOW_OUT' && !isLowOrOut) return false;
      if (stockStatusFilter === 'OUT' && row.availableQty !== 0) return false;
      if (
        stockStatusFilter === 'LOW' &&
        !(row.availableQty >= 1 && isLowOrOut)
      ) {
        return false;
      }
      if (stockStatusFilter === 'HEALTHY' && isLowOrOut) return false;
      if (stockStatusFilter === 'RESERVED' && row.reservedQty <= 0) return false;
      if (q) {
        const human = renderSkuMeta(row.skuId, row.skuCode);
        const friendlyWh = formatFriendlyWarehouseName(
          row.warehouseCode,
          warehouseOptions,
        );
        const hay =
          `${row.skuCode ?? ''} ${row.skuId} ${friendlyWh} ${human.fullLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    selectedWarehouseCode,
    singleWarehouseRows,
    stockStatusFilter,
    searchQuery,
    centralWarehouseCode,
    perWarehouseAvailableMap,
    renderSkuMeta,
    warehouseOptions,
  ]);

  const filteredReservations = useMemo(() => {
    return reservations.filter((item) => {
      if (reservationFilter !== 'ALL' && item.status !== reservationFilter) {
        return false;
      }
      if (
        selectedWarehouseCode !== 'ALL' &&
        item.warehouseCode &&
        item.warehouseCode !== selectedWarehouseCode &&
        !item.items.some((li) => li.warehouseCode === selectedWarehouseCode)
      ) {
        return false;
      }
      return true;
    });
  }, [reservations, reservationFilter, selectedWarehouseCode]);

  const chainPag = usePagination(filteredChainRows, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [selectedWarehouseCode, searchQuery, stockStatusFilter],
  });

  const singleStockPag = usePagination(filteredSingleRows, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [selectedWarehouseCode, searchQuery, stockStatusFilter],
  });

  const reservationsPag = usePagination(filteredReservations, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [reservationFilter, selectedWarehouseCode],
  });

  const valuationItems = useMemo(
    () => valuationsData?.items ?? [],
    [valuationsData?.items],
  );
  const valuationsPag = usePagination(valuationItems, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [selectedWarehouseCode, valuationsSearch, activeSubTab],
  });

  const stockCardMovements = useMemo(
    () => stockCardData?.movements ?? [],
    [stockCardData?.movements],
  );
  const stockCardPag = usePagination(stockCardMovements, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [
      selectedStockCardSku,
      selectedWarehouseCode,
      stockCardDateFrom,
      stockCardDateTo,
    ],
  });

  const fifoLotItems = useMemo(
    () => valuationsData?.fifoLots ?? [],
    [valuationsData?.fifoLots],
  );
  const fifoLotsPag = usePagination(fifoLotItems, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [selectedWarehouseCode, valuationsSearch, activeSubTab],
  });

  const cycleWarehouseRows = useMemo(() => {
    const whMap = new Map<
      string,
      {
        skuId: string;
        skuCode: string;
        currentAvailable: number;
      }
    >();
    for (const row of stockLevels) {
      if (row.warehouseCode !== cycleWarehouseCode) continue;
      whMap.set(row.skuId, {
        skuId: row.skuId,
        skuCode: row.skuCode || row.skuId,
        currentAvailable: row.availableQty,
      });
    }
    for (const cat of mergedCatalogSkus) {
      if (!whMap.has(cat.skuId)) {
        whMap.set(cat.skuId, {
          skuId: cat.skuId,
          skuCode: cat.skuCode || cat.skuId,
          currentAvailable: 0,
        });
      }
    }
    const q = cycleSearchQuery.trim().toLowerCase();
    return Array.from(whMap.values()).filter((item) => {
      const counted = cycleCountInputs[item.skuId] ?? item.currentAvailable;
      const delta = counted - item.currentAvailable;
      if (cycleOnlyChanged && delta === 0) return false;
      if (q) {
        const human = renderSkuMeta(item.skuId, item.skuCode);
        if (!`${item.skuCode} ${human.fullLabel}`.toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [
    stockLevels,
    mergedCatalogSkus,
    cycleWarehouseCode,
    cycleSearchQuery,
    cycleOnlyChanged,
    cycleCountInputs,
    renderSkuMeta,
  ]);

  const cycleCountPag = usePagination(cycleWarehouseRows, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [
      cycleWarehouseCode,
      cycleSearchQuery,
      cycleOnlyChanged,
      activeSubTab,
    ],
  });

  const cycleDirtySummary = useMemo(() => {
    let changedSkus = 0;
    let netDelta = 0;
    for (const row of cycleWarehouseRows) {
      if (Object.prototype.hasOwnProperty.call(cycleCountInputs, row.skuId)) {
        const counted = cycleCountInputs[row.skuId]!;
        const d = counted - row.currentAvailable;
        if (d !== 0) {
          changedSkus += 1;
          netDelta += d;
        }
      }
    }
    return { changedSkus, netDelta };
  }, [cycleWarehouseRows, cycleCountInputs]);

  // Truly globally low/out SKUs (never inflated by single-showroom 0-stock when Kho Tổng has plenty!)
  const globalLowOutChainRows = useMemo(
    () => chainSkuRows.filter((r) => r.triageState === 'GLOBAL_LOW_OUT'),
    [chainSkuRows],
  );

  const replenishCandidateSkus = useMemo(() => {
    if (selectedWarehouseCode === 'ALL') {
      return globalLowOutChainRows.map((r) => ({
        skuId: r.skuId,
        skuCode: r.skuCode,
        suggestedQty: Math.max(10, r.safetyThreshold * 3 - r.totalAvailable),
      }));
    }
    const isShowroom = selectedWarehouseCode !== centralWarehouseCode;
    return singleWarehouseRows
      .filter((r) => {
        const threshold = r.safetyThreshold ?? r.lowStockThreshold ?? 3;
        if (r.availableQty > threshold && !r.lowStockWarning) return false;
        if (isShowroom) {
          const centralAvl = getSkuWarehouseAvailableQty(
            perWarehouseAvailableMap,
            centralWarehouseCode,
            r.skuId,
            r.skuCode,
          );
          if (centralAvl > threshold) return false;
        }
        return true;
      })
      .map((r) => {
        const threshold = r.safetyThreshold ?? r.lowStockThreshold ?? 3;
        return {
          skuId: r.skuId,
          skuCode: r.skuCode || r.skuId,
          suggestedQty: Math.max(10, threshold * 2 - r.availableQty),
        };
      });
  }, [
    selectedWarehouseCode,
    globalLowOutChainRows,
    centralWarehouseCode,
    singleWarehouseRows,
    perWarehouseAvailableMap,
  ]);

  const handleReplenishAllLowStock = () => {
    if (replenishCandidateSkus.length === 0) return;
    const targetWh =
      selectedWarehouseCode !== 'ALL'
        ? selectedWarehouseCode
        : centralWarehouseCode;
    setSelectedPoRowIds([]);
    dispatchAdminNavigate({
      tab: 'procurement',
      action: 'CREATE_PO',
      warehouseCode: targetWh,
      skus: replenishCandidateSkus,
    });
  };

  const handleJumpCreatePoForSelectedIds = () => {
    if (selectedPoRowIds.length === 0) return;
    const selectedSet = new Set(selectedPoRowIds);
    const skus: Array<{ skuId: string; skuCode: string; suggestedQty: number }> = [];
    const seen = new Set<string>();

    if (selectedWarehouseCode === 'ALL') {
      for (const r of chainSkuRows) {
        if (!selectedSet.has(r.id) || seen.has(r.skuId)) continue;
        seen.add(r.skuId);
        skus.push({
          skuId: r.skuId,
          skuCode: r.skuCode,
          suggestedQty: Math.max(
            10,
            r.safetyThreshold * 3 - r.totalAvailable,
          ),
        });
      }
    } else {
      for (const r of singleWarehouseRows) {
        if (!selectedSet.has(r.id) || seen.has(r.skuId)) continue;
        seen.add(r.skuId);
        const threshold = r.safetyThreshold ?? r.lowStockThreshold ?? 3;
        skus.push({
          skuId: r.skuId,
          skuCode: r.skuCode || r.skuId,
          suggestedQty: Math.max(10, threshold * 2 - r.availableQty),
        });
      }
    }
    if (skus.length === 0) return;
    setSelectedPoRowIds([]);
    dispatchAdminNavigate({
      tab: 'procurement',
      action: 'CREATE_PO',
      warehouseCode:
        selectedWarehouseCode !== 'ALL'
          ? selectedWarehouseCode
          : centralWarehouseCode,
      skus,
    });
  };

  const handleJumpCreatePoSingleSku = (
    skuId: string,
    skuCode: string,
    currentQty: number,
    threshold: number,
    warehouseCode = centralWarehouseCode,
  ) => {
    dispatchAdminNavigate({
      tab: 'procurement',
      action: 'CREATE_PO',
      warehouseCode,
      skus: [
        {
          skuId,
          skuCode,
          suggestedQty: Math.max(10, threshold * 2 - currentQty),
        },
      ],
    });
  };

  const handleJumpTransferToStore = (params: {
    fromWarehouseCode: string;
    toWarehouseCode: string;
    skuId: string;
    skuCode: string;
    requestedQty: number;
  }) => {
    dispatchAdminNavigate({
      tab: 'stock-transfers',
      action: 'OPEN_2STEP_TRANSFER',
      fromWarehouseCode: params.fromWarehouseCode,
      toWarehouseCode: params.toWarehouseCode,
      skuId: params.skuId,
      skuCode: params.skuCode,
      requestedQty: Math.max(1, params.requestedQty),
    });
  };

  const handleSubmitAdjustment = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canWriteInventory) return;
    if (!adjSkuKey.trim() || !adjWarehouseCode) {
      setErrorMessage('Vui lòng chọn mẫu sản phẩm và nơi cần điều chỉnh số lượng.');
      return;
    }
    if (adjDeltaAvailable === 0 && adjDeltaDamaged === 0) {
      setErrorMessage(
        'Vui lòng nhập số lượng tăng/giảm cho Hàng bán được hoặc Hàng lỗi khác 0.',
      );
      return;
    }

    setBusyAction('adjust');
    setErrorMessage(null);
    const matchedSku = uniqueSkus.find((s) => s.key === adjSkuKey);

    const res = await adminFetch<unknown>(
      '/api/v1/admin/inventory/adjustments',
      {
        method: 'POST',
        body: JSON.stringify({
          sku: matchedSku?.skuCode || adjSkuKey.trim(),
          skuId: matchedSku?.skuId,
          warehouseCode: adjWarehouseCode,
          deltaAvailable: Number(adjDeltaAvailable),
          deltaDamaged: Number(adjDeltaDamaged),
          reasonCode: adjReasonCode,
          note: adjNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const friendlyPlace = formatFriendlyWarehouseName(
        adjWarehouseCode,
        warehouseOptions,
      );
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ CẬP NHẬT SỐ LƯỢNG KỆ',
        message: `Đã điều chỉnh ${adjSkuKey} tại ${friendlyPlace} (Sẵn bán ${formatSignedDelta(adjDeltaAvailable)}, Hàng lỗi ${formatSignedDelta(adjDeltaDamaged)}).`,
      });
      setShowAdjustModal(false);
      setAdjDeltaAvailable(0);
      setAdjDeltaDamaged(0);
      setAdjNote('');
      await loadAllInventoryData();
      onRefreshOverview?.();
    } else {
      setErrorMessage(
        res.error?.message ||
          'Điều chỉnh số lượng thất bại. Vui lòng kiểm tra số tồn sau điều chỉnh không âm.',
      );
    }
    setBusyAction(null);
  };

  const handleSubmitBatchCycleCount = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canWriteInventory || !cycleWarehouseCode) return;

    const payloadItems = cycleWarehouseRows
      .filter((r) =>
        Object.prototype.hasOwnProperty.call(cycleCountInputs, r.skuId),
      )
      .map((r) => ({
        skuId: r.skuId,
        skuCode: r.skuCode || undefined,
        countedQty: Math.max(
          0,
          Math.floor(Number(cycleCountInputs[r.skuId]) || 0),
        ),
      }));

    if (payloadItems.length === 0) {
      setErrorMessage(
        'Vui lòng nhập số chiếc thực đếm trên kệ cho ít nhất 1 mẫu trước khi bấm chốt.',
      );
      return;
    }

    setBusyAction('batch-cycle-count');
    setErrorMessage(null);
    const res = await adminFetch<BatchCycleCountResponseDto>(
      '/api/v1/admin/inventory/cycle-count',
      {
        method: 'POST',
        body: JSON.stringify({
          warehouseCode: cycleWarehouseCode,
          reason: cycleReason,
          note: cycleNote.trim() || undefined,
          items: payloadItems,
        }),
      },
    );
    setBusyAction(null);

    if (!res.ok || !res.data) {
      setErrorMessage(
        res.error?.message ||
          'Chốt kiểm đếm kệ thất bại. Vui lòng kiểm tra lại quyền thao tác kho.',
      );
      return;
    }

    setLastCycleCountResult(res.data);
    setCycleCountInputs({});
    const friendlyWh = formatFriendlyWarehouseName(
      res.data.warehouseCode,
      warehouseOptions,
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ CHỐT KIỂM ĐẾM KỆ CUỐI CA',
      message: `Biên bản ${res.data.batchCode} (${friendlyWh}): Cập nhật ${res.data.adjustedCount} mẫu · Khớp sẵn ${res.data.unchangedCount} mẫu.`,
    });
    await loadAllInventoryData();
    onRefreshOverview?.();
  };

  const handleJumpDamagedToRtv = (row: ExtendedStockLevel) => {
    const human = renderSkuMeta(row.skuId, row.skuCode);
    const friendlyWh = formatFriendlyWarehouseName(
      row.warehouseCode,
      warehouseOptions,
    );
    dispatchAdminNavigate({
      tab: 'procurement',
      action: 'CREATE_RTV',
      warehouseCode: row.warehouseCode,
      skuId: row.skuId,
      skuCode: row.skuCode || row.skuId,
      qty: Math.max(1, row.damagedQty ?? 1),
      reason: `Xuất trả xưởng ${row.damagedQty ?? 1} chiếc lỗi (${human.fullLabel}) từ ${friendlyWh}`,
    });
  };

  const openDamagedWriteOffModal = (row: ExtendedStockLevel) => {
    const dmg = Math.max(1, row.damagedQty ?? 1);
    const friendlyWh = formatFriendlyWarehouseName(
      row.warehouseCode,
      warehouseOptions,
    );
    setAdjSkuKey(row.skuCode || row.skuId);
    setAdjWarehouseCode(row.warehouseCode);
    setAdjDeltaAvailable(0);
    setAdjDeltaDamaged(-dmg);
    setAdjReasonCode('DAMAGE_WRITE_OFF');
    setAdjNote(`Xuất hủy ${dmg} sản phẩm hư hỏng tại ${friendlyWh}`);
    setShowAdjustModal(true);
  };

  const openWarehouseCreateForm = () => {
    setEditingWhCode(null);
    setWhCode('');
    setWhName('');
    setWhType(WarehouseType.SHOWROOM);
    setWhCity('Hà Nội');
    setWhAddress('');
    setWhPriority(10);
    setWhIsActive(true);
  };

  const openWarehouseEditForm = (wh: WarehouseDto) => {
    setEditingWhCode(wh.code);
    setWhCode(wh.code);
    setWhName(wh.name);
    setWhType(wh.warehouseType);
    setWhCity(wh.city);
    setWhAddress(wh.address ?? '');
    setWhPriority(wh.priority);
    setWhIsActive(wh.isActive);
    setShowWarehouseCreateForm(true);
  };

  const handleSaveWarehouse = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canWriteInventory) return;
    const normalizedCode = whCode.trim().toUpperCase().replace(/\s+/g, '_');
    if (!normalizedCode || !whName.trim()) {
      setErrorMessage('Vui lòng nhập đủ Mã định danh và Tên hiển thị của kho/cửa hàng.');
      return;
    }

    setBusyAction('warehouse');
    setErrorMessage(null);

    const isEdit = Boolean(editingWhCode);
    const url = isEdit
      ? `/api/v1/admin/inventory/warehouses/${encodeURIComponent(editingWhCode!)}`
      : '/api/v1/admin/inventory/warehouses';

    const res = await adminFetch<WarehouseDto>(url, {
      method: isEdit ? 'PATCH' : 'POST',
      body: JSON.stringify({
        code: normalizedCode,
        name: whName.trim(),
        warehouseType: whType,
        city: whCity.trim() || 'Hà Nội',
        address: whAddress.trim() || undefined,
        priority: Number(whPriority) || 10,
        isActive: whIsActive,
      }),
    });

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ LƯU THÔNG TIN KHO / CỬA HÀNG',
        message: isEdit
          ? `Đã cập nhật ${whName.trim()}.`
          : `Đã thêm mới ${whName.trim()}.`,
      });
      openWarehouseCreateForm();
      setShowWarehouseCreateForm(false);
      await loadAllInventoryData();
    } else {
      setErrorMessage(
        res.error?.message || 'Không thể lưu thông tin kho hàng lúc này.',
      );
    }
    setBusyAction(null);
  };

  const handleSaveSafetyThreshold = async (row: ExtendedStockLevel) => {
    if (!canWriteInventory) return;
    const nextVal = Math.max(0, Math.floor(Number(thresholdDraftValue) || 0));
    const skuParam = row.skuCode || row.skuId;
    setBusyAction(`threshold-${row.id}`);
    setErrorMessage(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/inventory/stock/${encodeURIComponent(skuParam)}/threshold`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          safetyThreshold: nextVal,
          warehouseCode: row.warehouseCode,
          skuId: row.skuId,
        }),
      },
    );

    if (res.ok) {
      const friendlyWh = formatFriendlyWarehouseName(
        row.warehouseCode,
        warehouseOptions,
      );
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ LƯU MỨC BÁO SẮP HẾT',
        message: `Đã đặt mức báo sắp hết của ${skuParam} tại ${friendlyWh} là ${nextVal} chiếc.`,
      });
      setEditingThresholdRowId(null);
      await loadAllInventoryData();
    } else {
      setErrorMessage(
        res.error?.message || 'Không thể lưu mức báo sắp hết.',
      );
    }
    setBusyAction(null);
  };

  const openQuickAdjustForRow = (
    skuCodeOrId: string,
    warehouseCode: string,
  ) => {
    setAdjSkuKey(skuCodeOrId);
    setAdjWarehouseCode(warehouseCode);
    setAdjDeltaAvailable(0);
    setAdjDeltaDamaged(0);
    setAdjReasonCode('CYCLE_COUNT');
    setAdjNote('');
    setShowAdjustModal(true);
  };

  const renderDocLinkPills = (rawText: string | null | undefined) => {
    const links = extractRecognizedDocumentLinks(rawText);
    if (links.length === 0) return null;
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        {links.map((doc) => (
          <button
            key={doc.code}
            type="button"
            data-testid={`ledger-doc-link-${doc.code}`}
            title={doc.titleVi}
            onClick={() => handleOpenDocumentLink(doc)}
            className="inline-flex items-center gap-0.5 whitespace-nowrap rounded-md border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[#1D4ED8] hover:border-[#1D4ED8] hover:underline"
          >
            {doc.code} ↗
          </button>
        ))}
      </span>
    );
  };

  const blueTextCls = darkMode ? 'text-[#93C5FD]' : 'text-[#1D4ED8]';
  const amberTextCls = darkMode ? 'text-[#FCD34D]' : 'text-[#B45309]';
  const redTextCls = darkMode ? 'text-[#FCA5A5]' : 'text-[#C81E1E]';
  const greenTextCls = darkMode ? 'text-[#6EE7B7]' : 'text-[#15803D]';

  const activePageRowIds =
    selectedWarehouseCode === 'ALL'
      ? chainPag.paginatedItems.map((r) => r.id)
      : singleStockPag.paginatedItems.map((r) => r.id);

  return (
    <div data-testid="inventory-ledger-tab" className="space-y-5">
      {/* Compact ~56px Single-Purpose Header */}
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold tracking-tight text-[var(--adm-text)]">
                {isCountLedgerPage
                  ? 'Kiểm kệ Cuối ca & Lịch sử Xuất Nhập Kho'
                  : isStockLevelsPage
                    ? 'Tồn kho các Kho & Cửa hàng'
                    : 'Tồn Kho & Kiểm Kệ Các Nơi'}
              </h2>
              {!canWriteInventory ? (
                <span
                  data-testid="inventory-readonly-badge"
                  className={`inline-flex items-center gap-1 rounded-full border border-[#F59E0B]/45 bg-[#F59E0B]/10 px-2.5 py-0.5 text-[10.5px] font-medium ${amberTextCls}`}
                >
                  Chỉ xem số lượng
                </span>
              ) : null}
              {lastSyncedAt ? (
                <span className="text-[11px] text-[var(--adm-text-muted)]">
                  · Cập nhật {formatDateTime(lastSyncedAt)}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              {isCountLedgerPage
                ? 'Kiểm đếm thực tế cuối ca, tra cứu sổ nhật ký biến động và giá vốn bình quân từng lô nhập'
                : 'Xem nhanh mẫu nào còn/hết tại Kho Tổng & từng Cửa hàng để điều chuyển hoặc đặt xưởng kịp thời'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isStockLevelsPage ? (
              <button
                type="button"
                data-testid="btn-jump-stock-count-ledger"
                onClick={() =>
                  dispatchAdminNavigate({
                    tab: 'stock-count-ledger' as AdminNavigateIntentDetail['tab'],
                  })
                }
                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
              >
                Xem lịch sử xuất nhập kho →
              </button>
            ) : null}
            <button
              type="button"
              data-testid="btn-open-inventory-transfer"
              onClick={() =>
                dispatchAdminNavigate({
                  tab: 'stock-transfers',
                  ...(selectedWarehouseCode !== 'ALL'
                    ? { fromWarehouseCode: selectedWarehouseCode }
                    : {}),
                })
              }
              className="whitespace-nowrap rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
            >
              Đi tới Điều Chuyển Kho
            </button>
            {canWriteInventory && !isCountLedgerPage ? (
              <>
                <button
                  type="button"
                  data-testid="btn-open-inventory-adjust"
                  onClick={() => {
                    if (selectedWarehouseCode !== 'ALL') {
                      setAdjWarehouseCode(selectedWarehouseCode);
                    }
                    setShowAdjustModal(true);
                  }}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
                >
                  ± Điều chỉnh lẻ
                </button>
                <button
                  type="button"
                  data-testid="btn-open-warehouse-manager"
                  onClick={() => {
                    openWarehouseCreateForm();
                    setShowWarehouseCreateForm(false);
                    setShowWarehouseModal(true);
                  }}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                >
                  Quản lý Kho ({warehouseOptions.length})
                </button>
              </>
            ) : null}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAllInventoryData()}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)] hover:bg-[var(--adm-surface)] disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
        </div>

        {errorMessage ? (
          <div
            role="alert"
            className={`mt-3 rounded-xl border border-[#EF4444]/35 bg-[#EF4444]/10 px-3.5 py-2.5 text-xs ${redTextCls}`}
          >
            {errorMessage}
          </div>
        ) : null}

        {isCountLedgerPage ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Kiểm kệ cuối ca và lịch sử xuất nhập kho"
              className="inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={countLedgerPill === 'CYCLE_COUNT'}
                data-testid="inventory-subtab-cycle-count"
                onClick={() => {
                  setCountLedgerPill('CYCLE_COUNT');
                  setActiveSubTab('CYCLE_COUNT_BATCH');
                }}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  countLedgerPill === 'CYCLE_COUNT'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                1. Kiểm đếm kệ cuối ca
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={countLedgerPill === 'MOVEMENT_LEDGER'}
                data-testid="inventory-subtab-movement-ledger"
                onClick={() => {
                  setCountLedgerPill('MOVEMENT_LEDGER');
                  setActiveSubTab('MOVEMENT_LEDGER');
                }}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  countLedgerPill === 'MOVEMENT_LEDGER'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                2. Sổ nhật ký ra vào kho ({ledgerPagination.total})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={countLedgerPill === 'VALUATIONS_AGING'}
                data-testid="inventory-subtab-valuations"
                onClick={() => {
                  setCountLedgerPill('VALUATIONS_AGING');
                  setActiveSubTab('STOCK_CARD_VALUATIONS');
                }}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  countLedgerPill === 'VALUATIONS_AGING'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                3. Giá vốn &amp; Tuổi tồn lô nhập
              </button>
            </div>
          </div>
        ) : !isStockLevelsPage ? (
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Phân hệ tồn kho và kiểm kệ"
              className="inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeSubTab === 'OPERATIONS'}
                data-testid="inventory-subtab-operations"
                onClick={() => setActiveSubTab('OPERATIONS')}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  activeSubTab === 'OPERATIONS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Số lượng tồn các nơi
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeSubTab === 'CYCLE_COUNT_BATCH'}
                data-testid="inventory-subtab-cycle-count"
                onClick={() => {
                  if (selectedWarehouseCode !== 'ALL') {
                    setCycleWarehouseCode(selectedWarehouseCode);
                  }
                  setActiveSubTab('CYCLE_COUNT_BATCH');
                }}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  activeSubTab === 'CYCLE_COUNT_BATCH'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Kiểm đếm kệ cuối ca
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeSubTab === 'MOVEMENT_LEDGER'}
                data-testid="inventory-subtab-movement-ledger"
                onClick={() => setActiveSubTab('MOVEMENT_LEDGER')}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  activeSubTab === 'MOVEMENT_LEDGER'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Sổ nhật ký ra vào kho
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeSubTab === 'STOCK_CARD_VALUATIONS'}
                data-testid="inventory-subtab-valuations"
                onClick={() => setActiveSubTab('STOCK_CARD_VALUATIONS')}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  activeSubTab === 'STOCK_CARD_VALUATIONS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Lịch sử &amp; Giá vốn lô nhập
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeSubTab === 'SHOWROOMS_O2O'}
                data-testid="inventory-subtab-showrooms-o2o"
                onClick={() => setActiveSubTab('SHOWROOMS_O2O')}
                className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  activeSubTab === 'SHOWROOMS_O2O'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-sm'
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Địa chỉ Cửa hàng
              </button>
            </div>

            <div className="w-56">
              <LiveStackedHealthBar
                heightClass="h-1.5"
                isDark={darkMode}
                segments={[
                  {
                    id: 'healthy',
                    label: 'Đủ hàng',
                    value: diagnosticSummary.healthyCount,
                    tone: 'emerald',
                  },
                  {
                    id: 'transfer',
                    label: 'Cần chuyển kho',
                    value: diagnosticSummary.needTransferCount,
                    tone: 'amber',
                  },
                  {
                    id: 'low-out',
                    label: 'Sắp hết / Hết hàng',
                    value:
                      diagnosticSummary.lowStockCount +
                      diagnosticSummary.outOfStockCount,
                    tone: 'crimson',
                  },
                ]}
              />
            </div>
          </div>
        ) : null}
      </section>

      {/* SUB-TAB 2: Kiểm đếm kệ cuối ca */}
      {activeSubTab === 'CYCLE_COUNT_BATCH' ? (
        <section
          data-testid="wms-batch-cycle-count"
          className="space-y-4 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5 text-xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-[var(--adm-text)]">
                Kiểm đếm kệ cuối ca ·{' '}
                {formatFriendlyWarehouseName(
                  cycleWarehouseCode,
                  warehouseOptions,
                )}{' '}
                ({cycleWarehouseRows.length} mẫu)
              </h3>
              <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                Chọn nơi kiểm đếm → gõ số chiếc thực tế đang có trên kệ → hệ
                thống tự tính chênh lệch và cập nhật sổ trong 1 lần bấm.
              </p>
            </div>

            {lastCycleCountResult ? (
              <div
                className={`rounded-xl border border-[#10B981]/35 bg-[#10B981]/10 px-3.5 py-2 text-xs ${greenTextCls}`}
              >
                <p className="font-semibold">
                  ✓ Biên bản {lastCycleCountResult.batchCode} ·{' '}
                  {formatFriendlyWarehouseName(
                    lastCycleCountResult.warehouseCode,
                    warehouseOptions,
                  )}
                </p>
                <p className="text-[11px]">
                  Đã cập nhật {lastCycleCountResult.adjustedCount} mẫu · Khớp
                  sẵn {lastCycleCountResult.unchangedCount} mẫu
                </p>
              </div>
            ) : null}
          </div>

          <form
            onSubmit={(e) => void handleSubmitBatchCycleCount(e)}
            className="space-y-4"
          >
            <div className="grid gap-3 md:grid-cols-4">
              <label className="block">
                <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Nơi kiểm đếm
                </span>
                <select
                  data-testid="cycle-count-warehouse-select"
                  value={cycleWarehouseCode}
                  onChange={(e) => {
                    setCycleWarehouseCode(e.target.value);
                    setCycleCountInputs({});
                  }}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs font-medium text-[var(--adm-text)]"
                >
                  {warehouseOptions.map((wh) => (
                    <option key={wh.code} value={wh.code}>
                      {formatFriendlyWarehouseName(wh.code, warehouseOptions)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Đợt kiểm đếm
                </span>
                <select
                  value={cycleReason}
                  onChange={(e) => setCycleReason(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs text-[var(--adm-text)]"
                >
                  <option value="CYCLE_COUNT">Kiểm đếm kệ cuối ca / định kỳ</option>
                  <option value="FOUND_STOCK">Đếm thấy dư hàng trên kệ</option>
                  <option value="CORRECTION">Chỉnh lại số liệu ghi nhầm</option>
                </select>
              </label>

              <label className="block">
                <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Tìm nhanh mẫu áo quần / màu / size
                </span>
                <input
                  type="search"
                  value={cycleSearchQuery}
                  onChange={(e) => setCycleSearchQuery(e.target.value)}
                  placeholder="Gõ tên áo quần, màu, size, mã SKU..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>

              <label className="block">
                <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Ghi chú ca kiểm đếm
                </span>
                <input
                  type="text"
                  value={cycleNote}
                  onChange={(e) => setCycleNote(e.target.value)}
                  placeholder="VD: Kiểm kệ A1–A4 ca tối Chủ nhật"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-2 font-medium text-[var(--adm-text)]">
                  <input
                    type="checkbox"
                    checked={cycleOnlyChanged}
                    onChange={(e) => setCycleOnlyChanged(e.target.checked)}
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                  Chỉ hiện mẫu bị lệch số lượng
                </label>
                <span className="text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                  Đã đếm:{' '}
                  <strong className="text-[var(--adm-text)]">
                    {Object.keys(cycleCountInputs).length}
                  </strong>{' '}
                  mẫu · Bị lệch:{' '}
                  <strong className="text-[#B45309]">
                    {cycleDirtySummary.changedSkus}
                  </strong>{' '}
                  mẫu ({formatSignedDelta(cycleDirtySummary.netDelta)} chiếc)
                </span>
              </div>

              <div className="flex items-center gap-2">
                {Object.keys(cycleCountInputs).length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setCycleCountInputs({})}
                    className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-[11px] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]"
                  >
                    Xóa số vừa gõ
                  </button>
                ) : null}
                {canWriteInventory ? (
                  <button
                    type="submit"
                    data-testid="submit-batch-cycle-count-btn"
                    disabled={
                      busyAction === 'batch-cycle-count' ||
                      Object.keys(cycleCountInputs).length === 0
                    }
                    className="rounded-full bg-[#15803D] px-5 py-2 text-xs font-semibold text-white hover:bg-[#166534] disabled:opacity-50"
                  >
                    {busyAction === 'batch-cycle-count'
                      ? 'Đang lưu biên bản...'
                      : '✓ Chốt số đếm thực tế'}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-3.5 py-3">Nơi kiểm đếm</th>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Mẫu sản phẩm · Màu · Size
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3 text-right">
                      Sổ sách đang ghi
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3 text-right">
                      Thực đếm trên kệ
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3 text-right">
                      Chênh lệch
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {cycleCountPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Không có mẫu sản phẩm nào khớp tìm kiếm hiện tại.
                      </td>
                    </tr>
                  ) : (
                    cycleCountPag.paginatedItems.map((item) => {
                      const hasEntered = Object.prototype.hasOwnProperty.call(
                        cycleCountInputs,
                        item.skuId,
                      );
                      const countedVal = hasEntered
                        ? cycleCountInputs[item.skuId]!
                        : item.currentAvailable;
                      const delta = countedVal - item.currentAvailable;

                      return (
                        <tr
                          key={item.skuId}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-3.5 py-2.5 text-[11px]">
                            <span className="rounded-md bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-medium text-[var(--adm-text)]">
                              {formatShortPlaceName(
                                cycleWarehouseCode,
                                warehouseOptions,
                              )}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5">
                            <SkuVisualCell
                              skuId={item.skuId}
                              skuCode={item.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                            />
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                            {item.currentAvailable} chiếc
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                            <input
                              type="number"
                              min={0}
                              disabled={!canWriteInventory}
                              data-testid={`cycle-count-input-${item.skuId}`}
                              value={hasEntered ? countedVal : ''}
                              placeholder={String(item.currentAvailable)}
                              onChange={(e) => {
                                const raw = e.target.value;
                                if (raw === '') {
                                  setCycleCountInputs((prev) => {
                                    const copy = { ...prev };
                                    delete copy[item.skuId];
                                    return copy;
                                  });
                                } else {
                                  const next = Math.max(
                                    0,
                                    Math.floor(Number(raw) || 0),
                                  );
                                  setCycleCountInputs((prev) => ({
                                    ...prev,
                                    [item.skuId]: next,
                                  }));
                                }
                              }}
                              className="w-24 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-right font-mono text-xs tabular-nums text-[var(--adm-text)]"
                            />
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-bold tabular-nums">
                            {!hasEntered ? (
                              <span className="text-[var(--adm-text-muted)]">
                                —
                              </span>
                            ) : delta > 0 ? (
                              <span className="text-[#15803D]">
                                Dư +{delta}
                              </span>
                            ) : delta < 0 ? (
                              <span className="text-[#C81E1E]">
                                Thiếu {delta}
                              </span>
                            ) : (
                              <span className="text-[var(--adm-text-muted)]">
                                Khớp đủ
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
              page={cycleCountPag.page}
              pageSize={cycleCountPag.pageSize}
              totalItems={cycleCountPag.totalItems}
              onPageChange={cycleCountPag.setPage}
              onPageSizeChange={cycleCountPag.setPageSize}
              pageSizeOptions={cycleCountPag.pageSizeOptions}
              itemLabel="mẫu kiểm đếm"
              className="rounded-xl"
            />
          </form>
        </section>
      ) : null}

      {/* SUB-TAB 4: Địa chỉ Cửa hàng */}
      {activeSubTab === 'SHOWROOMS_O2O' ? (
        <ShowroomGeoManagerPanel
          canWriteInventory={canWriteInventory}
          onRefreshInventory={async () => {
            await loadAllInventoryData();
            onRefreshOverview?.();
          }}
        />
      ) : null}

      {/* SUB-TAB 1: Số lượng tồn các nơi (Warehouse Selector + Beginner Diagnostic Cards + Smart Chain Triage Table) */}
      {activeSubTab === 'OPERATIONS' ? (
        <>
          <section className="space-y-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
            {/* Compact Friendly Warehouse Selector Pills */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleSelectWarehouse('ALL')}
                className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  selectedWarehouseCode === 'ALL'
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                }`}
              >
                <span>Toàn chuỗi</span>
                <span className="rounded-full border border-current/20 px-2 py-0.5 font-mono text-[11px] tabular-nums opacity-90">
                  {formatIntegerVi(chainTotalAvailable)} chiếc
                </span>
              </button>

              {warehouseOptions.map((wh) => {
                const active = selectedWarehouseCode === wh.code;
                const stats = warehouseStatsMap.get(wh.code);
                const friendlyName = formatFriendlyWarehouseName(
                  wh.code,
                  warehouseOptions,
                );
                return (
                  <button
                    key={wh.id}
                    type="button"
                    onClick={() => handleSelectWarehouse(wh.code)}
                    className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                      active
                        ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                    }`}
                  >
                    <span>{friendlyName}</span>
                    <span className="rounded-full border border-current/20 px-2 py-0.5 font-mono text-[11px] tabular-nums opacity-90">
                      {formatIntegerVi(stats?.available ?? 0)}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 4 Beginner Diagnostic Filter Cards (Theme-Adaptive Translucent Tints) */}
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <button
                type="button"
                data-testid="kpi-filter-need-transfer"
                onClick={() =>
                  setStockStatusFilter((prev) =>
                    prev === 'NEED_TRANSFER' ? 'ALL' : 'NEED_TRANSFER',
                  )
                }
                className={`rounded-xl border p-3 text-left transition-all ${
                  stockStatusFilter === 'NEED_TRANSFER'
                    ? 'border-[#3B82F6] bg-[#3B82F6]/18 ring-2 ring-[#3B82F6]/30'
                    : 'border-[#3B82F6]/30 bg-[#3B82F6]/10 hover:border-[#3B82F6]'
                }`}
              >
                <p className={`text-[11px] font-semibold ${blueTextCls}`}>
                  Cửa hàng thiếu · Kho Tổng còn sẵn
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${blueTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={diagnosticSummary.needTransferCount}
                  />{' '}
                  <span className="font-sans text-xs font-medium">mẫu</span>
                </p>
                <p className={`mt-0.5 text-[10.5px] opacity-85 ${blueTextCls}`}>
                  Chuyển nội bộ được ngay, chưa cần đặt xưởng
                </p>
              </button>

              <button
                type="button"
                data-testid="kpi-filter-low-stock"
                onClick={() =>
                  setStockStatusFilter((prev) =>
                    prev === 'LOW' ? 'ALL' : 'LOW',
                  )
                }
                className={`rounded-xl border p-3 text-left transition-all ${
                  stockStatusFilter === 'LOW' || stockStatusFilter === 'LOW_OUT'
                    ? 'border-[#F59E0B] bg-[#F59E0B]/18 ring-2 ring-[#F59E0B]/30'
                    : 'border-[#F59E0B]/35 bg-[#F59E0B]/10 hover:border-[#F59E0B]'
                }`}
              >
                <p className={`text-[11px] font-semibold ${amberTextCls}`}>
                  {selectedWarehouseCode === 'ALL'
                    ? 'Sắp cạn toàn chuỗi'
                    : 'Sắp hết trên kệ này'}
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${amberTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={diagnosticSummary.lowStockCount}
                  />{' '}
                  <span className="font-sans text-xs font-medium">mẫu</span>
                </p>
                <p
                  className={`mt-0.5 text-[10.5px] opacity-85 ${amberTextCls}`}
                >
                  Còn ít hàng bán, nên lên kế hoạch nhập thêm
                </p>
              </button>

              <button
                type="button"
                data-testid="kpi-filter-out-of-stock"
                onClick={() =>
                  setStockStatusFilter((prev) =>
                    prev === 'OUT' ? 'ALL' : 'OUT',
                  )
                }
                className={`rounded-xl border p-3 text-left transition-all ${
                  stockStatusFilter === 'OUT' || stockStatusFilter === 'LOW_OUT'
                    ? 'border-[#EF4444] bg-[#EF4444]/18 ring-2 ring-[#EF4444]/30'
                    : 'border-[#EF4444]/35 bg-[#EF4444]/10 hover:border-[#EF4444]'
                }`}
              >
                <p className={`text-[11px] font-semibold ${redTextCls}`}>
                  Hết hàng (0)
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${redTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={diagnosticSummary.outOfStockCount}
                  />{' '}
                  <span className="font-sans text-xs font-medium">mẫu</span>
                </p>
                <p className={`mt-0.5 text-[10.5px] opacity-85 ${redTextCls}`}>
                  {selectedWarehouseCode === 'ALL'
                    ? 'Đã hết sạch cả ở Kho Tổng lẫn Cửa hàng'
                    : 'Kệ tại nơi này hiện không còn chiếc nào'}
                </p>
              </button>

              <button
                type="button"
                data-testid="kpi-filter-healthy"
                onClick={() =>
                  setStockStatusFilter((prev) =>
                    prev === 'HEALTHY' ? 'ALL' : 'HEALTHY',
                  )
                }
                className={`rounded-xl border p-3 text-left transition-all ${
                  stockStatusFilter === 'HEALTHY'
                    ? 'border-[#10B981] bg-[#10B981]/18 ring-2 ring-[#10B981]/30'
                    : 'border-[#10B981]/35 bg-[#10B981]/10 hover:border-[#10B981]'
                }`}
              >
                <p className={`text-[11px] font-semibold ${greenTextCls}`}>
                  ✓ Đủ hàng bán mọi nơi
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${greenTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={diagnosticSummary.healthyCount}
                  />{' '}
                  <span className="font-sans text-xs font-medium">mẫu</span>
                </p>
                <p
                  className={`mt-0.5 text-[10.5px] opacity-85 ${greenTextCls}`}
                >
                  Tổng sẵn bán: {formatIntegerVi(diagnosticSummary.available)}{' '}
                  chiếc · Giữ giỏ: {diagnosticSummary.reserved}
                </p>
              </button>
            </div>
          </section>

          {/* Main Stock Table (`Toàn chuỗi` Grouped View vs Single-Warehouse View) */}
          <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div>
                <h3 className="text-sm font-bold text-[var(--adm-text)]">
                  {selectedWarehouseCode === 'ALL'
                    ? `Toàn chuỗi · ${filteredChainRows.length} mẫu thiết kế`
                    : `${formatFriendlyWarehouseName(selectedWarehouseCode, warehouseOptions)} · ${filteredSingleRows.length} mẫu`}
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {diagnosticSummary.needTransferCount > 0 ? (
                  <button
                    type="button"
                    data-testid="btn-jump-need-transfer"
                    onClick={() =>
                      dispatchAdminNavigate({
                        tab: 'stock-transfers',
                      })
                    }
                    className={`whitespace-nowrap rounded-full border border-[#3B82F6]/45 bg-[#3B82F6]/10 px-3.5 py-1.5 text-[11px] font-semibold ${blueTextCls} hover:bg-[#3B82F6] hover:text-white`}
                  >
                    Bù hàng từ Kho Tổng ({diagnosticSummary.needTransferCount}{' '}
                    mẫu) ↗
                  </button>
                ) : null}

                {replenishCandidateSkus.length > 0 ? (
                  <button
                    type="button"
                    data-testid="btn-replenish-all-low-stock"
                    onClick={handleReplenishAllLowStock}
                    className={`whitespace-nowrap rounded-full border border-[#10B981]/45 bg-[#10B981]/10 px-3.5 py-1.5 text-[11px] font-semibold ${greenTextCls} hover:bg-[#15803D] hover:text-white`}
                  >
                    Nhập thêm các mẫu sắp cạn (
                    {replenishCandidateSkus.length}) ↗
                  </button>
                ) : null}

                {selectedPoRowIds.length > 0 ? (
                  <button
                    type="button"
                    data-testid="wms-bulk-create-po-btn"
                    onClick={handleJumpCreatePoForSelectedIds}
                    className="whitespace-nowrap rounded-full bg-[#15803D] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#166534]"
                  >
                    Đặt xưởng ({selectedPoRowIds.length} mẫu đã chọn) ↗
                  </button>
                ) : null}

                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Tìm tên áo quần, màu, size, mã SKU..."
                  className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />

                {(
                  [
                    ['ALL', 'Tất cả'],
                    ['NEED_TRANSFER', 'Cần chuyển kho'],
                    ['LOW_OUT', 'Cần nhập xưởng'],
                    ['OUT', 'Hết hàng (0)'],
                    ['RESERVED', 'Khách đang giữ giỏ'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStockStatusFilter(key)}
                    className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      stockStatusFilter === key
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-3.5 overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  {selectedWarehouseCode === 'ALL' ? (
                    <tr>
                      <th className="w-8 whitespace-nowrap px-2 py-2.5">
                        <input
                          type="checkbox"
                          aria-label="Chọn các mẫu trên trang để đặt xưởng"
                          checked={
                            activePageRowIds.length > 0 &&
                            activePageRowIds.every((id) =>
                              selectedPoRowIds.includes(id),
                            )
                          }
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedPoRowIds((prev) =>
                                Array.from(
                                  new Set([...prev, ...activePageRowIds]),
                                ),
                              );
                            } else {
                              setSelectedPoRowIds((prev) =>
                                prev.filter(
                                  (id) => !activePageRowIds.includes(id),
                                ),
                              );
                            }
                          }}
                          className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                        />
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Mẫu sản phẩm · Màu · Size
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Tổng sẵn bán
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Kho Tổng &amp; Cửa hàng
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Chẩn đoán kệ
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Việc cần làm ngay
                      </th>
                    </tr>
                  ) : (
                    <tr>
                      <th className="w-8 whitespace-nowrap px-2 py-2.5">
                        <input
                          type="checkbox"
                          aria-label="Chọn các mẫu trên trang để đặt xưởng"
                          checked={
                            activePageRowIds.length > 0 &&
                            activePageRowIds.every((id) =>
                              selectedPoRowIds.includes(id),
                            )
                          }
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedPoRowIds((prev) =>
                                Array.from(
                                  new Set([...prev, ...activePageRowIds]),
                                ),
                              );
                            } else {
                              setSelectedPoRowIds((prev) =>
                                prev.filter(
                                  (id) => !activePageRowIds.includes(id),
                                ),
                              );
                            }
                          }}
                          className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                        />
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Nơi lưu
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Mẫu sản phẩm · Màu · Size
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Có thể bán
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Khách giữ giỏ
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Chờ đóng gói
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Hàng lỗi
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Báo khi ≤
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5">
                        Tình trạng kệ
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2.5 text-right">
                        Việc cần làm ngay
                      </th>
                    </tr>
                  )}
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {selectedWarehouseCode === 'ALL' ? (
                    chainPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                        >
                          {loading
                            ? 'Đang tải danh sách tồn kho toàn chuỗi...'
                            : 'Không có mẫu thiết kế nào khớp bộ lọc hiện tại.'}
                        </td>
                      </tr>
                    ) : (
                      chainPag.paginatedItems.map((row) => {
                        const human = renderSkuMeta(row.skuId, row.skuCode);
                        const isGlobalOut =
                          row.triageState === 'GLOBAL_LOW_OUT' &&
                          row.totalAvailable === 0;
                        const isGlobalLow =
                          row.triageState === 'GLOBAL_LOW_OUT' &&
                          row.totalAvailable > 0;
                        const hasSecondaryCounts =
                          row.totalReserved > 0 ||
                          row.totalCommitted > 0 ||
                          row.totalDamaged > 0;

                        return (
                          <tr
                            key={row.id}
                            className="hover:bg-[var(--adm-surface-subtle)]"
                          >
                            <td className="whitespace-nowrap px-2 py-2.5">
                              <input
                                type="checkbox"
                                aria-label={`Chọn ${human.fullLabel}`}
                                checked={selectedPoRowIds.includes(row.id)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedPoRowIds((prev) => [
                                      ...prev,
                                      row.id,
                                    ]);
                                  } else {
                                    setSelectedPoRowIds((prev) =>
                                      prev.filter((id) => id !== row.id),
                                    );
                                  }
                                }}
                                className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                              />
                            </td>
                            <td className="max-w-[270px] px-2.5 py-2.5">
                              <SkuVisualCell
                                skuId={row.skuId}
                                skuCode={row.skuCode}
                                skuLookupMap={skuLookupMap}
                                compact
                              />
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-2.5 py-2.5 text-right font-mono font-bold tabular-nums text-[var(--adm-text)]">
                              <span>{row.totalAvailable}</span>
                              <div className="ml-auto mt-1 w-16">
                                <LiveStreamProgressBar
                                  percent={Math.min(
                                    100,
                                    Math.round(
                                      (row.totalAvailable /
                                        Math.max(1, row.safetyThreshold * 3)) *
                                        100,
                                    ),
                                  )}
                                  tone={
                                    isGlobalOut
                                      ? 'crimson'
                                      : isGlobalLow
                                        ? 'amber'
                                        : 'emerald'
                                  }
                                  height="xs"
                                  ariaLabel={`Tổng có thể bán ${row.totalAvailable}`}
                                />
                              </div>
                              {hasSecondaryCounts ? (
                                <div className="mt-1 flex flex-wrap justify-end gap-1 font-sans text-[10px]">
                                  {row.totalReserved > 0 ? (
                                    <span
                                      className={`rounded border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-1.5 py-0.5 ${amberTextCls}`}
                                    >
                                      Giữ {row.totalReserved}
                                    </span>
                                  ) : null}
                                  {row.totalCommitted > 0 ? (
                                    <span
                                      className={`rounded border border-[#10B981]/35 bg-[#10B981]/10 px-1.5 py-0.5 ${greenTextCls}`}
                                    >
                                      Đóng gói {row.totalCommitted}
                                    </span>
                                  ) : null}
                                  {row.totalDamaged > 0 ? (
                                    <span
                                      className={`rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-1.5 py-0.5 ${redTextCls}`}
                                    >
                                      Lỗi {row.totalDamaged}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                              {row.totalDamaged > 0 &&
                              row.primaryDamagedRow &&
                              canWriteInventory ? (
                                <div className="mt-1 inline-flex items-center justify-end gap-1 font-sans">
                                  <button
                                    type="button"
                                    data-testid={`wms-damaged-rtv-btn-${row.primaryDamagedRow.id}`}
                                    onClick={() =>
                                      handleJumpDamagedToRtv(
                                        row.primaryDamagedRow!,
                                      )
                                    }
                                    className={`whitespace-nowrap rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-1.5 py-0.5 text-[10px] font-semibold ${redTextCls} hover:bg-[#EF4444]/20`}
                                  >
                                    ↗ Trả xưởng
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`wms-damaged-writeoff-btn-${row.primaryDamagedRow.id}`}
                                    onClick={() =>
                                      openDamagedWriteOffModal(
                                        row.primaryDamagedRow!,
                                      )
                                    }
                                    className="whitespace-nowrap rounded border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--adm-text-muted)] hover:text-[#EF4444]"
                                  >
                                    ✕ Hủy lỗi
                                  </button>
                                </div>
                              ) : null}
                            </td>
                            <td className="px-2.5 py-2.5">
                              <div className="flex max-w-[235px] flex-wrap items-center gap-1">
                                {row.perWarehouse.map((cell) => {
                                  const cellLow =
                                    cell.availableQty <= cell.threshold;
                                  return (
                                    <button
                                      key={cell.warehouseCode}
                                      type="button"
                                      onClick={() =>
                                        handleSelectWarehouse(
                                          cell.warehouseCode,
                                        )
                                      }
                                      title={`${cell.friendlyName}: Có thể bán ${cell.availableQty} chiếc`}
                                      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10px] tabular-nums transition-colors ${
                                        cell.availableQty === 0
                                          ? `border-[#EF4444]/35 bg-[#EF4444]/10 ${redTextCls}`
                                          : cellLow
                                            ? `border-[#F59E0B]/35 bg-[#F59E0B]/10 ${amberTextCls}`
                                            : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                                      }`}
                                    >
                                      <span className="font-medium">
                                        {cell.shortName}:
                                      </span>
                                      <strong className="font-mono">
                                        {cell.availableQty}
                                      </strong>
                                    </button>
                                  );
                                })}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-2.5">
                              {isGlobalOut ? (
                                <span
                                  className={`inline-flex whitespace-nowrap rounded-full border border-[#EF4444]/35 bg-[#EF4444]/10 px-2 py-0.5 text-[10px] font-semibold ${redTextCls}`}
                                >
                                  Hết hàng toàn chuỗi
                                </span>
                              ) : isGlobalLow ? (
                                <span
                                  className={`inline-flex whitespace-nowrap rounded-full border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-2 py-0.5 text-[10px] font-semibold ${amberTextCls}`}
                                >
                                  Sắp cạn · Còn {row.totalAvailable}
                                </span>
                              ) : row.triageState === 'NEED_TRANSFER' ? (
                                <span
                                  className={`inline-flex whitespace-nowrap rounded-full border border-[#3B82F6]/35 bg-[#3B82F6]/10 px-2 py-0.5 text-[10px] font-semibold ${blueTextCls}`}
                                >
                                  Kho Tổng sẵn {row.centralAvailable}
                                </span>
                              ) : (
                                <span
                                  className={`inline-flex whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2 py-0.5 text-[10px] font-medium ${greenTextCls}`}
                                >
                                  ✓ Đủ hàng mọi nơi
                                </span>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-2.5 text-right">
                              <div className="inline-flex items-center gap-1">
                                {canWriteInventory &&
                                row.triageState === 'NEED_TRANSFER' &&
                                row.primaryNeedyShowroom ? (
                                  <button
                                    type="button"
                                    data-testid={`wms-row-transfer-2step-${row.skuId}`}
                                    onClick={() =>
                                      handleJumpTransferToStore({
                                        fromWarehouseCode: row.centralCode,
                                        toWarehouseCode:
                                          row.primaryNeedyShowroom!
                                            .warehouseCode,
                                        skuId: row.skuId,
                                        skuCode: row.skuCode,
                                        requestedQty: row.suggestedTransferQty,
                                      })
                                    }
                                    className={`whitespace-nowrap rounded-full border border-[#3B82F6]/45 bg-[#3B82F6]/12 px-2.5 py-1 text-[10.5px] font-semibold ${blueTextCls} hover:bg-[#3B82F6] hover:text-white`}
                                  >
                                    Chuyển {row.primaryNeedyShowroom.shortName}
                                  </button>
                                ) : null}

                                {canWriteInventory &&
                                row.triageState === 'GLOBAL_LOW_OUT' ? (
                                  <button
                                    type="button"
                                    data-testid={`wms-row-create-po-${row.skuId}`}
                                    onClick={() =>
                                      handleJumpCreatePoSingleSku(
                                        row.skuId,
                                        row.skuCode,
                                        row.totalAvailable,
                                        row.safetyThreshold,
                                        row.centralCode,
                                      )
                                    }
                                    className={`whitespace-nowrap rounded-full border border-[#10B981]/45 bg-[#10B981]/12 px-2.5 py-1 text-[10.5px] font-semibold ${greenTextCls} hover:bg-[#15803D] hover:text-white`}
                                  >
                                    Nhập thêm
                                  </button>
                                ) : null}

                                <button
                                  type="button"
                                  onClick={() =>
                                    openHistoryForSku(row.skuId, row.skuCode)
                                  }
                                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                                >
                                  Lịch sử
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )
                  ) : singleStockPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={10}
                        className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        {loading
                          ? 'Đang tải số lượng tồn trên kệ...'
                          : 'Không có mẫu sản phẩm nào khớp bộ lọc hiện tại.'}
                      </td>
                    </tr>
                  ) : (
                    singleStockPag.paginatedItems.map((row) => {
                      const threshold =
                        row.safetyThreshold ?? row.lowStockThreshold ?? 3;
                      const isOut = row.availableQty === 0;
                      const isLow =
                        !isOut &&
                        (row.availableQty <= threshold ||
                          Boolean(row.lowStockWarning));
                      const isEditingThreshold =
                        editingThresholdRowId === row.id;
                      const human = renderSkuMeta(row.skuId, row.skuCode);
                      const dmgQty = row.damagedQty ?? 0;
                      const isShowroom =
                        row.warehouseCode !== centralWarehouseCode;
                      const centralAvl = getSkuWarehouseAvailableQty(
                        perWarehouseAvailableMap,
                        centralWarehouseCode,
                        row.skuId,
                        row.skuCode,
                      );
                      const canPullFromCentral =
                        isShowroom &&
                        (isOut || isLow) &&
                        centralAvl > threshold;

                      return (
                        <tr
                          key={row.id}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-2.5 py-2.5">
                            <input
                              type="checkbox"
                              aria-label={`Chọn ${human.fullLabel}`}
                              checked={selectedPoRowIds.includes(row.id)}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedPoRowIds((prev) => [
                                    ...prev,
                                    row.id,
                                  ]);
                                } else {
                                  setSelectedPoRowIds((prev) =>
                                    prev.filter((id) => id !== row.id),
                                  );
                                }
                              }}
                              className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                            />
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2.5">
                            <span className="rounded-md bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--adm-text)]">
                              {formatShortPlaceName(
                                row.warehouseCode,
                                warehouseOptions,
                              )}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5">
                            <SkuVisualCell
                              skuId={row.skuId}
                              skuCode={row.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                            />
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-bold tabular-nums text-[var(--adm-text)]">
                            <span>{row.availableQty}</span>
                            <div className="ml-auto mt-1 w-20">
                              <LiveStreamProgressBar
                                percent={Math.min(
                                  100,
                                  Math.round(
                                    (row.availableQty /
                                      Math.max(1, threshold * 2)) *
                                      100,
                                  ),
                                )}
                                tone={
                                  isOut ? 'crimson' : isLow ? 'amber' : 'emerald'
                                }
                                height="xs"
                                ariaLabel={`Có thể bán ${row.availableQty} so với mức báo ${threshold}`}
                              />
                            </div>
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[#B45309]">
                            {row.reservedQty}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[#15803D]">
                            {row.committedQty}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-2.5 py-2.5 text-right font-mono tabular-nums text-[#C81E1E]">
                            <div>{dmgQty}</div>
                            {dmgQty > 0 && canWriteInventory ? (
                              <div className="mt-1 inline-flex items-center justify-end gap-1 font-sans">
                                <button
                                  type="button"
                                  data-testid={`wms-damaged-rtv-btn-${row.id}`}
                                  onClick={() => handleJumpDamagedToRtv(row)}
                                  className={`whitespace-nowrap rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-1.5 py-0.5 text-[10px] font-semibold ${redTextCls} hover:bg-[#EF4444]/20`}
                                  title="Lập phiếu xuất trả hàng lỗi về xưởng"
                                >
                                  ↗ Trả xưởng
                                </button>
                                <button
                                  type="button"
                                  data-testid={`wms-damaged-writeoff-btn-${row.id}`}
                                  onClick={() => openDamagedWriteOffModal(row)}
                                  className="whitespace-nowrap rounded border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--adm-text-muted)] hover:text-[#EF4444]"
                                  title="Xuất hủy hàng hư hỏng"
                                >
                                  ✕ Hủy lỗi
                                </button>
                              </div>
                            ) : null}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                            {isEditingThreshold &&
                            canWriteInventory &&
                            !row.isVirtualZeroRow ? (
                              <div className="inline-flex items-center justify-end gap-1">
                                <input
                                  type="number"
                                  min={0}
                                  max={10000}
                                  value={thresholdDraftValue}
                                  onChange={(e) =>
                                    setThresholdDraftValue(
                                      Number(e.target.value),
                                    )
                                  }
                                  aria-label="Mức báo sắp hết"
                                  className="w-16 rounded-lg border border-[var(--adm-text)] bg-[var(--adm-surface)] px-2 py-1 text-right font-mono text-xs text-[var(--adm-text)]"
                                />
                                <button
                                  type="button"
                                  disabled={busyAction === `threshold-${row.id}`}
                                  onClick={() =>
                                    void handleSaveSafetyThreshold(row)
                                  }
                                  className="rounded-lg bg-[var(--adm-text)] px-2 py-1 text-[10px] text-[var(--adm-surface)] disabled:opacity-50"
                                >
                                  ✓
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingThresholdRowId(null)}
                                  className="rounded-lg border border-[var(--adm-border-strong)] px-2 py-1 text-[10px] text-[var(--adm-text-muted)]"
                                >
                                  ×
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <span className="text-[var(--adm-text-muted)]">
                                  {threshold}
                                </span>
                                {canWriteInventory && !row.isVirtualZeroRow ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingThresholdRowId(row.id);
                                      setThresholdDraftValue(threshold);
                                    }}
                                    title="Đổi mức báo sắp hết"
                                    className="rounded border border-[var(--adm-border-strong)] px-1.5 py-0.5 font-sans text-[10px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                                  >
                                    Sửa
                                  </button>
                                ) : null}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-2.5">
                            {isOut ? (
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border border-[#EF4444]/35 bg-[#EF4444]/10 px-2 py-0.5 text-[10px] font-semibold ${redTextCls}`}
                              >
                                Hết hàng
                              </span>
                            ) : isLow ? (
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-2 py-0.5 text-[10px] font-semibold ${amberTextCls}`}
                              >
                                Sắp hết · Còn {row.availableQty}
                              </span>
                            ) : (
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2 py-0.5 text-[10px] font-medium ${greenTextCls}`}
                              >
                                ✓ Đủ hàng
                              </span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-2.5 text-right">
                            <div className="inline-flex items-center gap-1">
                              {canWriteInventory && canPullFromCentral ? (
                                <button
                                  type="button"
                                  data-testid={`wms-row-transfer-2step-${row.id}`}
                                  onClick={() =>
                                    handleJumpTransferToStore({
                                      fromWarehouseCode: centralWarehouseCode,
                                      toWarehouseCode: row.warehouseCode,
                                      skuId: row.skuId,
                                      skuCode: row.skuCode || row.skuId,
                                      requestedQty: Math.max(
                                        1,
                                        Math.min(
                                          centralAvl - threshold,
                                          Math.max(
                                            2,
                                            threshold * 2 - row.availableQty,
                                          ),
                                        ),
                                      ),
                                    })
                                  }
                                  className={`whitespace-nowrap rounded-full border border-[#3B82F6]/45 bg-[#3B82F6]/12 px-2.5 py-1 text-[10.5px] font-semibold ${blueTextCls} hover:bg-[#3B82F6] hover:text-white`}
                                >
                                  Xin từ Kho Tổng
                                </button>
                              ) : null}

                              {canWriteInventory && (isOut || isLow) ? (
                                <button
                                  type="button"
                                  data-testid={`wms-row-create-po-${row.id}`}
                                  onClick={() =>
                                    handleJumpCreatePoSingleSku(
                                      row.skuId,
                                      row.skuCode || row.skuId,
                                      row.availableQty,
                                      threshold,
                                      row.warehouseCode,
                                    )
                                  }
                                  className={`whitespace-nowrap rounded-full border border-[#10B981]/40 bg-[#10B981]/12 px-2.5 py-1 text-[10.5px] font-semibold ${greenTextCls} hover:bg-[#15803D] hover:text-white`}
                                >
                                  + Đặt xưởng
                                </button>
                              ) : null}

                              {canWriteInventory ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openQuickAdjustForRow(
                                      row.skuCode || row.skuId,
                                      row.warehouseCode,
                                    )
                                  }
                                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                                >
                                  ± Điều chỉnh
                                </button>
                              ) : null}

                              <button
                                type="button"
                                onClick={() =>
                                  openHistoryForSku(row.skuId, row.skuCode)
                                }
                                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                              >
                                Lịch sử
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

            {selectedWarehouseCode === 'ALL' ? (
              <PaginationBar
                page={chainPag.page}
                pageSize={chainPag.pageSize}
                totalItems={chainPag.totalItems}
                onPageChange={chainPag.setPage}
                onPageSizeChange={chainPag.setPageSize}
                pageSizeOptions={chainPag.pageSizeOptions}
                itemLabel="mẫu thiết kế"
                className="mt-3 rounded-xl"
              />
            ) : (
              <PaginationBar
                page={singleStockPag.page}
                pageSize={singleStockPag.pageSize}
                totalItems={singleStockPag.totalItems}
                onPageChange={singleStockPag.setPage}
                onPageSizeChange={singleStockPag.setPageSize}
                pageSizeOptions={singleStockPag.pageSizeOptions}
                itemLabel="mẫu trên kệ"
                className="mt-3 rounded-xl"
              />
            )}
          </section>
        </>
      ) : activeSubTab === 'MOVEMENT_LEDGER' ? (
        <>
          {/* Paginated Stock Movement Ledger + Collapsible 15-Minute Cart Holds (Strictly 1 Worksheet at a Time) */}
          <section
            data-testid="wms-stock-movement-ledger"
            className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-[var(--adm-text)]">
                  Sổ nhật ký ra vào kho ({ledgerPagination.total} dòng)
                </h3>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Mọi lần nhập hàng, bán hàng, điều chuyển và kiểm đếm đều được
                  lưu tự động tại đây
                </p>
              </div>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              <select
                value={ledgerWarehouseFilter}
                onChange={(e) => {
                  setLedgerWarehouseFilter(e.target.value);
                  setLedgerPage(1);
                }}
                aria-label="Lọc nhật ký theo nơi lưu"
                className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs text-[var(--adm-text)]"
              >
                <option value="ALL">Tất cả Kho Tổng &amp; Cửa hàng</option>
                {warehouseOptions.map((wh) => (
                  <option key={wh.code} value={wh.code}>
                    {formatFriendlyWarehouseName(wh.code, warehouseOptions)}
                  </option>
                ))}
              </select>

              <select
                value={ledgerTypeFilter}
                onChange={(e) => {
                  setLedgerTypeFilter(e.target.value);
                  setLedgerPage(1);
                }}
                aria-label="Lọc nhật ký theo loại biến động"
                className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs text-[var(--adm-text)]"
              >
                {LEDGER_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <input
                type="search"
                value={ledgerSkuQuery}
                onChange={(e) => {
                  setLedgerSkuQuery(e.target.value);
                  setLedgerPage(1);
                }}
                placeholder="Lọc theo mã SKU..."
                className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />
            </div>

            <div className="mt-3 max-h-[340px] space-y-2 overflow-y-auto pr-1">
              {ledgerLoading ? (
                <p className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
                  Đang tải nhật ký biến động...
                </p>
              ) : ledger.length === 0 ? (
                <p className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
                  Chưa có biến động nào khớp bộ lọc.
                </p>
              ) : (
                ledger.map((entry) => {
                  const reasonKey = entry.movementType || entry.reason;
                  const displayDeltaAvl =
                    entry.deltaAvailable ?? entry.deltaQty ?? 0;
                  const refText =
                    entry.referenceId ||
                    entry.transferRef ||
                    entry.referenceCode;
                  return (
                    <article
                      key={entry.id}
                      className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--adm-surface)]">
                            {LEDGER_REASON_LABELS[reasonKey] ??
                              'Biến động số lượng'}
                          </span>
                          {entry.warehouseCode ? (
                            <span className="text-[11px] font-semibold text-[var(--adm-text)]">
                              {formatFriendlyWarehouseName(
                                entry.warehouseCode,
                                warehouseOptions,
                              )}
                            </span>
                          ) : null}
                        </div>
                        <span className="text-[11px] text-[var(--adm-text-muted)]">
                          {formatDateTime(entry.createdAt)}
                        </span>
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span
                          title={
                            renderSkuMeta(
                              entry.skuId,
                              entry.skuCode || entry.sku,
                            ).fullLabel
                          }
                          className="max-w-[320px] truncate font-medium text-[var(--adm-text)]"
                        >
                          {
                            renderSkuMeta(
                              entry.skuId,
                              entry.skuCode || entry.sku,
                            ).fullLabel
                          }
                        </span>
                        <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums">
                          <span
                            className={
                              displayDeltaAvl < 0
                                ? 'font-semibold text-[#C81E1E]'
                                : displayDeltaAvl > 0
                                  ? 'font-semibold text-[#15803D]'
                                  : 'text-[var(--adm-text-muted)]'
                            }
                          >
                            Sẵn bán {formatSignedDelta(displayDeltaAvl)}
                          </span>
                          {entry.deltaReserved ? (
                            <span className="text-[#B45309]">
                              Giữ giỏ {formatSignedDelta(entry.deltaReserved)}
                            </span>
                          ) : null}
                          {entry.deltaCommitted ? (
                            <span className="text-[#15803D]">
                              Chốt đơn {formatSignedDelta(entry.deltaCommitted)}
                            </span>
                          ) : null}
                          {entry.deltaDamaged ? (
                            <span className="text-[#C81E1E]">
                              Lỗi {formatSignedDelta(entry.deltaDamaged)}
                            </span>
                          ) : null}
                          <span className="rounded bg-[var(--adm-surface)] px-2 py-0.5 font-semibold text-[var(--adm-text)]">
                            Tồn sau:{' '}
                            {entry.balanceAvailable ?? entry.afterQty ?? '—'}
                          </span>
                        </div>
                      </div>

                      {refText || entry.note ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--adm-text-muted)]">
                          {renderDocLinkPills(
                            `${refText ?? ''} ${entry.note ?? ''}`,
                          )}
                          <span>
                            {refText ? `Chứng từ: ${refText}` : ''}
                            {refText && entry.note ? ' · ' : ''}
                            {entry.note ?? ''}
                          </span>
                        </div>
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>

            <PaginationBar
              compact
              page={ledgerPagination.page}
              pageSize={ledgerLimit}
              totalItems={ledgerPagination.total}
              onPageChange={(nextPage) => setLedgerPage(nextPage)}
              onPageSizeChange={(nextLimit) => {
                setLedgerLimit(nextLimit);
                setLedgerPage(1);
              }}
              pageSizeOptions={[10, 15, 20, 50, 100]}
              loading={ledgerLoading}
              itemLabel="dòng nhật ký"
              className="mt-3 rounded-xl"
            />
          </section>

          {/* Collapsible 15-Minute Temporary Cart Holds */}
          <details className="group rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
            <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-5 py-3.5 text-xs font-semibold text-[var(--adm-text)]">
              <span>
                Phiếu giữ giỏ hàng tạm thời 15 phút (
                {filteredReservations.length} phiếu)
              </span>
              <span className="text-[11px] font-normal text-[var(--adm-text-muted)] group-open:hidden">
                Bấm để mở xem chi tiết ▾
              </span>
              <span className="hidden text-[11px] font-normal text-[var(--adm-text-muted)] group-open:inline">
                Thu gọn ▴
              </span>
            </summary>

            <div className="border-t border-[var(--adm-border)] px-5 py-4">
              <div className="flex flex-wrap gap-1.5">
                {RESERVATION_FILTER_PILLS.map((pill) => (
                  <button
                    key={pill.key}
                    type="button"
                    onClick={() => setReservationFilter(pill.key)}
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      reservationFilter === pill.key
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <div className="mt-3 space-y-2.5">
                {filteredReservations.length === 0 ? (
                  <p className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
                    Hiện không có khách nào đang giữ giỏ tạm thời trong bộ lọc
                    này.
                  </p>
                ) : (
                  reservationsPag.paginatedItems.map((resv) => {
                    const badge = RESERVATION_STATUS_META[resv.status];
                    return (
                      <article
                        key={resv.id}
                        className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="flex flex-wrap items-center gap-1.5 font-mono font-semibold text-[var(--adm-text)]">
                            <span>{resv.referenceId}</span>
                            {renderDocLinkPills(resv.referenceId)}
                          </span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </div>

                        <div className="mt-1.5 flex flex-wrap gap-3 text-[11px] text-[var(--adm-text-muted)]">
                          <span>Tạo lúc: {formatDateTime(resv.createdAt)}</span>
                          <span>Hết hạn: {formatDateTime(resv.expiresAt)}</span>
                        </div>

                        {resv.items.length > 0 ? (
                          <ul className="mt-2 space-y-1 text-[11px] text-[var(--adm-text)]">
                            {resv.items.map((line, idx) => {
                              const human = renderSkuMeta(line.skuId);
                              return (
                                <li key={`${resv.id}-${line.skuId}-${idx}`}>
                                  •{' '}
                                  <span className="font-medium">
                                    {formatFriendlyWarehouseName(
                                      line.warehouseCode,
                                      warehouseOptions,
                                    )}
                                  </span>{' '}
                                  · <span>{human.fullLabel}</span> ×{' '}
                                  <strong className="font-mono tabular-nums">
                                    {line.qty} chiếc
                                  </strong>
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}
                      </article>
                    );
                  })
                )}
              </div>

              <PaginationBar
                compact
                page={reservationsPag.page}
                pageSize={reservationsPag.pageSize}
                totalItems={reservationsPag.totalItems}
                onPageChange={reservationsPag.setPage}
                onPageSizeChange={reservationsPag.setPageSize}
                pageSizeOptions={reservationsPag.pageSizeOptions}
                itemLabel="phiếu giữ giỏ"
                className="mt-3 rounded-xl"
              />
            </div>
          </details>
        </>
      ) : activeSubTab === 'STOCK_CARD_VALUATIONS' ? (
        <div data-testid="inventory-valuations-panel" className="space-y-5">
          {!showCostData ? (
            <div
              data-testid="inventory-valuation-layer5-notice"
              role="note"
              className={`flex items-start gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-4 py-3 text-xs ${amberTextCls}`}
            >
              <ShieldLockIcon size={18} className="mt-0.5 shrink-0" />
              <div>
                <p className="font-semibold">
                  Đang ẩn Giá vốn nhập xưởng theo quyền nhân sự hiện tại
                </p>
                <p className="mt-0.5 opacity-90">
                  Tài khoản của bạn được xem đầy đủ số lượng nhập – xuất – tồn
                  và tuổi lô hàng; các cột giá vốn nhập và tổng giá trị tiền
                  hàng chỉ hiển thị với Chủ shop và Quản lý kho / Kế toán.
                </p>
              </div>
            </div>
          ) : null}

          <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-[var(--adm-text)]">
                  {valuationSubMode === 'WAC_BY_SKU'
                    ? 'Tổng hợp Số lượng & Giá vốn Bình quân Từng Mẫu'
                    : `Tuổi Tồn Kệ & Từng Lô Hàng Đã Nhập (${valuationsData?.fifoLots.length ?? 0} lô đang còn)`}
                </h3>
                <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                  {valuationSubMode === 'WAC_BY_SKU'
                    ? 'Bấm "Xem thẻ kho →" trên bất kỳ mẫu nào để mở ngăn kéo xem lịch sử từng lần nhập – xuất chi tiết'
                    : 'Theo dõi lô nào mới về, lô nào nằm kho trên 60–90 ngày để chủ động đẩy bán xả kệ'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="tablist"
                  aria-label="Chế độ xem giá vốn hoặc tuổi tồn lô nhập"
                  className="inline-flex rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-0.5 text-xs"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={valuationSubMode === 'WAC_BY_SKU'}
                    data-testid="btn-valuation-submode-wac"
                    onClick={() => setValuationSubMode('WAC_BY_SKU')}
                    className={`rounded-lg px-3 py-1 font-semibold transition-colors ${
                      valuationSubMode === 'WAC_BY_SKU'
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    Giá vốn bình quân theo mẫu
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={valuationSubMode === 'FIFO_AGING_LOTS'}
                    data-testid="btn-valuation-submode-fifo"
                    onClick={() => setValuationSubMode('FIFO_AGING_LOTS')}
                    className={`rounded-lg px-3 py-1 font-semibold transition-colors ${
                      valuationSubMode === 'FIFO_AGING_LOTS'
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    Tuổi tồn theo lô nhập
                  </button>
                </div>
                <input
                  type="search"
                  value={valuationsSearch}
                  onChange={(e) => setValuationsSearch(e.target.value)}
                  placeholder="Tìm mã SKU, mã lô, tên sản phẩm..."
                  className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />
                <button
                  type="button"
                  disabled={valuationsLoading}
                  onClick={() =>
                    void loadValuations(selectedWarehouseCode, valuationsSearch)
                  }
                  className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-medium text-[var(--adm-surface)] disabled:opacity-50"
                >
                  {valuationsLoading ? 'Đang tải...' : 'Làm mới số liệu'}
                </button>
              </div>
            </div>

            <div
              className={`mt-4 grid grid-cols-2 gap-2.5 ${
                showCostData ? 'sm:grid-cols-3 lg:grid-cols-6' : 'sm:grid-cols-5'
              }`}
            >
              <div className="rounded-xl border border-[#10B981]/35 bg-[#10B981]/10 p-3">
                <p className={`text-[11px] font-medium ${greenTextCls}`}>
                  Có thể bán
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${greenTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={
                      valuationsData?.summary.totalAvailableQty ??
                      diagnosticSummary.available
                    }
                  />
                </p>
              </div>
              <div className="rounded-xl border border-[#F59E0B]/35 bg-[#F59E0B]/10 p-3">
                <p className={`text-[11px] font-medium ${amberTextCls}`}>
                  Khách giữ giỏ
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${amberTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={
                      valuationsData?.summary.totalReservedQty ??
                      diagnosticSummary.reserved
                    }
                  />
                </p>
              </div>
              <div className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3">
                <p className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Chờ đóng gói
                </p>
                <p className="mt-1 font-mono text-xl font-bold tabular-nums text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber
                    value={
                      valuationsData?.summary.totalCommittedQty ??
                      diagnosticSummary.committed
                    }
                  />
                </p>
              </div>
              <div className="rounded-xl border border-[#3B82F6]/35 bg-[#3B82F6]/10 p-3">
                <p className={`text-[11px] font-medium ${blueTextCls}`}>
                  Đang chuyển kho
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${blueTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={valuationsData?.summary.totalInTransitQty ?? 0}
                  />
                </p>
              </div>
              <div className="rounded-xl border border-[#EF4444]/35 bg-[#EF4444]/10 p-3">
                <p className={`text-[11px] font-medium ${redTextCls}`}>
                  Hàng lỗi
                </p>
                <p
                  className={`mt-1 font-mono text-xl font-bold tabular-nums ${redTextCls}`}
                >
                  <AnimatedTelemetryNumber
                    value={valuationsData?.summary.totalDamagedQty ?? 0}
                  />
                </p>
              </div>
              {showCostData ? (
                <div className="rounded-xl border border-white/15 bg-[#111214] p-3 text-white">
                  <p className="text-[11px] font-medium text-zinc-400">
                    Tổng giá trị tiền hàng
                  </p>
                  <p className="mt-1 font-mono text-lg font-bold tabular-nums text-white">
                    {typeof valuationsData?.summary.totalInventoryValueVnd ===
                    'number' ? (
                      <AnimatedTelemetryNumber
                        value={valuationsData.summary.totalInventoryValueVnd}
                        format="vnd"
                      />
                    ) : (
                      '—'
                    )}
                  </p>
                </div>
              ) : null}
            </div>

            {valuationSubMode === 'WAC_BY_SKU' ? (
              <>
            <div className="mt-4 overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-3.5 py-3">Nơi lưu</th>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Mẫu sản phẩm · Màu · Size
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Có thể bán
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Khách giữ giỏ
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Chờ đóng gói
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Hàng lỗi
                    </th>
                    {showCostData ? (
                      <>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Giá vốn bình quân
                        </th>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Giá nhập gần nhất
                        </th>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Tổng giá trị tồn
                        </th>
                      </>
                    ) : null}
                    <th className="whitespace-nowrap px-3.5 py-3 text-right">
                      Lịch sử mẫu
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {!valuationsData || valuationsData.items.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 10 : 7}
                        className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        {valuationsLoading
                          ? 'Đang tải bảng giá vốn & tồn kho...'
                          : 'Chưa có dữ liệu mẫu nào khớp tìm kiếm.'}
                      </td>
                    </tr>
                  ) : (
                    valuationsPag.paginatedItems.map((item) => {
                      const isSelected = selectedStockCardSku === item.skuId;
                      return (
                        <tr
                          key={`${item.skuId}-${item.warehouseId ?? 'global'}`}
                          className={
                            isSelected
                              ? 'bg-[var(--adm-surface-subtle)]'
                              : 'hover:bg-[var(--adm-surface-subtle)]'
                          }
                        >
                          <td className="whitespace-nowrap px-3.5 py-2.5 text-[11px]">
                            <span className="rounded-md bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-medium text-[var(--adm-text)]">
                              {formatShortPlaceName(
                                item.warehouseCode ?? 'ALL',
                                warehouseOptions,
                              )}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5">
                            <SkuVisualCell
                              skuId={item.skuId}
                              skuCode={item.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                              subtitleExtra={
                                <span className="text-[var(--adm-text-muted)]">
                                  · Tổng trong kho: {item.onHandQty} chiếc
                                </span>
                              }
                            />
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[#15803D]">
                            {item.availableQty ?? item.onHandQty}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[#B45309]">
                            {item.reservedQty ?? 0}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[var(--adm-text)]">
                            {item.committedQty ?? 0}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[#C81E1E]">
                            {item.damagedQty ?? 0}
                          </td>
                          {showCostData ? (
                            <>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                                {typeof item.weightedAvgCostVnd === 'number'
                                  ? formatVnd(item.weightedAvgCostVnd)
                                  : '—'}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[var(--adm-text-muted)]">
                                {typeof item.lastGrnUnitCostVnd === 'number'
                                  ? formatVnd(item.lastGrnUnitCostVnd)
                                  : '—'}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-bold tabular-nums text-[var(--adm-text)]">
                                {typeof item.totalInventoryValueVnd === 'number'
                                  ? formatVnd(item.totalInventoryValueVnd)
                                  : '—'}
                              </td>
                            </>
                          ) : null}
                          <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedStockCardSku(item.skuId);
                                setStockCardDrawerOpen(true);
                              }}
                              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                            >
                              Xem thẻ kho →
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={valuationsPag.page}
              pageSize={valuationsPag.pageSize}
              totalItems={valuationsPag.totalItems}
              onPageChange={valuationsPag.setPage}
              onPageSizeChange={valuationsPag.setPageSize}
              pageSizeOptions={valuationsPag.pageSizeOptions}
              itemLabel="mẫu sản phẩm"
              className="mt-3 rounded-xl"
            />
              </>
            ) : null}
          </section>

          {/* Detailed SKU Stock Card inside Slide-Over Drawer */}
          <AdminModalShell
            open={stockCardDrawerOpen}
            darkMode={darkMode}
            layout="drawer"
            ariaLabel="Thẻ kho chi tiết của mẫu sản phẩm"
            maxWidthClassName="max-w-4xl"
            eyebrow=""
            title={`Thẻ kho chi tiết: ${renderSkuMeta(selectedStockCardSku, stockCardData?.skuCode).fullLabel}`}
            onClose={() => setStockCardDrawerOpen(false)}
          >
          <section
            data-testid="sku-stock-card-section"
            className="space-y-4 text-xs"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-bold text-[var(--adm-text)]">
                    Lịch sử Nhập – Xuất Chi Tiết:{' '}
                    {
                      renderSkuMeta(
                        selectedStockCardSku,
                        stockCardData?.skuCode,
                      ).fullLabel
                    }
                  </h3>
                  {stockCardData ? (
                    <span
                      data-testid="stock-card-balanced-badge"
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                        stockCardData.balanced
                          ? `border-[#10B981]/35 bg-[#10B981]/10 ${greenTextCls}`
                          : `border-[#EF4444]/35 bg-[#EF4444]/10 ${redTextCls}`
                      }`}
                    >
                      {stockCardData.balanced
                        ? '✓ Khớp sổ 100%'
                        : `Lệch ${stockCardData.equation?.qtyVariance ?? '?'} chiếc`}
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <select
                  aria-label="Chọn mẫu xem lịch sử nhập xuất"
                  value={selectedStockCardSku}
                  onChange={(e) => setSelectedStockCardSku(e.target.value)}
                  className="max-w-xs rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs text-[var(--adm-text)]"
                >
                  {(valuationsData?.items ?? []).length > 0
                    ? Array.from(
                        new Map(
                          (valuationsData?.items ?? []).map((it) => [
                            it.skuId,
                            renderSkuMeta(it.skuId, it.skuCode).fullLabel,
                          ]),
                        ).entries(),
                      ).map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))
                    : uniqueSkus.map((sku) => (
                        <option key={sku.skuId} value={sku.skuId}>
                          {renderSkuMeta(sku.skuId, sku.skuCode).fullLabel}
                        </option>
                      ))}
                </select>
                <input
                  type="date"
                  aria-label="Từ ngày"
                  value={stockCardDateFrom}
                  onChange={(e) => setStockCardDateFrom(e.target.value)}
                  className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 font-mono text-[11px]"
                />
                <input
                  type="date"
                  aria-label="Đến ngày"
                  value={stockCardDateTo}
                  onChange={(e) => setStockCardDateTo(e.target.value)}
                  className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 font-mono text-[11px]"
                />
                <button
                  type="button"
                  disabled={stockCardLoading || !selectedStockCardSku}
                  onClick={() =>
                    void loadStockCard(
                      selectedStockCardSku,
                      selectedWarehouseCode,
                      stockCardDateFrom,
                      stockCardDateTo,
                    )
                  }
                  className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--adm-text)] disabled:opacity-50"
                >
                  {stockCardLoading ? 'Đang tải...' : 'Xem kỳ này'}
                </button>
              </div>
            </div>

            {stockCardError ? (
              <p
                className={`mt-3 rounded-xl border border-[#EF4444]/35 bg-[#EF4444]/10 px-3.5 py-2.5 text-xs ${redTextCls}`}
              >
                {stockCardError}
              </p>
            ) : null}

            {stockCardData ? (
              <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3">
                  <p className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                    Đầu kỳ đang có
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-[var(--adm-text)]">
                    {stockCardData.openingQty} chiếc
                  </p>
                  {showCostData &&
                  typeof stockCardData.openingValueVnd === 'number' ? (
                    <p className="mt-0.5 font-mono text-[11px] font-semibold text-[var(--adm-text)]">
                      {formatVnd(stockCardData.openingValueVnd)}
                    </p>
                  ) : null}
                </div>

                <div className="rounded-xl border border-[#10B981]/35 bg-[#10B981]/10 p-3">
                  <p className={`text-[11px] font-medium ${greenTextCls}`}>
                    Tổng nhập thêm
                  </p>
                  <p
                    className={`mt-1 font-mono text-xl font-bold tabular-nums ${greenTextCls}`}
                  >
                    +
                    {(stockCardData.equation?.grnInboundQty ?? 0) +
                      (stockCardData.equation?.rmaRestockQty ?? 0) +
                      (stockCardData.equation?.transferInQty ?? 0) +
                      (stockCardData.equation?.adjustmentPlusQty ?? 0)}{' '}
                    chiếc
                  </p>
                  <p className={`mt-0.5 text-[10.5px] ${greenTextCls}`}>
                    Nhập xưởng {stockCardData.equation?.grnInboundQty ?? 0} ·
                    Khách trả {stockCardData.equation?.rmaRestockQty ?? 0}
                  </p>
                </div>

                <div className="rounded-xl border border-[#EF4444]/35 bg-[#EF4444]/10 p-3">
                  <p className={`text-[11px] font-medium ${redTextCls}`}>
                    Tổng bán &amp; xuất đi
                  </p>
                  <p
                    className={`mt-1 font-mono text-xl font-bold tabular-nums ${redTextCls}`}
                  >
                    −
                    {(stockCardData.equation?.outboundShipQty ?? 0) +
                      (stockCardData.equation?.outboundRtvQty ?? 0) +
                      (stockCardData.equation?.shrinkageQty ?? 0) +
                      (stockCardData.equation?.transferOutQty ?? 0) +
                      (stockCardData.equation?.adjustmentMinusQty ?? 0)}{' '}
                    chiếc
                  </p>
                  <p className={`mt-0.5 text-[10.5px] ${redTextCls}`}>
                    Giao khách {stockCardData.equation?.outboundShipQty ?? 0} ·
                    Trả xưởng {stockCardData.equation?.outboundRtvQty ?? 0}
                  </p>
                </div>

                <div className="rounded-xl border border-white/15 bg-[#111214] p-3 text-white">
                  <p className="text-[11px] font-medium text-zinc-400">
                    Cuối kỳ còn lại
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-white">
                    {stockCardData.closingQty} chiếc
                  </p>
                  {showCostData ? (
                    <p className="mt-0.5 font-mono text-[11px] font-semibold tabular-nums text-zinc-300">
                      {typeof stockCardData.closingValueVnd === 'number'
                        ? formatVnd(stockCardData.closingValueVnd)
                        : '—'}
                      {typeof stockCardData.weightedAvgCostVnd === 'number'
                        ? ` · Vốn TB ${formatVnd(stockCardData.weightedAvgCostVnd)}`
                        : ''}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="mt-4 overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-3 py-3">Thời gian</th>
                    <th className="whitespace-nowrap px-3 py-3">Hoạt động</th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Nơi lưu &amp; Mã lô
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Chứng từ liên quan
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Tăng / Giảm
                    </th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">
                      Còn lại sau đó
                    </th>
                    {showCostData ? (
                      <>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Giá vốn chiếc
                        </th>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Thành tiền vốn
                        </th>
                        <th className="whitespace-nowrap px-3 py-3 text-right">
                          Giá vốn TB mới
                        </th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {!stockCardData || stockCardData.movements.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 9 : 6}
                        className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        {stockCardLoading
                          ? 'Đang tải lịch sử nhập – xuất...'
                          : 'Chưa có phát sinh nhập – xuất nào trong khoảng ngày đã chọn.'}
                      </td>
                    </tr>
                  ) : (
                    stockCardPag.paginatedItems.map((mv) => {
                      const netDelta =
                        mv.netQtyDelta ??
                        mv.deltaAvailable +
                          mv.deltaReserved +
                          mv.deltaCommitted +
                          (mv.deltaInTransit ?? 0);
                      return (
                        <tr
                          key={mv.id}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--adm-text-muted)]">
                            {formatDateTime(mv.createdAt)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--adm-surface)]">
                              {LEDGER_REASON_LABELS[mv.reasonCode] ??
                                'Biến động tồn'}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-[11px]">
                            <p className="font-semibold text-[var(--adm-text)]">
                              {formatShortPlaceName(
                                mv.warehouseCode ?? mv.warehouseId.slice(0, 10),
                                warehouseOptions,
                              )}
                            </p>
                            {mv.batchCode ? (
                              <p className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                                Lô: {mv.batchCode}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 text-[11px] text-[var(--adm-text-muted)]">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {renderDocLinkPills(
                                `${mv.referenceId ?? ''} ${mv.note ?? ''}`,
                              )}
                              <span
                                className="max-w-[180px] truncate font-mono"
                                title={mv.referenceId ?? undefined}
                              >
                                {mv.referenceId ?? '—'}
                              </span>
                            </div>
                            {mv.note ? (
                              <p
                                className="max-w-[220px] truncate text-[10.5px] text-[var(--adm-text-muted)]"
                                title={mv.note}
                              >
                                {mv.note}
                              </p>
                            ) : null}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums">
                            <span
                              className={
                                netDelta > 0
                                  ? 'font-semibold text-[#15803D]'
                                  : netDelta < 0
                                    ? 'font-semibold text-[#C81E1E]'
                                    : 'text-[var(--adm-text-muted)]'
                              }
                            >
                              {formatSignedDelta(netDelta)}
                            </span>
                            <p className="font-sans text-[10px] text-[var(--adm-text-muted)]">
                              Sẵn bán {formatSignedDelta(mv.deltaAvailable)}
                              {mv.deltaReserved
                                ? ` · Giữ giỏ ${formatSignedDelta(mv.deltaReserved)}`
                                : ''}
                              {mv.deltaCommitted
                                ? ` · Chốt đơn ${formatSignedDelta(mv.deltaCommitted)}`
                                : ''}
                              {mv.deltaDamaged
                                ? ` · Lỗi ${formatSignedDelta(mv.deltaDamaged)}`
                                : ''}
                            </p>
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                            {mv.runningQtyAfter ??
                              mv.balanceAvailableAfter ??
                              '—'}
                          </td>
                          {showCostData ? (
                            <>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-[var(--adm-text-muted)]">
                                {typeof mv.unitCostVnd === 'number'
                                  ? formatVnd(mv.unitCostVnd)
                                  : '—'}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                                {typeof mv.totalValueVnd === 'number'
                                  ? formatVnd(mv.totalValueVnd)
                                  : '—'}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                                {typeof mv.wacAfterVnd === 'number'
                                  ? formatVnd(mv.wacAfterVnd)
                                  : '—'}
                              </td>
                            </>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={stockCardPag.page}
              pageSize={stockCardPag.pageSize}
              totalItems={stockCardPag.totalItems}
              onPageChange={stockCardPag.setPage}
              onPageSizeChange={stockCardPag.setPageSize}
              pageSizeOptions={stockCardPag.pageSizeOptions}
              itemLabel="lần biến động"
              className="mt-3 rounded-xl"
            />
          </section>
          </AdminModalShell>

          {/* FIFO Lots & Inventory Aging (shown only when valuationSubMode === 'FIFO_AGING_LOTS') */}
          {valuationSubMode === 'FIFO_AGING_LOTS' ? (
          <section
            data-testid="fifo-aging-section"
            className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5"
          >
            <div>
              <h3 className="text-base font-bold text-[var(--adm-text)]">
                Tuổi Tồn Kệ &amp; Từng Lô Hàng Đã Nhập (
                {valuationsData?.fifoLots.length ?? 0} lô đang còn)
              </h3>
              <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                Theo dõi lô nào mới về, lô nào nằm kho trên 60–90 ngày để chủ
                động làm chương trình xả kệ
              </p>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {(
                [
                  InventoryAgingBucketKey.DAYS_0_30,
                  InventoryAgingBucketKey.DAYS_31_60,
                  InventoryAgingBucketKey.DAYS_61_90,
                  InventoryAgingBucketKey.DAYS_90_PLUS,
                ] as const
              ).map((bucketKey) => {
                const meta = AGING_BUCKET_META[bucketKey];
                const bucket: InventoryAgingBucketSummary | undefined =
                  valuationsData?.agingBuckets.find(
                    (b) => b.bucket === bucketKey,
                  );
                const totalLotQty = Math.max(
                  1,
                  (valuationsData?.agingBuckets ?? []).reduce(
                    (sum, b) => sum + b.qty,
                    0,
                  ),
                );
                const qty = bucket?.qty ?? 0;
                const pct =
                  typeof bucket?.sharePct === 'number'
                    ? bucket.sharePct
                    : Math.round((qty / totalLotQty) * 100);
                const valVnd =
                  bucket?.totalInventoryValueVnd ?? bucket?.agingValueVnd;

                return (
                  <div
                    key={bucketKey}
                    className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${meta.badgeCls}`}
                      >
                        {meta.shortBadge}
                      </span>
                      <span className="text-[11px] text-[var(--adm-text-muted)]">
                        {bucket?.lotCount ?? 0} lô
                      </span>
                    </div>
                    <p className="mt-2 font-mono text-xl font-bold tabular-nums text-[var(--adm-text)]">
                      <AnimatedTelemetryNumber value={qty} /> chiếc
                    </p>
                    <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                      {meta.label}
                    </p>
                    {showCostData && typeof valVnd === 'number' ? (
                      <p className="mt-1 font-mono text-xs font-semibold tabular-nums text-[var(--adm-text)]">
                        Giá trị: {formatVnd(valVnd)}
                      </p>
                    ) : null}
                    <div className="mt-2">
                      <LiveStreamProgressBar
                        percent={Math.min(100, pct)}
                        tone={meta.tone}
                        height="xs"
                        rightText={`${pct}%`}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Mã lô nhập
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Mẫu sản phẩm &amp; Nơi lưu
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Ngày nhập về
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3">
                      Độ mới trên kệ
                    </th>
                    <th className="whitespace-nowrap px-3.5 py-3 text-right">
                      Còn lại / Lúc nhập
                    </th>
                    {showCostData ? (
                      <>
                        <th className="whitespace-nowrap px-3.5 py-3 text-right">
                          Giá vốn mỗi chiếc
                        </th>
                        <th className="whitespace-nowrap px-3.5 py-3 text-right">
                          Giá trị lô còn lại
                        </th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {!valuationsData || valuationsData.fifoLots.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 7 : 5}
                        className="px-4 py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        {valuationsLoading
                          ? 'Đang tải danh sách lô hàng...'
                          : 'Chưa có lô nhập nào đang còn tồn.'}
                      </td>
                    </tr>
                  ) : (
                    fifoLotsPag.paginatedItems.map((lot) => {
                      const bucketKey =
                        lot.agingBucket ?? InventoryAgingBucketKey.DAYS_0_30;
                      const meta = AGING_BUCKET_META[bucketKey];
                      const remValue =
                        lot.remainingValueVnd ?? lot.totalValueVnd;
                      return (
                        <tr
                          key={lot.lotId}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-3.5 py-2.5 font-mono font-semibold text-[var(--adm-text)]">
                            {lot.batchCode}
                          </td>
                          <td className="px-3.5 py-2.5">
                            <SkuVisualCell
                              skuId={lot.skuId}
                              skuCode={lot.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                              subtitleExtra={
                                <span className="text-[var(--adm-text-muted)]">
                                  ·{' '}
                                  {formatShortPlaceName(
                                    lot.warehouseCode ??
                                      lot.warehouseId.slice(0, 10),
                                    warehouseOptions,
                                  )}
                                </span>
                              }
                            />
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] text-[var(--adm-text-muted)]">
                            {formatDateTime(lot.receivedAt)}
                            {typeof lot.ageDays === 'number'
                              ? ` (${lot.ageDays} ngày)`
                              : ''}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2.5">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${meta.badgeCls}`}
                            >
                              {meta.shortBadge}
                            </span>
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 text-right font-mono tabular-nums">
                            <strong className="text-[var(--adm-text)]">
                              {lot.remainingQty}
                            </strong>{' '}
                            <span className="text-[var(--adm-text-muted)]">
                              / {lot.initialQty}
                            </span>
                          </td>
                          {showCostData ? (
                            <>
                              <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                                {typeof lot.landedUnitCostVnd === 'number'
                                  ? formatVnd(lot.landedUnitCostVnd)
                                  : '—'}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-bold tabular-nums text-[var(--adm-text)]">
                                {typeof remValue === 'number'
                                  ? formatVnd(remValue)
                                  : '—'}
                              </td>
                            </>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={fifoLotsPag.page}
              pageSize={fifoLotsPag.pageSize}
              totalItems={fifoLotsPag.totalItems}
              onPageChange={fifoLotsPag.setPage}
              onPageSizeChange={fifoLotsPag.setPageSize}
              pageSizeOptions={fifoLotsPag.pageSizeOptions}
              itemLabel="lô hàng"
              className="mt-3 rounded-xl"
            />
          </section>
          ) : null}
        </div>
      ) : null}

      {/* MODAL 1: Điều chỉnh lẻ trên kệ */}
      <AdminModalShell
        open={Boolean(showAdjustModal && canWriteInventory)}
        darkMode={darkMode}
        ariaLabel="Điều chỉnh lẻ số lượng trên kệ"
        maxWidthClassName="max-w-lg"
        eyebrow="Điều chỉnh lẻ trên kệ"
        title="Cập nhật tăng / giảm số lượng thực tế"
        onClose={() => setShowAdjustModal(false)}
        onSubmit={handleSubmitAdjustment}
        submitLabel="Lưu điều chỉnh"
        submittingLabel="Đang lưu..."
        submitting={busyAction === 'adjust'}
      >
        <div className="mt-4 space-y-3.5 text-xs">
          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Kho hoặc Cửa hàng
            </span>
            <select
              value={adjWarehouseCode}
              onChange={(e) => setAdjWarehouseCode(e.target.value)}
              required
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
            >
              {warehouseOptions.map((wh) => (
                <option key={wh.code} value={wh.code}>
                  {formatFriendlyWarehouseName(wh.code, warehouseOptions)}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Mẫu sản phẩm cần điều chỉnh
            </span>
            <select
              value={adjSkuKey}
              onChange={(e) => setAdjSkuKey(e.target.value)}
              required
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
            >
              {uniqueSkus.map((sku) => (
                <option key={sku.key} value={sku.key}>
                  {renderSkuMeta(sku.skuId, sku.skuCode).fullLabel}
                </option>
              ))}
            </select>
          </label>

          {adjustTargetRow ? (
            <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3 py-2 text-[11px] text-[var(--adm-text-muted)]">
              Hiện có tại{' '}
              <strong>
                {formatFriendlyWarehouseName(
                  adjWarehouseCode,
                  warehouseOptions,
                )}
              </strong>
              : Sẵn bán{' '}
              <strong className="font-mono text-[var(--adm-text)]">
                {adjustTargetRow.availableQty}
              </strong>{' '}
              · Hàng lỗi{' '}
              <strong className="font-mono text-[#C81E1E]">
                {adjustTargetRow.damagedQty ?? 0}
              </strong>
              {' → Sau khi lưu: '}
              <strong className="font-mono text-[var(--adm-text)]">
                Sẵn bán {adjustTargetRow.availableQty + adjDeltaAvailable}
              </strong>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Tăng / giảm hàng bán được (±)
              </span>
              <input
                type="number"
                value={adjDeltaAvailable}
                onChange={(e) => setAdjDeltaAvailable(Number(e.target.value))}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
              />
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Tăng / giảm hàng lỗi (±)
              </span>
              <input
                type="number"
                value={adjDeltaDamaged}
                onChange={(e) => setAdjDeltaDamaged(Number(e.target.value))}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
              />
            </label>
          </div>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Lý do điều chỉnh
            </span>
            <select
              value={adjReasonCode}
              onChange={(e) => setAdjReasonCode(e.target.value)}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
            >
              {ADJUSTMENT_REASON_CODES.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="font-medium text-[var(--adm-text-muted)]">
              Ghi chú cụ thể
            </span>
            <textarea
              rows={2}
              value={adjNote}
              onChange={(e) => setAdjNote(e.target.value)}
              placeholder="VD: Kiểm đếm lại kệ A2 thấy dư 1 chiếc..."
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-2.5 text-xs"
            />
          </label>
        </div>
      </AdminModalShell>

      {/* MODAL 2: Quản lý Hệ thống Kho & Cửa hàng */}
      <AdminModalShell
        open={Boolean(showWarehouseModal && canWriteInventory)}
        darkMode={darkMode}
        ariaLabel="Quản lý Danh sách Kho và Cửa hàng"
        maxWidthClassName="max-w-2xl"
        eyebrow="Hệ thống Kho & Cửa hàng"
        title="Danh sách Kho Tổng & Cửa hàng Bán lẻ"
        onClose={() => setShowWarehouseModal(false)}
      >
        <div className="mt-4 space-y-2">
          {warehouseOptions.map((wh) => (
            <div
              key={wh.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-4 py-2.5 text-xs"
            >
              <div>
                <span className="font-semibold text-[var(--adm-text)]">
                  {formatFriendlyWarehouseName(wh.code, warehouseOptions)}
                </span>{' '}
                <span className="text-[11px] text-[var(--adm-text-muted)]">
                  ({wh.city} ·{' '}
                  {wh.warehouseType === WarehouseType.CENTRAL
                    ? 'Kho tổng'
                    : 'Cửa hàng'}{' '}
                  · Ưu tiên {wh.priority})
                </span>
                {!wh.isActive ? (
                  <span
                    className={`ml-2 rounded-full border border-[#EF4444]/35 bg-[#EF4444]/10 px-2 py-0.5 text-[10px] font-medium ${redTextCls}`}
                  >
                    Tạm ngưng
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => openWarehouseEditForm(wh)}
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
              >
                Chỉnh sửa
              </button>
            </div>
          ))}
        </div>

        <div className="mt-4 flex items-center justify-between">
          <span className="text-xs text-[var(--adm-text-muted)]">
            {warehouseOptions.length} điểm lưu kho đang cấu hình
          </span>
          <button
            type="button"
            data-testid="btn-toggle-warehouse-create-form"
            onClick={() => {
              if (showWarehouseCreateForm && !editingWhCode) {
                setShowWarehouseCreateForm(false);
              } else {
                openWarehouseCreateForm();
                setShowWarehouseCreateForm(true);
              }
            }}
            className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
          >
            {showWarehouseCreateForm && !editingWhCode
              ? 'Ẩn khung thêm mới'
              : '+ Thêm Kho hoặc Cửa hàng mới'}
          </button>
        </div>

        {showWarehouseCreateForm ? (
        <form
          onSubmit={handleSaveWarehouse}
          className="mt-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 text-xs"
        >
          <div className="mb-3 flex items-center justify-between">
            <p className="font-semibold text-[var(--adm-text)]">
              {editingWhCode
                ? `Đang sửa: ${formatFriendlyWarehouseName(editingWhCode, warehouseOptions)}`
                : '+ Thêm Kho hoặc Cửa hàng mới'}
            </p>
            {editingWhCode ? (
              <button
                type="button"
                onClick={openWarehouseCreateForm}
                className="text-[11px] text-[var(--adm-text)] underline"
              >
                Chuyển sang thêm mới
              </button>
            ) : null}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Mã viết tắt
              </span>
              <input
                type="text"
                required
                disabled={Boolean(editingWhCode)}
                value={whCode}
                onChange={(e) => setWhCode(e.target.value)}
                placeholder="VD: DN_SHOWROOM"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs disabled:opacity-60"
              />
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Tên hiển thị thân thiện
              </span>
              <input
                type="text"
                required
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
                placeholder="VD: Cửa hàng Đà Nẵng"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Vai trò điểm lưu kho
              </span>
              <select
                value={whType}
                onChange={(e) => setWhType(e.target.value as WarehouseType)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              >
                <option value={WarehouseType.CENTRAL}>
                  Kho tổng phân phối
                </option>
                <option value={WarehouseType.SHOWROOM}>
                  Cửa hàng bán lẻ
                </option>
              </select>
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Tỉnh / Thành phố
              </span>
              <input
                type="text"
                required
                value={whCity}
                onChange={(e) => setWhCity(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>

            <label className="block sm:col-span-2">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Địa chỉ chi tiết
              </span>
              <input
                type="text"
                value={whAddress}
                onChange={(e) => setWhAddress(e.target.value)}
                placeholder="Số nhà, đường, quận/huyện..."
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              />
            </label>

            <label className="block">
              <span className="font-medium text-[var(--adm-text-muted)]">
                Thứ tự ưu tiên lấy hàng giao đơn
              </span>
              <input
                type="number"
                min={1}
                max={999}
                value={whPriority}
                onChange={(e) => setWhPriority(Number(e.target.value))}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
              />
            </label>

            <label className="flex items-center gap-2 pt-5">
              <input
                type="checkbox"
                checked={whIsActive}
                onChange={(e) => setWhIsActive(e.target.checked)}
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
              <span className="font-medium text-[var(--adm-text)]">
                Đang mở cửa hoạt động
              </span>
            </label>
          </div>

          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={busyAction === 'warehouse'}
              className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
            >
              {busyAction === 'warehouse'
                ? 'Đang lưu...'
                : editingWhCode
                  ? 'Lưu thay đổi'
                  : 'Thêm điểm kho mới'}
            </button>
          </div>
        </form>
        ) : null}
      </AdminModalShell>
    </div>
  );
}
