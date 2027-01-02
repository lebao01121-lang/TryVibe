'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  InboundMode,
  MediaAssetType,
  SupplierPayableStatus,
  SupplierStatus,
  SupplierTaxType,
  type CanonicalPoStatus,
  type MoqPriceQuoteResponse,
  type PoRevisionDTO,
  type StockLevelAdminDto,
  type SupplierKycProfileDTO,
  type SupplierSkuCatalogItemDTO,
  type WarehouseDto,
  type ZaloDocumentFormat,
} from '@atelier/contracts';
import type { AdminNavigatePoDraftSku } from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  normalizeAdminMediaUrl,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { PlusIcon, SearchIcon } from '../../AdminIcons';
import { AdminModalShell } from '../../AdminModalShell';
import { emitPortalToast } from '../../PortalToastBanner';
import { SkuVisualCell } from './SkuVisualCell';
import {
  CANONICAL_PO_STATUSES,
  CANONICAL_PO_STATUS_BADGES,
  FORMAT_VND,
  SUPPLIER_TAX_TYPE_BADGES,
  VN_VIETQR_BANKS,
  buildPerWarehouseAvailableMap,
  buildProductColorSizeMatrix,
  filterSupplierCatalogProducts,
  formatDateTime,
  formatFriendlyWarehouseName,
  formatHumanSkuDisplay,
  getSkuWarehouseAvailableQty,
  isPoStatusEligibleForGrn,
  recalculateDraftLinesWithProductTierPricing,
  resolvePoCanonicalStatus,
  resolveSupplierTierUnitCostVnd,
  uploadProcurementPhotoToMinio,
  type ExtendedPayable,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
  type HumanSkuDisplayMeta,
  type MergedCatalogSkuOption,
} from './procurement-utils';
import {
  buildPoZaloDownloadFilename,
  buildPoZaloSheetUrl,
  makePoLine,
  makeQuickLine,
  type PoDraftLine,
  type QuickGrnLine,
} from './procurement-wave2-utils';

export interface InboundPoQuickGrnPanelProps {
  fixedMode?: 'QUICK_GRN' | 'PLANNED_PO';
  darkMode?: boolean;
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  payables?: readonly ExtendedPayable[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly MergedCatalogSkuOption[];
  rawStockLevels?: readonly StockLevelAdminDto[];
  skuLookupMap: ReadonlyMap<string, HumanSkuDisplayMeta>;
  poStatusFilterExternal?: 'ALL' | CanonicalPoStatus;
  onChangePoStatusFilterExternal?: (next: 'ALL' | CanonicalPoStatus) => void;
  poPrefillDraft?: {
    token: number;
    warehouseCode?: string;
    skus: AdminNavigatePoDraftSku[];
  } | null;
  poSearchExternal?: {
    token: number;
    query: string;
  } | null;
  approvedProductJump?: {
    token: number;
    supplierId: string;
    productId: string;
  } | null;
  includeDirectOrdersInTable?: boolean;
  openQuickDrawerSignal?: number;
  openPlannedDrawerSignal?: number;
  showCostData: boolean;
  onRefresh: () => Promise<void>;
  onJumpToGrnForPo: (poId: string) => void;
  onJumpToApForPo?: (po: Pick<ExtendedPurchaseOrder, 'id' | 'poNumber'>) => void;
  onSwitchInboundMode?: (mode: 'QUICK_GRN' | 'PLANNED_PO') => void;
}

const PO_PROGRESS_STEPS = [
  '1. Đặt xưởng',
  '2. Hàng về kho',
  '3. Trả tiền',
  '4. Hoàn tất',
] as const;

export function InboundPoQuickGrnPanel({
  fixedMode,
  darkMode = false,
  suppliers,
  purchaseOrders,
  payables = [],
  warehouses,
  uniqueSkus,
  rawStockLevels,
  skuLookupMap,
  poStatusFilterExternal = 'ALL',
  onChangePoStatusFilterExternal,
  poPrefillDraft,
  poSearchExternal,
  approvedProductJump,
  includeDirectOrdersInTable = false,
  openQuickDrawerSignal = 0,
  openPlannedDrawerSignal = 0,
  showCostData,
  onRefresh,
  onJumpToGrnForPo,
  onJumpToApForPo,
  onSwitchInboundMode,
}: InboundPoQuickGrnPanelProps) {
  // Builders live inside Slide-Over Drawers so the Orders/Receipts table stays above the fold
  const [showPlannedBuilder, setShowPlannedBuilder] = useState(false);
  const [showQuickBuilderDrawer, setShowQuickBuilderDrawer] = useState(false);
  const [expandedPoIds, setExpandedPoIds] = useState<Record<string, boolean>>(
    {},
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uploadingPhotoKey, setUploadingPhotoKey] = useState<string | null>(
    null,
  );
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [lastQuickGrnSuccess, setLastQuickGrnSuccess] = useState<{
    poId: string;
    poNumber: string;
    grnNumber: string;
    balanceDueVnd: number;
  } | null>(null);

  // Inline "+ Thêm nhanh Xưởng / Nguồn sỉ" quick modal
  const [showQuickSupplierModal, setShowQuickSupplierModal] = useState(false);
  const [quickSupName, setQuickSupName] = useState('');
  const [quickSupCode, setQuickSupCode] = useState('');
  const [quickSupZaloPhone, setQuickSupZaloPhone] = useState('');
  const [quickSupBankBin, setQuickSupBankBin] = useState('970436');
  const [quickSupBankAccNo, setQuickSupBankAccNo] = useState('');
  const [quickSupBankHolder, setQuickSupBankHolder] = useState('');
  const [quickSupEmail, setQuickSupEmail] = useState('');
  const quickSupSeqRef = useRef(1);

  // PO Table filters
  const [poStatusFilter, setPoStatusFilter] = useState<
    'ALL' | CanonicalPoStatus
  >(poStatusFilterExternal);
  const [poSearchQuery, setPoSearchQuery] = useState('');
  const [directSearchQuery, setDirectSearchQuery] = useState('');

  // Apparel Color × Size Matrix Quick-Entry & Visual Supplier Product Picker state
  const [matrixProductId, setMatrixProductId] = useState('');
  const [matrixUnitCostVnd, setMatrixUnitCostVnd] = useState(0);
  const [matrixQtyBySkuId, setMatrixQtyBySkuId] = useState<
    Record<string, number>
  >({});
  const [supplierPickerSearch, setSupplierPickerSearch] = useState('');
  const [supplierCatalogBySupId, setSupplierCatalogBySupId] = useState<
    Record<string, SupplierSkuCatalogItemDTO[]>
  >({});
  const [loadingSupplierCatalog, setLoadingSupplierCatalog] = useState(false);

  // "+ Gán thêm mẫu có sẵn cho xưởng này" Slide-Over Drawer state
  const [assignDrawerOpen, setAssignDrawerOpen] = useState(false);
  const [assignSearch, setAssignSearch] = useState('');
  const [assignCostByProdId, setAssignCostByProdId] = useState<
    Record<string, number>
  >({});
  const [assignMoqByProdId, setAssignMoqByProdId] = useState<
    Record<string, number>
  >({});
  const [assigningProductId, setAssigningProductId] = useState<string | null>(
    null,
  );

  // Planned PO state — empty cart initially (zero pre-populated dummy rows)
  const [poSupplierId, setPoSupplierId] = useState(suppliers[0]?.id ?? '');
  const [poWarehouseCode, setPoWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [poExpectedDate, setPoExpectedDate] = useState(() =>
    new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
  );
  const [poDepositVnd, setPoDepositVnd] = useState(0);
  const [poFreightVnd, setPoFreightVnd] = useState(0);
  const [poPackagingVnd, setPoPackagingVnd] = useState(0);
  const [poNote, setPoNote] = useState(
    'Đặt bổ sung size chủ lực — gửi phiếu qua nhóm Zalo xưởng.',
  );
  const [poItems, setPoItems] = useState<PoDraftLine[]>([]);

  // Quick Direct GRN state — empty cart initially (zero pre-populated dummy rows)
  const [qSupplierId, setQSupplierId] = useState(suppliers[0]?.id ?? '');
  const [qWarehouseCode, setQWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [qCarrierNote, setQCarrierNote] = useState(
    'Lấy sỉ trực tiếp / Giao thẳng về kho',
  );
  const [qCarrierPhotoUrl, setQCarrierPhotoUrl] = useState('');
  const [qDepositVnd, setQDepositVnd] = useState(0);
  const [qFreightVnd, setQFreightVnd] = useState(0);
  const [qPackagingVnd, setQPackagingVnd] = useState(0);
  const [qNote, setQNote] = useState('');
  const [qItems, setQItems] = useState<QuickGrnLine[]>([]);

  // Confirm PO Modal (Zalo proof + Deposit + Delivery date)
  const [confirmingPo, setConfirmingPo] =
    useState<ExtendedPurchaseOrder | null>(null);
  const [confirmDeliveryDate, setConfirmDeliveryDate] = useState('');
  const [confirmZaloProofUrl, setConfirmZaloProofUrl] = useState('');
  const [confirmCarrierNote, setConfirmCarrierNote] = useState('');
  const [confirmDepositVnd, setConfirmDepositVnd] = useState(0);
  const [confirmNote, setConfirmNote] = useState('');

  // Cancel PO Modal
  const [cancellingPo, setCancellingPo] =
    useState<ExtendedPurchaseOrder | null>(null);
  const [cancelReason, setCancelReason] = useState(
    'Thay đổi kế hoạch mẫu / đặt lại phiếu mới',
  );

  // Revision & History Drawer
  const [revisionPo, setRevisionPo] =
    useState<ExtendedPurchaseOrder | null>(null);
  const [revisions, setRevisions] = useState<PoRevisionDTO[]>([]);
  const [revReason, setRevReason] = useState('');
  const [revProofUrl, setRevProofUrl] = useState('');
  const [revDeliveryDate, setRevDeliveryDate] = useState('');
  const [revDepositVnd, setRevDepositVnd] = useState(0);

  const lastPoPrefillTokenRef = useRef<number | null>(null);
  const lastPoSearchTokenRef = useRef<number | null>(null);
  const lastApprovedJumpTokenRef = useRef<number | null>(null);
  const matrixInputSectionRef = useRef<HTMLDivElement | null>(null);

  const perWarehouseAvailMap = useMemo(
    () => buildPerWarehouseAvailableMap(rawStockLevels ?? uniqueSkus),
    [rawStockLevels, uniqueSkus],
  );

  useEffect(() => {
    setPoStatusFilter(poStatusFilterExternal);
  }, [poStatusFilterExternal]);

  // Auto-open Planned PO builder when prefilled from Low-Stock / Catalog jump
  useEffect(() => {
    if (
      !poPrefillDraft ||
      lastPoPrefillTokenRef.current === poPrefillDraft.token
    ) {
      return;
    }
    lastPoPrefillTokenRef.current = poPrefillDraft.token;
    setShowPlannedBuilder(true);
    if (poPrefillDraft.warehouseCode) {
      setPoWarehouseCode(poPrefillDraft.warehouseCode);
    }
    if (poPrefillDraft.skus.length > 0) {
      setPoItems(
        poPrefillDraft.skus.map((s) =>
          makePoLine(
            s.skuId,
            s.skuCode,
            Math.max(1, s.suggestedQty || 20),
            0,
          ),
        ),
      );
      setPoNote(
        `Đặt bổ sung mẫu sắp hết hàng (${poPrefillDraft.skus.length} mã cỡ/màu).`,
      );
    }
  }, [poPrefillDraft]);

  useEffect(() => {
    if (
      !poSearchExternal ||
      lastPoSearchTokenRef.current === poSearchExternal.token
    ) {
      return;
    }
    lastPoSearchTokenRef.current = poSearchExternal.token;
    setPoStatusFilter('ALL');
    onChangePoStatusFilterExternal?.('ALL');
    setPoSearchQuery(poSearchExternal.query);
  }, [poSearchExternal, onChangePoStatusFilterExternal]);

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  // Join payables by poId / poNumber so every row knows exact unpaid balance
  const payableSummaryByPo = useMemo(() => {
    const map = new Map<
      string,
      { totalPayables: number; unpaidBalanceVnd: number; allPaid: boolean }
    >();
    const bump = (key: string, balance: number, isPaid: boolean) => {
      if (!key) return;
      const cur = map.get(key) ?? {
        totalPayables: 0,
        unpaidBalanceVnd: 0,
        allPaid: true,
      };
      cur.totalPayables += 1;
      if (!isPaid && balance > 0) {
        cur.unpaidBalanceVnd += balance;
        cur.allPaid = false;
      }
      map.set(key, cur);
    };
    for (const pay of payables) {
      const balance =
        pay.balanceDueVnd ??
        Math.max(
          0,
          pay.amountPayableVnd -
            (pay.depositDeductedVnd ?? 0) -
            (pay.debitOffsetVnd ?? 0) -
            (pay.paidAmountVnd ?? 0),
        );
      const isPaid =
        pay.status === SupplierPayableStatus.PAID || balance <= 0;
      if (pay.poId) bump(pay.poId, balance, isPaid);
      if (pay.poNumber) bump(pay.poNumber, balance, isPaid);
    }
    return map;
  }, [payables]);

  const effectivePoSupplierId = poSupplierId || suppliers[0]?.id || '';
  const effectiveQSupplierId = qSupplierId || suppliers[0]?.id || '';

  const isQuickOnly = fixedMode === 'QUICK_GRN';
  const isPlannedOnly = fixedMode === 'PLANNED_PO';
  const activeSupplierId = showPlannedBuilder
    ? effectivePoSupplierId
    : showQuickBuilderDrawer
      ? effectiveQSupplierId
      : isPlannedOnly
        ? effectivePoSupplierId
        : effectiveQSupplierId;

  useEffect(() => {
    if (openQuickDrawerSignal > 0) {
      setShowPlannedBuilder(false);
      setShowQuickBuilderDrawer(true);
    }
  }, [openQuickDrawerSignal]);

  useEffect(() => {
    if (openPlannedDrawerSignal > 0) {
      setShowQuickBuilderDrawer(false);
      setShowPlannedBuilder(true);
    }
  }, [openPlannedDrawerSignal]);

  useEffect(() => {
    if (
      !showQuickSupplierModal &&
      !confirmingPo &&
      !cancellingPo &&
      !revisionPo
    ) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (busyId !== null || uploadingPhotoKey !== null) return;
      if (showQuickSupplierModal) {
        setShowQuickSupplierModal(false);
      } else if (confirmingPo) {
        setConfirmingPo(null);
      } else if (cancellingPo) {
        setCancellingPo(null);
      } else if (revisionPo) {
        setRevisionPo(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showQuickSupplierModal,
    confirmingPo,
    cancellingPo,
    revisionPo,
    busyId,
    uploadingPhotoKey,
  ]);

  const fetchSupplierCatalog = useCallback(
    async (supId: string): Promise<SupplierSkuCatalogItemDTO[]> => {
      if (!supId) return [];
      setLoadingSupplierCatalog(true);
      const res = await adminFetch<unknown>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/catalog`,
      );
      setLoadingSupplierCatalog(false);
      if (!res.ok) return [];
      const items = extractList<SupplierSkuCatalogItemDTO>(res.data, [
        'items',
        'catalog',
        'list',
      ]);
      setSupplierCatalogBySupId((prev) => ({ ...prev, [supId]: items }));
      return items;
    },
    [],
  );

  useEffect(() => {
    if (!activeSupplierId) return;
    void fetchSupplierCatalog(activeSupplierId);
  }, [activeSupplierId, fetchSupplierCatalog]);

  // Handle jump after approving a new workshop proposal ("Duyệt mẫu & Mở đặt nhập ngay")
  useEffect(() => {
    if (
      !approvedProductJump ||
      lastApprovedJumpTokenRef.current === approvedProductJump.token
    ) {
      return;
    }
    lastApprovedJumpTokenRef.current = approvedProductJump.token;
    setShowPlannedBuilder(true);
    setPoSupplierId(approvedProductJump.supplierId);
    setQSupplierId(approvedProductJump.supplierId);
    setMatrixProductId(approvedProductJump.productId);
    setMatrixQtyBySkuId({});
    setMatrixUnitCostVnd(0);
    void fetchSupplierCatalog(approvedProductJump.supplierId);
  }, [approvedProductJump, fetchSupplierCatalog]);

  // When poPrefillDraft arrives from a low-stock alert, ensure the selected supplier carries the first SKU
  useEffect(() => {
    if (!poPrefillDraft || poPrefillDraft.skus.length === 0 || suppliers.length === 0) {
      return;
    }
    const targetSku = poPrefillDraft.skus[0]!;
    const currentCat = supplierCatalogBySupId[effectivePoSupplierId];
    const matchesSku = (catList: readonly SupplierSkuCatalogItemDTO[]) =>
      catList.some(
        (c) =>
          c.isActive !== false &&
          (c.skuId === targetSku.skuId ||
            (c.skuCode &&
              targetSku.skuCode &&
              c.skuCode.toUpperCase() === targetSku.skuCode.toUpperCase())),
      );
    if (currentCat && matchesSku(currentCat)) return;

    let cancelled = false;
    void (async () => {
      for (const sup of suppliers) {
        const list =
          supplierCatalogBySupId[sup.id] ?? (await fetchSupplierCatalog(sup.id));
        if (cancelled) return;
        if (matchesSku(list)) {
          setPoSupplierId(sup.id);
          const matchedOpt = uniqueSkus.find(
            (u) =>
              u.skuId === targetSku.skuId ||
              (u.skuCode &&
                targetSku.skuCode &&
                u.skuCode.toUpperCase() === targetSku.skuCode.toUpperCase()),
          );
          if (matchedOpt?.productId) {
            setMatrixProductId(matchedOpt.productId);
          }
          break;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    poPrefillDraft,
    suppliers,
    effectivePoSupplierId,
    supplierCatalogBySupId,
    fetchSupplierCatalog,
    uniqueSkus,
  ]);

  const activeSupplierCatalog = useMemo(
    () => supplierCatalogBySupId[activeSupplierId] ?? [],
    [supplierCatalogBySupId, activeSupplierId],
  );

  const filteredSupplierCatalog = useMemo(
    () => filterSupplierCatalogProducts(uniqueSkus, activeSupplierCatalog),
    [uniqueSkus, activeSupplierCatalog],
  );

  const supplierSkus = filteredSupplierCatalog.supplierSkus;
  const supplierProducts = filteredSupplierCatalog.supplierProducts;
  const unassignedProducts = filteredSupplierCatalog.unassignedProducts;

  const poCatalogFiltered = useMemo(
    () =>
      filterSupplierCatalogProducts(
        uniqueSkus,
        supplierCatalogBySupId[effectivePoSupplierId] ?? [],
      ),
    [uniqueSkus, supplierCatalogBySupId, effectivePoSupplierId],
  );
  const qCatalogFiltered = useMemo(
    () =>
      filterSupplierCatalogProducts(
        uniqueSkus,
        supplierCatalogBySupId[effectiveQSupplierId] ?? [],
      ),
    [uniqueSkus, supplierCatalogBySupId, effectiveQSupplierId],
  );

  const poRecalc = useMemo(
    () =>
      recalculateDraftLinesWithProductTierPricing({
        lines: poItems,
        getLineQty: (line) => line.orderedQty,
        uniqueSkus,
        skuLookupMap,
        catalogEntryBySkuKey: poCatalogFiltered.catalogEntryBySkuKey,
      }),
    [poItems, uniqueSkus, skuLookupMap, poCatalogFiltered.catalogEntryBySkuKey],
  );

  const qRecalc = useMemo(
    () =>
      recalculateDraftLinesWithProductTierPricing({
        lines: qItems,
        getLineQty: (line) => line.acceptedQty,
        uniqueSkus,
        skuLookupMap,
        catalogEntryBySkuKey: qCatalogFiltered.catalogEntryBySkuKey,
      }),
    [qItems, uniqueSkus, skuLookupMap, qCatalogFiltered.catalogEntryBySkuKey],
  );

  // Keep matrixProductId synchronized to the active supplier's catalog without stuffing dummy rows
  useEffect(() => {
    if (!activeSupplierId || loadingSupplierCatalog) return;
    if (!(activeSupplierId in supplierCatalogBySupId)) return;

    if (
      supplierProducts.length > 0 &&
      !supplierProducts.some((p) => p.productId === matrixProductId)
    ) {
      setMatrixProductId(supplierProducts[0]!.productId);
      setMatrixQtyBySkuId({});
      setMatrixUnitCostVnd(0);
    } else if (supplierProducts.length === 0 && matrixProductId) {
      setMatrixProductId('');
      setMatrixQtyBySkuId({});
      setMatrixUnitCostVnd(0);
    }
  }, [
    activeSupplierId,
    loadingSupplierCatalog,
    supplierCatalogBySupId,
    supplierProducts,
    matrixProductId,
  ]);

  // Keep stored poItems & qItems unitCostVnd synchronized with model-level tier pricing when catalog loads
  useEffect(() => {
    if (poItems.length === 0) return;
    const differs = poRecalc.lines.some(
      (nextLine, i) =>
        nextLine.unitCostVnd !== poItems[i]?.unitCostVnd ||
        nextLine.quoteHint !== poItems[i]?.quoteHint ||
        nextLine.matchedTierMinQty !== poItems[i]?.matchedTierMinQty,
    );
    if (differs) {
      setPoItems(poRecalc.lines);
    }
  }, [poItems, poRecalc.lines]);

  useEffect(() => {
    if (qItems.length === 0) return;
    const differs = qRecalc.lines.some(
      (nextLine, i) =>
        nextLine.unitCostVnd !== qItems[i]?.unitCostVnd ||
        nextLine.quoteHint !== qItems[i]?.quoteHint ||
        nextLine.matchedTierMinQty !== qItems[i]?.matchedTierMinQty,
    );
    if (differs) {
      setQItems(qRecalc.lines);
    }
  }, [qItems, qRecalc.lines]);

  const hydratedPoKeysRef = useRef<Set<string>>(new Set());
  const batchHydratePoMoqQuotes = useCallback(
    async (
      supplierId: string,
      linesToQuote: readonly PoDraftLine[],
      totalQtyByProductId?: ReadonlyMap<string, number>,
    ) => {
      if (!supplierId || linesToQuote.length === 0) return;
      const targets = linesToQuote.filter(
        (l) => Boolean(l.skuId) && !l.isManualCost && l.unitCostVnd === 0,
      );
      if (targets.length === 0) return;
      const results = await Promise.all(
        targets.map(async (line) => {
          const opt = uniqueSkus.find((u) => u.skuId === line.skuId);
          const pid = opt?.productId || line.skuId;
          const modelQty = Math.max(
            1,
            totalQtyByProductId?.get(pid) ?? line.orderedQty,
          );
          const dedupKey = `${supplierId}:::${line.skuId}:::${modelQty}`;
          if (hydratedPoKeysRef.current.has(dedupKey)) {
            return { rowId: line.rowId, quote: null };
          }
          hydratedPoKeysRef.current.add(dedupKey);
          const res = await adminFetch<MoqPriceQuoteResponse>(
            `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supplierId)}/moq-quote?skuId=${encodeURIComponent(line.skuId)}&qty=${modelQty}`,
          );
          return {
            rowId: line.rowId,
            quote: res.ok && res.data ? res.data : null,
          };
        }),
      );
      const quoteByRowId = new Map(
        results
          .filter(
            (r): r is { rowId: string; quote: MoqPriceQuoteResponse } =>
              r.quote !== null && r.quote.unitCostVnd > 0,
          )
          .map((r) => [r.rowId, r.quote]),
      );
      if (quoteByRowId.size === 0) return;
      setPoItems((prev) =>
        prev.map((row) => {
          if (row.isManualCost) return row;
          const q = quoteByRowId.get(row.rowId);
          if (!q) return row;
          return {
            ...row,
            unitCostVnd: q.unitCostVnd > 0 ? q.unitCostVnd : row.unitCostVnd,
            matchedTierMinQty: q.matchedTierMinQty ?? null,
            quoteHint: q.matchedTierMinQty
              ? `Giá sỉ ≥${q.matchedTierMinQty}c`
              : 'Giá sỉ cơ bản',
          };
        }),
      );
    },
    [uniqueSkus],
  );

  const hydratedQuickKeysRef = useRef<Set<string>>(new Set());
  const batchHydrateQuickQuotes = useCallback(
    async (
      supplierId: string,
      linesToQuote: readonly QuickGrnLine[],
      totalQtyByProductId?: ReadonlyMap<string, number>,
    ) => {
      if (!supplierId || linesToQuote.length === 0) return;
      const targets = linesToQuote.filter(
        (l) => Boolean(l.skuId) && !l.isManualCost && l.unitCostVnd === 0,
      );
      if (targets.length === 0) return;
      const results = await Promise.all(
        targets.map(async (line) => {
          const opt = uniqueSkus.find((u) => u.skuId === line.skuId);
          const pid = opt?.productId || line.skuId;
          const modelQty = Math.max(
            1,
            totalQtyByProductId?.get(pid) ?? line.acceptedQty,
          );
          const dedupKey = `${supplierId}:::${line.skuId}:::${modelQty}`;
          if (hydratedQuickKeysRef.current.has(dedupKey)) {
            return { rowId: line.rowId, quote: null };
          }
          hydratedQuickKeysRef.current.add(dedupKey);
          const res = await adminFetch<MoqPriceQuoteResponse>(
            `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supplierId)}/moq-quote?skuId=${encodeURIComponent(line.skuId)}&qty=${modelQty}`,
          );
          return {
            rowId: line.rowId,
            quote: res.ok && res.data ? res.data : null,
          };
        }),
      );
      const quoteByRowId = new Map(
        results
          .filter(
            (r): r is { rowId: string; quote: MoqPriceQuoteResponse } =>
              r.quote !== null && r.quote.unitCostVnd > 0,
          )
          .map((r) => [r.rowId, r.quote]),
      );
      if (quoteByRowId.size === 0) return;
      setQItems((prev) =>
        prev.map((row) => {
          if (row.isManualCost) return row;
          const q = quoteByRowId.get(row.rowId);
          if (!q) return row;
          return {
            ...row,
            unitCostVnd: q.unitCostVnd > 0 ? q.unitCostVnd : row.unitCostVnd,
            matchedTierMinQty: q.matchedTierMinQty ?? null,
            quoteHint: q.matchedTierMinQty
              ? `Giá sỉ ≥${q.matchedTierMinQty}c`
              : 'Giá sỉ cơ bản',
          };
        }),
      );
    },
    [uniqueSkus],
  );

  useEffect(() => {
    if (
      !showPlannedBuilder ||
      !effectivePoSupplierId ||
      loadingSupplierCatalog ||
      !(effectivePoSupplierId in supplierCatalogBySupId)
    ) {
      return;
    }
    const unquoted = poRecalc.lines.filter(
      (l) => l.skuId && !l.isManualCost && l.unitCostVnd === 0,
    );
    if (unquoted.length > 0) {
      void batchHydratePoMoqQuotes(
        effectivePoSupplierId,
        unquoted,
        poRecalc.totalQtyByProductId,
      );
    }
  }, [
    showPlannedBuilder,
    effectivePoSupplierId,
    loadingSupplierCatalog,
    supplierCatalogBySupId,
    poRecalc.lines,
    poRecalc.totalQtyByProductId,
    batchHydratePoMoqQuotes,
  ]);

  useEffect(() => {
    if (
      !showQuickBuilderDrawer ||
      !effectiveQSupplierId ||
      loadingSupplierCatalog ||
      !(effectiveQSupplierId in supplierCatalogBySupId)
    ) {
      return;
    }
    const unquoted = qRecalc.lines.filter(
      (l) => l.skuId && !l.isManualCost && l.unitCostVnd === 0,
    );
    if (unquoted.length > 0) {
      void batchHydrateQuickQuotes(
        effectiveQSupplierId,
        unquoted,
        qRecalc.totalQtyByProductId,
      );
    }
  }, [
    showQuickBuilderDrawer,
    effectiveQSupplierId,
    loadingSupplierCatalog,
    supplierCatalogBySupId,
    qRecalc.lines,
    qRecalc.totalQtyByProductId,
    batchHydrateQuickQuotes,
  ]);

  const matrixView = useMemo(
    () => buildProductColorSizeMatrix(supplierSkus, matrixProductId),
    [supplierSkus, matrixProductId],
  );

  const searchedSupplierProducts = useMemo(() => {
    const q = supplierPickerSearch.trim().toLowerCase();
    if (!q) return supplierProducts;
    return supplierProducts.filter((prod) => {
      const skuHay = prod.skus
        .map((s) => `${s.skuCode || ''} ${s.colorName || ''} ${s.sizeCode || ''}`)
        .join(' ');
      return `${prod.productName} ${prod.primarySkuCode} ${skuHay}`
        .toLowerCase()
        .includes(q);
    });
  }, [supplierProducts, supplierPickerSearch]);

  const pickerPag = usePagination(searchedSupplierProducts, {
    defaultPageSize: 6,
    pageSizeOptions: [6, 12, 24],
    resetDeps: [activeSupplierId, supplierPickerSearch],
  });

  const searchedUnassignedProducts = useMemo(() => {
    const q = assignSearch.trim().toLowerCase();
    if (!q) return unassignedProducts;
    return unassignedProducts.filter((p) =>
      `${p.productName} ${p.primarySkuCode}`.toLowerCase().includes(q),
    );
  }, [unassignedProducts, assignSearch]);

  const assignPag = usePagination(searchedUnassignedProducts, {
    defaultPageSize: 8,
    pageSizeOptions: [8, 16, 32],
    resetDeps: [activeSupplierId, assignSearch, unassignedProducts.length],
  });

  const handleAssignExistingProductToSupplier = async (
    prod: (typeof unassignedProducts)[number],
  ) => {
    if (!activeSupplierId) return;
    const defaultCost =
      prod.retailPriceVnd > 0
        ? Math.max(50_000, Math.round((prod.retailPriceVnd * 0.48) / 5_000) * 5_000)
        : 250_000;
    const chosenCost = Math.max(
      1_000,
      Number(assignCostByProdId[prod.productId] ?? defaultCost) || defaultCost,
    );
    const chosenMoq = Math.max(
      1,
      Number(assignMoqByProdId[prod.productId] ?? 10) || 10,
    );

    setAssigningProductId(prod.productId);
    setFeedback(null);
    const isUuidProductId =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        prod.productId,
      );
    const responses = await Promise.all(
      prod.skus.map((sku) =>
        adminFetch(
          `/api/v1/admin/procurement/suppliers/${encodeURIComponent(activeSupplierId)}/catalog`,
          {
            method: 'POST',
            body: JSON.stringify({
              skuId: sku.skuId,
              skuCode: sku.skuCode || undefined,
              ...(isUuidProductId ? { productId: prod.productId } : {}),
              moq: chosenMoq,
              baseUnitCostVnd: chosenCost,
              leadTimeDays: 7,
              isPreferred: true,
              isActive: true,
              priceTiers: [
                {
                  minQty: Math.max(chosenMoq, 30),
                  maxQty: null,
                  unitCostVnd: Math.max(1_000, Math.round(chosenCost * 0.93)),
                },
              ],
            }),
          },
        ),
      ),
    );
    setAssigningProductId(null);

    if (responses.some((r) => r.ok)) {
      await fetchSupplierCatalog(activeSupplierId);
      setMatrixProductId(prod.productId);
      setMatrixQtyBySkuId({});
      setMatrixUnitCostVnd(0);
      setAssignDrawerOpen(false);
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ GÁN MẪU VÀO DANH MỤC XƯỞNG',
        message: `Đã gán "${prod.productName}" (${prod.skus.length} SKU) cho xưởng và chọn sẵn trên bảng Màu × Size.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          responses[0]?.error?.message ||
          `Không thể gán mẫu "${prod.productName}" vào danh mục xưởng.`,
      });
    }
  };

  const matrixEnteredSizeCount = useMemo(
    () =>
      Array.from(matrixView.cells.values()).filter(
        (sku) => Math.max(0, Math.floor(Number(matrixQtyBySkuId[sku.skuId]) || 0)) > 0,
      ).length,
    [matrixView.cells, matrixQtyBySkuId],
  );

  const matrixTotalEnteredQty = useMemo(
    () =>
      Array.from(matrixView.cells.values()).reduce(
        (sum, sku) =>
          sum + Math.max(0, Math.floor(Number(matrixQtyBySkuId[sku.skuId]) || 0)),
        0,
      ),
    [matrixView.cells, matrixQtyBySkuId],
  );

  const scrollMatrixInputIntoContainer = () => {
    const targetEl = matrixInputSectionRef.current;
    if (!targetEl || typeof window === 'undefined') return;
    let parent = targetEl.parentElement;
    while (parent) {
      const hasScrollAttr =
        parent.classList.contains('adm-modal-scroll') ||
        parent.hasAttribute('data-admin-modal-scroll');
      const overflowY = window.getComputedStyle(parent).overflowY;
      if (hasScrollAttr || overflowY === 'auto' || overflowY === 'scroll') {
        const parentRect = parent.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const nextTop =
          parent.scrollTop + (targetRect.top - parentRect.top) - 12;
        parent.scrollTo({
          top: Math.max(0, nextTop),
          behavior: 'smooth',
        });
        return;
      }
      parent = parent.parentElement;
    }
  };

  const handleSelectSupplier = (
    targetMode: 'PLANNED_PO' | 'QUICK_GRN',
    nextSupplierId: string,
  ) => {
    const currentSupplierId =
      targetMode === 'QUICK_GRN' ? effectiveQSupplierId : effectivePoSupplierId;
    if (!nextSupplierId || nextSupplierId === currentSupplierId) return;
    const currentCount =
      targetMode === 'QUICK_GRN' ? qItems.length : poItems.length;
    if (currentCount > 0) {
      const confirmed =
        typeof window !== 'undefined'
          ? window.confirm(
              'Đổi sang xưởng khác sẽ làm mới danh sách sản phẩm đang chọn của xưởng hiện tại. Bạn có chắc chắn muốn đổi xưởng không?',
            )
          : true;
      if (!confirmed) return;
      if (targetMode === 'QUICK_GRN') {
        setQItems([]);
      } else {
        setPoItems([]);
      }
    }
    if (targetMode === 'QUICK_GRN') {
      setQSupplierId(nextSupplierId);
    } else {
      setPoSupplierId(nextSupplierId);
    }
    setMatrixProductId('');
    setMatrixQtyBySkuId({});
    setMatrixUnitCostVnd(0);
    setSupplierPickerSearch('');
  };

  const switchInboundDrawerMode = (nextMode: 'PLANNED_PO' | 'QUICK_GRN') => {
    if (nextMode === 'PLANNED_PO' && !showPlannedBuilder) {
      const converted: PoDraftLine[] = qRecalc.lines.map((q) => ({
        ...makePoLine(
          q.skuId,
          q.skuCode,
          Math.max(1, q.acceptedQty || 1),
          q.unitCostVnd,
        ),
        isManualCost: q.isManualCost,
        matchedTierMinQty: q.matchedTierMinQty,
        quoteHint: q.quoteHint,
      }));
      const recalc = recalculateDraftLinesWithProductTierPricing({
        lines: converted,
        getLineQty: (line) => line.orderedQty,
        uniqueSkus,
        skuLookupMap,
        catalogEntryBySkuKey: qCatalogFiltered.catalogEntryBySkuKey,
      });
      setPoItems(recalc.lines);
      setPoSupplierId(effectiveQSupplierId);
      setPoWarehouseCode(qWarehouseCode);
      setPoDepositVnd(qDepositVnd);
      setPoFreightVnd(qFreightVnd);
      setPoPackagingVnd(qPackagingVnd);
      if (qNote.trim()) {
        setPoNote(qNote);
      }
      setShowQuickBuilderDrawer(false);
      setShowPlannedBuilder(true);
      onSwitchInboundMode?.('PLANNED_PO');
      return;
    }

    if (nextMode === 'QUICK_GRN' && !showQuickBuilderDrawer) {
      const converted: QuickGrnLine[] = poRecalc.lines.map((p) => ({
        ...makeQuickLine(
          p.skuId,
          p.skuCode,
          Math.max(1, p.orderedQty || 1),
          p.unitCostVnd,
        ),
        isManualCost: p.isManualCost,
        matchedTierMinQty: p.matchedTierMinQty,
        quoteHint: p.quoteHint,
      }));
      const recalc = recalculateDraftLinesWithProductTierPricing({
        lines: converted,
        getLineQty: (line) => line.acceptedQty,
        uniqueSkus,
        skuLookupMap,
        catalogEntryBySkuKey: poCatalogFiltered.catalogEntryBySkuKey,
      });
      setQItems(recalc.lines);
      setQSupplierId(effectivePoSupplierId);
      setQWarehouseCode(poWarehouseCode);
      setQDepositVnd(poDepositVnd);
      setQFreightVnd(poFreightVnd);
      setQPackagingVnd(poPackagingVnd);
      if (poNote.trim()) {
        setQNote(poNote);
        setQCarrierNote(poNote);
      }
      setShowPlannedBuilder(false);
      setShowQuickBuilderDrawer(true);
      onSwitchInboundMode?.('QUICK_GRN');
    }
  };

  const resolveSkuPayloadMeta = (skuId: string, fallbackCode?: string) => {
    const opt = uniqueSkus.find((s) => s.skuId === skuId);
    const human = formatHumanSkuDisplay(skuId, skuLookupMap, fallbackCode ?? opt?.skuCode);
    const productId = (opt?.productId || human.productId || '').trim() || undefined;
    const productName =
      (opt?.productName || human.productName || '').trim() || undefined;
    return {
      skuCode: (fallbackCode || opt?.skuCode || human.skuCode || '').trim() || undefined,
      productId,
      productName,
    };
  };

  const handleApplyMatrixToDraft = (targetMode: 'PLANNED_PO' | 'QUICK_GRN') => {
    const chosenEntries: Array<{ sku: MergedCatalogSkuOption; qty: number }> =
      [];
    for (const sku of matrixView.cells.values()) {
      const qty = Math.max(
        0,
        Math.floor(Number(matrixQtyBySkuId[sku.skuId]) || 0),
      );
      if (qty > 0) {
        chosenEntries.push({ sku, qty });
      }
    }
    if (chosenEntries.length === 0) {
      setFeedback({
        kind: 'error',
        message:
          'Vui lòng nhập số lượng > 0 vào ít nhất 1 ô Màu × Kích cỡ trước khi thêm vào danh sách đã chọn.',
      });
      return;
    }

    const isManual = showCostData && matrixUnitCostVnd > 0;
    const manualCost = isManual ? Math.round(matrixUnitCostVnd) : 0;

    if (targetMode === 'PLANNED_PO') {
      setPoItems((prev) => {
        const bySku = new Map(
          prev.filter((r) => Boolean(r.skuId)).map((r) => [r.skuId, r]),
        );
        for (const { sku, qty } of chosenEntries) {
          const existing = bySku.get(sku.skuId);
          if (existing) {
            bySku.set(sku.skuId, {
              ...existing,
              orderedQty: existing.orderedQty + qty,
              ...(isManual
                ? {
                    unitCostVnd: manualCost,
                    isManualCost: true,
                    quoteHint: 'Giá thỏa thuận',
                  }
                : {}),
            });
          } else {
            bySku.set(sku.skuId, {
              ...makePoLine(
                sku.skuId,
                sku.skuCode || sku.skuId,
                qty,
                isManual ? manualCost : 0,
              ),
              isManualCost: isManual,
              ...(isManual ? { quoteHint: 'Giá thỏa thuận' } : {}),
            });
          }
        }
        const recalc = recalculateDraftLinesWithProductTierPricing({
          lines: Array.from(bySku.values()),
          getLineQty: (line) => line.orderedQty,
          uniqueSkus,
          skuLookupMap,
          catalogEntryBySkuKey: filteredSupplierCatalog.catalogEntryBySkuKey,
        });
        if (effectivePoSupplierId && !isManual) {
          const unquoted = recalc.lines.filter(
            (l) => !l.isManualCost && l.unitCostVnd === 0,
          );
          if (unquoted.length > 0) {
            void batchHydratePoMoqQuotes(
              effectivePoSupplierId,
              unquoted,
              recalc.totalQtyByProductId,
            );
          }
        }
        return recalc.lines;
      });
    } else {
      setQItems((prev) => {
        const bySku = new Map(
          prev.filter((r) => Boolean(r.skuId)).map((r) => [r.skuId, r]),
        );
        for (const { sku, qty } of chosenEntries) {
          const existing = bySku.get(sku.skuId);
          if (existing) {
            bySku.set(sku.skuId, {
              ...existing,
              acceptedQty: existing.acceptedQty + qty,
              ...(isManual
                ? {
                    unitCostVnd: manualCost,
                    isManualCost: true,
                    quoteHint: 'Giá thỏa thuận',
                  }
                : {}),
            });
          } else {
            bySku.set(sku.skuId, {
              ...makeQuickLine(
                sku.skuId,
                sku.skuCode || sku.skuId,
                qty,
                isManual ? manualCost : 0,
              ),
              isManualCost: isManual,
              ...(isManual ? { quoteHint: 'Giá thỏa thuận' } : {}),
            });
          }
        }
        const recalc = recalculateDraftLinesWithProductTierPricing({
          lines: Array.from(bySku.values()),
          getLineQty: (line) => line.acceptedQty,
          uniqueSkus,
          skuLookupMap,
          catalogEntryBySkuKey: filteredSupplierCatalog.catalogEntryBySkuKey,
        });
        if (effectiveQSupplierId && !isManual) {
          const unquoted = recalc.lines.filter(
            (l) => !l.isManualCost && l.unitCostVnd === 0,
          );
          if (unquoted.length > 0) {
            void batchHydrateQuickQuotes(
              effectiveQSupplierId,
              unquoted,
              recalc.totalQtyByProductId,
            );
          }
        }
        return recalc.lines;
      });
    }

    setMatrixQtyBySkuId({});
    setMatrixUnitCostVnd(0);
    setFeedback(null);
    emitPortalToast({
      kind: 'success',
      message: `Đã thêm ${chosenEntries.length} cỡ (${matrixTotalEnteredQty} chiếc) của "${matrixView.selectedProductName}" vào danh sách đã chọn. Bạn có thể chọn tiếp mẫu khác hoặc kiểm tra bảng tạm tính bên dưới.`,
    });
  };

  const handleQuickCreateSupplier = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    const cleanName = quickSupName.trim();
    if (!cleanName) return;
    setBusyId('quick-create-supplier');
    setFeedback(null);

    quickSupSeqRef.current += 1;
    const derivedCode =
      quickSupCode.trim().toUpperCase() ||
      `NCC-${Date.now().toString().slice(-5)}${quickSupSeqRef.current}`;
    const chosenBank = VN_VIETQR_BANKS.find((b) => b.bin === quickSupBankBin);
    const cleanPhone = quickSupZaloPhone.trim();
    const cleanAccNo = quickSupBankAccNo.trim();
    const cleanHolder = quickSupBankHolder.trim();
    const cleanEmail = quickSupEmail.trim();

    const res = await adminFetch<ExtendedSupplier>(
      '/api/v1/admin/procurement/suppliers',
      {
        method: 'POST',
        body: JSON.stringify({
          code: derivedCode,
          name: cleanName,
          contactEmail: cleanEmail || undefined,
          contactPhone: cleanPhone || undefined,
          zaloPhone: cleanPhone || undefined,
          bankBin: cleanAccNo ? quickSupBankBin : undefined,
          bankName: cleanAccNo ? chosenBank?.name : undefined,
          bankAccountNumber: cleanAccNo || undefined,
          bankAccountNo: cleanAccNo || undefined,
          bankAccountHolder: cleanHolder || undefined,
          leadTimeDays: 7,
          paymentTermsDays: 30,
          isActive: true,
          status: SupplierStatus.ACTIVE,
        }),
      },
    );

    if (!res.ok || !res.data) {
      setBusyId(null);
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể tạo nhanh xưởng / nguồn sỉ mới.',
      });
      return;
    }

    if (cleanPhone || cleanAccNo || cleanHolder) {
      await adminFetch<SupplierKycProfileDTO>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(res.data.id)}/profile`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            supplierTaxType: SupplierTaxType.HOUSEHOLD_WORKSHOP,
            zaloPhone: cleanPhone || null,
            bankBin: cleanAccNo ? quickSupBankBin : null,
            bankName: cleanAccNo ? (chosenBank?.name ?? null) : null,
            bankAccountNo: cleanAccNo || null,
            bankAccountHolder: cleanHolder || null,
          }),
        },
      );
    }

    setBusyId(null);
    setPoSupplierId(res.data.id);
    setQSupplierId(res.data.id);
    setShowQuickSupplierModal(false);
    setQuickSupName('');
    setQuickSupCode('');
    setQuickSupZaloPhone('');
    setQuickSupBankAccNo('');
    setQuickSupBankHolder('');
    setQuickSupEmail('');
    emitPortalToast({
      kind: 'success',
      message: `Đã thêm xưởng "${res.data.name}" (${res.data.code}) và chọn sẵn trên phiếu!`,
    });
    await onRefresh();
  };

  const handlePhotoUpload = async (
    slot: 'quick-carrier' | 'confirm-zalo' | 'revision-proof',
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadingPhotoKey(slot);
    const uploaded = await uploadProcurementPhotoToMinio(
      file,
      MediaAssetType.PAYMENT_ADVICE,
    );
    setUploadingPhotoKey(null);
    if (!uploaded.ok) {
      setFeedback({ kind: 'error', message: uploaded.error });
      return;
    }
    if (slot === 'quick-carrier') setQCarrierPhotoUrl(uploaded.url);
    else if (slot === 'confirm-zalo') setConfirmZaloProofUrl(uploaded.url);
    else setRevProofUrl(uploaded.url);
    emitPortalToast({
      kind: 'success',
      message: `Đã đính kèm ảnh chứng từ "${file.name}".`,
    });
  };

  const submitPlannedPo = async (saveAsDraft: boolean) => {
    const supplierId = effectivePoSupplierId;
    const validLines = poRecalc.lines.filter(
      (it) => it.skuId && it.orderedQty > 0,
    );
    if (!supplierId || validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message:
          'Danh sách sản phẩm đang trống — hãy chọn mẫu ở Bước 1, nhập số lượng cỡ và bấm "+ Thêm vào danh sách đã chọn" trước khi lưu.',
      });
      return;
    }
    const feeParts: string[] = [];
    if (poFreightVnd > 0) {
      feeParts.push(`Cước vận chuyển dự kiến: ${FORMAT_VND(poFreightVnd)}`);
    }
    if (poPackagingVnd > 0) {
      feeParts.push(`Phí bao bì/bốc xếp dự kiến: ${FORMAT_VND(poPackagingVnd)}`);
    }
    const composedNote = [poNote.trim(), ...feeParts]
      .filter(Boolean)
      .join(' · ');

    setBusyId(saveAsDraft ? 'create-po-draft' : 'create-po-sent');
    setFeedback(null);
    const res = await adminFetch<ExtendedPurchaseOrder>(
      '/api/v1/admin/procurement/purchase-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          supplierId,
          warehouseCode: poWarehouseCode,
          expectedDeliveryDate: poExpectedDate,
          depositPaidVnd: Math.max(0, Math.round(Number(poDepositVnd) || 0)),
          note: composedNote || undefined,
          saveAsDraft,
          items: validLines.map((it) => {
            const meta = resolveSkuPayloadMeta(it.skuId, it.skuCode);
            return {
              skuId: it.skuId,
              skuCode: meta.skuCode,
              productId: meta.productId,
              productName: meta.productName,
              orderedQty: Math.max(1, Number(it.orderedQty)),
              unitCostVnd: Math.max(0, Number(it.unitCostVnd)),
            };
          }),
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể lưu đơn đặt xưởng.',
      });
      return;
    }
    const msg = saveAsDraft
      ? `Đã lưu bản nháp ${res.data?.poNumber || 'đơn đặt xưởng'} — bạn có thể kiểm tra lại hoặc tải phiếu Zalo bất cứ lúc nào.`
      : `Đã gửi yêu cầu nhập hàng ${res.data?.poNumber || 'đơn mới'} — sẵn sàng tải phiếu Zalo hoặc kiểm nhận hàng khi giao tới!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setPoItems([]);
    setPoDepositVnd(0);
    setPoFreightVnd(0);
    setPoPackagingVnd(0);
    setMatrixQtyBySkuId({});
    setMatrixUnitCostVnd(0);
    setShowPlannedBuilder(false);
    await onRefresh();
  };

  const handleCreateQuickGrn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supplierId = effectiveQSupplierId;
    const validLines = qRecalc.lines.filter(
      (it) => it.skuId && it.acceptedQty + it.rejectedDefectQty > 0,
    );
    if (!supplierId || validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message:
          'Danh sách sản phẩm đang trống — hãy chọn mẫu ở Bước 1, nhập số lượng cỡ và bấm "+ Thêm vào danh sách đã chọn" trước khi chốt nhập kho.',
      });
      return;
    }
    setBusyId('quick-grn');
    setFeedback(null);
    const res = await adminFetch<{
      purchaseOrder: ExtendedPurchaseOrder;
      goodsReceipt: { grnNumber: string };
      payable: { id: string; balanceDueVnd?: number; amountPayableVnd?: number };
    }>('/api/v1/admin/procurement/quick-grn', {
      method: 'POST',
      body: JSON.stringify({
        supplierId,
        warehouseCode: qWarehouseCode,
        carrierTrackingNote: qCarrierNote.trim() || null,
        carrierReceiptPhotoUrl: qCarrierPhotoUrl.trim() || null,
        depositPaidVnd: Math.max(0, Number(qDepositVnd) || 0),
        freightCostVnd: Math.max(0, Number(qFreightVnd) || 0),
        packagingCostVnd: Math.max(0, Number(qPackagingVnd) || 0),
        note: qNote.trim() || undefined,
        items: validLines.map((it) => {
          const meta = resolveSkuPayloadMeta(it.skuId, it.skuCode);
          return {
            skuId: it.skuId,
            skuCode: meta.skuCode,
            productId: meta.productId,
            productName: meta.productName,
            acceptedQty: Math.max(0, Number(it.acceptedQty) || 0),
            rejectedDefectQty: Math.max(0, Number(it.rejectedDefectQty) || 0),
            unitCostVnd: Math.max(0, Number(it.unitCostVnd) || 0),
            batchCode: it.batchCode.trim() || undefined,
            defectReasonCode: it.defectReasonCode.trim() || null,
          };
        }),
      }),
    });
    setBusyId(null);
    if (!res.ok || !res.data) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Nhập kho trực tiếp 1 bước chưa thành công.',
      });
      return;
    }
    const createdPo = res.data.purchaseOrder;
    const createdGrn = res.data.goodsReceipt;
    const due =
      res.data.payable?.balanceDueVnd ??
      res.data.payable?.amountPayableVnd ??
      0;
    setLastQuickGrnSuccess({
      poId: createdPo.id,
      poNumber: createdPo.poNumber,
      grnNumber: createdGrn.grnNumber,
      balanceDueVnd: due,
    });
    const msg = `Đã cộng tồn kho ngay cho lô ${createdGrn.grnNumber} (${createdPo.poNumber}) tại ${formatFriendlyWarehouseName(qWarehouseCode, warehouses)}!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setQItems([]);
    setQDepositVnd(0);
    setQFreightVnd(0);
    setQPackagingVnd(0);
    setQCarrierPhotoUrl('');
    setMatrixQtyBySkuId({});
    setMatrixUnitCostVnd(0);
    setShowQuickBuilderDrawer(false);
    await onRefresh();
  };

  const handleDownloadZaloSheet = async (
    po: ExtendedPurchaseOrder,
    format: ZaloDocumentFormat = 'pdf',
  ) => {
    const busyToken = format === 'png' ? `zalo-png-${po.id}` : `zalo-${po.id}`;
    setBusyId(busyToken);
    const res = await adminFetchBlob(
      buildPoZaloSheetUrl(po.id, format),
      format === 'png'
        ? { headers: { Accept: 'image/png, application/octet-stream, */*' } }
        : {},
    );
    setBusyId(null);
    if (!res.ok || !res.data) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          (format === 'png'
            ? 'Không thể tải Ảnh PNG Phiếu Đặt Hàng Zalo.'
            : 'Không thể tải Phiếu Đặt Hàng Zalo PDF.'),
      });
      return;
    }
    triggerBlobDownload(
      res.data,
      buildPoZaloDownloadFilename(po.poNumber, format, 'panel'),
    );
    emitPortalToast({
      kind: 'success',
      message:
        format === 'png'
          ? `Đã tải Ảnh PNG Phiếu Đặt Hàng ${po.poNumber} — sẵn sàng gửi thẳng nhóm Zalo xưởng.`
          : `Đã tải Phiếu Đặt Hàng PDF ${po.poNumber} — sẵn sàng gửi nhóm Zalo xưởng.`,
    });
  };

  const handleMarkSentZalo = async (po: ExtendedPurchaseOrder) => {
    setBusyId(`sent-${po.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/mark-sent-zalo`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Không thể cập nhật trạng thái Đã gửi Zalo xưởng.',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã đánh dấu ${po.poNumber} là Đã gửi Zalo xưởng — khi hàng về có thể bấm Kiểm nhận ngay!`,
    });
    await onRefresh();
  };

  const openConfirmModal = (po: ExtendedPurchaseOrder) => {
    setConfirmingPo(po);
    setConfirmDeliveryDate(
      po.confirmedDeliveryDate || po.expectedDeliveryDate || '',
    );
    setConfirmZaloProofUrl(po.zaloConfirmProofUrl || '');
    setConfirmCarrierNote(po.carrierTrackingNote || '');
    setConfirmDepositVnd(po.depositPaidVnd ?? 0);
    setConfirmNote(po.supplierNote || 'Chủ xưởng đã chốt lịch giao qua Zalo');
  };

  const handleConfirmPoSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!confirmingPo) return;
    setBusyId(`confirm-${confirmingPo.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(confirmingPo.id)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify({
          confirmedDeliveryDate: confirmDeliveryDate || undefined,
          zaloConfirmProofUrl: confirmZaloProofUrl.trim() || null,
          carrierTrackingNote: confirmCarrierNote.trim() || null,
          depositPaidVnd: Math.max(0, Number(confirmDepositVnd) || 0),
          note: confirmNote.trim() || undefined,
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể lưu thông tin chốt ngày giao & cọc.',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã lưu lịch hẹn giao & tiền đặt cọc cho đơn ${confirmingPo.poNumber}.`,
    });
    setConfirmingPo(null);
    await onRefresh();
  };

  const handleCancelPoSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!cancellingPo || !cancelReason.trim()) return;
    setBusyId(`cancel-${cancellingPo.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(cancellingPo.id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: cancelReason.trim() }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể hủy đơn đặt xưởng này.',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã hủy đơn đặt xưởng ${cancellingPo.poNumber}.`,
    });
    setCancellingPo(null);
    await onRefresh();
  };

  const openRevisionDrawer = async (po: ExtendedPurchaseOrder) => {
    setRevisionPo(po);
    setRevReason('');
    setRevProofUrl('');
    setRevDeliveryDate(po.expectedDeliveryDate || '');
    setRevDepositVnd(po.depositPaidVnd ?? 0);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/revisions`,
    );
    if (res.ok) {
      setRevisions(extractList<PoRevisionDTO>(res.data, ['items', 'revisions']));
    } else {
      setRevisions([]);
    }
  };

  const handleSubmitInternalRevision = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!revisionPo || !revReason.trim()) return;
    setBusyId(`rev-${revisionPo.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(revisionPo.id)}/internal-revision`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: revReason.trim(),
          proofUrl: revProofUrl.trim() || null,
          expectedDeliveryDate: revDeliveryDate || undefined,
          depositPaidVnd: Math.max(0, Number(revDepositVnd) || 0),
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể lưu lịch sử điều chỉnh đơn.',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã lưu cập nhật lịch giao / tiền cọc cho đơn ${revisionPo.poNumber}.`,
    });
    await openRevisionDrawer(revisionPo);
    await onRefresh();
  };

  const poEstimatedGrandTotalVnd =
    poRecalc.merchandiseSubtotalVnd + poFreightVnd + poPackagingVnd;
  const qEstimatedGrandTotalVnd =
    qRecalc.merchandiseSubtotalVnd + qFreightVnd + qPackagingVnd;

  const poCartPag = usePagination(poRecalc.lines, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
    resetDeps: [effectivePoSupplierId],
  });
  const qCartPag = usePagination(qRecalc.lines, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
    resetDeps: [effectiveQSupplierId],
  });

  // Recent DIRECT_GRN orders for Tab 1
  const filteredDirectOrders = useMemo(() => {
    const q = directSearchQuery.trim().toLowerCase();
    return purchaseOrders.filter((po) => {
      if ((po.inboundMode ?? InboundMode.PLANNED_PO) !== InboundMode.DIRECT_GRN) {
        return false;
      }
      if (!q) return true;
      const sup = supplierMap.get(po.supplierId);
      const friendlyWh = formatFriendlyWarehouseName(po.warehouseCode, warehouses);
      return [
        po.poNumber,
        po.supplierName ?? '',
        sup?.name ?? '',
        po.warehouseCode,
        friendlyWh,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [purchaseOrders, directSearchQuery, supplierMap, warehouses]);

  // Planned / Unified PO & Direct Intake list for Table-First view
  const plannedBaseOrders = useMemo(
    () =>
      purchaseOrders.filter((po) =>
        isPlannedOnly && !includeDirectOrdersInTable
          ? (po.inboundMode ?? InboundMode.PLANNED_PO) !== InboundMode.DIRECT_GRN
          : true,
      ),
    [purchaseOrders, isPlannedOnly, includeDirectOrdersInTable],
  );

  const filteredPos = useMemo(() => {
    const q = poSearchQuery.trim().toLowerCase();
    return plannedBaseOrders.filter((po) => {
      const canon = resolvePoCanonicalStatus(po);
      if (poStatusFilter !== 'ALL' && canon !== poStatusFilter) {
        return false;
      }
      if (q) {
        const sup = supplierMap.get(po.supplierId);
        const friendlyWh = formatFriendlyWarehouseName(
          po.warehouseCode,
          warehouses,
        );
        const hay = [
          po.poNumber,
          po.supplierName ?? '',
          sup?.name ?? '',
          po.warehouseCode,
          friendlyWh,
          canon,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [plannedBaseOrders, poStatusFilter, poSearchQuery, supplierMap, warehouses]);

  const directPag = usePagination(filteredDirectOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [filteredDirectOrders.length, directSearchQuery],
  });
  const poPag = usePagination(filteredPos, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [filteredPos.length, poStatusFilter, poSearchQuery],
  });
  const revisionsPag = usePagination(revisions, {
    defaultPageSize: 10,
    resetDeps: [revisionPo?.id],
  });

  const renderInboundModeSwitcher = (
    currentMode: 'PLANNED_PO' | 'QUICK_GRN',
  ) => (
    <div
      data-testid="inbound-drawer-mode-switcher"
      className="grid gap-2 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-1.5 sm:grid-cols-2"
    >
      <button
        type="button"
        data-testid="mode-pill-planned-po"
        aria-pressed={currentMode === 'PLANNED_PO'}
        onClick={() => switchInboundDrawerMode('PLANNED_PO')}
        className={`rounded-xl px-3.5 py-2 text-left text-xs font-semibold transition-all ${
          currentMode === 'PLANNED_PO'
            ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
            : 'text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface)] hover:text-[var(--adm-text)]'
        }`}
      >
        1. Gửi yêu cầu đặt nhập hàng (Tạm tính · Chưa cộng tồn)
      </button>
      <button
        type="button"
        data-testid="mode-pill-quick-grn"
        aria-pressed={currentMode === 'QUICK_GRN'}
        onClick={() => switchInboundDrawerMode('QUICK_GRN')}
        className={`rounded-xl px-3.5 py-2 text-left text-xs font-semibold transition-all ${
          currentMode === 'QUICK_GRN'
            ? 'bg-[#15803D] text-white shadow-xs'
            : 'text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface)] hover:text-[var(--adm-text)]'
        }`}
      >
        2. Hàng đã về kho (Nhập thẳng · Cộng tồn ngay)
      </button>
    </div>
  );

  const applyMatrixQuickFill = (delta: number | 'RESET') => {
    if (delta === 'RESET') {
      setMatrixQtyBySkuId({});
      return;
    }
    setMatrixQtyBySkuId((prev) => {
      const next = { ...prev };
      for (const sku of matrixView.cells.values()) {
        const cur = Math.max(0, Math.floor(Number(next[sku.skuId]) || 0));
        next[sku.skuId] = cur + delta;
      }
      return next;
    });
  };

  const renderColorSizeMatrixBlock = (
    targetMode: 'PLANNED_PO' | 'QUICK_GRN',
  ) => {
    const targetWh =
      targetMode === 'QUICK_GRN' ? qWarehouseCode : poWarehouseCode;
    const friendlyWh = formatFriendlyWarehouseName(targetWh, warehouses);
    const activeRecalc = targetMode === 'QUICK_GRN' ? qRecalc : poRecalc;
    const selectedActiveProd = supplierProducts.find(
      (p) => p.productId === matrixView.selectedProductId,
    );
    const alreadyInCartForActiveModel = matrixView.selectedProductId
      ? (activeRecalc.totalQtyByProductId.get(matrixView.selectedProductId) ?? 0)
      : 0;
    const combinedActiveModelQty =
      alreadyInCartForActiveModel + matrixTotalEnteredQty;
    const previewTier = selectedActiveProd
      ? resolveSupplierTierUnitCostVnd(
          {
            baseUnitCostVnd: selectedActiveProd.baseUnitCostVnd,
            priceTiers: selectedActiveProd.priceTiers,
          },
          Math.max(1, combinedActiveModelQty),
        )
      : { unitCostVnd: 0, matchedTierMinQty: null };
    const isManualOverride = showCostData && matrixUnitCostVnd > 0;
    const previewUnitCostVnd = isManualOverride
      ? Math.round(matrixUnitCostVnd)
      : previewTier.unitCostVnd;
    const previewSubtotalVnd = matrixTotalEnteredQty * previewUnitCostVnd;
    const activeMoq = selectedActiveProd?.moq ?? 0;

    return (
      <div
        data-testid="po-color-size-matrix"
        className="space-y-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3.5 text-xs"
      >
        <div>
          <p className="font-semibold text-[var(--adm-text)]">
            Bước 1: Chọn mẫu sản phẩm của xưởng &amp; nhập số lượng theo Màu × Kích cỡ
          </p>
          <p className="text-[11px] text-[var(--adm-text-muted)]">
            Bấm chọn thẻ mẫu quần áo bên dưới → điền số lượng các cỡ S / M / L / XL → bấm nút{' '}
            <strong>+ Thêm vào danh sách đã chọn</strong> ở cuối bảng kích cỡ (tồn kho hiển thị theo{' '}
            <strong>{friendlyWh}</strong>).
          </p>
        </div>

        {/* Visual Supplier Product Picker (Strictly Filtered to Active Workshop's Non-Archived Catalog) */}
        <div
          data-testid="supplier-visual-product-picker"
          className="space-y-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-[var(--adm-text)]">
                Danh mục mẫu xưởng cung cấp ({supplierProducts.length} mẫu ·{' '}
                {supplierSkus.length} SKU)
              </p>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Chỉ hiển thị các mẫu đang hợp tác với xưởng đã chọn — bậc giá sỉ tính gộp tổng số chiếc của cùng 1 mẫu trên mọi màu và kích cỡ.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <SearchIcon
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--adm-text-muted)]"
                />
                <input
                  type="search"
                  data-testid="supplier-product-picker-search"
                  value={supplierPickerSearch}
                  onChange={(e) => setSupplierPickerSearch(e.target.value)}
                  placeholder="Tìm tên mẫu, mã SKU của xưởng này..."
                  className="w-64 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] py-1.5 pr-3 pl-8 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />
              </div>

              <button
                type="button"
                data-testid="btn-open-assign-product-to-supplier"
                onClick={() => setAssignDrawerOpen(true)}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
              >
                <PlusIcon size={12} />
                Gán thêm mẫu có sẵn cho xưởng này
              </button>
            </div>
          </div>

          {pickerPag.paginatedItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
              {loadingSupplierCatalog
                ? 'Đang tải danh mục mẫu của xưởng...'
                : 'Xưởng này chưa có mẫu sản phẩm nào khớp tìm kiếm. Bạn có thể bấm "Gán thêm mẫu có sẵn cho xưởng này" để thêm ngay.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
              {pickerPag.paginatedItems.map((prod) => {
                const isSelected =
                  prod.productId === matrixView.selectedProductId;
                const inCartQty =
                  activeRecalc.totalQtyByProductId.get(prod.productId) ?? 0;
                const bulkDiscountTier =
                  prod.priceTiers.find(
                    (t) =>
                      t.minQty > prod.moq &&
                      t.unitCostVnd < prod.baseUnitCostVnd,
                  ) ?? prod.priceTiers.find((t) => t.minQty > prod.moq);
                return (
                  <button
                    key={prod.productId}
                    type="button"
                    data-testid={`supplier-product-card-${prod.productId}`}
                    onClick={() => {
                      setMatrixProductId(prod.productId);
                      setMatrixQtyBySkuId({});
                      setMatrixUnitCostVnd(0);
                      requestAnimationFrame(() =>
                        scrollMatrixInputIntoContainer(),
                      );
                    }}
                    className={`flex flex-col justify-between rounded-xl border p-2.5 text-left transition-all ${
                      isSelected
                        ? darkMode
                          ? 'border-emerald-400 bg-[#17181C] ring-1 ring-emerald-400/70'
                          : 'border-[#111111] bg-[var(--adm-surface)] ring-1 ring-[#111111]'
                        : inCartQty > 0
                          ? 'border-[#10B981]/55 bg-[var(--adm-surface)] hover:border-[#15803D]'
                          : 'border-[var(--adm-border)] bg-[var(--adm-surface)] hover:border-[var(--adm-border-strong)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <SkuVisualCell
                          compact
                          skuId={prod.primarySkuId}
                          skuCode={prod.primarySkuCode}
                          skuLookupMap={skuLookupMap}
                        />
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        {inCartQty > 0 ? (
                          <span
                            data-testid={`supplier-card-selected-qty-${prod.productId}`}
                            className="whitespace-nowrap rounded-full border border-[#10B981]/45 bg-[#10B981]/15 px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums text-[#15803D] dark:text-emerald-300"
                          >
                            Đã chọn {inCartQty} chiếc
                          </span>
                        ) : null}
                        {prod.productStatus === 'DRAFT' ? (
                          <span className="whitespace-nowrap rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-300">
                            Bản nháp mới
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--adm-border)] pt-2 text-[10.5px] tabular-nums">
                      <span className="text-[var(--adm-text-muted)]">
                        {prod.colorCount} màu · {prod.sizeCount} cỡ (
                        {prod.skuCount} SKU) · MOQ {prod.moq} · Giao ~
                        {prod.leadTimeDays} ngày
                      </span>
                      {showCostData && prod.baseUnitCostVnd > 0 ? (
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">
                          {FORMAT_VND(prod.baseUnitCostVnd)}
                          {bulkDiscountTier
                            ? ` · ≥${bulkDiscountTier.minQty}c: ${FORMAT_VND(bulkDiscountTier.unitCostVnd)}`
                            : ''}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <PaginationBar
            compact
            page={pickerPag.page}
            pageSize={pickerPag.pageSize}
            totalItems={pickerPag.totalItems}
            onPageChange={pickerPag.setPage}
            onPageSizeChange={pickerPag.setPageSize}
            pageSizeOptions={pickerPag.pageSizeOptions}
            itemLabel="mẫu"
          />
        </div>

        {/* Active Model Size Matrix Box */}
        <div ref={matrixInputSectionRef} className="space-y-2.5">
          <div
            className={`grid gap-2.5 ${showCostData ? 'md:grid-cols-3' : 'md:grid-cols-1'}`}
          >
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs ${showCostData ? 'md:col-span-2' : ''}`}
            >
              <div className="min-w-0">
                <span className="text-[10.5px] text-[var(--adm-text-muted)]">
                  Mẫu đang chọn điền bảng Màu × Kích cỡ
                </span>
                <p
                  title={matrixView.selectedProductName}
                  className="mt-0.5 line-clamp-1 font-semibold text-[var(--adm-text)]"
                >
                  {matrixView.selectedProductName ||
                    'Chưa chọn mẫu sản phẩm của xưởng'}
                </p>
              </div>
              {alreadyInCartForActiveModel > 0 ? (
                <span className="whitespace-nowrap rounded-full border border-[#10B981]/45 bg-[#10B981]/15 px-2.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-[#15803D] dark:text-emerald-300">
                  Đã có trong danh sách: {alreadyInCartForActiveModel} chiếc
                </span>
              ) : null}
            </div>

            {showCostData ? (
              <label className="text-[11px] text-[var(--adm-text-muted)]">
                <span className="flex items-center justify-between gap-1">
                  <span>Giá thỏa thuận ghi đè (0₫ = giá sỉ xưởng)</span>
                  {matrixUnitCostVnd > 0 ? (
                    <button
                      type="button"
                      onClick={() => setMatrixUnitCostVnd(0)}
                      className="font-semibold text-[#15803D] hover:underline"
                    >
                      Đặt về 0₫
                    </button>
                  ) : null}
                </span>
                <input
                  type="number"
                  min={0}
                  data-testid="matrix-override-unit-cost-input"
                  value={matrixUnitCostVnd}
                  onChange={(e) =>
                    setMatrixUnitCostVnd(
                      Math.max(0, Number(e.target.value) || 0),
                    )
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                />
              </label>
            ) : null}
          </div>

          {matrixView.colors.length > 0 && matrixView.sizes.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                  Điền nhanh số lượng đồng đều cho tất cả kích cỡ của mẫu này:
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="matrix-quick-fill-plus-5"
                    onClick={() => applyMatrixQuickFill(5)}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
                  >
                    +5 mỗi size
                  </button>
                  <button
                    type="button"
                    data-testid="matrix-quick-fill-plus-10"
                    onClick={() => applyMatrixQuickFill(10)}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
                  >
                    +10 mỗi size
                  </button>
                  <button
                    type="button"
                    data-testid="matrix-quick-fill-reset"
                    onClick={() => applyMatrixQuickFill('RESET')}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]"
                  >
                    Đặt lại 0
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                    <tr>
                      <th className="whitespace-nowrap px-3 py-2">
                        Màu sắc \ Kích cỡ
                      </th>
                      {matrixView.sizes.map((sz) => (
                        <th
                          key={sz}
                          className="whitespace-nowrap px-3 py-2 text-center font-mono"
                        >
                          Size {sz}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {matrixView.colors.map((color) => (
                      <tr key={color}>
                        <td className="whitespace-nowrap px-3 py-2 font-medium text-[var(--adm-text)]">
                          {color}
                        </td>
                        {matrixView.sizes.map((sz) => {
                          const cellSku = matrixView.cells.get(
                            `${color}:::${sz}`,
                          );
                          if (!cellSku) {
                            return (
                              <td
                                key={sz}
                                className="whitespace-nowrap px-3 py-2 text-center text-[var(--adm-text-muted)]"
                              >
                                —
                              </td>
                            );
                          }
                          const val = matrixQtyBySkuId[cellSku.skuId] ?? 0;
                          const whQty = getSkuWarehouseAvailableQty(
                            perWarehouseAvailMap,
                            targetWh,
                            cellSku.skuId,
                            cellSku.skuCode,
                          );
                          return (
                            <td
                              key={sz}
                              className="whitespace-nowrap px-2.5 py-2 text-center"
                            >
                              <input
                                type="number"
                                min={0}
                                data-testid={`matrix-qty-${cellSku.skuCode || cellSku.skuId}`}
                                value={val === 0 ? '' : val}
                                placeholder="0"
                                onChange={(e) => {
                                  const next = Math.max(
                                    0,
                                    Math.floor(Number(e.target.value) || 0),
                                  );
                                  setMatrixQtyBySkuId((prev) => ({
                                    ...prev,
                                    [cellSku.skuId]: next,
                                  }));
                                }}
                                className="w-20 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-center font-mono text-xs tabular-nums text-[var(--adm-text)]"
                              />
                              <p
                                title={`${cellSku.skuCode} · ${friendlyWh}`}
                                className="mt-0.5 font-mono text-[10px] tabular-nums text-[var(--adm-text-muted)]"
                              >
                                Tồn kho nhận: {whQty}
                              </p>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}

          {/* Prominent Below-Matrix Add-to-Cart Footer Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3">
            <div className="space-y-1">
              <p className="font-mono text-xs font-semibold tabular-nums text-[var(--adm-text)]">
                {showCostData
                  ? `Đang nhập mẫu này: ${matrixEnteredSizeCount} cỡ · ${matrixTotalEnteredQty} chiếc × ${FORMAT_VND(previewUnitCostVnd)} = ${FORMAT_VND(previewSubtotalVnd)}`
                  : `Đang nhập mẫu này: ${matrixEnteredSizeCount} cỡ · ${matrixTotalEnteredQty} chiếc`}
                {alreadyInCartForActiveModel > 0 && matrixTotalEnteredQty > 0
                  ? ` (gộp ${alreadyInCartForActiveModel} chiếc đã chọn = ${combinedActiveModelQty} chiếc)`
                  : ''}
              </p>
              {combinedActiveModelQty > 0 &&
              activeMoq > 0 &&
              combinedActiveModelQty < activeMoq ? (
                <p className="text-[11px] font-medium text-[#B45309] dark:text-amber-300">
                  Tổng mẫu này đang dưới định mức tối thiểu MOQ {activeMoq} chiếc của xưởng (hiện có {combinedActiveModelQty} chiếc — vẫn có thể thêm tạm tính).
                </p>
              ) : combinedActiveModelQty > 0 &&
                !isManualOverride &&
                previewTier.matchedTierMinQty !== null ? (
                <p className="text-[11px] font-semibold text-[#15803D] dark:text-emerald-300">
                  Đã đạt mốc giá sỉ ≥{previewTier.matchedTierMinQty} chiếc cho cả mẫu ({combinedActiveModelQty} chiếc)
                  {showCostData &&
                  selectedActiveProd &&
                  selectedActiveProd.baseUnitCostVnd > previewTier.unitCostVnd &&
                  matrixTotalEnteredQty > 0
                    ? ` · tiết kiệm ${FORMAT_VND((selectedActiveProd.baseUnitCostVnd - previewTier.unitCostVnd) * matrixTotalEnteredQty)}`
                    : ''}
                  .
                </p>
              ) : (
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Sau khi thêm mẫu này, bạn có thể bấm chọn tiếp thẻ mẫu khác phía trên để gộp nhiều sản phẩm vào cùng một đơn.
                </p>
              )}
            </div>

            <button
              type="button"
              data-testid="apply-po-color-size-matrix-btn"
              onClick={() => handleApplyMatrixToDraft(targetMode)}
              className={`whitespace-nowrap rounded-full px-4 py-2 text-xs font-semibold transition-all ${
                matrixTotalEnteredQty > 0
                  ? 'bg-[#15803D] text-white shadow-xs hover:bg-[#166534]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              {matrixTotalEnteredQty > 0
                ? showCostData
                  ? `+ Thêm vào danh sách đã chọn (${matrixTotalEnteredQty} chiếc · Tạm tính ${FORMAT_VND(previewSubtotalVnd)})`
                  : `+ Thêm vào danh sách đã chọn (${matrixTotalEnteredQty} chiếc)`
                : '+ Thêm vào danh sách đã chọn (0 chiếc)'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderSelectedCartAndCostSummary = (
    targetMode: 'PLANNED_PO' | 'QUICK_GRN',
  ) => {
    const isQuick = targetMode === 'QUICK_GRN';
    const recalc = isQuick ? qRecalc : poRecalc;
    const cartPag = isQuick ? qCartPag : poCartPag;
    const targetWh = isQuick ? qWarehouseCode : poWarehouseCode;
    const freightVnd = isQuick ? qFreightVnd : poFreightVnd;
    const packagingVnd = isQuick ? qPackagingVnd : poPackagingVnd;
    const depositVnd = isQuick ? qDepositVnd : poDepositVnd;
    const noteVal = isQuick ? qNote || qCarrierNote : poNote;
    const estimatedGrandTotalVnd =
      recalc.merchandiseSubtotalVnd + freightVnd + packagingVnd;
    const remainingDueVnd = Math.max(0, estimatedGrandTotalVnd - depositVnd);
    const totalDefectUnits = isQuick
      ? qRecalc.lines.reduce((s, l) => s + (l.rejectedDefectQty || 0), 0)
      : 0;

    const updateCartLineQty = (rowId: string, nextRawQty: number) => {
      if (isQuick) {
        const clamped = Math.max(0, Math.floor(Number(nextRawQty) || 0));
        setQItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.map((r) =>
              r.rowId === rowId ? { ...r, acceptedQty: clamped } : r,
            ),
            getLineQty: (line) => line.acceptedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: qCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      } else {
        const clamped = Math.max(1, Math.floor(Number(nextRawQty) || 1));
        setPoItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.map((r) =>
              r.rowId === rowId ? { ...r, orderedQty: clamped } : r,
            ),
            getLineQty: (line) => line.orderedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: poCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      }
    };

    const updateCartLineManualCost = (
      rowId: string,
      nextUnitCostVnd: number,
      manual: boolean,
    ) => {
      const cleanCost = Math.max(0, Math.round(Number(nextUnitCostVnd) || 0));
      if (isQuick) {
        setQItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.map((r) =>
              r.rowId === rowId
                ? {
                    ...r,
                    unitCostVnd: cleanCost,
                    isManualCost: manual,
                    quoteHint: manual ? 'Giá thỏa thuận' : undefined,
                  }
                : r,
            ),
            getLineQty: (line) => line.acceptedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: qCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      } else {
        setPoItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.map((r) =>
              r.rowId === rowId
                ? {
                    ...r,
                    unitCostVnd: cleanCost,
                    isManualCost: manual,
                    quoteHint: manual ? 'Giá thỏa thuận' : undefined,
                  }
                : r,
            ),
            getLineQty: (line) => line.orderedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: poCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      }
    };

    const removeCartLine = (rowId: string) => {
      if (isQuick) {
        setQItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.filter((r) => r.rowId !== rowId),
            getLineQty: (line) => line.acceptedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: qCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      } else {
        setPoItems((prev) =>
          recalculateDraftLinesWithProductTierPricing({
            lines: prev.filter((r) => r.rowId !== rowId),
            getLineQty: (line) => line.orderedQty,
            uniqueSkus,
            skuLookupMap,
            catalogEntryBySkuKey: poCatalogFiltered.catalogEntryBySkuKey,
          }).lines,
        );
      }
    };

    const clearAllCartLines = () => {
      if (isQuick) {
        setQItems([]);
      } else {
        setPoItems([]);
      }
      setMatrixQtyBySkuId({});
      setMatrixUnitCostVnd(0);
    };

    return (
      <div className="space-y-4">
        {/* Step 2: Clean Paginated Selected-Products Cart */}
        <div className="space-y-2.5 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-semibold text-[var(--adm-text)]">
                Bước 2: Danh sách sản phẩm đã chọn nhập (
                {recalc.distinctModelCount} mẫu · {recalc.lines.length} dòng
                Size · {recalc.totalUnits} chiếc)
              </p>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Tăng/giảm số lượng hoặc xóa dòng bất kỳ — đơn giá sỉ tự động
                tính lại ngay theo tổng số chiếc của từng mẫu sản phẩm.
              </p>
            </div>
            {recalc.lines.length > 0 ? (
              <button
                type="button"
                data-testid="btn-clear-all-selected-inbound"
                onClick={clearAllCartLines}
                className="whitespace-nowrap rounded-full border border-[#EF4444]/35 bg-[#EF4444]/10 px-3 py-1.5 text-[11px] font-semibold text-[#C81E1E] hover:bg-[#EF4444]/20"
              >
                Xóa tất cả chọn lại
              </button>
            ) : null}
          </div>

          {recalc.lines.length === 0 ? (
            <div
              data-testid="inbound-selected-cart-empty"
              className="rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]"
            >
              <p className="font-semibold text-[var(--adm-text)]">
                Chưa có sản phẩm nào trong danh sách đã chọn
              </p>
              <p className="mt-1">
                Hãy bấm chọn thẻ mẫu sản phẩm ở Bước 1 phía trên, điền số lượng
                các kích cỡ cần nhập rồi bấm{' '}
                <strong>+ Thêm vào danh sách đã chọn</strong>. Bạn có thể gộp
                nhiều mẫu khác nhau của cùng xưởng vào một lô nhập.
              </p>
            </div>
          ) : (
            <>
              <div
                data-testid="inbound-selected-cart-table"
                className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]"
              >
                <table className="w-full min-w-[680px] text-left text-xs">
                  <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                    <tr>
                      <th className="py-2 pr-3 pl-3">
                        Sản phẩm · Màu · Kích cỡ
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2">
                        Số lượng nhập
                      </th>
                      {isQuick ? (
                        <th className="whitespace-nowrap px-2.5 py-2 text-[#C81E1E]">
                          SL lỗi tách riêng
                        </th>
                      ) : null}
                      <th className="whitespace-nowrap px-2.5 py-2">
                        Đơn giá nhập (VND)
                      </th>
                      <th className="whitespace-nowrap px-2.5 py-2 text-right">
                        Thành tiền
                      </th>
                      <th className="whitespace-nowrap py-2 pr-3 pl-2 text-right">
                        Thao tác
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {cartPag.paginatedItems.map((line) => {
                      const qty = isQuick
                        ? (line as QuickGrnLine).acceptedQty
                        : (line as PoDraftLine).orderedQty;
                      const whAvail = getSkuWarehouseAvailableQty(
                        perWarehouseAvailMap,
                        targetWh,
                        line.skuId,
                        line.skuCode,
                      );
                      const lineTotalVnd = qty * line.unitCostVnd;
                      const badgeLabel = line.isManualCost
                        ? 'Giá thỏa thuận'
                        : line.matchedTierMinQty
                          ? `Giá sỉ ≥${line.matchedTierMinQty}c`
                          : 'Giá sỉ cơ bản';
                      return (
                        <tr
                          key={line.rowId}
                          className="hover:bg-[var(--adm-surface-subtle)]/60"
                        >
                          <td className="py-2.5 pr-3 pl-3">
                            <SkuVisualCell
                              compact
                              skuId={line.skuId}
                              skuCode={line.skuCode}
                              skuLookupMap={skuLookupMap}
                              subtitleExtra={
                                <span className="whitespace-nowrap rounded-full bg-[var(--adm-surface-subtle)] px-1.5 py-0 font-mono text-[10px] font-medium tabular-nums text-[var(--adm-text)]">
                                  Tồn tại kho nhận: {whAvail}
                                </span>
                              }
                            />
                          </td>

                          <td className="whitespace-nowrap px-2.5 py-2.5 tabular-nums">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                aria-label={`Giảm số lượng ${line.skuCode || line.skuId}`}
                                onClick={() =>
                                  updateCartLineQty(
                                    line.rowId,
                                    qty - 1,
                                  )
                                }
                                className="h-7 w-7 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] font-mono text-xs font-bold text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
                              >
                                −
                              </button>
                              <input
                                type="number"
                                min={isQuick ? 0 : 1}
                                aria-label={`Số lượng nhập ${line.skuCode || line.skuId}`}
                                value={qty}
                                onChange={(e) =>
                                  updateCartLineQty(
                                    line.rowId,
                                    Number(e.target.value) || 0,
                                  )
                                }
                                className="w-16 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-center font-mono text-xs tabular-nums text-[var(--adm-text)]"
                              />
                              <button
                                type="button"
                                aria-label={`Tăng số lượng ${line.skuCode || line.skuId}`}
                                onClick={() =>
                                  updateCartLineQty(line.rowId, qty + 1)
                                }
                                className="h-7 w-7 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] font-mono text-xs font-bold text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
                              >
                                +
                              </button>
                            </div>
                          </td>

                          {isQuick ? (
                            <td className="whitespace-nowrap px-2.5 py-2.5 tabular-nums">
                              <input
                                type="number"
                                min={0}
                                aria-label={`Số lượng lỗi ${line.skuCode || line.skuId}`}
                                value={(line as QuickGrnLine).rejectedDefectQty}
                                onChange={(e) => {
                                  const nextDef = Math.max(
                                    0,
                                    Math.floor(Number(e.target.value) || 0),
                                  );
                                  setQItems((prev) =>
                                    prev.map((r) =>
                                      r.rowId === line.rowId
                                        ? { ...r, rejectedDefectQty: nextDef }
                                        : r,
                                    ),
                                  );
                                }}
                                className="w-16 rounded-lg border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-2 py-1 text-center font-mono text-xs tabular-nums text-[var(--adm-text)]"
                              />
                            </td>
                          ) : null}

                          <td className="whitespace-nowrap px-2.5 py-2.5 tabular-nums">
                            {showCostData ? (
                              <div className="space-y-1">
                                <input
                                  type="number"
                                  min={0}
                                  aria-label={`Đơn giá nhập ${line.skuCode || line.skuId}`}
                                  value={line.unitCostVnd}
                                  onChange={(e) =>
                                    updateCartLineManualCost(
                                      line.rowId,
                                      Number(e.target.value) || 0,
                                      true,
                                    )
                                  }
                                  className="w-28 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                                />
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                      line.isManualCost
                                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                        : line.matchedTierMinQty
                                          ? 'border-[#10B981]/45 bg-[#10B981]/15 text-[#15803D] dark:text-emerald-300'
                                          : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                    }`}
                                  >
                                    {badgeLabel}
                                  </span>
                                  {line.isManualCost ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCartLineManualCost(
                                          line.rowId,
                                          0,
                                          false,
                                        )
                                      }
                                      className="text-[10px] font-semibold text-[#15803D] hover:underline"
                                    >
                                      Tự tính lại
                                    </button>
                                  ) : null}
                                </div>
                              </div>
                            ) : (
                              <span className="text-[11px] text-[var(--adm-text-muted)]">
                                Ẩn theo phân quyền
                              </span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-2.5 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                            {showCostData ? FORMAT_VND(lineTotalVnd) : '—'}
                          </td>

                          <td className="whitespace-nowrap py-2.5 pr-3 pl-2 text-right">
                            <button
                              type="button"
                              data-testid={`btn-remove-inbound-line-${line.skuCode || line.skuId}`}
                              onClick={() => removeCartLine(line.rowId)}
                              className="rounded-lg px-2.5 py-1 text-xs font-semibold text-[#C81E1E] hover:bg-[#EF4444]/15"
                            >
                              Xóa
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <PaginationBar
                compact
                page={cartPag.page}
                pageSize={cartPag.pageSize}
                totalItems={cartPag.totalItems}
                onPageChange={cartPag.setPage}
                onPageSizeChange={cartPag.setPageSize}
                pageSizeOptions={cartPag.pageSizeOptions}
                itemLabel="dòng kích cỡ"
              />
            </>
          )}
        </div>

        {/* 2-Column Auxiliary Costs & Transparent Estimated Cost Summary */}
        <div className="grid gap-3.5 lg:grid-cols-2">
          <div className="space-y-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 text-xs">
            <div>
              <p className="font-semibold text-[var(--adm-text)]">
                Chi phí phụ trợ &amp; Tiền đặt cọc dự kiến
              </p>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Điền cước xe, phí bao bì hoặc tiền cọc (nếu có) để xem trước số
                tiền thực tế cần thanh toán khi hàng về kho.
              </p>
            </div>

            {showCostData ? (
              <div className="grid gap-2.5 sm:grid-cols-3">
                <label className="text-[11px] text-[var(--adm-text-muted)]">
                  Cước vận chuyển dự kiến (VND)
                  <input
                    type="number"
                    min={0}
                    value={freightVnd}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.target.value) || 0);
                      if (isQuick) setQFreightVnd(val);
                      else setPoFreightVnd(val);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                  />
                </label>

                <label className="text-[11px] text-[var(--adm-text-muted)]">
                  Phí bao bì / bốc xếp (VND)
                  <input
                    type="number"
                    min={0}
                    value={packagingVnd}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.target.value) || 0);
                      if (isQuick) setQPackagingVnd(val);
                      else setPoPackagingVnd(val);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                  />
                </label>

                <label className="text-[11px] text-[var(--adm-text-muted)]">
                  Tiền đặt cọc trước (VND)
                  <input
                    type="number"
                    min={0}
                    value={depositVnd}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.target.value) || 0);
                      if (isQuick) setQDepositVnd(val);
                      else setPoDepositVnd(val);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                  />
                </label>
              </div>
            ) : (
              <p className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-[11px] text-[var(--adm-text-muted)]">
                Các trường giá vốn, cước phí và đặt cọc được ẩn theo phân quyền
                vai trò kho hiện tại.
              </p>
            )}

            <label className="block text-[11px] text-[var(--adm-text-muted)]">
              {isQuick
                ? 'Ghi chú giao nhận / chành xe'
                : 'Ghi chú in trên phiếu gửi Zalo xưởng'}
              <input
                type="text"
                value={noteVal}
                onChange={(e) => {
                  if (isQuick) {
                    setQNote(e.target.value);
                    setQCarrierNote(e.target.value);
                  } else {
                    setPoNote(e.target.value);
                  }
                }}
                placeholder={
                  isQuick
                    ? 'VD: Giao thẳng chành xe về kho trung tâm...'
                    : 'VD: May đúng thông số rập đã duyệt, đóng túi riêng từng chiếc...'
                }
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
            </label>
          </div>

          <div
            data-testid="inbound-estimated-cost-summary"
            className="flex flex-col justify-between space-y-2.5 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-4 text-xs"
          >
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold text-[var(--adm-text)]">
                  Bảng Tạm Tính Chi Phí Lô Nhập
                </p>
                <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--adm-text)]">
                  {isQuick ? 'Nhập thẳng · Cộng tồn ngay' : 'Đặt trước · Chưa cộng tồn'}
                </span>
              </div>

              <div className="space-y-1.5 border-t border-[var(--adm-border)] pt-2 tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--adm-text-muted)]">
                    Tổng sản lượng đã chọn
                  </span>
                  <span className="whitespace-nowrap font-mono font-semibold text-[var(--adm-text)]">
                    {recalc.distinctModelCount} mẫu · {recalc.totalUnits} chiếc
                    {totalDefectUnits > 0
                      ? ` (+${totalDefectUnits} lỗi tách riêng)`
                      : ''}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--adm-text-muted)]">
                    Tạm tính tiền hàng
                  </span>
                  <span className="whitespace-nowrap font-mono font-semibold text-[var(--adm-text)]">
                    {showCostData
                      ? FORMAT_VND(recalc.merchandiseSubtotalVnd)
                      : 'Ẩn theo phân quyền'}
                  </span>
                </div>

                {showCostData && recalc.tierSavedVnd > 0 ? (
                  <div className="flex items-center justify-between gap-2 text-[#15803D] dark:text-emerald-300">
                    <span className="font-medium">
                      Tiết kiệm nhờ gom đủ bậc giá sỉ
                    </span>
                    <span className="whitespace-nowrap font-mono font-bold">
                      −{FORMAT_VND(recalc.tierSavedVnd)}
                    </span>
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--adm-text-muted)]">
                    + Cước vận chuyển &amp; bao bì
                  </span>
                  <span className="whitespace-nowrap font-mono text-[var(--adm-text)]">
                    {showCostData
                      ? FORMAT_VND(freightVnd + packagingVnd)
                      : 'Ẩn theo phân quyền'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[var(--adm-border)] pt-1.5 font-semibold text-[var(--adm-text)]">
                  <span>Tổng chi phí nhập tạm tính</span>
                  <span className="whitespace-nowrap font-mono text-sm">
                    {showCostData
                      ? FORMAT_VND(estimatedGrandTotalVnd)
                      : 'Ẩn theo phân quyền'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--adm-text-muted)]">
                    − Tiền đặt cọc trước
                  </span>
                  <span className="whitespace-nowrap font-mono text-[var(--adm-text)]">
                    {showCostData
                      ? FORMAT_VND(depositVnd)
                      : 'Ẩn theo phân quyền'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[var(--adm-border-strong)] pt-1.5 text-sm font-bold text-[#15803D] dark:text-emerald-300">
                  <span>Còn thanh toán khi nhận hàng</span>
                  <span className="whitespace-nowrap font-mono">
                    {showCostData
                      ? FORMAT_VND(remainingDueVnd)
                      : 'Ẩn theo phân quyền'}
                  </span>
                </div>
              </div>
            </div>

            {recalc.belowMoqWarnings.length > 0 ? (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-[#B45309] dark:text-amber-300">
                <p className="font-semibold">
                  Lưu ý định mức tối thiểu MOQ của xưởng (vẫn cho phép gửi yêu
                  cầu):
                </p>
                <ul className="mt-1 space-y-0.5">
                  {recalc.belowMoqWarnings.map((w) => (
                    <li key={w.productId} className="tabular-nums">
                      • {w.productName}: đang chọn {w.totalQty}/{w.moq} chiếc
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  const toggleExpandPo = (poId: string) => {
    setExpandedPoIds((prev) => ({ ...prev, [poId]: !prev[poId] }));
  };

  const resolveRowProgressMeta = (po: ExtendedPurchaseOrder) => {
    const canonicalStatus = resolvePoCanonicalStatus(po);
    const payInfo =
      payableSummaryByPo.get(po.id) ??
      payableSummaryByPo.get(po.poNumber) ??
      null;
    const unpaidBalanceVnd = payInfo?.unpaidBalanceVnd ?? 0;
    const hasAnyPayable = (payInfo?.totalPayables ?? 0) > 0;
    const hasReceivedAny =
      canonicalStatus === 'PARTIAL_GRN' ||
      canonicalStatus === 'COMPLETED' ||
      po.totalReceivedQty > 0;
    const isFullyReceived = canonicalStatus === 'COMPLETED';
    const isFullyPaid = isFullyReceived && (!hasAnyPayable || unpaidBalanceVnd <= 0);

    // 4-dot progress index (0..3): 1. Đặt xưởng -> 2. Hàng về kho -> 3. Trả tiền -> 4. Hoàn tất
    let completedDots = 1;
    if (canonicalStatus === 'CANCELLED') {
      completedDots = 0;
    } else if (isFullyPaid) {
      completedDots = 4;
    } else if (hasReceivedAny && unpaidBalanceVnd > 0) {
      completedDots = 2;
    } else if (isFullyReceived) {
      completedDots = 3;
    } else if (
      canonicalStatus === 'PO_SENT' ||
      canonicalStatus === 'PO_CONFIRMED'
    ) {
      completedDots = 1;
    }

    return {
      canonicalStatus,
      unpaidBalanceVnd,
      hasAnyPayable,
      isFullyPaid,
      completedDots,
    };
  };

  return (
    <div data-testid="inbound-po-quick-grn-panel" className="space-y-5">
      {feedback ? (
        <p
          role="status"
          className={`rounded-2xl border px-4 py-2.5 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#10B981]/35 bg-[#10B981]/10 text-[#15803D]'
              : 'border-[#EF4444]/35 bg-[#EF4444]/10 text-[#C81E1E]'
          }`}
        >
          {feedback.message}
        </p>
      ) : null}

      {/* ==================================================================== */}
      {/* SLIDE-OVER DRAWER 1: QUICK DIRECT INTAKE (1-STEP READY STOCK)        */}
      {/* ==================================================================== */}
      <AdminModalShell
        open={showQuickBuilderDrawer}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Nhập nhanh hàng có sẵn 1 bước"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title="Phiếu nhập kho trực tiếp 1 bước — Cộng tồn bán ngay"
        onClose={() => setShowQuickBuilderDrawer(false)}
      >
        <form
          onSubmit={(e) => void handleCreateQuickGrn(e)}
          data-testid="quick-direct-grn-form"
          className="space-y-4 text-xs"
        >
          {renderInboundModeSwitcher('QUICK_GRN')}

          <div className="grid gap-3 md:grid-cols-3">
            <div className="text-xs text-[var(--adm-text)]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">Xưởng / Nguồn sỉ</span>
                <button
                  type="button"
                  data-testid="btn-open-quick-supplier-modal"
                  onClick={() => setShowQuickSupplierModal(true)}
                  className="font-semibold text-[#15803D] hover:underline"
                >
                  + Thêm nhanh Xưởng / Nguồn sỉ
                </button>
              </div>
              <select
                data-testid="quick-grn-supplier-select"
                value={effectiveQSupplierId}
                onChange={(e) =>
                  handleSelectSupplier('QUICK_GRN', e.target.value)
                }
                className="mt-1 w-full rounded-xl border border-[#15803D]/35 bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.code})
                  </option>
                ))}
              </select>
            </div>

            <label className="text-xs font-medium text-[var(--adm-text)]">
              Kho / Cửa hàng nhận hàng
              <select
                value={qWarehouseCode}
                onChange={(e) => setQWarehouseCode(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#15803D]/35 bg-[var(--adm-surface)] px-3 py-2 text-xs font-normal text-[var(--adm-text)]"
              >
                {warehouses.map((w) => (
                  <option key={w.id} value={w.code}>
                    {formatFriendlyWarehouseName(w.code, warehouses)}
                  </option>
                ))}
              </select>
            </label>

            <div className="text-xs font-medium text-[var(--adm-text)]">
              <span>Ảnh hóa đơn giấy / biên nhận giao hàng (tùy chọn)</span>
              <div className="mt-1 flex flex-wrap items-center gap-2 rounded-xl border border-[#15803D]/35 bg-[var(--adm-surface)] px-2.5 py-1.5 font-normal">
                <label className="cursor-pointer whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2.5 py-1 text-[11px] font-semibold text-[#15803D] hover:bg-[#10B981]/20">
                  {uploadingPhotoKey === 'quick-carrier'
                    ? 'Đang tải...'
                    : 'Đính kèm ảnh biên nhận'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    data-testid="quick-grn-carrier-photo-file"
                    disabled={uploadingPhotoKey === 'quick-carrier'}
                    onChange={(e) => void handlePhotoUpload('quick-carrier', e)}
                    className="hidden"
                  />
                </label>
                {qCarrierPhotoUrl ? (
                  <div className="flex items-center gap-1">
                    {normalizeAdminMediaUrl(qCarrierPhotoUrl) ? (
                      <a
                        href={normalizeAdminMediaUrl(qCarrierPhotoUrl)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[11px] font-semibold text-[#15803D] underline"
                      >
                        Xem ảnh
                      </a>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setQCarrierPhotoUrl('')}
                      className="text-xs font-semibold text-[#C81E1E]"
                    >
                      ×
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {renderColorSizeMatrixBlock('QUICK_GRN')}
          {renderSelectedCartAndCostSummary('QUICK_GRN')}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--adm-border)] pt-3">
            <button
              type="button"
              data-testid="btn-quick-switch-to-planned"
              onClick={() => switchInboundDrawerMode('PLANNED_PO')}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
            >
              Chuyển sang Gửi yêu cầu đặt trước (Chưa cộng tồn)
            </button>

            <button
              type="submit"
              data-testid="btn-submit-quick-grn"
              disabled={busyId === 'quick-grn'}
              className="rounded-full bg-[#15803D] px-5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-[#166534] disabled:opacity-50"
            >
              {busyId === 'quick-grn'
                ? 'Đang cộng tồn kho...'
                : showCostData && qRecalc.lines.length > 0
                  ? `Chốt Nhập Kho & Cộng Tồn Bán Ngay (${FORMAT_VND(qEstimatedGrandTotalVnd)})`
                  : 'Chốt Nhập Kho & Cộng Tồn Bán Ngay'}
            </button>
          </div>
        </form>
      </AdminModalShell>

      {lastQuickGrnSuccess ? (
        <div
          data-testid="quick-grn-vietqr-cta-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#10B981]/45 bg-[#10B981]/10 px-4 py-3 text-xs text-[#15803D]"
        >
          <div>
            <p className="font-semibold">
              ✓ Đã nhập kho thành công lô {lastQuickGrnSuccess.grnNumber} (
              {lastQuickGrnSuccess.poNumber}) — hàng đã sẵn sàng bán!
            </p>
            {showCostData && lastQuickGrnSuccess.balanceDueVnd > 0 ? (
              <p className="mt-0.5 font-mono text-[11px] tabular-nums">
                Số tiền cần chuyển trả xưởng:{' '}
                <strong>{FORMAT_VND(lastQuickGrnSuccess.balanceDueVnd)}</strong>
              </p>
            ) : null}
          </div>
          {onJumpToApForPo ? (
            <button
              type="button"
              data-testid="quick-grn-open-vietqr-btn"
              onClick={() =>
                onJumpToApForPo({
                  id: lastQuickGrnSuccess.poId,
                  poNumber: lastQuickGrnSuccess.poNumber,
                })
              }
              className="whitespace-nowrap rounded-full bg-[#15803D] px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-[#166534]"
            >
              Mở mã VietQR thanh toán lô vừa nhập ngay →
            </button>
          ) : null}
        </div>
      ) : null}

      {!isPlannedOnly ? (
        <section className="space-y-5">
          {/* Paginated Table of Recent DIRECT_GRN Direct-Intake Records */}
          <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-[var(--adm-text)]">
                  Lịch sử các lô nhập thẳng 1 bước gần đây (
                  {filteredDirectOrders.length})
                </h4>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Bấm vào từng lô để xem danh sách mẫu quần áo đã nhập hoặc mở
                  mã VietQR thanh toán xưởng.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={directSearchQuery}
                  onChange={(e) => setDirectSearchQuery(e.target.value)}
                  placeholder="Tìm mã lô, tên xưởng, kho..."
                  className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)]"
                />
                <button
                  type="button"
                  onClick={() => setShowQuickBuilderDrawer(true)}
                  className="whitespace-nowrap rounded-full bg-[#15803D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#166534]"
                >
                  + Nhập nhanh hàng có sẵn (1 bước)
                </button>
              </div>
            </div>

            <div className="mt-3 overflow-x-auto w-full">
              <table className="w-full min-w-[700px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--adm-border)] text-[11px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                    <th className="py-2 pr-3">Mã lô nhập</th>
                    <th className="py-2 pr-3">Xưởng / Nguồn sỉ</th>
                    <th className="py-2 pr-3">Kho nhận</th>
                    <th className="py-2 pr-3">Số lượng đã cộng tồn</th>
                    {showCostData ? (
                      <th className="py-2 pr-3">Tiền hàng / Còn nợ</th>
                    ) : null}
                    <th className="py-2 text-right">Bước tiếp theo</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {directPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 6 : 5}
                        className="py-7 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Chưa có lô nhập thẳng 1 bước nào. Hãy điền phiếu phía
                        trên để cộng tồn bán ngay.
                      </td>
                    </tr>
                  ) : (
                    directPag.paginatedItems.map((po) => {
                      const sup = supplierMap.get(po.supplierId);
                      const supplierLabel =
                        po.supplierName || sup?.name || po.supplierId;
                      const { unpaidBalanceVnd, isFullyPaid } =
                        resolveRowProgressMeta(po);
                      const isExpanded = Boolean(expandedPoIds[po.id]);
                      return (
                        <Fragment key={po.id}>
                          <tr className="hover:bg-[var(--adm-surface-subtle)]">
                            <td className="whitespace-nowrap py-3 pr-3 tabular-nums">
                              <p className="font-mono font-semibold text-[var(--adm-text)]">
                                {po.poNumber}
                              </p>
                              <button
                                type="button"
                                onClick={() => toggleExpandPo(po.id)}
                                className="mt-0.5 text-[11px] font-medium text-[#15803D] hover:underline"
                              >
                                {isExpanded
                                  ? `Ẩn chi tiết ${po.items.length} mẫu ▴`
                                  : `Xem chi tiết ${po.items.length} sp ▾`}
                              </button>
                            </td>
                            <td className="py-3 pr-3">
                              <p
                                title={supplierLabel}
                                className="max-w-[210px] truncate font-medium text-[var(--adm-text)]"
                              >
                                {supplierLabel}
                              </p>
                            </td>
                            <td className="whitespace-nowrap py-3 pr-3 text-[var(--adm-text)]">
                              {formatFriendlyWarehouseName(
                                po.warehouseCode,
                                warehouses,
                              )}
                            </td>
                            <td className="whitespace-nowrap py-3 pr-3 font-mono font-semibold tabular-nums text-[#15803D]">
                              +{po.totalReceivedQty} sp
                            </td>
                            {showCostData ? (
                              <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                                <p className="font-semibold text-[var(--adm-text)]">
                                  {FORMAT_VND(po.totalCostVnd ?? 0)}
                                </p>
                                {unpaidBalanceVnd > 0 ? (
                                  <p className="text-[10.5px] font-semibold text-[#B45309]">
                                    Còn nợ: {FORMAT_VND(unpaidBalanceVnd)}
                                  </p>
                                ) : (
                                  <p className="text-[10.5px] text-[#15803D]">
                                    Không còn nợ
                                  </p>
                                )}
                              </td>
                            ) : null}
                            <td className="whitespace-nowrap py-3 text-right">
                              {!isFullyPaid &&
                              unpaidBalanceVnd > 0 &&
                              onJumpToApForPo ? (
                                <button
                                  type="button"
                                  onClick={() => onJumpToApForPo(po)}
                                  className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-3 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)]"
                                >
                                  Quét QR thanh toán
                                </button>
                              ) : (
                                <span className="inline-flex items-center rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#15803D]">
                                  ✓ Đã hoàn tất
                                </span>
                              )}
                            </td>
                          </tr>
                          {isExpanded ? (
                            <tr className="bg-[var(--adm-surface-subtle)]/70">
                              <td
                                colSpan={showCostData ? 6 : 5}
                                className="px-4 py-3"
                              >
                                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                  {po.items.map((item) => (
                                    <div
                                      key={item.id}
                                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5"
                                    >
                                      <SkuVisualCell
                                        compact
                                        skuId={item.skuId}
                                        skuCode={item.skuCode}
                                        skuLookupMap={skuLookupMap}
                                      />
                                      <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                                        <p className="font-semibold text-[#15803D]">
                                          +{item.acceptedQty} đạt
                                        </p>
                                        {showCostData &&
                                        item.unitCostVnd !== undefined ? (
                                          <p className="text-[10px] text-[var(--adm-text-muted)]">
                                            {FORMAT_VND(item.unitCostVnd)}/sp
                                          </p>
                                        ) : null}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={directPag.page}
              pageSize={directPag.pageSize}
              totalItems={directPag.totalItems}
              onPageChange={directPag.setPage}
              onPageSizeChange={directPag.setPageSize}
              pageSizeOptions={directPag.pageSizeOptions}
              itemLabel="lô nhập thẳng"
              compact
              className="mt-3 rounded-2xl border border-[var(--adm-border)]"
            />
          </div>
        </section>
      ) : null}

      {/* ==================================================================== */}
      {/* TAB 2 WORKSPACE: TABLE-FIRST ORDERS & SLIDE-OVER PLANNED PO DRAWER   */}
      {/* ==================================================================== */}
      <AdminModalShell
        open={showPlannedBuilder}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Lập đơn đặt xưởng may giao sau"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title="Lập đơn đặt xưởng may giao sau (Tự động lấy giá sỉ theo số lượng)"
        onClose={() => setShowPlannedBuilder(false)}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitPlannedPo(false);
          }}
          className="space-y-4 text-xs"
        >
          {renderInboundModeSwitcher('PLANNED_PO')}

          <div className="grid gap-3 md:grid-cols-3">
            <div className="text-xs text-[var(--adm-text-muted)]">
              <div className="flex items-center justify-between gap-2">
                <span>Xưởng may / Nhà cung cấp</span>
                <button
                  type="button"
                  onClick={() => setShowQuickSupplierModal(true)}
                  className="font-semibold text-[var(--adm-text)] hover:underline"
                >
                  + Thêm nhanh Xưởng
                </button>
              </div>
              <select
                data-testid="planned-po-supplier-select"
                value={effectivePoSupplierId}
                onChange={(e) =>
                  handleSelectSupplier('PLANNED_PO', e.target.value)
                }
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.code} ·{' '}
                    {s.supplierTaxType === SupplierTaxType.VAT_ENTERPRISE
                      ? 'DN VAT'
                      : 'Xưởng / Hộ KD'}
                    )
                  </option>
                ))}
              </select>
            </div>

            <label className="text-xs text-[var(--adm-text-muted)]">
              Kho nhận hàng khi xưởng giao
              <select
                value={poWarehouseCode}
                onChange={(e) => setPoWarehouseCode(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              >
                {warehouses.map((w) => (
                  <option key={w.id} value={w.code}>
                    {formatFriendlyWarehouseName(w.code, warehouses)}
                  </option>
                ))}
              </select>
            </label>

            <label className="text-xs text-[var(--adm-text-muted)]">
              Ngày hẹn giao dự kiến
              <input
                type="date"
                value={poExpectedDate}
                onChange={(e) => setPoExpectedDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
            </label>
          </div>

          {renderColorSizeMatrixBlock('PLANNED_PO')}
          {renderSelectedCartAndCostSummary('PLANNED_PO')}

          <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-3">
            <button
              type="button"
              data-testid="btn-save-po-draft"
              disabled={
                busyId === 'create-po-draft' || busyId === 'create-po-sent'
              }
              onClick={() => void submitPlannedPo(true)}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {busyId === 'create-po-draft'
                ? 'Đang lưu nháp...'
                : 'Lưu bản nháp'}
            </button>
            <button
              type="submit"
              data-testid="btn-save-po-sent"
              disabled={
                busyId === 'create-po-draft' || busyId === 'create-po-sent'
              }
              className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
            >
              {busyId === 'create-po-sent'
                ? 'Đang gửi yêu cầu...'
                : showCostData && poRecalc.lines.length > 0
                  ? `Gửi yêu cầu nhập hàng (${FORMAT_VND(poEstimatedGrandTotalVnd)})`
                  : 'Gửi yêu cầu nhập hàng'}
            </button>
          </div>
        </form>
      </AdminModalShell>

      {!isQuickOnly ? (
        <section className="space-y-5">
          {/* Purchase Orders & Direct Intake History Table — Immediately Above the Fold */}
          <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold text-[var(--adm-text)]">
                  {includeDirectOrdersInTable
                    ? `Lịch sử Phiếu nhập & Đơn đặt xưởng (${filteredPos.length} / ${plannedBaseOrders.length})`
                    : `Danh sách Đơn Đặt Xưởng (${filteredPos.length} / ${plannedBaseOrders.length})`}
                </h4>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Mỗi dòng đều có đúng 1 nút bước tiếp theo rõ ràng để làm việc
                  từ lúc gửi Zalo tới lúc tất toán xong.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!includeDirectOrdersInTable ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowQuickBuilderDrawer(true)}
                      className="whitespace-nowrap rounded-full border border-[#10B981]/40 bg-[#10B981]/10 px-3.5 py-1.5 text-xs font-semibold text-[#15803D] hover:bg-[#10B981]/20"
                    >
                      + Nhập nhanh hàng có sẵn (1 bước)
                    </button>
                    <button
                      type="button"
                      data-testid="toggle-planned-po-btn"
                      onClick={() => setShowPlannedBuilder(true)}
                      className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
                    >
                      + Đặt xưởng may giao sau
                    </button>
                  </>
                ) : null}
                <input
                  type="search"
                  value={poSearchQuery}
                  onChange={(e) => setPoSearchQuery(e.target.value)}
                  placeholder="Tìm mã đơn, tên xưởng, kho..."
                  className="w-60 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)]"
                />
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPoStatusFilter('ALL');
                  onChangePoStatusFilterExternal?.('ALL');
                }}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  poStatusFilter === 'ALL'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Tất cả ({plannedBaseOrders.length})
              </button>
              {CANONICAL_PO_STATUSES.map((st) => {
                const meta = CANONICAL_PO_STATUS_BADGES[st];
                return (
                  <button
                    key={st}
                    type="button"
                    data-testid={`po-filter-chip-${st.toLowerCase()}`}
                    onClick={() => {
                      setPoStatusFilter(st);
                      onChangePoStatusFilterExternal?.(st);
                    }}
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      poStatusFilter === st
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                    }`}
                  >
                    {meta.shortLabel}
                  </button>
                );
              })}
            </div>

            <div className="mt-3 overflow-x-auto w-full">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--adm-border)] text-[11px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                    <th className="py-2 pr-2">Mã đơn / Kho nhận</th>
                    <th className="py-2 pr-2">Xưởng may</th>
                    <th className="py-2 pr-2">Tiến độ 4 bước</th>
                    <th className="py-2 pr-2">Đã về / Đặt may</th>
                    {showCostData ? (
                      <th className="py-2 pr-2">Tiền hàng / Còn nợ</th>
                    ) : null}
                    <th className="py-2 pr-2">Hẹn giao</th>
                    <th className="whitespace-nowrap py-2 text-right">
                      Bước tiếp theo
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {poPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 7 : 6}
                        className="py-8 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Chưa có đơn đặt xưởng nào khớp bộ lọc. Bấm &ldquo;+ Lập
                        đơn đặt xưởng mới&rdquo; ở góc trên để tạo đơn đầu tiên.
                      </td>
                    </tr>
                  ) : (
                    poPag.paginatedItems.map((po) => {
                      const sup = supplierMap.get(po.supplierId);
                      const taxType =
                        po.supplierTaxType ??
                        sup?.supplierTaxType ??
                        SupplierTaxType.HOUSEHOLD_WORKSHOP;
                      const supplierLabel =
                        po.supplierName || sup?.name || po.supplierId;
                      const {
                        canonicalStatus,
                        unpaidBalanceVnd,
                        isFullyPaid,
                        completedDots,
                      } = resolveRowProgressMeta(po);
                      const badge = CANONICAL_PO_STATUS_BADGES[canonicalStatus];
                      const canSendZalo = canonicalStatus === 'PO_DRAFT';
                      const canConfirm =
                        canonicalStatus === 'PO_DRAFT' ||
                        canonicalStatus === 'PO_SENT';
                      const canCancel =
                        (canonicalStatus === 'PO_DRAFT' ||
                          canonicalStatus === 'PO_SENT') &&
                        po.totalReceivedQty === 0;
                      const canGrn = isPoStatusEligibleForGrn(canonicalStatus);
                      const shouldPrimaryPayQr =
                        (canonicalStatus === 'COMPLETED' ||
                          canonicalStatus === 'PARTIAL_GRN') &&
                        unpaidBalanceVnd > 0 &&
                        Boolean(onJumpToApForPo);
                      const isExpanded = Boolean(expandedPoIds[po.id]);

                      return (
                        <Fragment key={po.id}>
                          <tr className="hover:bg-[var(--adm-surface-subtle)]">
                            <td className="whitespace-nowrap py-3 pr-2 tabular-nums">
                              <p className="font-mono font-semibold text-[var(--adm-text)]">
                                {po.poNumber}
                              </p>
                              <p
                                title={formatFriendlyWarehouseName(
                                  po.warehouseCode,
                                  warehouses,
                                )}
                                className="mt-0.5 max-w-[148px] truncate text-[10.5px] text-[var(--adm-text-muted)]"
                              >
                                {formatFriendlyWarehouseName(
                                  po.warehouseCode,
                                  warehouses,
                                )}
                              </p>
                              <button
                                type="button"
                                data-testid={`btn-po-toggle-items-${po.id}`}
                                onClick={() => toggleExpandPo(po.id)}
                                className="mt-0.5 text-[11px] font-semibold text-[#2563EB] hover:underline"
                              >
                                {isExpanded
                                  ? `Ẩn chi tiết ${po.items.length} sp ▴`
                                  : `Xem chi tiết ${po.items.length} sp ▾`}
                              </button>
                            </td>

                            <td className="py-3 pr-2">
                              <p
                                title={supplierLabel}
                                className="max-w-[155px] truncate font-medium text-[var(--adm-text)]"
                              >
                                {supplierLabel}
                              </p>
                              <span
                                className={`mt-1 inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${SUPPLIER_TAX_TYPE_BADGES[taxType].cls}`}
                              >
                                {SUPPLIER_TAX_TYPE_BADGES[taxType].shortLabel}
                              </span>
                            </td>

                            <td className="whitespace-nowrap py-3 pr-2">
                              <span
                                className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${badge.cls}`}
                              >
                                {badge.shortLabel}
                              </span>
                              {canonicalStatus !== 'CANCELLED' ? (
                                <div
                                  className="mt-1.5 flex items-center gap-0.5"
                                  title={PO_PROGRESS_STEPS.join(' → ')}
                                >
                                  {PO_PROGRESS_STEPS.map((stepLabel, idx) => {
                                    const done = idx < completedDots;
                                    return (
                                      <span
                                        key={stepLabel}
                                        title={stepLabel}
                                        className={`inline-flex items-center gap-1 rounded-full px-1 py-0.5 text-[9px] font-medium ${
                                          done
                                            ? 'bg-[#10B981]/10 text-[#15803D]'
                                            : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                        }`}
                                      >
                                        <span
                                          className={`h-1.5 w-1.5 rounded-full ${
                                            done
                                              ? 'bg-[#15803D]'
                                              : 'bg-[var(--adm-border-strong)]'
                                          }`}
                                        />
                                        {idx + 1}
                                      </span>
                                    );
                                  })}
                                </div>
                              ) : null}
                            </td>

                            <td className="whitespace-nowrap py-3 pr-2 font-mono tabular-nums">
                              {po.totalReceivedQty} / {po.totalOrderedQty} sp
                            </td>

                            {showCostData ? (
                              <td className="whitespace-nowrap py-3 pr-2 font-mono tabular-nums">
                                <p className="font-semibold text-[var(--adm-text)]">
                                  {FORMAT_VND(po.totalCostVnd ?? 0)}
                                </p>
                                {(po.depositPaidVnd ?? 0) > 0 ? (
                                  <p className="text-[10px] text-[#15803D]">
                                    Đã cọc: {FORMAT_VND(po.depositPaidVnd ?? 0)}
                                  </p>
                                ) : null}
                                {unpaidBalanceVnd > 0 ? (
                                  <p className="text-[10px] font-semibold text-[#B45309]">
                                    Còn nợ: {FORMAT_VND(unpaidBalanceVnd)}
                                  </p>
                                ) : null}
                              </td>
                            ) : null}

                            <td className="whitespace-nowrap py-3 pr-2 font-mono tabular-nums text-[var(--adm-text-muted)]">
                              {po.confirmedDeliveryDate ||
                                po.expectedDeliveryDate}
                            </td>

                            <td className="whitespace-nowrap py-3 text-right">
                              <div className="inline-flex shrink-0 items-center justify-end gap-1">
                                {/* 1 Unmistakable Primary Next-Step CTA */}
                                {canonicalStatus === 'CANCELLED' ? (
                                  <span className="rounded-full border border-[#EF4444]/30 bg-[#EF4444]/10 px-2.5 py-1 text-[11px] font-medium text-[#C81E1E]">
                                    ✕ Đã hủy
                                  </span>
                                ) : canSendZalo ? (
                                  <button
                                    type="button"
                                    disabled={busyId === `sent-${po.id}`}
                                    onClick={() => void handleMarkSentZalo(po)}
                                    className="shrink-0 whitespace-nowrap rounded-lg bg-[#B45309] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                  >
                                    Đánh dấu đã gửi Zalo
                                  </button>
                                ) : shouldPrimaryPayQr && onJumpToApForPo ? (
                                  <button
                                    type="button"
                                    data-testid={`btn-po-jump-ap-${po.id}`}
                                    onClick={() => onJumpToApForPo(po)}
                                    className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90"
                                  >
                                    Quét QR thanh toán
                                  </button>
                                ) : canGrn ? (
                                  <button
                                    type="button"
                                    data-testid={`btn-po-jump-grn-${po.id}`}
                                    onClick={() => onJumpToGrnForPo(po.id)}
                                    className="shrink-0 whitespace-nowrap rounded-lg bg-[#15803D] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#166534]"
                                  >
                                    Kiểm nhận hàng về kho
                                  </button>
                                ) : isFullyPaid ? (
                                  <span className="inline-flex items-center rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2.5 py-1 text-[11px] font-semibold text-[#15803D]">
                                    ✓ Đã hoàn tất
                                  </span>
                                ) : null}

                                {/* Secondary Zalo Export + Clean Action Menu */}
                                <button
                                  type="button"
                                  data-testid={`btn-po-zalo-png-${po.id}`}
                                  title="Tải Ảnh PNG gửi Zalo xưởng"
                                  disabled={busyId === `zalo-png-${po.id}`}
                                  onClick={() =>
                                    void handleDownloadZaloSheet(po, 'png')
                                  }
                                  className="shrink-0 whitespace-nowrap rounded-lg border border-[#10B981]/35 bg-[#10B981]/10 px-2 py-1.5 text-[11px] font-medium text-[#15803D] hover:bg-[#10B981]/20 disabled:opacity-50"
                                >
                                  Tải Ảnh PNG gửi Zalo
                                </button>

                                <details className="relative inline-block text-left">
                                  <summary className="cursor-pointer list-none rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:opacity-90">
                                    ⋯ Khác
                                  </summary>
                                  <div className="absolute right-0 z-20 mt-1 flex w-48 flex-col gap-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-1.5 shadow-lg">
                                    <button
                                      type="button"
                                      data-testid={`btn-po-zalo-pdf-${po.id}`}
                                      disabled={busyId === `zalo-${po.id}`}
                                      onClick={() =>
                                        void handleDownloadZaloSheet(po, 'pdf')
                                      }
                                      className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                                    >
                                      Tải Phiếu PDF in giấy
                                    </button>
                                    {canGrn && shouldPrimaryPayQr ? (
                                      <button
                                        type="button"
                                        data-testid={`btn-po-jump-grn-${po.id}`}
                                        onClick={() => onJumpToGrnForPo(po.id)}
                                        className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold text-[#15803D] hover:bg-[#10B981]/15"
                                      >
                                        Kiểm nhận đợt giao tiếp
                                      </button>
                                    ) : null}
                                    {canConfirm ? (
                                      <button
                                        type="button"
                                        onClick={() => openConfirmModal(po)}
                                        className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                                      >
                                        ✓ Chốt ngày &amp; Cọc
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void openRevisionDrawer(po)
                                      }
                                      className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                                    >
                                      Sửa / Lịch sử
                                    </button>
                                    {canCancel ? (
                                      <button
                                        type="button"
                                        data-testid={`btn-po-cancel-${po.id}`}
                                        onClick={() => {
                                          setCancellingPo(po);
                                          setCancelReason(
                                            'Thay đổi kế hoạch mẫu / đặt lại phiếu mới',
                                          );
                                        }}
                                        className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold text-[#C81E1E] hover:bg-[#EF4444]/15"
                                      >
                                        ✕ Hủy đơn
                                      </button>
                                    ) : null}
                                  </div>
                                </details>
                              </div>
                            </td>
                          </tr>

                          {isExpanded ? (
                            <tr className="bg-[var(--adm-surface-subtle)]/70">
                              <td
                                colSpan={showCostData ? 7 : 6}
                                className="px-4 py-3"
                              >
                                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                  {po.items.map((item) => (
                                    <div
                                      key={item.id}
                                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5"
                                    >
                                      <SkuVisualCell
                                        compact
                                        skuId={item.skuId}
                                        skuCode={item.skuCode}
                                        skuLookupMap={skuLookupMap}
                                      />
                                      <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                                        <p className="font-semibold text-[var(--adm-text)]">
                                          Nhận {item.acceptedQty} / Đặt{' '}
                                          {item.orderedQty}
                                        </p>
                                        {item.rejectedDefectQty > 0 ? (
                                          <p className="text-[10px] text-[#C81E1E]">
                                            Lỗi: {item.rejectedDefectQty} sp
                                          </p>
                                        ) : null}
                                        {showCostData &&
                                        item.unitCostVnd !== undefined ? (
                                          <p className="text-[10px] text-[var(--adm-text-muted)]">
                                            {FORMAT_VND(item.unitCostVnd)}/sp
                                          </p>
                                        ) : null}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={poPag.page}
              pageSize={poPag.pageSize}
              totalItems={poPag.totalItems}
              onPageChange={poPag.setPage}
              onPageSizeChange={poPag.setPageSize}
              pageSizeOptions={poPag.pageSizeOptions}
              itemLabel="đơn đặt xưởng"
              className="mt-3 rounded-2xl border border-[var(--adm-border)]"
            />
          </div>
        </section>
      ) : null}

      {/* "+ Gán thêm mẫu có sẵn cho xưởng này" Slide-Over Drawer */}
      <AdminModalShell
        open={assignDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Gán thêm mẫu sản phẩm có sẵn cho xưởng"
        testId="assign-existing-product-to-supplier-drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={`Gán thêm mẫu có sẵn cho ${supplierMap.get(activeSupplierId)?.name ?? 'xưởng đang chọn'}`}
        onClose={() => setAssignDrawerOpen(false)}
      >
        <div className="space-y-4 text-xs">
          <p className="text-[var(--adm-text-muted)]">
            Danh sách các mẫu sản phẩm đang kinh doanh (không bao gồm mẫu lưu
            trữ) chưa gắn vào bảng giá sỉ của xưởng này. Thiết lập giá sỉ cơ sở
            và số lượng đặt tối thiểu (MOQ) rồi bấm gán để đặt nhập ngay.
          </p>

          <div className="relative">
            <SearchIcon
              size={13}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--adm-text-muted)]"
            />
            <input
              type="search"
              data-testid="assign-supplier-product-search"
              value={assignSearch}
              onChange={(e) => setAssignSearch(e.target.value)}
              placeholder="Tìm tên mẫu sản phẩm hoặc mã SKU..."
              className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] py-2 pr-3 pl-8 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
            />
          </div>

          {assignPag.paginatedItems.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 text-center text-[var(--adm-text-muted)]">
              Tất cả mẫu sản phẩm hiện hành đã được gán cho xưởng này hoặc không
              khớp từ khóa tìm kiếm.
            </div>
          ) : (
            <div className="space-y-2.5">
              {assignPag.paginatedItems.map((prod) => {
                const defaultCost =
                  prod.retailPriceVnd > 0
                    ? Math.max(
                        50_000,
                        Math.round((prod.retailPriceVnd * 0.48) / 5_000) * 5_000,
                      )
                    : 250_000;
                const costVal = assignCostByProdId[prod.productId] ?? defaultCost;
                const moqVal = assignMoqByProdId[prod.productId] ?? 10;

                return (
                  <div
                    key={prod.productId}
                    data-testid={`assign-product-row-${prod.productId}`}
                    className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <SkuVisualCell
                        compact
                        skuId={prod.primarySkuId}
                        skuCode={prod.primarySkuCode}
                        skuLookupMap={skuLookupMap}
                        subtitleExtra={
                          <span className="rounded-full border border-[var(--adm-border)] px-1.5 py-0 font-mono text-[10px]">
                            {prod.skus.length} SKU
                          </span>
                        }
                      />
                      {prod.productStatus === 'DRAFT' ? (
                        <span className="rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                          Bản nháp mới
                        </span>
                      ) : null}
                    </div>

                    <div className="mt-3 grid items-end gap-2.5 sm:grid-cols-3">
                      <label className="block">
                        <span className="block font-semibold text-[var(--adm-text)]">
                          Giá sỉ cơ sở (VND)
                        </span>
                        <input
                          type="number"
                          min={1000}
                          step={5000}
                          value={costVal}
                          onChange={(e) =>
                            setAssignCostByProdId((prev) => ({
                              ...prev,
                              [prod.productId]: Math.max(
                                1000,
                                Number(e.target.value) || 1000,
                              ),
                            }))
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                        />
                      </label>

                      <label className="block">
                        <span className="block font-semibold text-[var(--adm-text)]">
                          Số lượng tối thiểu (MOQ)
                        </span>
                        <input
                          type="number"
                          min={1}
                          value={moqVal}
                          onChange={(e) =>
                            setAssignMoqByProdId((prev) => ({
                              ...prev,
                              [prod.productId]: Math.max(
                                1,
                                Number(e.target.value) || 1,
                              ),
                            }))
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                        />
                      </label>

                      <button
                        type="button"
                        data-testid={`btn-confirm-assign-product-${prod.productId}`}
                        disabled={assigningProductId === prod.productId}
                        onClick={() =>
                          void handleAssignExistingProductToSupplier(prod)
                        }
                        className="w-full whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-45"
                      >
                        {assigningProductId === prod.productId
                          ? 'Đang gán mẫu...'
                          : 'Gán vào danh mục xưởng'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <PaginationBar
            compact
            page={assignPag.page}
            pageSize={assignPag.pageSize}
            totalItems={assignPag.totalItems}
            onPageChange={assignPag.setPage}
            onPageSizeChange={assignPag.setPageSize}
            pageSizeOptions={assignPag.pageSizeOptions}
            itemLabel="mẫu chưa gán"
          />
        </div>
      </AdminModalShell>

      {/* Inline "+ Thêm nhanh Xưởng / Nguồn sỉ" Quick Modal */}
      {showQuickSupplierModal ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thêm nhanh xưởng may hoặc nguồn sỉ mới"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              busyId !== 'quick-create-supplier'
            ) {
              setShowQuickSupplierModal(false);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/45 p-4"
        >
          <form
            onSubmit={(e) => void handleQuickCreateSupplier(e)}
            data-testid="quick-create-supplier-modal"
            className="adm-modal-scroll max-h-[90vh] w-full max-w-lg space-y-3.5 overflow-y-auto overscroll-contain rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 shadow-xl"
          >
            <h4 className="font-editorial text-xl text-[var(--adm-text)]">
              + Thêm Nhanh Xưởng May / Nguồn Sỉ Mới
            </h4>
            <p className="text-xs text-[var(--adm-text-muted)]">
              Chỉ cần Tên xưởng và SĐT Zalo (Email không bắt buộc). Nếu điền sẵn
              số tài khoản, hệ thống sẽ tạo mã quét VietQR tự động khi thanh
              toán.
            </p>
            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[var(--adm-text-muted)] md:col-span-2">
                Tên xưởng / Nguồn sỉ *
                <input
                  type="text"
                  required
                  value={quickSupName}
                  onChange={(e) => setQuickSupName(e.target.value)}
                  placeholder="VD: Xưởng May Chị Lan Quận 12"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>
              <label className="text-xs text-[var(--adm-text-muted)]">
                Mã viết tắt (tùy chọn)
                <input
                  type="text"
                  value={quickSupCode}
                  onChange={(e) => setQuickSupCode(e.target.value)}
                  placeholder="Tự tạo nếu trống"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs uppercase text-[var(--adm-text)]"
                />
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs text-[var(--adm-text-muted)]">
                Số điện thoại Zalo xưởng
                <input
                  type="tel"
                  value={quickSupZaloPhone}
                  onChange={(e) => setQuickSupZaloPhone(e.target.value)}
                  placeholder="VD: 0909123456"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs text-[var(--adm-text)]"
                />
              </label>
              <label className="text-xs text-[var(--adm-text-muted)]">
                Email (không bắt buộc)
                <input
                  type="email"
                  value={quickSupEmail}
                  onChange={(e) => setQuickSupEmail(e.target.value)}
                  placeholder="Có thể bỏ trống"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[var(--adm-text-muted)]">
                Ngân hàng nhận VietQR
                <select
                  value={quickSupBankBin}
                  onChange={(e) => setQuickSupBankBin(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-2 text-xs text-[var(--adm-text)]"
                >
                  {VN_VIETQR_BANKS.map((b) => (
                    <option key={b.bin} value={b.bin}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-[var(--adm-text-muted)]">
                Số tài khoản
                <input
                  type="text"
                  value={quickSupBankAccNo}
                  onChange={(e) => setQuickSupBankAccNo(e.target.value)}
                  placeholder="VD: 1903..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs text-[var(--adm-text)]"
                />
              </label>
              <label className="text-xs text-[var(--adm-text-muted)]">
                Tên chủ tài khoản
                <input
                  type="text"
                  value={quickSupBankHolder}
                  onChange={(e) => setQuickSupBankHolder(e.target.value)}
                  placeholder="VD: NGUYEN THI LAN"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs uppercase text-[var(--adm-text)]"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowQuickSupplierModal(false)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text)]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyId === 'quick-create-supplier'}
                className="rounded-full bg-[#15803D] px-5 py-2 text-xs font-semibold text-white hover:bg-[#166534] disabled:opacity-50"
              >
                {busyId === 'quick-create-supplier'
                  ? 'Đang lưu...'
                  : 'Lưu & Chọn xưởng này'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Confirm PO Date & Deposit Modal */}
      {confirmingPo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Chốt ngày giao và tiền đặt cọc đơn đặt xưởng"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              busyId !== `confirm-${confirmingPo.id}` &&
              uploadingPhotoKey !== 'confirm-zalo'
            ) {
              setConfirmingPo(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/45 p-4"
        >
          <form
            onSubmit={(e) => void handleConfirmPoSubmit(e)}
            className="adm-modal-scroll max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto overscroll-contain rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 shadow-xl"
          >
            <h4 className="font-editorial text-xl text-[var(--adm-text)]">
              Chốt Ngày Giao &amp; Tiền Cọc · {confirmingPo.poNumber}
            </h4>
            <p className="text-xs text-[var(--adm-text-muted)]">
              Lưu lại ngày xưởng hẹn giao trên Zalo, ảnh chụp tin nhắn xác nhận
              và số tiền đã đặt cọc (hệ thống tự động trừ cọc khi tính tiền trả
              xưởng).
            </p>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs text-[var(--adm-text-muted)]">
                Ngày xưởng hẹn giao
                <input
                  type="date"
                  value={confirmDeliveryDate}
                  onChange={(e) => setConfirmDeliveryDate(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>
              <label className="text-xs text-[var(--adm-text-muted)]">
                Tiền đặt cọc đã chuyển (VND)
                <input
                  type="number"
                  min={0}
                  value={confirmDepositVnd}
                  onChange={(e) =>
                    setConfirmDepositVnd(
                      Math.max(0, Number(e.target.value) || 0),
                    )
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums text-[var(--adm-text)]"
                />
              </label>
            </div>
            <div className="space-y-1.5 rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[var(--adm-text-muted)]">
                  Ảnh chụp tin nhắn Zalo xưởng chốt đơn
                </span>
                <label className="cursor-pointer whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-3 py-1 text-[11px] font-semibold text-[#15803D] hover:bg-[#10B981]/20">
                  {uploadingPhotoKey === 'confirm-zalo'
                    ? 'Đang tải...'
                    : 'Đính kèm ảnh chốt Zalo'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    data-testid="confirm-po-zalo-photo-file"
                    disabled={uploadingPhotoKey === 'confirm-zalo'}
                    onChange={(e) => void handlePhotoUpload('confirm-zalo', e)}
                    className="hidden"
                  />
                </label>
              </div>
              {confirmZaloProofUrl ? (
                <div className="flex items-center justify-between gap-2 pt-1">
                  {normalizeAdminMediaUrl(confirmZaloProofUrl) ? (
                    <a
                      href={normalizeAdminMediaUrl(confirmZaloProofUrl)}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate font-mono text-[11px] font-semibold text-[#15803D] underline"
                    >
                      Xem ảnh chốt Zalo đã đính kèm
                    </a>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setConfirmZaloProofUrl('')}
                    className="text-[11px] font-semibold text-[#C81E1E]"
                  >
                    Xóa ảnh
                  </button>
                </div>
              ) : null}
            </div>
            <label className="block text-xs text-[var(--adm-text-muted)]">
              Nhà xe / Cách giao hàng
              <input
                type="text"
                value={confirmCarrierNote}
                onChange={(e) => setConfirmCarrierNote(e.target.value)}
                placeholder="VD: Chành xe Phương Trang / Grab giao thẳng kho"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
            </label>
            <label className="block text-xs text-[var(--adm-text-muted)]">
              Ghi chú thêm
              <input
                type="text"
                value={confirmNote}
                onChange={(e) => setConfirmNote(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmingPo(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text)]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyId === `confirm-${confirmingPo.id}`}
                className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-semibold text-[var(--adm-surface)]"
              >
                Lưu chốt ngày &amp; tiền cọc
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Cancel PO Modal */}
      {cancellingPo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xác nhận hủy đơn đặt xưởng"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              busyId !== `cancel-${cancellingPo.id}`
            ) {
              setCancellingPo(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/45 p-4"
        >
          <form
            onSubmit={(e) => void handleCancelPoSubmit(e)}
            data-testid="cancel-po-modal"
            className="adm-modal-scroll max-h-[90vh] w-full max-w-md space-y-4 overflow-y-auto overscroll-contain rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] p-6 shadow-xl"
          >
            <h4 className="font-editorial text-xl text-[var(--adm-text)]">
              Hủy Đơn Đặt Xưởng · {cancellingPo.poNumber}
            </h4>
            <p className="text-xs text-[var(--adm-text-muted)]">
              Đơn này chưa phát sinh phiếu nhập kho nào. Nhập lý do hủy để lưu
              lịch sử rõ ràng.
            </p>
            <label className="block text-xs text-[var(--adm-text-muted)]">
              Lý do hủy đơn *
              <input
                type="text"
                required
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCancellingPo(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text)]"
              >
                Giữ lại đơn
              </button>
              <button
                type="submit"
                disabled={busyId === `cancel-${cancellingPo.id}`}
                className="rounded-full bg-[#C81E1E] px-5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {busyId === `cancel-${cancellingPo.id}`
                  ? 'Đang hủy...'
                  : '✕ Xác nhận hủy đơn'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Revision & History Drawer */}
      {revisionPo ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cập nhật lịch giao và lịch sử đơn đặt xưởng"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              busyId !== `rev-${revisionPo.id}` &&
              uploadingPhotoKey !== 'revision-proof'
            ) {
              setRevisionPo(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-end overscroll-contain bg-black/40"
        >
          <div className="adm-modal-scroll h-full w-full max-w-lg overflow-y-auto overscroll-contain bg-[var(--adm-surface)] p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--adm-border)] pb-3">
              <h4 className="font-editorial text-xl text-[var(--adm-text)]">
                Cập nhật lịch giao &amp; Lịch sử {revisionPo.poNumber}
              </h4>
              <button
                type="button"
                onClick={() => setRevisionPo(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs text-[var(--adm-text)]"
              >
                Đóng
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmitInternalRevision(e)}
              className="mt-4 space-y-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4"
            >
              <p className="text-xs font-semibold text-[var(--adm-text)]">
                Ghi nhận thay đổi ngày hẹn giao hoặc tiền đặt cọc
              </p>
              <input
                type="date"
                value={revDeliveryDate}
                onChange={(e) => setRevDeliveryDate(e.target.value)}
                className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
              <input
                type="number"
                min={0}
                value={revDepositVnd}
                onChange={(e) =>
                  setRevDepositVnd(Math.max(0, Number(e.target.value) || 0))
                }
                placeholder="Tiền đặt cọc cập nhật (VND)"
                className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums text-[var(--adm-text)]"
              />
              <input
                type="text"
                required
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder="Lý do thay đổi (VD: Xưởng xin dời lịch giao thêm 2 ngày)"
                className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs">
                <span className="text-[var(--adm-text-muted)]">
                  Ảnh chụp tin nhắn Zalo xác nhận
                </span>
                <div className="flex items-center gap-2">
                  <label className="cursor-pointer whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#10B981]/10 px-2.5 py-1 text-[11px] font-semibold text-[#15803D]">
                    {uploadingPhotoKey === 'revision-proof'
                      ? 'Đang tải...'
                      : revProofUrl
                        ? '✓ Đã đính kèm'
                        : 'Tải ảnh'}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      data-testid="revision-po-proof-photo-file"
                      disabled={uploadingPhotoKey === 'revision-proof'}
                      onChange={(e) =>
                        void handlePhotoUpload('revision-proof', e)
                      }
                      className="hidden"
                    />
                  </label>
                  {revProofUrl ? (
                    <button
                      type="button"
                      onClick={() => setRevProofUrl('')}
                      className="text-xs font-semibold text-[#C81E1E]"
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              </div>
              <button
                type="submit"
                disabled={busyId === `rev-${revisionPo.id}`}
                className="rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)]"
              >
                Lưu cập nhật đơn đặt xưởng
              </button>
            </form>

            <div className="mt-5 space-y-2.5">
              <p className="text-xs font-semibold text-[var(--adm-text-muted)]">
                Lịch sử cập nhật ({revisions.length})
              </p>
              {revisionsPag.paginatedItems.map((rev) => (
                <div
                  key={rev.id}
                  className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums">
                      Lần #{rev.revisionNo}
                    </span>
                    <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                      {formatDateTime(rev.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1 text-[var(--adm-text)]">{rev.reason}</p>
                </div>
              ))}
              <PaginationBar
                page={revisionsPag.page}
                pageSize={revisionsPag.pageSize}
                totalItems={revisionsPag.totalItems}
                onPageChange={revisionsPag.setPage}
                onPageSizeChange={revisionsPag.setPageSize}
                pageSizeOptions={revisionsPag.pageSizeOptions}
                itemLabel="lần cập nhật"
                compact
                className="rounded-xl border border-[var(--adm-border)]"
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
