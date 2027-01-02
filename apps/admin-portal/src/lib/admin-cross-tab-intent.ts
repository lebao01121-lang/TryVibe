'use client';

export interface AdminNavigatePoDraftSku {
  skuId: string;
  skuCode: string;
  suggestedQty: number;
}

export interface AdminNavigateIntentDetail {
  tab:
    | 'dashboard'
    | 'analytics-bi'
    | 'inbound-analytics'
    | 'cashflow-ledger'
    | 'payments'
    | 'einvoices'
    | 'orders'
    | 'shipments-cod'
    | 'pos-checkout'
    | 'o2o-reservations'
    | 'rma-warranty'
    | 'chatbot-sessions'
    | 'customers'
    | 'product-reviews'
    | 'rag-kb'
    | 'inventory'
    | 'stock-count-ledger'
    | 'stock-transfers'
    | 'procurement'
    | 'suppliers-payables'
    | 'catalog'
    | 'catalog-taxonomy'
    | 'hero-stage'
    | 'model-styling'
    | 'editorial-seo'
    | 'channel-listings'
    | 'campaigns-flash-sale'
    | 'promotions'
    | 'affiliates'
    | 'audit-logs'
    | 'staff-rbac'
    | 'agency-settings'
    | 'system-health'
    | (string & {});
  action?:
    | 'CREATE_PO'
    | 'CREATE_RTV'
    | 'OPEN_AP_VIETQR'
    | 'OPEN_2STEP_TRANSFER'
    | 'FOCUS_DOCUMENT';
  subTab?: string;
  inboundModeTab?: 'QUICK_GRN' | 'PLANNED_PO';
  warehouseCode?: string;
  fromWarehouseCode?: string;
  toWarehouseCode?: string;
  skus?: AdminNavigatePoDraftSku[];
  skuId?: string;
  skuCode?: string;
  qty?: number;
  requestedQty?: number;
  rmaId?: string;
  rmaCode?: string;
  refundAmountVnd?: number;
  stockFilter?: 'ALL' | 'LOW_OUT' | 'LOW' | 'OUT';
  openCreateRma?: boolean;
  orderCode?: string;
  poCode?: string;
  poNumber?: string;
  grnCode?: string;
  rtvCode?: string;
  transferCode?: string;
  batchCode?: string;
  referenceCode?: string;
  search?: string;
  searchQuery?: string;
  focusRma?: boolean;
  reason?: string;
  token?: number;
}

let adminIntentSeq = 0;
const pendingIntentsByTab = new Map<string, AdminNavigateIntentDetail>();

const SHARED_CONSUME_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  orders: [
    'shipments-cod',
    'pos-checkout',
    'o2o-reservations',
    'rma-warranty',
  ],
  payments: ['einvoices'],
  customers: ['product-reviews'],
  inventory: ['stock-count-ledger'],
  procurement: ['suppliers-payables'],
  catalog: ['catalog-taxonomy', 'channel-listings'],
};

export function nextAdminIntentToken(): number {
  adminIntentSeq += 1;
  return adminIntentSeq;
}

function remapLegacyWorkspaceTab(
  rawDetail: Partial<AdminNavigateIntentDetail>,
): string {
  const cleanedTab = (rawDetail.tab ?? '').trim();
  const upperSub = (rawDetail.subTab ?? '').trim().toUpperCase();
  const lowerSub = (rawDetail.subTab ?? '').trim().toLowerCase();

  if (
    cleanedTab === 'rma' ||
    (cleanedTab === 'orders' &&
      (upperSub === 'RMA' ||
        upperSub === 'RMA_WARRANTY' ||
        Boolean(rawDetail.focusRma) ||
        Boolean(rawDetail.openCreateRma) ||
        Boolean(rawDetail.rmaCode)))
  ) {
    return 'rma-warranty';
  }
  if (
    cleanedTab === 'o2o' ||
    (cleanedTab === 'orders' &&
      (upperSub === 'O2O' || upperSub === 'O2O_RESERVATIONS'))
  ) {
    return 'o2o-reservations';
  }
  if (
    cleanedTab === 'pos' ||
    (cleanedTab === 'orders' &&
      (upperSub === 'POS' || upperSub === 'POS_CHECKOUT'))
  ) {
    return 'pos-checkout';
  }
  if (
    cleanedTab === 'shipments' ||
    cleanedTab === 'cod-settlement' ||
    (cleanedTab === 'orders' &&
      (lowerSub === 'shipments' ||
        lowerSub === 'cod' ||
        upperSub === 'SHIPMENTS_AWB' ||
        upperSub === 'COD_SETTLEMENT' ||
        upperSub === 'SHIPMENTS_COD'))
  ) {
    return 'shipments-cod';
  }
  if (
    cleanedTab === 'transfers' ||
    cleanedTab === 'warehouse-transfers' ||
    (cleanedTab === 'inventory' &&
      (upperSub === 'TRANSFERS_2STEP' ||
        rawDetail.action === 'OPEN_2STEP_TRANSFER'))
  ) {
    return 'stock-transfers';
  }
  if (
    cleanedTab === 'stock-ledger' ||
    cleanedTab === 'cycle-count' ||
    (cleanedTab === 'inventory' &&
      (lowerSub === 'cycle_count_batch' ||
        lowerSub === 'stock_card_valuations' ||
        lowerSub === 'ledger' ||
        lowerSub === 'count_and_ledger'))
  ) {
    return 'stock-count-ledger';
  }
  if (cleanedTab === 'inventory' && lowerSub === 'showrooms_o2o') {
    return 'agency-settings';
  }
  if (
    cleanedTab === 'suppliers' ||
    (cleanedTab === 'procurement' &&
      (rawDetail.action === 'OPEN_AP_VIETQR' ||
        upperSub === 'AP_VIETQR' ||
        upperSub === 'SUPPLIERS_MOQ_SLA' ||
        upperSub === 'SUPPLIERS_PAYABLES'))
  ) {
    return 'suppliers-payables';
  }
  if (cleanedTab === 'catalog' && upperSub === 'CHANNEL_LISTINGS') {
    return 'channel-listings';
  }
  if (
    cleanedTab === 'categories' ||
    (cleanedTab === 'catalog' &&
      (upperSub === 'CATEGORIES' ||
        upperSub === 'BRAND_LINES' ||
        upperSub === 'SIZE_CHARTS' ||
        upperSub === 'TAXONOMY'))
  ) {
    return 'catalog-taxonomy';
  }
  if (cleanedTab === 'customers' && lowerSub === 'rag-kb') {
    return 'rag-kb';
  }
  if (
    cleanedTab === 'reviews' ||
    (cleanedTab === 'customers' &&
      (lowerSub === 'reviews' || lowerSub === 'product-reviews'))
  ) {
    return 'product-reviews';
  }
  if (cleanedTab === 'customers' && lowerSub === 'notifications') {
    return 'audit-logs';
  }
  if (cleanedTab === 'inbound-chart') {
    return 'inbound-analytics';
  }
  if (
    cleanedTab === 'cashflow' ||
    (cleanedTab === 'payments' &&
      (lowerSub === 'cashflow' || lowerSub === 'cashflow-ledger'))
  ) {
    return 'cashflow-ledger';
  }
  if (
    cleanedTab === 'einvoice' ||
    cleanedTab === 'einvoice-receipts' ||
    (cleanedTab === 'payments' &&
      (lowerSub === 'einvoices' ||
        lowerSub === 'einvoice_receipts' ||
        lowerSub === 'receipts'))
  ) {
    return 'einvoices';
  }
  if (cleanedTab === 'payments' && lowerSub === 'webhooks') {
    return 'audit-logs';
  }
  if (
    cleanedTab === 'reports' ||
    (cleanedTab === 'payments' && lowerSub === 'reports')
  ) {
    return 'analytics-bi';
  }
  if (
    cleanedTab === 'model-styling-studio' ||
    cleanedTab === 'lookbook' ||
    (cleanedTab === 'hero-stage' &&
      (lowerSub === 'model-styling-studio' ||
        lowerSub === 'model-styling' ||
        lowerSub === 'lookbook'))
  ) {
    return 'model-styling';
  }
  if (
    cleanedTab === 'campaign' ||
    cleanedTab === 'editorial-cms' ||
    (cleanedTab === 'hero-stage' &&
      (lowerSub === 'campaign' ||
        lowerSub === 'editorial-cms' ||
        lowerSub === 'editorial-seo'))
  ) {
    return 'editorial-seo';
  }
  if (cleanedTab === 'campaigns-flash-sale' && lowerSub === 'promotions') {
    return 'promotions';
  }
  if (
    cleanedTab === 'audit' ||
    (cleanedTab === 'agency-settings' &&
      (lowerSub === 'audit' || lowerSub === 'audit-logs'))
  ) {
    return 'audit-logs';
  }
  if (
    cleanedTab === 'iam' ||
    (cleanedTab === 'agency-settings' &&
      (lowerSub === 'iam' || lowerSub === 'staff-rbac'))
  ) {
    return 'staff-rbac';
  }
  if (
    cleanedTab === 'ops' ||
    (cleanedTab === 'agency-settings' &&
      (lowerSub === 'ops' || lowerSub === 'system-health'))
  ) {
    return 'system-health';
  }
  return cleanedTab;
}

export function recordAdminNavigateIntent(
  rawDetail: Partial<AdminNavigateIntentDetail> | null | undefined,
): AdminNavigateIntentDetail | null {
  if (!rawDetail || typeof rawDetail.tab !== 'string' || !rawDetail.tab.trim()) {
    return null;
  }
  const cleanedRawTab = rawDetail.tab.trim();
  const lowerRawSub = (rawDetail.subTab ?? '').trim().toLowerCase();
  const normalizedTab = remapLegacyWorkspaceTab(rawDetail);
  const effectiveSubTab =
    normalizedTab === 'audit-logs' &&
    cleanedRawTab === 'payments' &&
    lowerRawSub === 'webhooks'
      ? 'webhooks'
      : normalizedTab === 'audit-logs' &&
          cleanedRawTab === 'customers' &&
          lowerRawSub === 'notifications'
        ? 'notifications'
        : rawDetail.subTab;

  const stamped: AdminNavigateIntentDetail = {
    ...rawDetail,
    tab: normalizedTab,
    ...(effectiveSubTab !== undefined ? { subTab: effectiveSubTab } : {}),
    token:
      typeof rawDetail.token === 'number' && rawDetail.token > 0
        ? rawDetail.token
        : nextAdminIntentToken(),
  };
  pendingIntentsByTab.set(stamped.tab, stamped);
  return stamped;
}

export function consumeAdminNavigateIntent(
  tab: string,
): AdminNavigateIntentDetail | null {
  const direct = pendingIntentsByTab.get(tab) ?? null;
  if (direct) {
    pendingIntentsByTab.delete(tab);
    return direct;
  }
  const aliases = SHARED_CONSUME_FALLBACKS[tab];
  if (aliases) {
    for (const alias of aliases) {
      const found = pendingIntentsByTab.get(alias);
      if (found) {
        pendingIntentsByTab.delete(alias);
        return found;
      }
    }
  }
  return null;
}

export function dispatchAdminNavigate(
  detail: AdminNavigateIntentDetail,
): AdminNavigateIntentDetail {
  const stamped = recordAdminNavigateIntent(detail) ?? {
    ...detail,
    tab: remapLegacyWorkspaceTab(detail),
    token: nextAdminIntentToken(),
  };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('atelier:admin-navigate', {
        detail: stamped,
      }),
    );
  }
  return stamped;
}

export interface RecognizedInventoryDocLink {
  code: string;
  kind: 'ORDER' | 'O2O' | 'RMA' | 'PO' | 'GRN' | 'RTV' | 'TRANSFER' | 'BATCH';
  titleVi: string;
  intent: AdminNavigateIntentDetail;
}

const DOC_CODE_REGEX =
  /\b((?:ORD|O2O|EX|RMA|PO|GRN|RTV|WTO|TRF|LOT)-[A-Z0-9][A-Z0-9_-]*)\b/gi;

export function classifyInventoryDocumentCode(
  rawCode: string | null | undefined,
): RecognizedInventoryDocLink | null {
  const code = rawCode?.trim().toUpperCase() || '';
  if (!code) return null;

  if (code.startsWith('ORD-') || code.startsWith('EX-')) {
    return {
      code,
      kind: 'ORDER',
      titleVi: `Mở đơn hàng ${code} tại Đơn giao Online`,
      intent: {
        tab: 'orders',
        action: 'FOCUS_DOCUMENT',
        orderCode: code,
        referenceCode: code,
      },
    };
  }
  if (code.startsWith('O2O-')) {
    return {
      code,
      kind: 'O2O',
      titleVi: `Mở lịch giữ đồ cửa hàng ${code}`,
      intent: {
        tab: 'o2o-reservations',
        action: 'FOCUS_DOCUMENT',
        subTab: 'O2O_RESERVATIONS',
        orderCode: code,
        referenceCode: code,
      },
    };
  }
  if (code.startsWith('RMA-')) {
    return {
      code,
      kind: 'RMA',
      titleVi: `Mở phiếu đổi trả / bảo hành ${code}`,
      intent: {
        tab: 'rma-warranty',
        action: 'FOCUS_DOCUMENT',
        subTab: 'RMA',
        rmaCode: code,
        referenceCode: code,
        focusRma: true,
      },
    };
  }
  if (code.startsWith('PO-')) {
    return {
      code,
      kind: 'PO',
      titleVi: `Mở đơn đặt xưởng ${code} tại Nhập hàng & Đặt xưởng`,
      intent: {
        tab: 'procurement',
        action: 'FOCUS_DOCUMENT',
        subTab: 'PO_QUICK_GRN',
        poCode: code,
        search: code,
      },
    };
  }
  if (code.startsWith('GRN-')) {
    return {
      code,
      kind: 'GRN',
      titleVi: `Mở phiếu nhập kho ${code} tại Nhập hàng & Đặt xưởng`,
      intent: {
        tab: 'procurement',
        action: 'FOCUS_DOCUMENT',
        subTab: 'GRN_RTV',
        grnCode: code,
        search: code,
      },
    };
  }
  if (code.startsWith('RTV-')) {
    return {
      code,
      kind: 'RTV',
      titleVi: `Mở phiếu xuất trả xưởng ${code} tại Nhập hàng & Đặt xưởng`,
      intent: {
        tab: 'procurement',
        action: 'FOCUS_DOCUMENT',
        subTab: 'GRN_RTV',
        rtvCode: code,
        search: code,
      },
    };
  }
  if (code.startsWith('WTO-') || code.startsWith('TRF-')) {
    return {
      code,
      kind: 'TRANSFER',
      titleVi: `Mở phiếu điều chuyển kho ${code}`,
      intent: {
        tab: 'stock-transfers',
        action: 'FOCUS_DOCUMENT',
        subTab: 'TRANSFERS_2STEP',
        transferCode: code,
        search: code,
      },
    };
  }
  if (code.startsWith('LOT-')) {
    return {
      code,
      kind: 'BATCH',
      titleVi: `Xem lô giá vốn ${code}`,
      intent: {
        tab: 'stock-count-ledger',
        action: 'FOCUS_DOCUMENT',
        subTab: 'STOCK_CARD_VALUATIONS',
        batchCode: code,
        search: code,
      },
    };
  }
  return null;
}

export function extractRecognizedDocumentLinks(
  rawText: string | null | undefined,
): RecognizedInventoryDocLink[] {
  if (!rawText || typeof rawText !== 'string') return [];
  const seen = new Set<string>();
  const results: RecognizedInventoryDocLink[] = [];
  for (const match of rawText.matchAll(DOC_CODE_REGEX)) {
    const candidate = match[1]?.toUpperCase();
    if (!candidate || seen.has(candidate)) continue;
    const classified = classifyInventoryDocumentCode(candidate);
    if (classified) {
      seen.add(candidate);
      results.push(classified);
    }
  }
  return results;
}
