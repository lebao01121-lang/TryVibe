import { z } from 'zod';

export const Role = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  CATALOG_AI_OPERATOR: 'CATALOG_AI_OPERATOR',
  WAREHOUSE_MANAGER: 'WAREHOUSE_MANAGER',
  ORDER_STAFF: 'ORDER_STAFF',
  SUPPLIER: 'SUPPLIER',
  CUSTOMER: 'CUSTOMER',
} as const;

export type Role = (typeof Role)[keyof typeof Role];

export const ALL_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
  Role.SUPPLIER,
  Role.CUSTOMER,
] as const;

export const RoleSchema = z.enum([
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
  Role.SUPPLIER,
  Role.CUSTOMER,
]);

export const ROLE_DISPLAY_LABELS_VI: Readonly<Record<Role, string>> = {
  [Role.SUPER_ADMIN]: 'Quản trị cao nhất',
  [Role.CATALOG_AI_OPERATOR]: 'Vận hành Sản phẩm & AI',
  [Role.WAREHOUSE_MANAGER]: 'Quản lý Kho vận',
  [Role.ORDER_STAFF]: 'Nhân viên Đơn hàng',
  [Role.SUPPLIER]: 'Đối tác Cung ứng',
  [Role.CUSTOMER]: 'Khách hàng',
} as const;

export const ROLE_DISPLAY_SHORT_LABELS_VI: Readonly<Record<Role, string>> = {
  [Role.SUPER_ADMIN]: 'Quản trị',
  [Role.CATALOG_AI_OPERATOR]: 'Sản phẩm & AI',
  [Role.WAREHOUSE_MANAGER]: 'Kho vận',
  [Role.ORDER_STAFF]: 'Đơn hàng',
  [Role.SUPPLIER]: 'Đối tác',
  [Role.CUSTOMER]: 'Khách hàng',
} as const;

export const ROLE_DISPLAY_DESCRIPTIONS_VI: Readonly<Record<Role, string>> = {
  [Role.SUPER_ADMIN]: 'Toàn quyền hệ thống, phân quyền tài khoản & bảo mật',
  [Role.CATALOG_AI_OPERATOR]: 'Quản lý danh mục sản phẩm, bộ sưu tập & phòng thử đồ AI',
  [Role.WAREHOUSE_MANAGER]: 'Quản lý tồn kho, nhập/xuất kho & điều chuyển',
  [Role.ORDER_STAFF]: 'Xử lý đơn hàng, giao vận & yêu cầu đổi trả (RMA)',
  [Role.SUPPLIER]: 'Cổng đối tác B2B: quản lý nguồn hàng & phiếu giao',
  [Role.CUSTOMER]: 'Khách mua sắm & sử dụng phòng thử đồ AI',
} as const;

export function formatRoleLabelVi(role: string): string {
  if (!role) return '';
  const normalized = role.trim().toUpperCase() as Role;
  return ROLE_DISPLAY_LABELS_VI[normalized] ?? role;
}

export function formatRoleShortLabelVi(role: string): string {
  if (!role) return '';
  const normalized = role.trim().toUpperCase() as Role;
  return ROLE_DISPLAY_SHORT_LABELS_VI[normalized] ?? role;
}

export function getRoleDescriptionVi(role: string): string {
  if (!role) return '';
  const normalized = role.trim().toUpperCase() as Role;
  return (
    ROLE_DISPLAY_DESCRIPTIONS_VI[normalized] ??
    (role.trim() ? `Vai trò hệ thống (${role.trim()})` : '')
  );
}

export const Portal = {
  STOREFRONT: 'STOREFRONT',
  ADMIN_PORTAL: 'ADMIN_PORTAL',
  PARTNER_PORTAL: 'PARTNER_PORTAL',
} as const;

export type Portal = (typeof Portal)[keyof typeof Portal];

export const PortalSchema = z.enum([
  Portal.STOREFRONT,
  Portal.ADMIN_PORTAL,
  Portal.PARTNER_PORTAL,
]);

export const ACTIVE_PORTALS: readonly Portal[] = [
  Portal.STOREFRONT,
  Portal.ADMIN_PORTAL,
] as const;

export const ACTIVE_LOGIN_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
  Role.CUSTOMER,
] as const;

export const ASSIGNABLE_ROLES: readonly Role[] = ACTIVE_LOGIN_ROLES;

export const AUTH_PERMISSIONS_UPDATED_EVENT = 'auth:permissions_updated' as const;

export type AuthPermissionsUpdatedReason =
  | 'ROLES_UPDATED'
  | 'ROLE_PERMISSIONS_UPDATED'
  | 'STATUS_UPDATED';

export interface AuthPermissionsUpdatedEventPayload {
  userId?: string;
  roleId?: string;
  roles?: Role[];
  status?: string;
  permissionVersion?: number;
  reason: AuthPermissionsUpdatedReason;
  updatedAt: string;
}

/**
 * Architecture v9.0 (2 Portals :3000 & :3001):
 * `SUPPLIER` is preserved in `Role` & `ROLE_DISPLAY_LABELS_VI` strictly for historical
 * `audit_logs` / `IamAuditTab` display. Accounts holding ONLY `[Role.SUPPLIER]` (or empty roles)
 * are blocked from login, whereas active accounts that carry at least one valid role in
 * `ACTIVE_LOGIN_ROLES` are allowed even if a legacy `SUPPLIER` link has not yet been pruned.
 */
export function isLoginAllowedForRoles(roles: readonly Role[] | Role): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  return roleList.length > 0 && roleList.some((role) => ACTIVE_LOGIN_ROLES.includes(role));
}

export const ADMIN_PORTAL_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
] as const;

export const PARTNER_PORTAL_ROLES: readonly Role[] = [] as const;

export const STOREFRONT_ROLES: readonly Role[] = [
  Role.CUSTOMER,
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ORDER_STAFF,
] as const;

export const ROLE_PORTAL_MATRIX: Readonly<Record<Role, readonly Portal[]>> = {
  [Role.SUPER_ADMIN]: [Portal.ADMIN_PORTAL, Portal.STOREFRONT],
  [Role.CATALOG_AI_OPERATOR]: [Portal.ADMIN_PORTAL, Portal.STOREFRONT],
  [Role.WAREHOUSE_MANAGER]: [Portal.ADMIN_PORTAL, Portal.STOREFRONT],
  [Role.ORDER_STAFF]: [Portal.ADMIN_PORTAL, Portal.STOREFRONT],
  [Role.SUPPLIER]: [],
  [Role.CUSTOMER]: [Portal.STOREFRONT],
} as const;

export function canAccessPortal(roles: readonly Role[] | Role, portal: Portal): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  return roleList.some((role) => ROLE_PORTAL_MATRIX[role]?.includes(portal) ?? false);
}

export const Permission = {
  CATALOG_PRODUCT_READ: 'catalog.product.read',
  CATALOG_PRODUCT_WRITE: 'catalog.product.write',
  CATALOG_AI_APPROVE: 'catalog.ai.approve',
  CATALOG_MEDIA_PROCESS: 'catalog.media.process',
  INVENTORY_STOCK_READ: 'inventory.stock.read',
  INVENTORY_STOCK_WRITE: 'inventory.stock.write',
  INVENTORY_PO_READ: 'inventory.po.read',
  INVENTORY_PO_CREATE: 'inventory.po.create',
  INVENTORY_PO_APPROVE: 'inventory.po.approve',
  INVENTORY_GRN_APPROVE: 'inventory.grn.approve',
  ORDER_READ: 'order.read',
  ORDER_MANAGE: 'order.manage',
  ORDER_CREATE_POS: 'order.create.pos',
  ORDER_EDIT: 'order.edit',
  ORDER_COD_RECONCILE: 'order.cod.reconcile',
  ORDER_REFUND_APPROVE: 'order.refund.approve',
  ORDER_RMA_MANAGE: 'order.rma.manage',
  EINVOICE_MANAGE: 'einvoice.manage',
  EINVOICE_READ: 'einvoice.read',
  FINANCE_COST_PRICE_READ: 'finance.cost_price.read',
  PROCUREMENT_COST_PRICE_READ: 'procurement.cost_price.read',
  PROCUREMENT_INBOUND_MANAGE: 'procurement.inbound.manage',
  PROCUREMENT_RFQ_MANAGE: 'procurement.rfq.manage',
  PROCUREMENT_3WAY_MATCH: 'procurement.3way.match',
  PROCUREMENT_RTV_MANAGE: 'procurement.rtv.manage',
  SUPPLIER_PORTAL_ACCESS: 'supplier.portal.access',
  SUPPLIER_PO_CONFIRM: 'supplier.po.confirm',
  SUPPLIER_RFQ_QUOTE: 'supplier.rfq.quote',
  SUPPLIER_ASN_MANAGE: 'supplier.asn.manage',
  SUPPLIER_INVOICE_SUBMIT: 'supplier.invoice.submit',
  TRYON_SIGNALS_READ: 'tryon.signals.read',
  MARKETING_CAMPAIGN_MANAGE: 'marketing.campaign.manage',
  MARKETING_HITL_APPROVE: 'marketing.hitl.approve',
  MEDIA_ASSET_FORCE_DELETE: 'media.asset.force_delete',
  CHATBOT_SESSION_READ: 'chatbot.session.read',
  CHATBOT_SESSION_HANDOVER: 'chatbot.session.handover',
  CHATBOT_SESSION_ANNOTATE: 'chatbot.session.annotate',
  CHATBOT_SESSION_MODERATE: 'chatbot.session.moderate',
  COPILOT_ACCESS: 'copilot.access',
  CUSTOMER_COPILOT_ACCESS: 'customer.copilot.access',
  ADMIN_RBAC_MANAGE: 'admin.rbac.manage',
  ADMIN_AUDIT_READ: 'admin.audit.read',
} as const;

export type Permission = (typeof Permission)[keyof typeof Permission];

export const ALL_PERMISSIONS: readonly Permission[] = Object.values(Permission);

export const PermissionSchema = z.enum([
  Permission.CATALOG_PRODUCT_READ,
  Permission.CATALOG_PRODUCT_WRITE,
  Permission.CATALOG_AI_APPROVE,
  Permission.CATALOG_MEDIA_PROCESS,
  Permission.INVENTORY_STOCK_READ,
  Permission.INVENTORY_STOCK_WRITE,
  Permission.INVENTORY_PO_READ,
  Permission.INVENTORY_PO_CREATE,
  Permission.INVENTORY_PO_APPROVE,
  Permission.INVENTORY_GRN_APPROVE,
  Permission.ORDER_READ,
  Permission.ORDER_MANAGE,
  Permission.ORDER_CREATE_POS,
  Permission.ORDER_EDIT,
  Permission.ORDER_COD_RECONCILE,
  Permission.ORDER_REFUND_APPROVE,
  Permission.ORDER_RMA_MANAGE,
  Permission.EINVOICE_MANAGE,
  Permission.EINVOICE_READ,
  Permission.FINANCE_COST_PRICE_READ,
  Permission.PROCUREMENT_COST_PRICE_READ,
  Permission.PROCUREMENT_INBOUND_MANAGE,
  Permission.PROCUREMENT_RFQ_MANAGE,
  Permission.PROCUREMENT_3WAY_MATCH,
  Permission.PROCUREMENT_RTV_MANAGE,
  Permission.SUPPLIER_PORTAL_ACCESS,
  Permission.SUPPLIER_PO_CONFIRM,
  Permission.SUPPLIER_RFQ_QUOTE,
  Permission.SUPPLIER_ASN_MANAGE,
  Permission.SUPPLIER_INVOICE_SUBMIT,
  Permission.TRYON_SIGNALS_READ,
  Permission.MARKETING_CAMPAIGN_MANAGE,
  Permission.MARKETING_HITL_APPROVE,
  Permission.MEDIA_ASSET_FORCE_DELETE,
  Permission.CHATBOT_SESSION_READ,
  Permission.CHATBOT_SESSION_HANDOVER,
  Permission.CHATBOT_SESSION_ANNOTATE,
  Permission.CHATBOT_SESSION_MODERATE,
  Permission.COPILOT_ACCESS,
  Permission.CUSTOMER_COPILOT_ACCESS,
  Permission.ADMIN_RBAC_MANAGE,
  Permission.ADMIN_AUDIT_READ,
]);

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  [Role.SUPER_ADMIN]: [
    Permission.CATALOG_PRODUCT_READ,
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_STOCK_WRITE,
    Permission.INVENTORY_PO_READ,
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
    Permission.INVENTORY_GRN_APPROVE,
    Permission.ORDER_READ,
    Permission.ORDER_MANAGE,
    Permission.ORDER_CREATE_POS,
    Permission.ORDER_EDIT,
    Permission.ORDER_COD_RECONCILE,
    Permission.ORDER_REFUND_APPROVE,
    Permission.ORDER_RMA_MANAGE,
    Permission.EINVOICE_MANAGE,
    Permission.EINVOICE_READ,
    Permission.FINANCE_COST_PRICE_READ,
    Permission.PROCUREMENT_COST_PRICE_READ,
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.PROCUREMENT_RFQ_MANAGE,
    Permission.PROCUREMENT_3WAY_MATCH,
    Permission.PROCUREMENT_RTV_MANAGE,
    Permission.TRYON_SIGNALS_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.MARKETING_HITL_APPROVE,
    Permission.MEDIA_ASSET_FORCE_DELETE,
    Permission.CHATBOT_SESSION_READ,
    Permission.CHATBOT_SESSION_HANDOVER,
    Permission.CHATBOT_SESSION_ANNOTATE,
    Permission.CHATBOT_SESSION_MODERATE,
    Permission.COPILOT_ACCESS,
    Permission.CUSTOMER_COPILOT_ACCESS,
    Permission.ADMIN_RBAC_MANAGE,
    Permission.ADMIN_AUDIT_READ,
  ],
  [Role.CATALOG_AI_OPERATOR]: [
    Permission.CATALOG_PRODUCT_READ,
    Permission.CATALOG_PRODUCT_WRITE,
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.INVENTORY_STOCK_READ,
    Permission.TRYON_SIGNALS_READ,
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.CHATBOT_SESSION_READ,
    Permission.CHATBOT_SESSION_HANDOVER,
    Permission.CHATBOT_SESSION_ANNOTATE,
    Permission.COPILOT_ACCESS,
  ],
  [Role.WAREHOUSE_MANAGER]: [
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_STOCK_WRITE,
    Permission.INVENTORY_PO_READ,
    Permission.INVENTORY_PO_CREATE,
    Permission.INVENTORY_PO_APPROVE,
    Permission.INVENTORY_GRN_APPROVE,
    Permission.PROCUREMENT_COST_PRICE_READ,
    Permission.PROCUREMENT_INBOUND_MANAGE,
    Permission.PROCUREMENT_RFQ_MANAGE,
    Permission.PROCUREMENT_3WAY_MATCH,
    Permission.PROCUREMENT_RTV_MANAGE,
    Permission.EINVOICE_READ,
    Permission.TRYON_SIGNALS_READ,
    Permission.CHATBOT_SESSION_READ,
    Permission.COPILOT_ACCESS,
  ],
  [Role.ORDER_STAFF]: [
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ORDER_READ,
    Permission.ORDER_MANAGE,
    Permission.ORDER_CREATE_POS,
    Permission.ORDER_EDIT,
    Permission.ORDER_RMA_MANAGE,
    Permission.EINVOICE_READ,
    Permission.CHATBOT_SESSION_READ,
    Permission.CHATBOT_SESSION_HANDOVER,
    Permission.COPILOT_ACCESS,
  ],
  [Role.SUPPLIER]: [
    Permission.SUPPLIER_PORTAL_ACCESS,
    Permission.SUPPLIER_PO_CONFIRM,
    Permission.SUPPLIER_RFQ_QUOTE,
    Permission.SUPPLIER_ASN_MANAGE,
    Permission.SUPPLIER_INVOICE_SUBMIT,
    Permission.INVENTORY_PO_READ,
  ],
  [Role.CUSTOMER]: [Permission.CATALOG_PRODUCT_READ, Permission.CUSTOMER_COPILOT_ACCESS],
} as const;

export function hasPermission(roles: readonly Role[] | Role, permission: Permission): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  return roleList.some((role) => ROLE_PERMISSIONS[role]?.includes(permission) ?? false);
}

export function hasAnyPermission(
  roles: readonly Role[] | Role,
  permissions: readonly Permission[],
): boolean {
  return permissions.some((permission) => hasPermission(roles, permission));
}

export const STAGE5_RESTRICTED_FIELD_KEYS = [
  // Core moving WAC, valuation & FIFO lot costs
  'weighted_avg_cost_vnd',
  'weightedAvgCostVnd',
  'total_inventory_value_vnd',
  'totalInventoryValueVnd',
  'last_grn_unit_cost_vnd',
  'lastGrnUnitCostVnd',
  'landed_unit_cost_vnd',
  'landedUnitCostVnd',
  'freight_cost_vnd',
  'freightCostVnd',
  'import_duty_vnd',
  'importDutyVnd',
  'packaging_cost_vnd',
  'packagingCostVnd',
  'other_landed_cost_vnd',
  'otherLandedCostVnd',
  'unit_cost_vnd',
  'unitCostVnd',
  'total_value_vnd',
  'totalValueVnd',
  'wac_after_vnd',
  'wacAfterVnd',
  'unit_cost_snapshot_vnd',
  'unitCostSnapshotVnd',
  'cogs_total_vnd',
  'cogsTotalVnd',
  // P&L 4-layer waterfall margins, COGS, fees & subsidies
  'gross_profit_vnd',
  'grossProfitVnd',
  'gross_margin_pct',
  'grossMarginPct',
  'contribution_margin_vnd',
  'contributionMarginVnd',
  'contribution_margin_pct',
  'contributionMarginPct',
  'gateway_fee_vnd',
  'gatewayFeeVnd',
  'net_settled_vnd',
  'netSettledVnd',
  'realized_cogs_vnd',
  'realizedCogsVnd',
  'rma_restock_cogs_reversal_vnd',
  'rmaRestockCogsReversalVnd',
  'restock_cogs_reversal_vnd',
  'restockCogsReversalVnd',
  'rma_shrinkage_loss_vnd',
  'rmaShrinkageLossVnd',
  'shipping_subsidy_vnd',
  'shippingSubsidyVnd',
  // Stock card & lot valuation monetary balances
  'opening_value_vnd',
  'openingValueVnd',
  'closing_value_vnd',
  'closingValueVnd',
  'closing_wac_vnd',
  'closingWacVnd',
  'running_value_after_vnd',
  'runningValueAfterVnd',
  'remaining_value_vnd',
  'remainingValueVnd',
  'value_variance_vnd',
  'valueVarianceVnd',
  'total_landed_cost_vnd',
  'totalLandedCostVnd',
  'allocated_landed_cost_vnd',
  'allocatedLandedCostVnd',
  'effective_unit_cost_vnd',
  'effectiveUnitCostVnd',
  'inventory_value_vnd',
  'inventoryValueVnd',
  'aging_value_vnd',
  'agingValueVnd',
  'wac_vnd',
  'wacVnd',
  'landed_cost_vnd',
  'landedCostVnd',
] as const;

const STAGE6_NEW_RESTRICTED_FIELD_KEYS = [
  'debit_offset_vnd',
  'debitOffsetVnd',
  'deposit_deducted_vnd',
  'depositDeductedVnd',
  'deposit_paid_vnd',
  'depositPaidVnd',
  'balance_due_vnd',
  'balanceDueVnd',
  'base_unit_cost_vnd',
  'baseUnitCostVnd',
  'moq_unit_cost_vnd',
  'moqUnitCostVnd',
  'total_return_value_vnd',
  'totalReturnValueVnd',
  'carrier_fee_variance_vnd',
  'carrierFeeVarianceVnd',
  'expected_fee_vnd',
  'expectedFeeVnd',
  'actual_fee_vnd',
  'actualFeeVnd',
] as const;

export const STAGE6_RESTRICTED_FIELD_KEYS = [
  ...STAGE6_NEW_RESTRICTED_FIELD_KEYS,
  'allocated_landed_cost_vnd',
  'allocatedLandedCostVnd',
] as const;

export const STAGE9B_RESTRICTED_FIELD_KEYS = [
  // Stage 9B BI GMROI, Capital Valuation, Aging Value, NHAP_AI v2 & Supplier Profitability monetary/margin keys
  // Note: `gmroiBand` ('EXCELLENT' | 'HEALTHY' | 'WATCH' | 'LOW') is intentionally UNRESTRICTED
  // so CATALOG_AI_OPERATOR receives safe qualitative ranking without leaking numeric GMROI/COGS/WAC.
  'gmroi',
  'supplier_gmroi',
  'supplierGmroi',
  'avg_inventory_value_vnd',
  'avgInventoryValueVnd',
  'avg_inventory_cost_value_vnd',
  'avgInventoryCostValueVnd',
  'annualized_cogs_vnd',
  'annualizedCogsVnd',
  'aging_value',
  'agingValue',
  'aging_value_0_30_vnd',
  'agingValue0To30Vnd',
  'aging_value_31_60_vnd',
  'agingValue31To60Vnd',
  'aging_value_61_90_vnd',
  'agingValue61To90Vnd',
  'aging_value_90_plus_vnd',
  'agingValue90PlusVnd',
  'applied_unit_cost_vnd',
  'appliedUnitCostVnd',
  'packaging_cost_total_vnd',
  'packagingCostTotalVnd',
  'total_po_value_vnd',
  'totalPoValueVnd',
  'total_grn_value_vnd',
  'totalGrnValueVnd',
  'total_rtv_value_vnd',
  'totalRtvValueVnd',
  'ap_balance_due_vnd',
  'apBalanceDueVnd',
  'affiliate_marketing_cost_vnd',
  'affiliateMarketingCostVnd',
] as const;

export const STAGE8_MARKETING_RESTRICTED_FIELD_KEYS = [
  // Stage 8 Marketing Upgrade: Campaign True Net ROAS & KOL Seeding COGS/WAC keys
  'cogs_wac_vnd',
  'cogsWacVnd',
  'seeding_cogs_vnd',
  'seedingCogsVnd',
  'true_net_profit_vnd',
  'trueNetProfitVnd',
  'true_net_roas',
  'trueNetRoas',
  'net_profit_vnd',
  'netProfitVnd',
] as const;

export const WAVE2_ERP_RESTRICTED_FIELD_KEYS = [
  // Wave 2 ERP Audit: complete coverage for WAC, Landed Cost, COGS, Seeding COGS, Supplier Margins & Internal Cost keys
  'wac',
  'moving_wac_vnd',
  'movingWacVnd',
  'opening_wac_vnd',
  'openingWacVnd',
  'sku_wac_vnd',
  'skuWacVnd',
  'landed_cost',
  'landedCost',
  'gross_cogs_vnd',
  'grossCogsVnd',
  'realized_cogs_30d_vnd',
  'realizedCogs30dVnd',
  'total_seeding_cogs_vnd',
  'totalSeedingCogsVnd',
  'supplier_margin_vnd',
  'supplierMarginVnd',
  'supplier_margin_pct',
  'supplierMarginPct',
  'supplier_gross_profit_vnd',
  'supplierGrossProfitVnd',
  'supplier_gross_margin_pct',
  'supplierGrossMarginPct',
  'supplier_profit_vnd',
  'supplierProfitVnd',
  'internal_cost_vnd',
  'internalCostVnd',
  'internal_unit_cost_vnd',
  'internalUnitCostVnd',
  'internal_margin_pct',
  'internalMarginPct',
  'quoted_unit_cost_vnd',
  'quotedUnitCostVnd',
  'proposed_unit_cost_vnd',
  'proposedUnitCostVnd',
  'target_unit_cost_vnd',
  'targetUnitCostVnd',
  'po_unit_cost_vnd',
  'poUnitCostVnd',
  'tier_unit_cost_vnd',
  'tierUnitCostVnd',
  'debit_note_total_vnd',
  'debitNoteTotalVnd',
  'ending_inventory_value_vnd',
  'endingInventoryValueVnd',
  'gross_profit_30d_vnd',
  'grossProfit30dVnd',
  'line_return_value_vnd',
  'lineReturnValueVnd',
] as const;

export const LAYER5_RESTRICTED_FIELD_KEYS = [
  // Legacy & existing cost/margin keys
  'cost_price',
  'costPrice',
  'costPriceVnd',
  'cost_price_vnd',
  'giaNhap',
  'gia_nhap',
  'cogs',
  'cogsVnd',
  'cogs_vnd',
  'totalCogsVnd',
  'total_cogs_vnd',
  'grossMarginVnd',
  'gross_margin_vnd',
  'marginPct',
  'margin_pct',
  'avgCostVnd',
  'avg_cost_vnd',
  'averageCostVnd',
  'average_cost_vnd',
  'estimatedCostVnd',
  'estimated_cost_vnd',
  'totalCostVnd',
  'total_cost_vnd',
  'lineCostVnd',
  'line_cost_vnd',
  'wholesaleCostVnd',
  'wholesale_cost_vnd',
  'wholesalePriceVnd',
  'wholesale_price_vnd',
  'supplierCost',
  'supplier_cost',
  'supplierPayable',
  'supplier_payable',
  // Stage 5 Moving WAC, FIFO Lots, Landed Cost, Stock Card & P&L Waterfall keys
  ...STAGE5_RESTRICTED_FIELD_KEYS,
  // Stage 6 B2B AP / Debit Note / RTV / Carrier Fee Variance keys
  ...STAGE6_NEW_RESTRICTED_FIELD_KEYS,
  // Stage 9B BI GMROI, Aging Value, Applied Unit Cost & Supplier Profitability keys
  ...STAGE9B_RESTRICTED_FIELD_KEYS,
  // Stage 8 Marketing Upgrade: Campaign True Net ROAS & KOL Seeding COGS/WAC keys
  ...STAGE8_MARKETING_RESTRICTED_FIELD_KEYS,
  // Wave 2 ERP Audit: complete WAC, Landed Cost, COGS, Supplier Margin & Internal Cost keys
  ...WAVE2_ERP_RESTRICTED_FIELD_KEYS,
] as const;

export type Layer5RestrictedFieldKey = (typeof LAYER5_RESTRICTED_FIELD_KEYS)[number];

export const LAYER5_RESTRICTED_FIELD_KEY_SET: ReadonlySet<string> = new Set(
  LAYER5_RESTRICTED_FIELD_KEYS,
);

const LAYER5_RESTRICTED_FIELD_LOWER_SET: ReadonlySet<string> = new Set(
  LAYER5_RESTRICTED_FIELD_KEYS.map((key) => key.toLowerCase()),
);

export function isLayer5RestrictedFieldKey(key: string): boolean {
  if (!key) {
    return false;
  }
  return (
    LAYER5_RESTRICTED_FIELD_KEY_SET.has(key) ||
    LAYER5_RESTRICTED_FIELD_LOWER_SET.has(key.toLowerCase())
  );
}

/**
 * Preserved legacy export synchronized with the canonical `LAYER5_RESTRICTED_FIELD_KEYS` list
 * so both `apps/bff` and `packages/ai-harness` stay 100% aligned.
 */
export const RESTRICTED_COST_FIELDS = LAYER5_RESTRICTED_FIELD_KEYS;

export function canReadCostPrice(
  roles: readonly Role[] | Role,
  grantedPermissions?: readonly Permission[],
): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  if (Array.isArray(grantedPermissions)) {
    return (
      roleList.includes(Role.SUPER_ADMIN) ||
      grantedPermissions.includes(Permission.FINANCE_COST_PRICE_READ) ||
      grantedPermissions.includes(Permission.PROCUREMENT_COST_PRICE_READ)
    );
  }
  return hasAnyPermission(roleList, [
    Permission.FINANCE_COST_PRICE_READ,
    Permission.PROCUREMENT_COST_PRICE_READ,
  ]);
}

function stripLayer5RestrictedRecursive(
  value: unknown,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return new Date(value.getTime());
  }

  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripLayer5RestrictedRecursive(item, seen));
    }

    const record = value as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};

    for (const [key, entryValue] of Object.entries(record)) {
      if (isLayer5RestrictedFieldKey(key)) {
        continue;
      }
      cleaned[key] = stripLayer5RestrictedRecursive(entryValue, seen);
    }

    return cleaned;
  } finally {
    seen.delete(value);
  }
}

/**
 * Canonical Layer-5 role-aware field redactor shared across contracts, BFF, and AI harness.
 * Preserves cost/WAC/Landed Cost/COGS/margin fields ONLY when `canReadCostPrice(roles, grantedPermissions)`
 * is true; strips 100% of `LAYER5_RESTRICTED_FIELD_KEYS` recursively for all unauthorized callers.
 */
export function redactRestrictedFields<T>(
  payload: T,
  roles: readonly Role[] | Role,
  grantedPermissions?: readonly Permission[],
): T {
  if (canReadCostPrice(roles, grantedPermissions)) {
    return payload;
  }
  return stripLayer5RestrictedRecursive(payload, new WeakSet<object>()) as T;
}

export const SUPER_ADMIN_ONLY_STEPUP_PERMISSIONS = [
  Permission.MEDIA_ASSET_FORCE_DELETE,
  Permission.MARKETING_HITL_APPROVE,
] as const;

export function canForceDeleteActiveAsset(roles: readonly Role[] | Role): boolean {
  return hasPermission(roles, Permission.MEDIA_ASSET_FORCE_DELETE);
}

export function canApprovePromotionHitl(roles: readonly Role[] | Role): boolean {
  return hasPermission(roles, Permission.MARKETING_HITL_APPROVE);
}
