'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Permission,
  WarehouseTransferStatus,
  canReadCostPrice,
  type CatalogSkuDirectoryItemDto,
  type Role,
  type StockLevelAdminDto,
  type WarehouseDto,
  type WarehouseTransferOrderDto,
} from '@atelier/contracts';
import {
  consumeAdminNavigateIntent,
  nextAdminIntentToken,
  type AdminNavigateIntentDetail,
} from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  buildQueryString,
  extractList,
  getAdminSession,
  hasAdminPermission,
} from '@/lib/api-client';
import { TwoStepTransfersPanel } from './inventory/TwoStepTransfersPanel';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
  mergeCatalogSkusWithStockLevels,
} from './procurement/procurement-utils';

export interface StockTransfersTabProps {
  roles?: readonly Role[];
  darkMode?: boolean;
  onRefreshOverview?: () => void;
  onInTransitCountChange?: (count: number) => void;
}

export interface StockTransferPrefillDraft {
  token: number;
  fromWarehouseCode?: string;
  toWarehouseCode?: string;
  skuId?: string;
  skuCode?: string;
  requestedQty?: number;
}

export function StockTransfersTab({
  roles,
  onRefreshOverview,
  onInTransitCountChange,
}: StockTransfersTabProps) {
  const effectiveRoles = useMemo(
    () => roles ?? getAdminSession()?.user.roles ?? ([] as readonly Role[]),
    [roles],
  );
  const canWriteInventory = hasAdminPermission(
    effectiveRoles,
    Permission.INVENTORY_STOCK_WRITE,
  );
  const showCostData = canReadCostPrice(effectiveRoles);

  const [warehouses, setWarehouses] = useState<WarehouseDto[]>([]);
  const [rawStockLevels, setRawStockLevels] = useState<StockLevelAdminDto[]>(
    [],
  );
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [transferPrefillDraft, setTransferPrefillDraft] =
    useState<StockTransferPrefillDraft | null>(null);
  const [transferSearchExternal, setTransferSearchExternal] = useState<{
    token: number;
    query: string;
  } | null>(null);

  const loadTransferContext = useCallback(async () => {
    const [whRes, stockRes, catList, trRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
      adminFetch<unknown>(
        `/api/v1/admin/inventory/stock-levels${buildQueryString({ limit: 2500 })}`,
      ),
      fetchAdminCatalogSkuDirectory(),
      onInTransitCountChange
        ? adminFetch<unknown>('/api/v1/admin/inventory/transfer-orders')
        : Promise.resolve(null),
    ]);
    if (whRes.ok) {
      setWarehouses(
        extractList<WarehouseDto>(whRes.data, ['items', 'warehouses', 'list']),
      );
    }
    if (stockRes.ok) {
      setRawStockLevels(
        extractList<StockLevelAdminDto>(stockRes.data, [
          'items',
          'stockLevels',
          'list',
        ]),
      );
    }
    if (catList.length > 0) {
      setCatalogSkus(catList);
    }
    if (trRes?.ok && onInTransitCountChange) {
      const list = extractList<WarehouseTransferOrderDto>(trRes.data, [
        'items',
        'transferOrders',
        'transfers',
        'list',
      ]);
      onInTransitCountChange(
        list.filter((t) => t.status === WarehouseTransferStatus.IN_TRANSIT)
          .length,
      );
    }
  }, [onInTransitCountChange]);

  useEffect(() => {
    void loadTransferContext();
  }, [loadTransferContext]);

  const applyIntent = useCallback((intent: AdminNavigateIntentDetail | null) => {
    if (!intent || intent.tab !== 'stock-transfers') return;
    const token = intent.token || nextAdminIntentToken();
    const query = (
      intent.transferCode ||
      intent.search ||
      intent.searchQuery ||
      ''
    ).trim();
    if (
      intent.action === 'OPEN_2STEP_TRANSFER' ||
      intent.fromWarehouseCode ||
      intent.toWarehouseCode ||
      intent.warehouseCode ||
      intent.skuId ||
      intent.skuCode ||
      intent.requestedQty != null ||
      intent.qty != null
    ) {
      setTransferPrefillDraft({
        token,
        fromWarehouseCode: intent.fromWarehouseCode || intent.warehouseCode,
        toWarehouseCode: intent.toWarehouseCode,
        skuId: intent.skuId,
        skuCode: intent.skuCode,
        requestedQty: intent.requestedQty ?? intent.qty,
      });
    } else if (query) {
      setTransferSearchExternal({ token, query });
    }
  }, []);

  useEffect(() => {
    applyIntent(consumeAdminNavigateIntent('stock-transfers'));
    const onNavigate = (event: Event) => {
      const detail = (event as CustomEvent<AdminNavigateIntentDetail>).detail;
      if (detail?.tab === 'stock-transfers') {
        consumeAdminNavigateIntent('stock-transfers');
        applyIntent(detail);
      }
    };
    window.addEventListener('atelier:admin-navigate', onNavigate);
    return () =>
      window.removeEventListener('atelier:admin-navigate', onNavigate);
  }, [applyIntent]);

  const skuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(catalogSkus, rawStockLevels),
    [catalogSkus, rawStockLevels],
  );
  const mergedStockLevels = useMemo(
    () =>
      mergeCatalogSkusWithStockLevels(
        catalogSkus,
        rawStockLevels,
        warehouses[0]?.code || 'CENTRAL_WH',
      ),
    [catalogSkus, rawStockLevels, warehouses],
  );

  // Order destination warehouse second when toWarehouseCode is prefilled so TwoStepTransfersPanel selects it
  const orderedWarehouses = useMemo(() => {
    const dest = transferPrefillDraft?.toWarehouseCode;
    if (!dest || warehouses.length < 2) return warehouses;
    const src =
      transferPrefillDraft?.fromWarehouseCode ||
      warehouses.find((w) => w.code !== dest)?.code;
    return [...warehouses].sort((a, b) => {
      const rank = (code: string) =>
        code === src ? 0 : code === dest ? 1 : 2;
      return rank(a.code) - rank(b.code);
    });
  }, [warehouses, transferPrefillDraft]);

  const handleRefreshInventory = useCallback(async () => {
    await loadTransferContext();
    onRefreshOverview?.();
  }, [loadTransferContext, onRefreshOverview]);

  return (
    <div data-testid="stock-transfers-tab" className="space-y-5">
      <TwoStepTransfersPanel
        warehouses={orderedWarehouses}
        stockLevels={mergedStockLevels}
        rawStockLevels={rawStockLevels}
        skuLookupMap={skuLookupMap}
        transferPrefillDraft={transferPrefillDraft}
        transferSearchExternal={transferSearchExternal}
        canWriteInventory={canWriteInventory}
        showCostData={showCostData}
        onRefreshInventory={handleRefreshInventory}
      />
    </div>
  );
}
