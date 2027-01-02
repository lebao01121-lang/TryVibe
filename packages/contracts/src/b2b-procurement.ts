import { z } from 'zod';

// ============================================================================
// Stage 6: Full 16-Entity B2B Procure-to-Pay Contracts
// (KYC/Bank/Terms, MOQ Price Tiers, RFQ/Quotes, PO Counter-Offer Revisions,
//  ASN/Packing List, Supplier Invoices & 3-Way Match, RTV & Debit Notes,
//  AP Installments, Monthly Statements, and SLA Scorecard Snapshots)
// ============================================================================

export const SupplierKycStatus = {
  PENDING: 'PENDING',
  SUBMITTED: 'SUBMITTED',
  VERIFIED: 'VERIFIED',
  REJECTED: 'REJECTED',
  SUSPENDED: 'SUSPENDED',
} as const;
export type SupplierKycStatus = (typeof SupplierKycStatus)[keyof typeof SupplierKycStatus];
export const SupplierKycStatusSchema = z.enum([
  SupplierKycStatus.PENDING,
  SupplierKycStatus.SUBMITTED,
  SupplierKycStatus.VERIFIED,
  SupplierKycStatus.REJECTED,
  SupplierKycStatus.SUSPENDED,
]);

export const SupplierSlaTier = {
  A: 'A',
  B: 'B',
  C: 'C',
  D: 'D',
} as const;
export type SupplierSlaTier = (typeof SupplierSlaTier)[keyof typeof SupplierSlaTier];
export const SupplierSlaTierSchema = z.enum([
  SupplierSlaTier.A,
  SupplierSlaTier.B,
  SupplierSlaTier.C,
  SupplierSlaTier.D,
]);

export const SupplierTaxType = {
  VAT_ENTERPRISE: 'VAT_ENTERPRISE',
  HOUSEHOLD_WORKSHOP: 'HOUSEHOLD_WORKSHOP',
} as const;
export type SupplierTaxType = (typeof SupplierTaxType)[keyof typeof SupplierTaxType];
export const SupplierTaxTypeSchema = z.enum([
  SupplierTaxType.VAT_ENTERPRISE,
  SupplierTaxType.HOUSEHOLD_WORKSHOP,
]);

export const InboundMode = {
  PLANNED_PO: 'PLANNED_PO',
  DIRECT_GRN: 'DIRECT_GRN',
} as const;
export type InboundMode = (typeof InboundMode)[keyof typeof InboundMode];
export const InboundModeSchema = z.enum([InboundMode.PLANNED_PO, InboundMode.DIRECT_GRN]);

export const CANONICAL_PO_STATUSES = [
  'PO_DRAFT',
  'PO_SENT',
  'PO_CONFIRMED',
  'PARTIAL_GRN',
  'COMPLETED',
  'CANCELLED',
] as const;

export const CanonicalPoStatus = {
  PO_DRAFT: 'PO_DRAFT',
  PO_SENT: 'PO_SENT',
  PO_CONFIRMED: 'PO_CONFIRMED',
  PARTIAL_GRN: 'PARTIAL_GRN',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
} as const;
export type CanonicalPoStatus = (typeof CANONICAL_PO_STATUSES)[number];
export const CanonicalPoStatusSchema = z.enum(CANONICAL_PO_STATUSES);

/**
 * Maps all 19 historical bilingual/Stage-6 `PurchaseOrderStatus` DB values onto
 * the 6 canonical D2C procurement lifecycle stages without breaking legacy rows.
 */
export function normalizeCanonicalPoStatus(
  status: string | null | undefined,
): CanonicalPoStatus {
  const normalized = typeof status === 'string' ? status.trim().toUpperCase() : '';
  switch (normalized) {
    case 'PO_DRAFT':
    case 'NHAP_AI':
      return CanonicalPoStatus.PO_DRAFT;
    case 'PO_SENT':
    case 'PO_SENT_ZALO':
    case 'CHO_NCC_XAC_NHAN':
    case 'NEGOTIATING':
      return CanonicalPoStatus.PO_SENT;
    case 'PO_CONFIRMED':
    case 'NCC_DA_XAC_NHAN':
    case 'PARTIALLY_SHIPPED':
    case 'IN_TRANSIT':
      return CanonicalPoStatus.PO_CONFIRMED;
    case 'PARTIAL_GRN':
    case 'HOAN_TAT_MOT_PHAN':
      return CanonicalPoStatus.PARTIAL_GRN;
    case 'COMPLETED':
    case 'HOAN_TAT':
    case 'MATCHING_3WAY':
    case 'AP_APPROVED':
    case 'VARIANCE_HOLD':
      return CanonicalPoStatus.COMPLETED;
    case 'CANCELLED':
    case 'DA_HUY':
    case 'SUPPLIER_REJECTED':
      return CanonicalPoStatus.CANCELLED;
    default:
      return CanonicalPoStatus.PO_DRAFT;
  }
}

export function isPoStatusEligibleForGrn(status: string | null | undefined): boolean {
  const canonical = normalizeCanonicalPoStatus(status);
  return (
    canonical === CanonicalPoStatus.PO_SENT ||
    canonical === CanonicalPoStatus.PO_CONFIRMED ||
    canonical === CanonicalPoStatus.PARTIAL_GRN
  );
}

export const ZaloDocumentFormat = {
  PDF: 'pdf',
  PNG: 'png',
} as const;
export const ZaloDocumentFormatSchema = z.enum(['pdf', 'png']);
export type ZaloDocumentFormat = z.infer<typeof ZaloDocumentFormatSchema>;

export const ZaloDocumentFormatQuerySchema = z.object({
  format: ZaloDocumentFormatSchema.default('pdf'),
});
export type ZaloDocumentFormatQuery = z.infer<typeof ZaloDocumentFormatQuerySchema>;

export const SupplierInvoiceDocType = {
  VAT_INVOICE: 'VAT_INVOICE',
  INTERNAL_STATEMENT: 'INTERNAL_STATEMENT',
} as const;
export type SupplierInvoiceDocType =
  (typeof SupplierInvoiceDocType)[keyof typeof SupplierInvoiceDocType];
export const SupplierInvoiceDocTypeSchema = z.enum([
  SupplierInvoiceDocType.VAT_INVOICE,
  SupplierInvoiceDocType.INTERNAL_STATEMENT,
]);

export const SupplierPaymentType = {
  DEPOSIT: 'DEPOSIT',
  INSTALLMENT: 'INSTALLMENT',
  FINAL_SETTLEMENT: 'FINAL_SETTLEMENT',
} as const;
export type SupplierPaymentType = (typeof SupplierPaymentType)[keyof typeof SupplierPaymentType];
export const SupplierPaymentTypeSchema = z.enum([
  SupplierPaymentType.DEPOSIT,
  SupplierPaymentType.INSTALLMENT,
  SupplierPaymentType.FINAL_SETTLEMENT,
]);

export const SupplierPaymentTermCode = {
  COD_B2B: 'COD_B2B',
  NET_15: 'NET_15',
  NET_30: 'NET_30',
  NET_45: 'NET_45',
  NET_60: 'NET_60',
  DEPOSIT_30_70: '30_70',
  DEPOSIT_30_70_V9: 'DEPOSIT_30_70',
  COD: 'COD',
} as const;
export type SupplierPaymentTermCode =
  (typeof SupplierPaymentTermCode)[keyof typeof SupplierPaymentTermCode];
export const SupplierPaymentTermCodeSchema = z.enum([
  SupplierPaymentTermCode.COD_B2B,
  SupplierPaymentTermCode.NET_15,
  SupplierPaymentTermCode.NET_30,
  SupplierPaymentTermCode.NET_45,
  SupplierPaymentTermCode.NET_60,
  SupplierPaymentTermCode.DEPOSIT_30_70,
  SupplierPaymentTermCode.DEPOSIT_30_70_V9,
  SupplierPaymentTermCode.COD,
]);

// ----------------------------------------------------------------------------
// 1. Supplier KYC, Tax, Bank, Contract & SLA Profile
// ----------------------------------------------------------------------------

export const SupplierKycDocSchema = z.object({
  docType: z.string().trim().min(1).max(64),
  fileName: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(500),
  uploadedAt: z.string().optional(),
  verified: z.boolean().optional(),
});
export type SupplierKycDoc = z.infer<typeof SupplierKycDocSchema>;

export const SupplierKycProfileSchema = z.object({
  supplierId: z.string().min(1).optional(),
  supplierCode: z.string().min(1).optional(),
  supplierName: z.string().min(1).optional(),
  supplierTaxType: SupplierTaxTypeSchema.default(SupplierTaxType.HOUSEHOLD_WORKSHOP),
  legalName: z.string().trim().min(1).max(240),
  taxCode: z.string().trim().max(32).nullable().optional(),
  zaloPhone: z.string().trim().max(32).nullable().optional(),
  kycStatus: SupplierKycStatusSchema.default(SupplierKycStatus.PENDING),
  kycDocs: z.array(SupplierKycDocSchema).default([]),
  bankBin: z.string().trim().max(16).nullable().optional(),
  bankName: z.string().trim().max(160).nullable().optional(),
  bankBranch: z.string().trim().max(160).nullable().optional(),
  bankAccountNo: z.string().trim().max(64).nullable().optional(),
  bankAccountHolder: z.string().trim().max(160).nullable().optional(),
  contractNo: z.string().trim().max(80).nullable().optional(),
  contractValidFrom: z.string().max(32).nullable().optional(),
  contractValidUntil: z.string().max(32).nullable().optional(),
  paymentTermCode: SupplierPaymentTermCodeSchema.default(SupplierPaymentTermCode.NET_30),
  otifTargetPct: z.coerce.number().min(0).max(100).default(95),
  slaTier: SupplierSlaTierSchema.default(SupplierSlaTier.B),
  contactName: z.string().trim().max(140).nullable().optional(),
  contactEmail: z.union([z.string().trim().email(), z.literal('')]).nullable().optional(),
  email: z.union([z.string().trim().email(), z.literal('')]).nullable().optional(),
  contactPhone: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  leadTimeDays: z.coerce.number().int().positive().max(180).optional(),
  defectRatePct: z.number().min(0).max(100).optional(),
  updatedAt: z.string().optional(),
});
export type SupplierKycProfile = z.infer<typeof SupplierKycProfileSchema>;
export type SupplierKycProfileDto = SupplierKycProfile;
export type SupplierKycProfileDTO = SupplierKycProfile;

export const UpdateSupplierKycProfileSchema = SupplierKycProfileSchema.omit({
  supplierId: true,
  supplierCode: true,
  updatedAt: true,
}).partial();
export type UpdateSupplierKycProfileInput = z.infer<typeof UpdateSupplierKycProfileSchema>;

// ----------------------------------------------------------------------------
// 2. Supplier SKU Catalog & MOQ Tiered Bulk Pricing
// ----------------------------------------------------------------------------

export const SupplierPriceTierSchema = z.object({
  id: z.string().min(1).optional(),
  catalogItemId: z.string().min(1).optional(),
  minQty: z.coerce.number().int().positive(),
  maxQty: z.coerce.number().int().positive().nullable().optional(),
  /** Layer 5 Redacted for non-cost Admin/Storefront roles; allowed for owning Partner. */
  unitCostVnd: z.coerce.number().int().nonnegative(),
});
export type SupplierPriceTier = z.infer<typeof SupplierPriceTierSchema>;
export type SupplierPriceTierDto = SupplierPriceTier;

export const SupplierSkuCatalogItemSchema = z.object({
  id: z.string().min(1).optional(),
  supplierId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productName: z.string().nullable().optional(),
  supplierSkuCode: z.string().trim().max(80).nullable().optional(),
  moq: z.coerce.number().int().positive().default(1),
  /** Layer 5 Redacted for non-cost Admin/Storefront roles; allowed for owning Partner. */
  baseUnitCostVnd: z.coerce.number().int().nonnegative(),
  leadTimeDays: z.coerce.number().int().positive().max(180).default(7),
  isPreferred: z.boolean().default(false),
  isActive: z.boolean().default(true),
  priceTiers: z.array(SupplierPriceTierSchema).default([]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type SupplierSkuCatalogItem = z.infer<typeof SupplierSkuCatalogItemSchema>;
export type SupplierSkuCatalogItemDto = SupplierSkuCatalogItem;
export type SupplierSkuCatalogItemDTO = SupplierSkuCatalogItem;

export const UpsertSupplierSkuCatalogItemSchema = SupplierSkuCatalogItemSchema.omit({
  id: true,
  supplierId: true,
  createdAt: true,
  updatedAt: true,
});
export type UpsertSupplierSkuCatalogItemInput = z.infer<typeof UpsertSupplierSkuCatalogItemSchema>;

// ----------------------------------------------------------------------------
// 3. RFQ (Request for Quotation) & Supplier Quotes
// ----------------------------------------------------------------------------

export const RfqStatus = {
  DRAFT: 'DRAFT',
  RFQ_OPEN: 'RFQ_OPEN',
  QUOTING: 'QUOTING',
  RFQ_AWARDED: 'RFQ_AWARDED',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
} as const;
export type RfqStatus = (typeof RfqStatus)[keyof typeof RfqStatus];
export const RfqStatusSchema = z.enum([
  RfqStatus.DRAFT,
  RfqStatus.RFQ_OPEN,
  RfqStatus.QUOTING,
  RfqStatus.RFQ_AWARDED,
  RfqStatus.CLOSED,
  RfqStatus.CANCELLED,
]);

export const RfqQuoteStatus = {
  SUBMITTED: 'SUBMITTED',
  SHORTLISTED: 'SHORTLISTED',
  AWARDED: 'AWARDED',
  REJECTED: 'REJECTED',
  WITHDRAWN: 'WITHDRAWN',
} as const;
export type RfqQuoteStatus = (typeof RfqQuoteStatus)[keyof typeof RfqQuoteStatus];
export const RfqQuoteStatusSchema = z.enum([
  RfqQuoteStatus.SUBMITTED,
  RfqQuoteStatus.SHORTLISTED,
  RfqQuoteStatus.AWARDED,
  RfqQuoteStatus.REJECTED,
  RfqQuoteStatus.WITHDRAWN,
]);

export const RfqItemInputSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productName: z.string().nullable().optional(),
  requestedQty: z.coerce.number().int().positive().max(100_000),
  targetUnitCostVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  note: z.string().max(300).nullable().optional(),
});
export type RfqItemInput = z.infer<typeof RfqItemInputSchema>;

export const RfqItemDtoSchema = RfqItemInputSchema.extend({
  id: z.string().min(1),
  rfqId: z.string().min(1),
});
export type RfqItemDto = z.infer<typeof RfqItemDtoSchema>;

export const CreateRfqRequestSchema = z.object({
  title: z.string().trim().min(2).max(200),
  warehouseCode: z.string().trim().min(1).max(64).default('WH_HN_CENTRAL'),
  targetDeliveryDate: z.string().min(1),
  quoteDeadlineAt: z.string().min(1),
  invitedSupplierIds: z.array(z.string().min(1)).min(1).max(50),
  note: z.string().max(1000).nullable().optional(),
  publishImmediately: z.boolean().default(true),
  items: z.array(RfqItemInputSchema).min(1).max(100),
});
export type CreateRfqRequestInput = z.infer<typeof CreateRfqRequestSchema>;
export type CreateRfqRequestDto = CreateRfqRequestInput;

export const RfqQuoteItemInputSchema = z.object({
  rfqItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  quotedQty: z.coerce.number().int().positive().max(100_000),
  unitCostVnd: z.coerce.number().int().nonnegative(),
  leadTimeDays: z.coerce.number().int().positive().max(180).optional(),
  moq: z.coerce.number().int().positive().optional(),
  note: z.string().max(300).nullable().optional(),
});
export type RfqQuoteItemInput = z.infer<typeof RfqQuoteItemInputSchema>;

export const RfqQuoteItemDtoSchema = RfqQuoteItemInputSchema.extend({
  id: z.string().min(1).optional(),
  quoteId: z.string().min(1).optional(),
  lineTotalVnd: z.number().int().nonnegative().optional(),
});
export type RfqQuoteItemDto = z.infer<typeof RfqQuoteItemDtoSchema>;

export const SubmitRfqQuoteSchema = z.object({
  leadTimeDays: z.coerce.number().int().positive().max(180).default(7),
  proposedDeliveryDate: z.string().min(1).optional(),
  validUntil: z.string().min(1).optional(),
  paymentTermCode: SupplierPaymentTermCodeSchema.optional(),
  note: z.string().max(1000).nullable().optional(),
  items: z.array(RfqQuoteItemInputSchema).min(1).max(100),
});
export type SubmitRfqQuoteInput = z.infer<typeof SubmitRfqQuoteSchema>;
export type SubmitRfqQuoteDto = SubmitRfqQuoteInput;

export const RfqQuoteDtoSchema = z.object({
  id: z.string().min(1),
  rfqId: z.string().min(1),
  supplierId: z.string().min(1),
  supplierCode: z.string().optional(),
  supplierName: z.string().optional(),
  status: RfqQuoteStatusSchema,
  totalQuotedVnd: z.number().int().nonnegative(),
  leadTimeDays: z.number().int().positive(),
  proposedDeliveryDate: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
  paymentTermCode: SupplierPaymentTermCodeSchema.nullable().optional(),
  note: z.string().nullable().optional(),
  items: z.array(RfqQuoteItemDtoSchema),
  submittedAt: z.string(),
  updatedAt: z.string().optional(),
});
export type RfqQuoteDTO = z.infer<typeof RfqQuoteDtoSchema>;
export type RfqQuoteDto = RfqQuoteDTO;

export const AwardRfqSchema = z.object({
  quoteId: z.string().min(1),
  note: z.string().max(500).optional(),
});
export type AwardRfqInput = z.infer<typeof AwardRfqSchema>;

export const RfqRequestDtoSchema = z.object({
  id: z.string().min(1),
  rfqNumber: z.string().min(1),
  title: z.string().min(1),
  warehouseCode: z.string().min(1),
  status: RfqStatusSchema,
  targetDeliveryDate: z.string(),
  quoteDeadlineAt: z.string(),
  invitedSupplierIds: z.array(z.string().min(1)),
  awardedSupplierId: z.string().nullable().optional(),
  awardedQuoteId: z.string().nullable().optional(),
  awardedPoId: z.string().nullable().optional(),
  awardedPoNumber: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdBy: z.string().nullable().optional(),
  items: z.array(RfqItemDtoSchema),
  quotes: z.array(RfqQuoteDtoSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RfqRequestDTO = z.infer<typeof RfqRequestDtoSchema>;
export type RfqRequestDto = RfqRequestDTO;

// ----------------------------------------------------------------------------
// 4. PO Negotiation & Revisions (Counter-Offer)
// ----------------------------------------------------------------------------

export const PoRevisionStatus = {
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  COUNTERED: 'COUNTERED',
  REJECTED: 'REJECTED',
} as const;
export type PoRevisionStatus = (typeof PoRevisionStatus)[keyof typeof PoRevisionStatus];
export const PoRevisionStatusSchema = z.enum([
  PoRevisionStatus.PENDING,
  PoRevisionStatus.ACCEPTED,
  PoRevisionStatus.COUNTERED,
  PoRevisionStatus.REJECTED,
]);

export const PoRevisionLineSchema = z.object({
  poItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  proposedQty: z.coerce.number().int().positive().max(100_000),
  proposedUnitCostVnd: z.coerce.number().int().nonnegative(),
  note: z.string().max(300).nullable().optional(),
});
export type PoRevisionLine = z.infer<typeof PoRevisionLineSchema>;

export const PoCounterOfferSchema = z.object({
  proposedDeliveryDate: z.string().min(1).optional(),
  paymentTermCode: SupplierPaymentTermCodeSchema.optional(),
  reason: z.string().trim().min(2).max(1000),
  items: z.array(PoRevisionLineSchema).min(1).max(100),
});
export type PoCounterOfferInput = z.infer<typeof PoCounterOfferSchema>;
export type PoCounterOfferDto = PoCounterOfferInput;

export const PoRevisionDecisionSchema = z.object({
  decision: z.enum(['ACCEPT', 'COUNTER', 'REJECT']),
  note: z.string().max(1000).optional(),
  counterDeliveryDate: z.string().min(1).optional(),
  counterItems: z.array(PoRevisionLineSchema).min(1).max(100).optional(),
});
export type PoRevisionDecisionInput = z.infer<typeof PoRevisionDecisionSchema>;
export type PoRevisionDecisionDto = PoRevisionDecisionInput;

export const PoRevisionDtoSchema = z.object({
  id: z.string().min(1),
  poId: z.string().min(1),
  revisionNo: z.number().int().positive(),
  proposedByRole: z.enum(['SUPPLIER', 'ADMIN']),
  proposedByUserId: z.string().nullable().optional(),
  status: PoRevisionStatusSchema,
  proposedDeliveryDate: z.string().nullable().optional(),
  paymentTermCode: SupplierPaymentTermCodeSchema.nullable().optional(),
  reason: z.string(),
  proofUrl: z.string().max(500).nullable().optional(),
  beforeJsonb: z.record(z.unknown()).nullable().optional(),
  afterJsonb: z.record(z.unknown()).nullable().optional(),
  items: z.array(PoRevisionLineSchema),
  decidedByUserId: z.string().nullable().optional(),
  decisionNote: z.string().nullable().optional(),
  decidedAt: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type PoRevisionDTO = z.infer<typeof PoRevisionDtoSchema>;
export type PoRevisionDto = PoRevisionDTO;

// ----------------------------------------------------------------------------
// 5. Advance Shipping Notice (ASN) & Packing List
// ----------------------------------------------------------------------------

export const AsnStatus = {
  DRAFT: 'DRAFT',
  DISPATCHED: 'DISPATCHED',
  IN_TRANSIT: 'IN_TRANSIT',
  ARRIVED: 'ARRIVED',
  RECEIVED: 'RECEIVED',
  CANCELLED: 'CANCELLED',
} as const;
export type AsnStatus = (typeof AsnStatus)[keyof typeof AsnStatus];
export const AsnStatusSchema = z.enum([
  AsnStatus.DRAFT,
  AsnStatus.DISPATCHED,
  AsnStatus.IN_TRANSIT,
  AsnStatus.ARRIVED,
  AsnStatus.RECEIVED,
  AsnStatus.CANCELLED,
]);

export const AsnItemSchema = z.object({
  id: z.string().min(1).optional(),
  asnId: z.string().min(1).optional(),
  poItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productName: z.string().nullable().optional(),
  shippedQty: z.coerce.number().int().positive().max(100_000),
  batchCode: z.string().trim().min(1).max(64),
  cartonLabelCode: z.string().trim().max(80).nullable().optional(),
  manufactureDate: z.string().max(32).nullable().optional(),
});
export type AsnItem = z.infer<typeof AsnItemSchema>;
export type AsnItemDto = AsnItem;

export const CreateAsnSchema = z.object({
  poId: z.string().min(1),
  carrierName: z.string().trim().min(1).max(120),
  vehicleOrTracking: z.string().trim().min(1).max(120),
  driverPhone: z.string().trim().max(32).nullable().optional(),
  cartonCount: z.coerce.number().int().positive().max(10_000).default(1),
  etaDate: z.string().min(1),
  note: z.string().max(500).nullable().optional(),
  dispatchImmediately: z.boolean().default(true),
  items: z.array(AsnItemSchema).min(1).max(200),
});
export type CreateAsnInput = z.infer<typeof CreateAsnSchema>;
export type CreateAsnDto = CreateAsnInput;

export const SupplierShipmentAsnDtoSchema = z.object({
  id: z.string().min(1),
  asnNumber: z.string().min(1),
  poId: z.string().min(1),
  poNumber: z.string().optional(),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  warehouseCode: z.string().optional(),
  carrierName: z.string().min(1),
  vehicleOrTracking: z.string().min(1),
  driverPhone: z.string().nullable().optional(),
  cartonCount: z.number().int().positive(),
  packingListUrl: z.string().nullable().optional(),
  etaDate: z.string(),
  status: AsnStatusSchema,
  dispatchedAt: z.string().nullable().optional(),
  arrivedAt: z.string().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  items: z.array(AsnItemSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplierShipmentAsnDTO = z.infer<typeof SupplierShipmentAsnDtoSchema>;
export type SupplierShipmentAsnDto = SupplierShipmentAsnDTO;

// ----------------------------------------------------------------------------
// 6. Supplier VAT Invoices & 3-Way Matching (`PO <-> GRN <-> Invoice`)
// ----------------------------------------------------------------------------

export const SupplierInvoiceMatchStatus = {
  PENDING_MATCH: 'PENDING_MATCH',
  MATCHED: 'MATCHED',
  VARIANCE_HOLD: 'VARIANCE_HOLD',
  AP_APPROVED: 'AP_APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type SupplierInvoiceMatchStatus =
  (typeof SupplierInvoiceMatchStatus)[keyof typeof SupplierInvoiceMatchStatus];
export const SupplierInvoiceMatchStatusSchema = z.enum([
  SupplierInvoiceMatchStatus.PENDING_MATCH,
  SupplierInvoiceMatchStatus.MATCHED,
  SupplierInvoiceMatchStatus.VARIANCE_HOLD,
  SupplierInvoiceMatchStatus.AP_APPROVED,
  SupplierInvoiceMatchStatus.REJECTED,
]);

export const SupplierInvoiceLineSchema = z.object({
  poItemId: z.string().min(1).optional(),
  grnItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  invoicedQty: z.coerce.number().int().positive(),
  unitPriceVnd: z.coerce.number().int().nonnegative(),
  lineSubtotalVnd: z.coerce.number().int().nonnegative().optional(),
});
export type SupplierInvoiceLine = z.infer<typeof SupplierInvoiceLineSchema>;

export const SubmitSupplierInvoiceSchema = z.object({
  poId: z.string().min(1),
  grnId: z.string().min(1).nullable().optional(),
  docType: SupplierInvoiceDocTypeSchema.default(SupplierInvoiceDocType.VAT_INVOICE),
  invoiceNumber: z.string().trim().min(1).max(80),
  invoiceSymbol: z.string().trim().max(32).nullable().optional(),
  invoiceDate: z.string().min(1),
  taxCode: z.string().trim().max(32).nullable().optional(),
  subtotalVnd: z.coerce.number().int().nonnegative(),
  vatRatePct: z.coerce.number().min(0).max(20).default(8),
  vatAmountVnd: z.coerce.number().int().nonnegative().default(0),
  totalAmountVnd: z.coerce.number().int().nonnegative(),
  xmlFileUrl: z.string().max(500).nullable().optional(),
  pdfFileUrl: z.string().max(500).nullable().optional(),
  xmlContent: z.string().max(500_000).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  lines: z.array(SupplierInvoiceLineSchema).optional(),
});
export type SubmitSupplierInvoiceInput = z.infer<typeof SubmitSupplierInvoiceSchema>;
export type SubmitSupplierInvoiceDto = SubmitSupplierInvoiceInput;

export const ThreeWayMatchVarianceLineSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  poQty: z.number().int().nonnegative(),
  grnAcceptedQty: z.number().int().nonnegative(),
  invoicedQty: z.number().int().nonnegative(),
  qtyVariance: z.number().int(),
  poUnitCostVnd: z.number().int().nonnegative(),
  invoicedUnitPriceVnd: z.number().int().nonnegative(),
  priceVarianceVnd: z.number().int(),
  lineVarianceVnd: z.number().int(),
});
export type ThreeWayMatchVarianceLine = z.infer<typeof ThreeWayMatchVarianceLineSchema>;

export const ThreeWayMatchResultSchema = z.object({
  invoiceId: z.string().min(1),
  poId: z.string().min(1),
  grnId: z.string().nullable().optional(),
  matchStatus: SupplierInvoiceMatchStatusSchema,
  matched: z.boolean(),
  poTotalVnd: z.number().int().nonnegative(),
  grnAcceptedValueVnd: z.number().int().nonnegative(),
  invoiceSubtotalVnd: z.number().int().nonnegative(),
  varianceVnd: z.number().int(),
  qtyVariance: z.number().int(),
  toleranceVnd: z.number().int().nonnegative().default(1000),
  reasons: z.array(z.string()).default([]),
  lineVariances: z.array(ThreeWayMatchVarianceLineSchema).default([]),
  payableId: z.string().nullable().optional(),
  payableStatus: z.string().nullable().optional(),
  matchedAt: z.string(),
});
export type ThreeWayMatchResult = z.infer<typeof ThreeWayMatchResultSchema>;
export type ThreeWayMatchResultDto = ThreeWayMatchResult;

export const SupplierInvoiceDtoSchema = z.object({
  id: z.string().min(1),
  poId: z.string().min(1),
  poNumber: z.string().optional(),
  grnId: z.string().nullable().optional(),
  grnNumber: z.string().nullable().optional(),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  supplierTaxType: SupplierTaxTypeSchema.optional(),
  docType: SupplierInvoiceDocTypeSchema.optional(),
  invoiceNumber: z.string().min(1),
  invoiceSymbol: z.string().nullable().optional(),
  invoiceDate: z.string(),
  taxCode: z.string().nullable().optional(),
  subtotalVnd: z.number().int().nonnegative(),
  vatRatePct: z.number().min(0).max(20),
  vatAmountVnd: z.number().int().nonnegative(),
  totalAmountVnd: z.number().int().nonnegative(),
  xmlFileUrl: z.string().nullable().optional(),
  pdfFileUrl: z.string().nullable().optional(),
  xmlValidationStatus: z.enum(['NOT_PROVIDED', 'VALID', 'MISMATCH', 'INVALID']).optional(),
  xmlValidation: z.record(z.unknown()).nullable().optional(),
  matchStatus: SupplierInvoiceMatchStatusSchema,
  matchVariance: z.union([ThreeWayMatchResultSchema, z.record(z.unknown())]).nullable().optional(),
  matchedAt: z.string().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  lines: z.array(SupplierInvoiceLineSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplierInvoiceDTO = z.infer<typeof SupplierInvoiceDtoSchema>;
export type SupplierInvoiceDto = SupplierInvoiceDTO;

// ----------------------------------------------------------------------------
// 7. Return-To-Vendor (RTV) & Supplier Debit Notes
// ----------------------------------------------------------------------------

export const RtvStatus = {
  DRAFT: 'DRAFT',
  APPROVED: 'APPROVED',
  SHIPPED: 'SHIPPED',
  SHIPPED_TO_VENDOR: 'SHIPPED_TO_VENDOR',
  SUPPLIER_ACKNOWLEDGED: 'SUPPLIER_ACKNOWLEDGED',
  CREDITED: 'CREDITED',
  SETTLED: 'SETTLED',
  CANCELLED: 'CANCELLED',
} as const;
export type RtvStatus = (typeof RtvStatus)[keyof typeof RtvStatus];
export const RtvStatusSchema = z.enum([
  RtvStatus.DRAFT,
  RtvStatus.APPROVED,
  RtvStatus.SHIPPED,
  RtvStatus.SHIPPED_TO_VENDOR,
  RtvStatus.SUPPLIER_ACKNOWLEDGED,
  RtvStatus.CREDITED,
  RtvStatus.SETTLED,
  RtvStatus.CANCELLED,
]);

export const SupplierDebitNoteStatus = {
  ISSUED: 'ISSUED',
  APPLIED_TO_AP: 'APPLIED_TO_AP',
  DISPUTED: 'DISPUTED',
  CANCELLED: 'CANCELLED',
} as const;
export type SupplierDebitNoteStatus =
  (typeof SupplierDebitNoteStatus)[keyof typeof SupplierDebitNoteStatus];
export const SupplierDebitNoteStatusSchema = z.enum([
  SupplierDebitNoteStatus.ISSUED,
  SupplierDebitNoteStatus.APPLIED_TO_AP,
  SupplierDebitNoteStatus.DISPUTED,
  SupplierDebitNoteStatus.CANCELLED,
]);

export const RtvItemInputSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  grnItemId: z.string().min(1).nullable().optional(),
  batchCode: z.string().max(64).nullable().optional(),
  qty: z.coerce.number().int().positive(),
  unitCostVnd: z.coerce.number().int().nonnegative().optional(),
  defectReasonCode: z.string().trim().min(1).max(80),
  note: z.string().max(300).nullable().optional(),
  evidencePhotoUrls: z.array(z.string().min(1)).max(6).default([]),
});
export type RtvItemInput = z.infer<typeof RtvItemInputSchema>;

export const RtvItemDtoSchema = RtvItemInputSchema.extend({
  id: z.string().min(1),
  rtvId: z.string().min(1),
  lineReturnValueVnd: z.number().int().nonnegative().optional(),
});
export type RtvItemDto = z.infer<typeof RtvItemDtoSchema>;

export const CreateRtvSchema = z.object({
  supplierId: z.string().min(1),
  poId: z.string().min(1).nullable().optional(),
  grnId: z.string().min(1).nullable().optional(),
  warehouseCode: z.string().trim().min(1).max(64).default('WH_HN_CENTRAL'),
  reason: z.string().trim().min(2).max(500),
  sourceRmaId: z.string().min(1).nullable().optional(),
  items: z.array(RtvItemInputSchema).min(1).max(100),
});
export type CreateRtvInput = z.infer<typeof CreateRtvSchema>;
export type CreateRtvDto = CreateRtvInput;

export const SupplierDebitNoteDtoSchema = z.object({
  id: z.string().min(1),
  debitNoteNumber: z.string().min(1),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  rtvId: z.string().nullable().optional(),
  poId: z.string().nullable().optional(),
  payableId: z.string().nullable().optional(),
  amountVnd: z.number().int().nonnegative(),
  status: SupplierDebitNoteStatusSchema,
  reason: z.string(),
  appliedAt: z.string().nullable().optional(),
  acknowledgedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type SupplierDebitNoteDTO = z.infer<typeof SupplierDebitNoteDtoSchema>;
export type SupplierDebitNoteDto = SupplierDebitNoteDTO;

export const ReturnToVendorDtoSchema = z.object({
  id: z.string().min(1),
  rtvNumber: z.string().min(1),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  poId: z.string().nullable().optional(),
  poNumber: z.string().nullable().optional(),
  grnId: z.string().nullable().optional(),
  grnNumber: z.string().nullable().optional(),
  warehouseCode: z.string().min(1),
  status: RtvStatusSchema,
  reason: z.string(),
  totalReturnQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted for non-cost Admin/Storefront roles; allowed for owning Partner. */
  totalReturnValueVnd: z.number().int().nonnegative().optional(),
  debitNoteId: z.string().nullable().optional(),
  debitNote: SupplierDebitNoteDtoSchema.nullable().optional(),
  shippedAt: z.string().nullable().optional(),
  acknowledgedAt: z.string().nullable().optional(),
  acknowledgedBy: z.string().nullable().optional(),
  acknowledgeNote: z.string().nullable().optional(),
  items: z.array(RtvItemDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReturnToVendorDTO = z.infer<typeof ReturnToVendorDtoSchema>;
export type ReturnToVendorDto = ReturnToVendorDTO;

// ----------------------------------------------------------------------------
// 8. AP Multi-Installment Payments
// ----------------------------------------------------------------------------

export const RecordPayableInstallmentSchema = z.object({
  amountVnd: z.coerce.number().int().positive(),
  paymentType: SupplierPaymentTypeSchema.default(SupplierPaymentType.INSTALLMENT),
  bankReference: z.string().trim().min(2).max(140),
  bankRef: z.string().trim().min(2).max(140).optional(),
  paymentMethod: z.enum(['BANK_TRANSFER', 'CASH', 'OFFSET_DEBIT_NOTE']).default('BANK_TRANSFER'),
  paidAt: z.string().trim().optional(),
  paymentAdviceUrl: z.string().max(1024).nullable().optional(),
  paymentProofUrl: z.string().max(1024).nullable().optional(),
  paymentProofImageUrl: z.string().max(1024).nullable().optional(),
  paymentProofObjectKey: z.string().max(512).nullable().optional(),
  note: z.string().max(500).optional(),
  actorId: z.string().trim().optional(),
});
export type RecordPayableInstallmentInput = z.infer<typeof RecordPayableInstallmentSchema>;
export type RecordPayableInstallmentDto = RecordPayableInstallmentInput;

export const RecordSupplierPaymentDtoSchema = RecordPayableInstallmentSchema;
export type RecordSupplierPaymentInput = z.infer<typeof RecordSupplierPaymentDtoSchema>;
export type RecordSupplierPaymentDto = RecordSupplierPaymentInput;
export type RecordSupplierPaymentDTO = RecordSupplierPaymentInput;

export const SupplierPaymentInstallmentDtoSchema = z.object({
  id: z.string().min(1),
  payableId: z.string().min(1),
  supplierId: z.string().min(1),
  installmentNo: z.number().int().positive(),
  paymentType: SupplierPaymentTypeSchema.optional(),
  amountVnd: z.number().int().positive(),
  bankReference: z.string().min(1),
  bankRef: z.string().min(1).optional(),
  paymentMethod: z.enum(['BANK_TRANSFER', 'CASH', 'OFFSET_DEBIT_NOTE']),
  paymentAdviceUrl: z.string().nullable().optional(),
  paymentProofUrl: z.string().max(1024).nullable().optional(),
  paymentProofImageUrl: z.string().max(1024).nullable().optional(),
  paymentProofObjectKey: z.string().max(512).nullable().optional(),
  paidAt: z.string(),
  paidBy: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type SupplierPaymentInstallmentDTO = z.infer<typeof SupplierPaymentInstallmentDtoSchema>;
export type SupplierPaymentInstallmentDto = SupplierPaymentInstallmentDTO;

// ----------------------------------------------------------------------------
// 9. Monthly Supplier Statements (AP Reconciliation)
// ----------------------------------------------------------------------------

export const SupplierStatementStatus = {
  DRAFT: 'DRAFT',
  ISSUED: 'ISSUED',
  SUPPLIER_CONFIRMED: 'SUPPLIER_CONFIRMED',
  DISPUTED: 'DISPUTED',
  CLOSED: 'CLOSED',
} as const;
export type SupplierStatementStatus =
  (typeof SupplierStatementStatus)[keyof typeof SupplierStatementStatus];
export const SupplierStatementStatusSchema = z.enum([
  SupplierStatementStatus.DRAFT,
  SupplierStatementStatus.ISSUED,
  SupplierStatementStatus.SUPPLIER_CONFIRMED,
  SupplierStatementStatus.DISPUTED,
  SupplierStatementStatus.CLOSED,
]);

export const GenerateSupplierStatementSchema = z.object({
  supplierId: z.string().min(1),
  periodMonth: z.string().regex(/^\d{4}-\d{2}$/, 'periodMonth must follow YYYY-MM format'),
  note: z.string().max(500).optional(),
});
export type GenerateSupplierStatementInput = z.infer<typeof GenerateSupplierStatementSchema>;
export type GenerateSupplierStatementDto = GenerateSupplierStatementInput;

export const SupplierStatementActionSchema = z.object({
  action: z.enum(['CONFIRM', 'DISPUTE']).optional(),
  note: z.string().trim().max(1000).optional(),
  disputeReason: z.string().trim().max(1000).optional(),
});
export type SupplierStatementActionInput = z.infer<typeof SupplierStatementActionSchema>;
export type SupplierStatementActionDto = SupplierStatementActionInput;

export const SupplierStatementDtoSchema = z.object({
  id: z.string().min(1),
  statementNumber: z.string().min(1),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  periodMonth: z.string().min(1),
  status: SupplierStatementStatusSchema,
  openingBalanceVnd: z.number().int(),
  invoicedTotalVnd: z.number().int().nonnegative(),
  debitNotesTotalVnd: z.number().int().nonnegative(),
  paidTotalVnd: z.number().int().nonnegative(),
  closingBalanceVnd: z.number().int(),
  /** Layer 5 Redacted for non-cost Admin/Storefront roles; allowed for owning Partner. */
  balanceDueVnd: z.number().int().nonnegative().optional(),
  payableIds: z.array(z.string()).optional(),
  confirmedAt: z.string().nullable().optional(),
  confirmedBy: z.string().nullable().optional(),
  disputedAt: z.string().nullable().optional(),
  disputeReason: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplierStatementDTO = z.infer<typeof SupplierStatementDtoSchema>;
export type SupplierStatementDto = SupplierStatementDTO;

// ----------------------------------------------------------------------------
// 10. Supplier SLA Scorecard Snapshots (OTIF / Fill Rate / Defect / Tier A-D)
// ----------------------------------------------------------------------------

export const SupplierSlaSnapshotDtoSchema = z.object({
  id: z.string().min(1),
  supplierId: z.string().min(1),
  supplierCode: z.string().optional(),
  supplierName: z.string().optional(),
  periodLabel: z.string().min(1).optional(),
  periodDays: z.number().int().positive().optional(),
  totalPos: z.number().int().nonnegative(),
  completedPos: z.number().int().nonnegative(),
  onTimeDeliveries: z.number().int().nonnegative(),
  inFullDeliveries: z.number().int().nonnegative(),
  onTimeInFullPct: z.number().min(0).max(100),
  fillRatePct: z.number().min(0).max(100),
  grnDefectRatePct: z.number().min(0).max(100),
  rmaDefectRatePct: z.number().min(0).max(100).optional(),
  defectRatePct: z.number().min(0).max(100),
  avgLeadTimeDays: z.number().nonnegative(),
  leadTimeVarianceDays: z.number().optional(),
  otifTargetPct: z.number().min(0).max(100).optional(),
  computedTier: SupplierSlaTierSchema,
  computedAt: z.string(),
});
export type SupplierSlaSnapshotDTO = z.infer<typeof SupplierSlaSnapshotDtoSchema>;
export type SupplierSlaSnapshotDto = SupplierSlaSnapshotDTO;

// ----------------------------------------------------------------------------
// 11. Architecture v9.0 Internal-Led Inbound ERP Contracts
//     (Quick Direct GRN, Internal Confirm + Zalo Proof, Household Internal
//      Statement, Dynamic VietQR Payout & MOQ Tier Lookup)
// ----------------------------------------------------------------------------

export const QuickDirectGrnItemSchema = z.object({
  skuId: z.string().trim().min(1),
  skuCode: z.string().trim().min(1).optional(),
  productId: z.string().trim().min(1).max(120).optional(),
  productName: z.string().trim().max(255).optional(),
  acceptedQty: z.coerce.number().int().nonnegative(),
  rejectedDefectQty: z.coerce.number().int().nonnegative().default(0),
  unitCostVnd: z.coerce.number().int().nonnegative(),
  batchCode: z.string().trim().min(1).max(64).optional(),
  defectReasonCode: z.string().trim().max(80).nullable().optional(),
  qcPhotos: z.array(z.string().min(1)).max(6).default([]),
});
export type QuickDirectGrnItem = z.infer<typeof QuickDirectGrnItemSchema>;

export const QuickDirectGrnDtoSchema = z.object({
  supplierId: z.string().trim().min(1),
  warehouseCode: z.string().trim().min(1).default('CENTRAL_WH'),
  note: z.string().max(600).optional(),
  carrierTrackingNote: z.string().max(300).nullable().optional(),
  carrierReceiptPhotoUrl: z.string().max(500).nullable().optional(),
  depositPaidVnd: z.coerce.number().int().nonnegative().default(0),
  freightCostVnd: z.coerce.number().int().nonnegative().default(0),
  importDutyVnd: z.coerce.number().int().nonnegative().default(0),
  packagingCostVnd: z.coerce.number().int().nonnegative().default(0),
  otherLandedCostVnd: z.coerce.number().int().nonnegative().default(0),
  items: z.array(QuickDirectGrnItemSchema).min(1).max(100),
});
export type QuickDirectGrnInput = z.infer<typeof QuickDirectGrnDtoSchema>;
export type QuickDirectGrnDto = QuickDirectGrnInput;

export const ConfirmPurchaseOrderInternalDtoSchema = z.object({
  confirmedDeliveryDate: z.string().trim().max(32).optional(),
  zaloConfirmProofUrl: z.string().trim().max(500).nullable().optional(),
  carrierTrackingNote: z.string().trim().max(300).nullable().optional(),
  depositPaidVnd: z.coerce.number().int().nonnegative().optional(),
  note: z.string().max(500).optional(),
});
export type ConfirmPurchaseOrderInternalInput = z.infer<
  typeof ConfirmPurchaseOrderInternalDtoSchema
>;

export const GenerateInternalStatementDtoSchema = z.object({
  poId: z.string().trim().min(1),
  grnId: z.string().trim().min(1).nullable().optional(),
  autoApprove: z.boolean().default(false),
  note: z.string().max(500).optional(),
});
export type GenerateInternalStatementInput = z.infer<typeof GenerateInternalStatementDtoSchema>;

export const PayableVietQrDtoSchema = z.object({
  payableId: z.string().min(1),
  poId: z.string().min(1),
  poNumber: z.string().min(1),
  grnNumber: z.string().nullable().optional(),
  supplierId: z.string().min(1),
  supplierName: z.string().min(1),
  supplierTaxType: SupplierTaxTypeSchema,
  bankBin: z.string().min(1),
  bankName: z.string().min(1),
  bankAccountNo: z.string().min(1),
  bankAccountHolder: z.string().min(1),
  amountVnd: z.number().int().nonnegative(),
  transferContent: z.string().min(1),
  emvQrPayload: z.string().min(1),
  qrSvg: z.string().min(1),
  vietQrImageUrl: z.string().min(1),
  balanceFormula: z.object({
    grossAmountVnd: z.number().int().nonnegative(),
    vatAmountVnd: z.number().int().nonnegative(),
    depositDeductedVnd: z.number().int().nonnegative(),
    debitOffsetVnd: z.number().int().nonnegative(),
    paidAmountVnd: z.number().int().nonnegative(),
    balanceDueVnd: z.number().int().nonnegative(),
  }),
});
export type PayableVietQrDTO = z.infer<typeof PayableVietQrDtoSchema>;
export type PayableVietQrDto = PayableVietQrDTO;

export const MoqPriceQuoteResponseSchema = z.object({
  supplierId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().nullable().optional(),
  qty: z.number().int().positive(),
  moq: z.number().int().positive(),
  baseUnitCostVnd: z.number().int().nonnegative(),
  matchedTierMinQty: z.number().int().positive().nullable(),
  unitCostVnd: z.number().int().nonnegative(),
  source: z.enum(['PRICE_TIER', 'CATALOG_BASE', 'FALLBACK']),
});
export type MoqPriceQuoteResponse = z.infer<typeof MoqPriceQuoteResponseSchema>;
