import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  PurchaseOrderCreatedSource,
  PurchaseOrderStatus,
  SupplierStatus,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { InventoryDatabaseService } from '../infra/database.service';
import { generateAsnPackingListPdf } from './packing-list-pdf.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WAREHOUSE_CODE_ALIASES: Record<string, string> = {
  WH_HN_CENTRAL: 'CENTRAL_WH',
  HN_CENTRAL: 'CENTRAL_WH',
  CENTRAL: 'CENTRAL_WH',
  CENTRAL_WH: 'CENTRAL_WH',
  WH_HN: 'HN_ATELIER',
  HN: 'HN_ATELIER',
  HN_ATELIER: 'HN_ATELIER',
  WH_HCM: 'HCM_SHOWROOM',
  HCM: 'HCM_SHOWROOM',
  HCM_SHOWROOM: 'HCM_SHOWROOM',
};

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatDateYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function generateCode(prefix: 'RFQ' | 'QT' | 'PO' | 'ASN'): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

export type KycStatusValue = 'PENDING' | 'SUBMITTED' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED';
export type SlaTierValue = 'A' | 'B' | 'C' | 'D';
export type RfqStatusValue = 'DRAFT' | 'RFQ_OPEN' | 'QUOTING' | 'RFQ_AWARDED' | 'CLOSED' | 'CANCELLED';
export type RfqQuoteStatusValue = 'SUBMITTED' | 'SHORTLISTED' | 'AWARDED' | 'REJECTED' | 'WITHDRAWN';
export type PoRevisionStatusValue = 'PENDING' | 'ACCEPTED' | 'COUNTERED' | 'REJECTED';
export type AsnStatusValue = 'DRAFT' | 'DISPATCHED' | 'IN_TRANSIT' | 'ARRIVED' | 'RECEIVED' | 'CANCELLED';

interface SupplierFullRow {
  id: string;
  code: string;
  name: string;
  contact_name: string | null;
  contact_email: string;
  contact_phone: string | null;
  address: string | null;
  lead_time_days: number;
  payment_terms_days: number;
  defect_rate_pct: string | number;
  status: string;
  is_active: boolean;
  supplier_tax_type?: string | null;
  legal_name: string | null;
  tax_code: string | null;
  zalo_phone?: string | null;
  kyc_status: KycStatusValue;
  kyc_docs_jsonb: unknown;
  bank_bin?: string | null;
  bank_name: string | null;
  bank_branch: string | null;
  bank_account_no: string | null;
  bank_account_holder: string | null;
  contract_no: string | null;
  contract_valid_from: string | null;
  contract_valid_until: string | null;
  payment_term_code: string;
  otif_target_pct: string | number;
  sla_tier: SlaTierValue;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface SupplierKycProfileDto {
  id: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  code: string;
  name: string;
  supplierTaxType: 'VAT_ENTERPRISE' | 'HOUSEHOLD_WORKSHOP';
  legalName: string;
  taxCode: string;
  zaloPhone: string | null;
  kycStatus: KycStatusValue;
  kycDocs: Array<Record<string, unknown>>;
  contactName: string | null;
  contactEmail: string;
  contactPhone: string | null;
  address: string | null;
  bankBin: string | null;
  bankName: string | null;
  bankBranch: string | null;
  bankAccountNo: string | null;
  bankAccountHolder: string | null;
  contractNo: string | null;
  contractValidFrom: string | null;
  contractValidUntil: string | null;
  paymentTermCode: string;
  paymentTermsDays: number;
  leadTimeDays: number;
  defectRatePct: number;
  otifTargetPct: number;
  slaTier: SlaTierValue;
  status: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateSupplierKycProfileInput {
  name?: string;
  supplierTaxType?: 'VAT_ENTERPRISE' | 'HOUSEHOLD_WORKSHOP';
  legalName?: string | null;
  taxCode?: string | null;
  zaloPhone?: string | null;
  kycStatus?: KycStatusValue;
  kycDocs?: Array<Record<string, unknown>>;
  contactName?: string | null;
  contactEmail?: string;
  contactPhone?: string | null;
  address?: string | null;
  bankBin?: string | null;
  bankName?: string | null;
  bankBranch?: string | null;
  bankAccountNo?: string | null;
  bankAccountHolder?: string | null;
  contractNo?: string | null;
  contractValidFrom?: string | null;
  contractValidUntil?: string | null;
  paymentTermCode?: string;
  paymentTermsDays?: number;
  leadTimeDays?: number;
  otifTargetPct?: number;
  slaTier?: SlaTierValue;
}

export interface SupplierPriceTierDto {
  id: string;
  catalogItemId: string;
  minQty: number;
  maxQty: number | null;
  unitCostVnd: number;
  validFrom: string | null;
  validUntil: string | null;
}

export interface SupplierSkuCatalogItemDto {
  id: string;
  supplierId: string;
  skuId: string;
  skuCode: string;
  productId: string | null;
  supplierSkuCode: string | null;
  moq: number;
  baseUnitCostVnd: number;
  leadTimeDays: number;
  isPreferred: boolean;
  isActive: boolean;
  notes: string | null;
  priceTiers: SupplierPriceTierDto[];
  createdAt: string;
  updatedAt: string;
}

export interface UpsertSupplierCatalogItemInput {
  skuId?: string;
  sku?: string;
  skuCode?: string;
  supplierSkuCode?: string | null;
  moq?: number;
  baseUnitCostVnd: number;
  leadTimeDays?: number;
  isPreferred?: boolean;
  isActive?: boolean;
  notes?: string | null;
  priceTiers?: Array<{
    minQty: number;
    maxQty?: number | null;
    unitCostVnd: number;
    validFrom?: string | null;
    validUntil?: string | null;
  }>;
}

export interface RfqItemDto {
  id: string;
  rfqId: string;
  skuId: string;
  skuCode: string;
  productId: string | null;
  productName: string | null;
  requestedQty: number;
  targetUnitCostVnd: number;
  specsNote: string | null;
}

export interface RfqQuoteItemDto {
  id: string;
  quoteId: string;
  rfqItemId: string;
  skuId: string;
  skuCode: string;
  quotedQty: number;
  moq: number;
  unitCostVnd: number;
  lineTotalVnd: number;
  leadTimeDays: number;
  note: string | null;
}

export interface RfqQuoteDto {
  id: string;
  rfqId: string;
  supplierId: string;
  supplierCode?: string;
  supplierName?: string;
  quoteNumber: string;
  status: RfqQuoteStatusValue;
  totalQuotedVnd: number;
  leadTimeDays: number;
  proposedDeliveryDate: string | null;
  validUntil: string | null;
  paymentTermCode: string | null;
  note: string | null;
  supplierNote: string | null;
  submittedBy: string | null;
  submittedAt: string;
  items: RfqQuoteItemDto[];
}

export interface RfqRequestDto {
  id: string;
  rfqNumber: string;
  title: string;
  warehouseId: string;
  warehouseCode: string;
  status: RfqStatusValue;
  invitedSupplierIds: string[];
  targetSupplierIds: string[];
  targetDeliveryDate: string;
  quoteDeadlineAt: string;
  responseDeadline: string | null;
  expectedDeliveryDate: string | null;
  paymentTermCode: string;
  note: string | null;
  notes: string | null;
  awardedSupplierId: string | null;
  awardedQuoteId: string | null;
  awardedPoId: string | null;
  awardedPoNumber: string | null;
  createdBy: string | null;
  publishedAt: string | null;
  awardedAt: string | null;
  items: RfqItemDto[];
  quotes: RfqQuoteDto[];
  myQuote?: RfqQuoteDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRfqInput {
  title: string;
  warehouseCode?: string;
  invitedSupplierIds?: string[];
  targetSupplierIds?: string[];
  quoteDeadlineAt?: string | null;
  responseDeadline?: string | null;
  targetDeliveryDate?: string | null;
  expectedDeliveryDate?: string | null;
  paymentTermCode?: string;
  note?: string | null;
  notes?: string | null;
  publishImmediately?: boolean;
  publishNow?: boolean;
  status?: 'DRAFT' | 'RFQ_OPEN';
  items: Array<{
    skuId?: string;
    sku?: string;
    skuCode?: string;
    productName?: string | null;
    requestedQty: number;
    targetUnitCostVnd?: number | null;
    note?: string | null;
    specsNote?: string | null;
  }>;
}

export interface SubmitRfqQuoteInput {
  leadTimeDays?: number;
  proposedDeliveryDate?: string | null;
  validUntil?: string | null;
  paymentTermCode?: string | null;
  note?: string | null;
  supplierNote?: string | null;
  items: Array<{
    rfqItemId?: string;
    skuId?: string;
    skuCode?: string;
    quotedQty: number;
    moq?: number;
    unitCostVnd: number;
    leadTimeDays?: number;
    note?: string | null;
  }>;
}

export interface PoRevisionProposedItem {
  poItemId?: string;
  skuId: string;
  skuCode: string;
  orderedQty: number;
  unitCostVnd: number;
  proposedQty: number;
  proposedUnitCostVnd: number;
}

export interface PoRevisionDto {
  id: string;
  poId: string;
  revisionNo: number;
  proposedByRole: 'ADMIN' | 'SUPPLIER';
  proposedByUserId: string | null;
  proposedById: string | null;
  status: PoRevisionStatusValue;
  proposedDeliveryDate: string | null;
  paymentTermCode: string | null;
  proposedPaymentTermCode: string | null;
  items: PoRevisionProposedItem[];
  proposedItems: PoRevisionProposedItem[];
  proposedTotalVnd: number;
  reason: string;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface PoCounterOfferInput {
  proposedDeliveryDate?: string | null;
  paymentTermCode?: string | null;
  proposedPaymentTermCode?: string | null;
  reason: string;
  items: Array<{
    poItemId?: string;
    skuId?: string;
    skuCode?: string;
    orderedQty?: number;
    proposedQty?: number;
    unitCostVnd?: number;
    proposedUnitCostVnd?: number;
  }>;
}

export interface PoRevisionDecisionInput {
  decision: 'ACCEPT' | 'COUNTER' | 'REJECT';
  note?: string | null;
  decisionNote?: string | null;
  counterDeliveryDate?: string | null;
  counterPaymentTermCode?: string | null;
  counterItems?: Array<{
    poItemId?: string;
    skuId?: string;
    skuCode?: string;
    orderedQty?: number;
    proposedQty?: number;
    unitCostVnd?: number;
    proposedUnitCostVnd?: number;
  }>;
  rejectPo?: boolean;
}

export interface SupplierShipmentItemDto {
  id: string;
  asnId: string;
  poItemId: string;
  skuId: string;
  skuCode: string;
  shippedQty: number;
  batchCode: string;
  cartonLabelCode: string | null;
  manufactureDate: string | null;
}

export interface SupplierShipmentAsnDto {
  id: string;
  asnNumber: string;
  poId: string;
  poNumber: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  warehouseId: string;
  warehouseCode: string;
  status: AsnStatusValue;
  carrierName: string;
  vehicleOrTracking: string;
  driverPhone: string | null;
  cartonCount: number;
  packingListUrl: string | null;
  etaDate: string;
  dispatchedAt: string | null;
  arrivedAt: string | null;
  receivedAt: string | null;
  note: string | null;
  notes: string | null;
  totalShippedQty: number;
  items: SupplierShipmentItemDto[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAsnInput {
  poId: string;
  carrierName?: string | null;
  vehicleOrTracking?: string | null;
  driverPhone?: string | null;
  cartonCount?: number;
  etaDate?: string | null;
  note?: string | null;
  notes?: string | null;
  dispatchImmediately?: boolean;
  dispatchNow?: boolean;
  items: Array<{
    poItemId?: string;
    skuId?: string;
    skuCode?: string;
    shippedQty: number;
    batchCode: string;
    cartonLabelCode?: string | null;
    manufactureDate?: string | null;
  }>;
}

@Injectable()
export class B2bSourcingService {
  constructor(private readonly db: InventoryDatabaseService) {}

  // ============================================================================
  // 1. Supplier KYC Profile & MOQ Price Catalog
  // ============================================================================

  async getSupplierProfile(supplierIdOrCode: string): Promise<SupplierKycProfileDto> {
    const row = await this.fetchSupplierRow(supplierIdOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
      );
    }
    return this.mapSupplierProfile(row);
  }

  async updateSupplierProfile(
    supplierIdOrCode: string,
    input: UpdateSupplierKycProfileInput,
    opts?: { isPartnerSelfService?: boolean },
  ): Promise<SupplierKycProfileDto> {
    return this.db.transaction(async (tx) => {
      const row = await this.fetchSupplierRow(supplierIdOrCode, tx);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
        );
      }

      // Partner self-service cannot self-verify KYC or alter SLA tier / OTIF target / contract status
      let nextKycStatus: KycStatusValue = row.kyc_status ?? 'PENDING';
      if (opts?.isPartnerSelfService) {
        if (input.kycDocs && input.kycDocs.length > 0 && nextKycStatus === 'PENDING') {
          nextKycStatus = 'SUBMITTED';
        }
      } else if (input.kycStatus) {
        nextKycStatus = input.kycStatus;
      }

      const nextSlaTier: SlaTierValue = opts?.isPartnerSelfService
        ? (row.sla_tier ?? 'B')
        : (input.slaTier ?? row.sla_tier ?? 'B');

      const nextOtifTarget = opts?.isPartnerSelfService
        ? Number(row.otif_target_pct ?? 95)
        : (input.otifTargetPct ?? Number(row.otif_target_pct ?? 95));

      const nextKycDocs =
        input.kycDocs !== undefined
          ? JSON.stringify(input.kycDocs)
          : JSON.stringify(Array.isArray(row.kyc_docs_jsonb) ? row.kyc_docs_jsonb : []);

      const updated = await tx.query<SupplierFullRow>(
        `UPDATE suppliers
         SET name = $1,
             legal_name = $2,
             tax_code = $3,
             kyc_status = $4,
             kyc_docs_jsonb = $5::jsonb,
             contact_name = $6,
             contact_email = $7,
             contact_phone = $8,
             address = $9,
             bank_name = $10,
             bank_branch = $11,
             bank_account_no = $12,
             bank_account_holder = $13,
             contract_no = $14,
             contract_valid_from = $15,
             contract_valid_until = $16,
             payment_term_code = $17,
             payment_terms_days = $18::int,
             lead_time_days = $19::int,
             otif_target_pct = $20::numeric,
             sla_tier = $21,
             supplier_tax_type = $22,
             zalo_phone = $23,
             bank_bin = $24,
             updated_at = NOW()
         WHERE id = $25
         RETURNING *`,
        [
          input.name?.trim() || row.name,
          input.legalName !== undefined ? (input.legalName?.trim() || null) : row.legal_name,
          input.taxCode !== undefined ? (input.taxCode?.trim() || null) : row.tax_code,
          nextKycStatus,
          nextKycDocs,
          input.contactName !== undefined ? (input.contactName?.trim() || null) : row.contact_name,
          input.contactEmail !== undefined ? input.contactEmail.trim().toLowerCase() : row.contact_email,
          input.contactPhone !== undefined ? (input.contactPhone?.trim() || null) : row.contact_phone,
          input.address !== undefined ? (input.address?.trim() || null) : row.address,
          input.bankName !== undefined ? (input.bankName?.trim() || null) : row.bank_name,
          input.bankBranch !== undefined ? (input.bankBranch?.trim() || null) : row.bank_branch,
          input.bankAccountNo !== undefined ? (input.bankAccountNo?.trim() || null) : row.bank_account_no,
          input.bankAccountHolder !== undefined
            ? (input.bankAccountHolder?.trim() || null)
            : row.bank_account_holder,
          opts?.isPartnerSelfService
            ? row.contract_no
            : input.contractNo !== undefined
              ? (input.contractNo?.trim() || null)
              : row.contract_no,
          opts?.isPartnerSelfService
            ? row.contract_valid_from
            : input.contractValidFrom !== undefined
              ? (input.contractValidFrom?.trim() || null)
              : row.contract_valid_from,
          opts?.isPartnerSelfService
            ? row.contract_valid_until
            : input.contractValidUntil !== undefined
              ? (input.contractValidUntil?.trim() || null)
              : row.contract_valid_until,
          opts?.isPartnerSelfService
            ? row.payment_term_code
            : (input.paymentTermCode?.trim().toUpperCase() || row.payment_term_code || 'NET_30'),
          opts?.isPartnerSelfService
            ? Number(row.payment_terms_days ?? 30)
            : (input.paymentTermsDays ?? Number(row.payment_terms_days ?? 30)),
          input.leadTimeDays ?? Number(row.lead_time_days ?? 7),
          nextOtifTarget,
          nextSlaTier,
          input.supplierTaxType ?? row.supplier_tax_type ?? 'HOUSEHOLD_WORKSHOP',
          input.zaloPhone !== undefined ? (input.zaloPhone?.trim() || null) : (row.zalo_phone ?? null),
          input.bankBin !== undefined ? (input.bankBin?.trim() || null) : (row.bank_bin ?? null),
          row.id,
        ],
      );

      return this.mapSupplierProfile(updated.rows[0]);
    });
  }

  async listSupplierCatalog(supplierIdOrCode: string): Promise<SupplierSkuCatalogItemDto[]> {
    const supplier = await this.fetchSupplierRow(supplierIdOrCode);
    if (!supplier) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
      );
    }

    const catRes = await this.db.query<{
      id: string;
      supplier_id: string;
      sku_id: string;
      sku_code: string;
      product_id: string | null;
      supplier_sku_code: string | null;
      moq: number | string;
      base_unit_cost_vnd: number | string;
      lead_time_days: number | string;
      is_preferred: boolean;
      is_active: boolean;
      notes: string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT * FROM supplier_sku_catalog
       WHERE supplier_id = $1
       ORDER BY is_preferred DESC, sku_code ASC`,
      [supplier.id],
    );

    const catalogIds = catRes.rows.map((r) => r.id);
    const tiersByCat = new Map<string, SupplierPriceTierDto[]>();
    if (catalogIds.length > 0) {
      const tiersRes = await this.db.query<{
        id: string;
        catalog_item_id: string;
        min_qty: number | string;
        max_qty: number | string | null;
        unit_cost_vnd: number | string;
        valid_from: string | null;
        valid_until: string | null;
      }>(
        `SELECT * FROM supplier_price_tiers
         WHERE catalog_item_id = ANY($1::uuid[])
         ORDER BY min_qty ASC`,
        [catalogIds],
      );
      for (const t of tiersRes.rows) {
        const list = tiersByCat.get(t.catalog_item_id) ?? [];
        list.push({
          id: t.id,
          catalogItemId: t.catalog_item_id,
          minQty: Number(t.min_qty),
          maxQty: t.max_qty !== null && t.max_qty !== undefined ? Number(t.max_qty) : null,
          unitCostVnd: Number(t.unit_cost_vnd),
          validFrom: t.valid_from ?? null,
          validUntil: t.valid_until ?? null,
        });
        tiersByCat.set(t.catalog_item_id, list);
      }
    }

    return catRes.rows.map((row) => ({
      id: row.id,
      supplierId: row.supplier_id,
      skuId: row.sku_id,
      skuCode: row.sku_code,
      productId: row.product_id ?? null,
      supplierSkuCode: row.supplier_sku_code ?? null,
      moq: Number(row.moq),
      baseUnitCostVnd: Number(row.base_unit_cost_vnd),
      leadTimeDays: Number(row.lead_time_days),
      isPreferred: Boolean(row.is_preferred),
      isActive: Boolean(row.is_active),
      notes: row.notes ?? null,
      priceTiers: tiersByCat.get(row.id) ?? [],
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    }));
  }

  async upsertSupplierCatalogItem(
    supplierIdOrCode: string,
    input: UpsertSupplierCatalogItemInput,
  ): Promise<SupplierSkuCatalogItemDto> {
    return this.db.transaction(async (tx) => {
      const supplier = await this.fetchSupplierRow(supplierIdOrCode, tx);
      if (!supplier) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
        );
      }

      const rawSku = (input.skuId ?? input.sku ?? input.skuCode ?? '').trim();
      if (!rawSku) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Cần cung cấp skuId hoặc skuCode cho mục bảng giá NCC.',
        );
      }
      const sku = await this.resolveSku(tx, rawSku, input.skuCode);
      const moq = Math.max(1, Math.trunc(input.moq ?? 1));
      const baseCost = Math.max(0, Math.round(input.baseUnitCostVnd));
      const leadTimeDays = Math.max(1, Math.trunc(input.leadTimeDays ?? Number(supplier.lead_time_days ?? 7)));

      const upserted = await tx.query<{
        id: string;
        supplier_id: string;
        sku_id: string;
        sku_code: string;
        product_id: string | null;
        supplier_sku_code: string | null;
        moq: number | string;
        base_unit_cost_vnd: number | string;
        lead_time_days: number | string;
        is_preferred: boolean;
        is_active: boolean;
        notes: string | null;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `INSERT INTO supplier_sku_catalog (
          id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
          moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active, notes,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7::int, $8::bigint, $9::int, $10, $11, $12,
          NOW(), NOW()
        )
        ON CONFLICT (supplier_id, sku_id) DO UPDATE SET
          sku_code = EXCLUDED.sku_code,
          product_id = COALESCE(EXCLUDED.product_id, supplier_sku_catalog.product_id),
          supplier_sku_code = COALESCE(EXCLUDED.supplier_sku_code, supplier_sku_catalog.supplier_sku_code),
          moq = EXCLUDED.moq,
          base_unit_cost_vnd = EXCLUDED.base_unit_cost_vnd,
          lead_time_days = EXCLUDED.lead_time_days,
          is_preferred = EXCLUDED.is_preferred,
          is_active = EXCLUDED.is_active,
          notes = COALESCE(EXCLUDED.notes, supplier_sku_catalog.notes),
          updated_at = NOW()
        RETURNING *`,
        [
          crypto.randomUUID(),
          supplier.id,
          sku.skuId,
          sku.skuCode,
          sku.productId,
          input.supplierSkuCode?.trim() || null,
          moq,
          baseCost,
          leadTimeDays,
          input.isPreferred ?? false,
          input.isActive ?? true,
          input.notes?.trim() || null,
        ],
      );

      const catRow = upserted.rows[0];
      if (Array.isArray(input.priceTiers)) {
        await tx.query('DELETE FROM supplier_price_tiers WHERE catalog_item_id = $1', [catRow.id]);
        for (const tier of input.priceTiers) {
          const minQty = Math.max(1, Math.trunc(tier.minQty));
          const maxQty =
            tier.maxQty !== undefined && tier.maxQty !== null
              ? Math.max(minQty, Math.trunc(tier.maxQty))
              : null;
          await tx.query(
            `INSERT INTO supplier_price_tiers (
              id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, valid_from, valid_until, created_at
            ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, $6, $7, NOW())
            ON CONFLICT (catalog_item_id, min_qty) DO UPDATE SET
              max_qty = EXCLUDED.max_qty,
              unit_cost_vnd = EXCLUDED.unit_cost_vnd,
              valid_from = EXCLUDED.valid_from,
              valid_until = EXCLUDED.valid_until`,
            [
              crypto.randomUUID(),
              catRow.id,
              minQty,
              maxQty,
              Math.max(0, Math.round(tier.unitCostVnd)),
              tier.validFrom?.trim() || null,
              tier.validUntil?.trim() || null,
            ],
          );
        }
      }

      const tiersRes = await tx.query<{
        id: string;
        catalog_item_id: string;
        min_qty: number | string;
        max_qty: number | string | null;
        unit_cost_vnd: number | string;
        valid_from: string | null;
        valid_until: string | null;
      }>(
        'SELECT * FROM supplier_price_tiers WHERE catalog_item_id = $1 ORDER BY min_qty ASC',
        [catRow.id],
      );

      return {
        id: catRow.id,
        supplierId: catRow.supplier_id,
        skuId: catRow.sku_id,
        skuCode: catRow.sku_code,
        productId: catRow.product_id ?? null,
        supplierSkuCode: catRow.supplier_sku_code ?? null,
        moq: Number(catRow.moq),
        baseUnitCostVnd: Number(catRow.base_unit_cost_vnd),
        leadTimeDays: Number(catRow.lead_time_days),
        isPreferred: Boolean(catRow.is_preferred),
        isActive: Boolean(catRow.is_active),
        notes: catRow.notes ?? null,
        priceTiers: tiersRes.rows.map((t) => ({
          id: t.id,
          catalogItemId: t.catalog_item_id,
          minQty: Number(t.min_qty),
          maxQty: t.max_qty !== null && t.max_qty !== undefined ? Number(t.max_qty) : null,
          unitCostVnd: Number(t.unit_cost_vnd),
          validFrom: t.valid_from ?? null,
          validUntil: t.valid_until ?? null,
        })),
        createdAt: toIso(catRow.created_at),
        updatedAt: toIso(catRow.updated_at),
      };
    });
  }

  /**
   * Resolves automatic MOQ-tiered unit cost for `(supplierId, skuId, qty)` from
   * `supplier_price_tiers` -> `supplier_sku_catalog` -> `sku_valuations` fallback.
   */
  async lookupSupplierTieredUnitCost(
    supplierId: string,
    skuId: string,
    qty: number,
    executor?: AtelierDbExecutor,
  ): Promise<{ unitCostVnd: number; source: 'PRICE_TIER' | 'CATALOG_BASE' | 'WAC_FALLBACK' | 'NONE'; moq: number }> {
    const runner = executor ?? this.db;
    const catRes = await runner.query<{
      id: string;
      moq: number | string;
      base_unit_cost_vnd: number | string;
    }>(
      `SELECT id, moq, base_unit_cost_vnd
       FROM supplier_sku_catalog
       WHERE supplier_id = $1 AND sku_id = $2 AND is_active = TRUE
       LIMIT 1`,
      [supplierId, skuId],
    );

    if (catRes.rows.length > 0) {
      const cat = catRes.rows[0];
      const tierRes = await runner.query<{ unit_cost_vnd: number | string }>(
        `SELECT unit_cost_vnd
         FROM supplier_price_tiers
         WHERE catalog_item_id = $1
           AND min_qty <= $2::int
           AND (max_qty IS NULL OR max_qty >= $2::int)
         ORDER BY min_qty DESC
         LIMIT 1`,
        [cat.id, Math.max(1, Math.trunc(qty))],
      );
      if (tierRes.rows.length > 0) {
        return {
          unitCostVnd: Math.max(0, Number(tierRes.rows[0].unit_cost_vnd)),
          source: 'PRICE_TIER',
          moq: Number(cat.moq),
        };
      }
      return {
        unitCostVnd: Math.max(0, Number(cat.base_unit_cost_vnd)),
        source: 'CATALOG_BASE',
        moq: Number(cat.moq),
      };
    }

    const wacRes = await runner.query<{ weighted_avg_cost_vnd: number | string }>(
      `SELECT weighted_avg_cost_vnd
       FROM sku_valuations
       WHERE sku_id = $1 AND weighted_avg_cost_vnd > 0
       ORDER BY updated_at DESC
       LIMIT 1`,
      [skuId],
    );
    if (wacRes.rows.length > 0) {
      return {
        unitCostVnd: Math.max(0, Number(wacRes.rows[0].weighted_avg_cost_vnd)),
        source: 'WAC_FALLBACK',
        moq: 1,
      };
    }

    return { unitCostVnd: 0, source: 'NONE', moq: 1 };
  }

  // ============================================================================
  // 2. RFQ -> Partner Quote -> Award PO
  // ============================================================================

  async listRfqs(filters?: { status?: string; supplierId?: string }): Promise<RfqRequestDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`r.status = $${params.length}`);
    }
    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`r.target_supplier_ids_jsonb ? $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<RfqJoinedRow>(
      `SELECT r.*, w.code AS warehouse_code
       FROM rfq_requests r
       INNER JOIN warehouses w ON w.id = r.warehouse_id
       ${whereClause}
       ORDER BY r.created_at DESC
       LIMIT 150`,
      params,
    );

    const out: RfqRequestDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateRfq(row));
    }
    return out;
  }

  async getRfqById(idOrNumber: string): Promise<RfqRequestDto> {
    const row = await this.fetchRfqRow(idOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu báo giá (RFQ) "${idOrNumber}".`,
      );
    }
    return this.hydrateRfq(row);
  }

  async createRfq(
    input: CreateRfqInput,
    opts?: { actorId?: string | null },
  ): Promise<RfqRequestDto> {
    const rawTargetSupplierIds = input.invitedSupplierIds ?? input.targetSupplierIds ?? [];
    if (rawTargetSupplierIds.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'RFQ phải chọn ít nhất 1 nhà cung cấp mời báo giá (invitedSupplierIds / targetSupplierIds).',
      );
    }
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'RFQ phải có ít nhất 1 dòng sản phẩm (items).',
      );
    }

    return this.db.transaction(async (tx) => {
      const warehouse = await this.resolveWarehouse(tx, input.warehouseCode);

      // Verify & resolve target suppliers
      const targetIds: string[] = [];
      for (const rawSup of rawTargetSupplierIds) {
        const sup = await this.fetchSupplierRow(rawSup, tx);
        if (!sup) {
          throw new ApiDomainException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy nhà cung cấp "${rawSup}".`,
          );
        }
        if (!targetIds.includes(sup.id)) {
          targetIds.push(sup.id);
        }
      }

      const publish =
        input.publishImmediately === true ||
        input.publishNow === true ||
        input.status === 'RFQ_OPEN';
      const status: RfqStatusValue = publish ? 'RFQ_OPEN' : 'DRAFT';
      const rfqId = crypto.randomUUID();
      const rfqNumber = generateCode('RFQ');
      const deadlineRaw = input.quoteDeadlineAt ?? input.responseDeadline;
      const deliveryRaw = input.targetDeliveryDate ?? input.expectedDeliveryDate;
      const notesRaw = input.note ?? input.notes;

      await tx.query(
        `INSERT INTO rfq_requests (
          id, rfq_number, title, warehouse_id, status, target_supplier_ids_jsonb,
          response_deadline, expected_delivery_date, payment_term_code, notes,
          created_by, published_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6::jsonb,
          $7, $8, $9, $10,
          $11, $12, NOW(), NOW()
        )`,
        [
          rfqId,
          rfqNumber,
          input.title.trim(),
          warehouse.id,
          status,
          JSON.stringify(targetIds),
          deadlineRaw?.trim() || new Date(Date.now() + 7 * 86_400_000).toISOString(),
          deliveryRaw?.trim() || formatDateYmd(new Date(Date.now() + 14 * 86_400_000)),
          input.paymentTermCode?.trim().toUpperCase() || 'NET_30',
          notesRaw?.trim() || null,
          opts?.actorId ?? null,
          publish ? new Date().toISOString() : null,
        ],
      );

      for (const rawItem of input.items) {
        const sku = await this.resolveSku(tx, (rawItem.skuId ?? rawItem.sku ?? rawItem.skuCode)!, rawItem.skuCode);
        await tx.query(
          `INSERT INTO rfq_items (
            id, rfq_id, sku_id, sku_code, product_id, product_name,
            requested_qty, target_unit_cost_vnd, specs_note
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::int, $8::bigint, $9)`,
          [
            crypto.randomUUID(),
            rfqId,
            sku.skuId,
            sku.skuCode,
            sku.productId,
            rawItem.productName?.trim() || null,
            Math.max(1, Math.trunc(rawItem.requestedQty)),
            Math.max(0, Math.round(rawItem.targetUnitCostVnd ?? 0)),
            (rawItem.note ?? rawItem.specsNote)?.trim() || null,
          ],
        );
      }

      const reloaded = await this.fetchRfqRow(rfqId, tx);
      return this.hydrateRfq(reloaded!, tx);
    });
  }

  async publishRfq(idOrNumber: string): Promise<RfqRequestDto> {
    return this.db.transaction(async (tx) => {
      const row = await this.fetchRfqRow(idOrNumber, tx, true);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy RFQ "${idOrNumber}".`,
        );
      }
      if (row.status === 'RFQ_OPEN') {
        return this.hydrateRfq(row, tx);
      }
      if (row.status !== 'DRAFT') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể phát hành RFQ đang ở trạng thái ${row.status}.`,
        );
      }

      await tx.query(
        `UPDATE rfq_requests
         SET status = 'RFQ_OPEN', published_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [row.id],
      );
      const reloaded = await this.fetchRfqRow(row.id, tx);
      return this.hydrateRfq(reloaded!, tx);
    });
  }

  async cancelRfq(idOrNumber: string): Promise<RfqRequestDto> {
    return this.db.transaction(async (tx) => {
      const row = await this.fetchRfqRow(idOrNumber, tx, true);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy RFQ "${idOrNumber}".`,
        );
      }
      if (row.status === 'RFQ_AWARDED' || row.status === 'CANCELLED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể hủy RFQ đang ở trạng thái ${row.status}.`,
        );
      }
      await tx.query(
        `UPDATE rfq_requests SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1`,
        [row.id],
      );
      const reloaded = await this.fetchRfqRow(row.id, tx);
      return this.hydrateRfq(reloaded!, tx);
    });
  }

  /**
   * Partner strict tenant isolation: lists ONLY non-draft RFQs explicitly targeting `supplierId`,
   * and NEVER exposes competing suppliers' quotes!
   */
  async listPartnerRfqs(supplierId: string): Promise<RfqRequestDto[]> {
    const res = await this.db.query<RfqJoinedRow>(
      `SELECT r.*, w.code AS warehouse_code
       FROM rfq_requests r
       INNER JOIN warehouses w ON w.id = r.warehouse_id
       WHERE r.status <> 'DRAFT'
         AND r.target_supplier_ids_jsonb ? $1
       ORDER BY r.created_at DESC
       LIMIT 100`,
      [supplierId],
    );

    const out: RfqRequestDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateRfq(row, undefined, supplierId));
    }
    return out;
  }

  async getPartnerRfq(supplierId: string, rfqIdOrNumber: string): Promise<RfqRequestDto> {
    const row = await this.fetchRfqRow(rfqIdOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy RFQ "${rfqIdOrNumber}".`,
      );
    }

    const targets = parseStringArray(row.target_supplier_ids_jsonb);
    if (row.status === 'DRAFT' || !targets.includes(supplierId)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền xem yêu cầu báo giá (RFQ) này.',
      );
    }

    return this.hydrateRfq(row, undefined, supplierId);
  }

  async submitPartnerRfqQuote(
    supplierId: string,
    rfqIdOrNumber: string,
    input: SubmitRfqQuoteInput,
    opts?: { actorId?: string | null },
  ): Promise<RfqQuoteDto> {
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Báo giá cần ít nhất 1 dòng SKU (items).',
      );
    }

    return this.db.transaction(async (tx) => {
      const rfq = await this.fetchRfqRow(rfqIdOrNumber, tx, true);
      if (!rfq) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy RFQ "${rfqIdOrNumber}".`,
        );
      }

      const targets = parseStringArray(rfq.target_supplier_ids_jsonb);
      if (!targets.includes(supplierId)) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Nhà cung cấp của bạn không nằm trong danh sách được mời báo giá cho RFQ này.',
        );
      }

      if (rfq.status !== 'RFQ_OPEN') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `RFQ "${rfq.rfq_number}" hiện ở trạng thái ${rfq.status}, không thể nộp báo giá.`,
        );
      }

      const rfqItemsRes = await tx.query<{
        id: string;
        sku_id: string;
        sku_code: string;
        requested_qty: number | string;
      }>('SELECT id, sku_id, sku_code, requested_qty FROM rfq_items WHERE rfq_id = $1', [rfq.id]);

      const byRfqItemId = new Map(rfqItemsRes.rows.map((r) => [r.id, r]));
      const bySkuId = new Map(rfqItemsRes.rows.map((r) => [r.sku_id, r]));
      const bySkuCode = new Map(rfqItemsRes.rows.map((r) => [r.sku_code.toUpperCase(), r]));

      let totalQuotedVnd = 0;
      const preparedItems: Array<{
        id: string;
        rfqItemId: string;
        skuId: string;
        skuCode: string;
        quotedQty: number;
        moq: number;
        unitCostVnd: number;
        leadTimeDays: number;
        note: string | null;
      }> = [];

      const defaultLeadTime = Math.max(1, Math.trunc(input.leadTimeDays ?? 7));

      for (const raw of input.items) {
        const matched =
          (raw.rfqItemId ? byRfqItemId.get(raw.rfqItemId) : undefined) ??
          (raw.skuId ? bySkuId.get(raw.skuId) : undefined) ??
          (raw.skuCode ? bySkuCode.get(raw.skuCode.trim().toUpperCase()) : undefined);
        if (!matched) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Dòng báo giá không khớp với danh sách SKU của RFQ ${rfq.rfq_number}.`,
          );
        }

        const quotedQty = Math.max(1, Math.trunc(raw.quotedQty));
        const unitCostVnd = Math.max(0, Math.round(raw.unitCostVnd));
        totalQuotedVnd += quotedQty * unitCostVnd;

        preparedItems.push({
          id: crypto.randomUUID(),
          rfqItemId: matched.id,
          skuId: matched.sku_id,
          skuCode: matched.sku_code,
          quotedQty,
          moq: Math.max(1, Math.trunc(raw.moq ?? 1)),
          unitCostVnd,
          leadTimeDays: Math.max(1, Math.trunc(raw.leadTimeDays ?? defaultLeadTime)),
          note: raw.note?.trim() || null,
        });
      }

      const existingQuote = await tx.query<{ id: string; quote_number: string }>(
        'SELECT id, quote_number FROM rfq_quotes WHERE rfq_id = $1 AND supplier_id = $2 LIMIT 1',
        [rfq.id, supplierId],
      );

      let quoteId: string;
      const supplierNoteText = (input.note ?? input.supplierNote)?.trim() || null;
      if (existingQuote.rows.length > 0) {
        quoteId = existingQuote.rows[0].id;
        await tx.query(
          `UPDATE rfq_quotes
           SET status = 'SUBMITTED',
               total_quoted_vnd = $1::bigint,
               lead_time_days = $2::int,
               proposed_delivery_date = $3,
               valid_until = $4,
               payment_term_code = $5,
               supplier_note = $6,
               submitted_by = $7,
               submitted_at = NOW(),
               updated_at = NOW()
           WHERE id = $8`,
          [
            totalQuotedVnd,
            defaultLeadTime,
            input.proposedDeliveryDate?.trim() || null,
            input.validUntil?.trim() || null,
            input.paymentTermCode?.trim().toUpperCase() || rfq.payment_term_code,
            supplierNoteText,
            opts?.actorId ?? supplierId,
            quoteId,
          ],
        );
        await tx.query('DELETE FROM rfq_quote_items WHERE quote_id = $1', [quoteId]);
      } else {
        quoteId = crypto.randomUUID();
        const quoteNumber = generateCode('QT');
        await tx.query(
          `INSERT INTO rfq_quotes (
            id, rfq_id, supplier_id, quote_number, status,
            total_quoted_vnd, lead_time_days, proposed_delivery_date, valid_until, payment_term_code,
            supplier_note, submitted_by, submitted_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, 'SUBMITTED',
            $5::bigint, $6::int, $7, $8, $9,
            $10, $11, NOW(), NOW()
          )`,
          [
            quoteId,
            rfq.id,
            supplierId,
            quoteNumber,
            totalQuotedVnd,
            defaultLeadTime,
            input.proposedDeliveryDate?.trim() || null,
            input.validUntil?.trim() || null,
            input.paymentTermCode?.trim().toUpperCase() || rfq.payment_term_code,
            supplierNoteText,
            opts?.actorId ?? supplierId,
          ],
        );
      }

      for (const item of preparedItems) {
        await tx.query(
          `INSERT INTO rfq_quote_items (
            id, quote_id, rfq_item_id, sku_id, sku_code,
            quoted_qty, moq, unit_cost_vnd, lead_time_days, note
          ) VALUES ($1, $2, $3, $4, $5, $6::int, $7::int, $8::bigint, $9::int, $10)`,
          [
            item.id,
            quoteId,
            item.rfqItemId,
            item.skuId,
            item.skuCode,
            item.quotedQty,
            item.moq,
            item.unitCostVnd,
            item.leadTimeDays,
            item.note,
          ],
        );
      }

      const quotes = await this.loadRfqQuotes(rfq.id, tx, supplierId);
      return quotes[0];
    });
  }

  /**
   * Admin awards winning RFQ quote -> auto-creates a PO in `CHO_NCC_XAC_NHAN` linked via `rfq_id`!
   */
  async awardRfq(
    rfqIdOrNumber: string,
    input: { quoteId: string; expectedDeliveryDate?: string; note?: string },
    opts?: { actorId?: string | null },
  ): Promise<{
    rfq: RfqRequestDto;
    awardedQuote: RfqQuoteDto;
    purchaseOrder: {
      id: string;
      poNumber: string;
      supplierId: string;
      rfqId: string;
      status: string;
      totalAmountVnd: number;
      expectedDeliveryDate: string;
      items: Array<{
        id: string;
        skuId: string;
        skuCode: string;
        orderedQty: number;
        unitCostVnd: number;
      }>;
    };
  }> {
    return this.db.transaction(async (tx) => {
      const rfq = await this.fetchRfqRow(rfqIdOrNumber, tx, true);
      if (!rfq) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy RFQ "${rfqIdOrNumber}".`,
        );
      }
      if (rfq.status !== 'RFQ_OPEN') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể trao thầu (award) RFQ ở trạng thái RFQ_OPEN (hiện tại: ${rfq.status}).`,
        );
      }

      const quoteRes = await tx.query<{
        id: string;
        rfq_id: string;
        supplier_id: string;
        quote_number: string;
        total_quoted_vnd: number | string;
        lead_time_days: number | string;
        payment_term_code: string | null;
      }>('SELECT * FROM rfq_quotes WHERE id = $1 AND rfq_id = $2 LIMIT 1 FOR UPDATE', [
        input.quoteId.trim(),
        rfq.id,
      ]);
      if (quoteRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy báo giá "${input.quoteId}" thuộc RFQ ${rfq.rfq_number}.`,
        );
      }
      const winQuote = quoteRes.rows[0];

      const quoteItemsRes = await tx.query<{
        id: string;
        rfq_item_id: string;
        sku_id: string;
        sku_code: string;
        quoted_qty: number | string;
        unit_cost_vnd: number | string;
        product_id: string | null;
        product_name: string | null;
      }>(
        `SELECT qi.*, ri.product_id, ri.product_name
         FROM rfq_quote_items qi
         INNER JOIN rfq_items ri ON ri.id = qi.rfq_item_id
         WHERE qi.quote_id = $1
         ORDER BY qi.sku_code ASC`,
        [winQuote.id],
      );

      if (quoteItemsRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Báo giá được chọn không có dòng sản phẩm nào.',
        );
      }

      await tx.query(
        `UPDATE rfq_quotes SET status = 'AWARDED', updated_at = NOW() WHERE id = $1`,
        [winQuote.id],
      );
      await tx.query(
        `UPDATE rfq_quotes SET status = 'REJECTED', updated_at = NOW() WHERE rfq_id = $1 AND id <> $2`,
        [rfq.id, winQuote.id],
      );

      // Auto-create Purchase Order linked to RFQ in CHO_NCC_XAC_NHAN
      const poId = crypto.randomUUID();
      const poNumber = generateCode('PO');
      const expectedDeliveryDate =
        input.expectedDeliveryDate?.trim() ||
        rfq.expected_delivery_date ||
        formatDateYmd(new Date(Date.now() + Number(winQuote.lead_time_days) * 86_400_000));
      const paymentTermCode = winQuote.payment_term_code || rfq.payment_term_code || 'NET_30';
      const totalAmountVnd = quoteItemsRes.rows.reduce(
        (sum, it) => sum + Number(it.quoted_qty) * Number(it.unit_cost_vnd),
        0,
      );

      await tx.query(
        `INSERT INTO purchase_orders (
          id, po_number, supplier_id, warehouse_id, rfq_id, revision_no, payment_term_code,
          status, created_source, expected_delivery_date, total_amount_vnd,
          notes, rationale, created_by, approved_by, approved_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, $6,
          $7, $8, $9, $10::bigint,
          $11, $12, $13, $13, NOW(), NOW(), NOW()
        )`,
        [
          poId,
          poNumber,
          winQuote.supplier_id,
          rfq.warehouse_id,
          rfq.id,
          paymentTermCode,
          PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
          PurchaseOrderCreatedSource.USER,
          expectedDeliveryDate,
          totalAmountVnd,
          input.note?.trim() || `Tự động sinh từ báo giá thắng thầu ${winQuote.quote_number} (${rfq.rfq_number})`,
          `Awarded RFQ ${rfq.rfq_number} / Quote ${winQuote.quote_number}`,
          opts?.actorId ?? null,
        ],
      );

      const createdPoItems: Array<{
        id: string;
        skuId: string;
        skuCode: string;
        orderedQty: number;
        unitCostVnd: number;
      }> = [];

      for (const qi of quoteItemsRes.rows) {
        const poItemId = crypto.randomUUID();
        const orderedQty = Number(qi.quoted_qty);
        const unitCostVnd = Number(qi.unit_cost_vnd);
        const productId = qi.product_id || qi.sku_id;
        await tx.query(
          `INSERT INTO purchase_order_items (
            id, po_id, sku_id, sku_code, product_id, product_name,
            ordered_qty, received_qty, received_accepted_qty, rejected_defect_qty, unit_cost_vnd
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::int, 0, 0, 0, $8::bigint)`,
          [poItemId, poId, qi.sku_id, qi.sku_code, productId, qi.product_name, orderedQty, unitCostVnd],
        );
        createdPoItems.push({
          id: poItemId,
          skuId: qi.sku_id,
          skuCode: qi.sku_code,
          orderedQty,
          unitCostVnd,
        });
      }

      await tx.query(
        `UPDATE rfq_requests
         SET status = 'RFQ_AWARDED',
             awarded_quote_id = $1,
             awarded_po_id = $2,
             awarded_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [winQuote.id, poId, rfq.id],
      );

      const reloadedRfq = await this.fetchRfqRow(rfq.id, tx);
      const hydratedRfq = await this.hydrateRfq(reloadedRfq!, tx);
      const awardedQuote = hydratedRfq.quotes.find((q) => q.id === winQuote.id)!;

      return {
        rfq: hydratedRfq,
        awardedQuote,
        purchaseOrder: {
          id: poId,
          poNumber,
          supplierId: winQuote.supplier_id,
          rfqId: rfq.id,
          status: PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
          totalAmountVnd,
          expectedDeliveryDate,
          items: createdPoItems,
        },
      };
    });
  }

  // ============================================================================
  // 3. PO Counter-Offer (NEGOTIATING) & po_revisions
  // ============================================================================

  async listPoRevisions(poIdOrNumber: string, partnerSupplierId?: string): Promise<PoRevisionDto[]> {
    const po = await this.fetchPoBasic(poIdOrNumber);
    if (!po) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy PO "${poIdOrNumber}".`,
      );
    }
    if (partnerSupplierId) {
      this.assertPartnerPoAccess(po, partnerSupplierId);
    }

    const res = await this.db.query<PoRevisionRow>(
      `SELECT * FROM po_revisions WHERE po_id = $1 ORDER BY revision_no DESC`,
      [po.id],
    );
    return res.rows.map((r) => this.mapPoRevisionRow(r));
  }

  async submitPartnerPoCounterOffer(
    supplierId: string,
    poIdOrNumber: string,
    input: PoCounterOfferInput,
    opts?: { actorId?: string | null },
  ): Promise<{ revision: PoRevisionDto; poStatus: string; revisionNo: number }> {
    return this.db.transaction(async (tx) => {
      const po = await this.fetchPoBasic(poIdOrNumber, tx, true);
      if (!po) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${poIdOrNumber}".`,
        );
      }
      this.assertPartnerPoAccess(po, supplierId);

      if (po.status !== PurchaseOrderStatus.CHO_NCC_XAC_NHAN && po.status !== 'NEGOTIATING') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `PO "${po.po_number}" đang ở trạng thái ${po.status}, không thể gửi đề xuất thương lượng (Counter-Offer).`,
        );
      }

      const poItemsRes = await tx.query<{
        id: string;
        sku_id: string;
        sku_code: string;
        ordered_qty: number;
        unit_cost_vnd: string | number;
      }>('SELECT id, sku_id, sku_code, ordered_qty, unit_cost_vnd FROM purchase_order_items WHERE po_id = $1', [
        po.id,
      ]);

      const proposedItems = this.buildProposedRevisionItems(poItemsRes.rows, input.items);
      const proposedTotalVnd = proposedItems.reduce(
        (sum, it) => sum + it.orderedQty * it.unitCostVnd,
        0,
      );

      const maxRevRes = await tx.query<{ max_rev: number | string }>(
        'SELECT COALESCE(MAX(revision_no), 1)::int AS max_rev FROM po_revisions WHERE po_id = $1',
        [po.id],
      );
      const nextRevNo = Math.max(Number(po.revision_no ?? 1), Number(maxRevRes.rows[0]?.max_rev ?? 1)) + 1;

      const revId = crypto.randomUUID();
      const inserted = await tx.query<PoRevisionRow>(
        `INSERT INTO po_revisions (
          id, po_id, revision_no, proposed_by_role, proposed_by_id, status,
          proposed_delivery_date, proposed_payment_term_code, proposed_items_jsonb,
          proposed_total_vnd, reason, created_at
        ) VALUES (
          $1, $2, $3::int, 'SUPPLIER', $4, 'PENDING',
          $5, $6, $7::jsonb,
          $8::bigint, $9, NOW()
        )
        RETURNING *`,
        [
          revId,
          po.id,
          nextRevNo,
          opts?.actorId ?? supplierId,
          input.proposedDeliveryDate?.trim() || po.expected_delivery_date,
          (input.paymentTermCode ?? input.proposedPaymentTermCode)?.trim().toUpperCase() || po.payment_term_code,
          JSON.stringify(proposedItems),
          proposedTotalVnd,
          input.reason.trim(),
        ],
      );

      await tx.query(
        `UPDATE purchase_orders
         SET status = 'NEGOTIATING',
             revision_no = $1::int,
             proposed_delivery_date = $2,
             supplier_note = $3,
             updated_at = NOW()
         WHERE id = $4`,
        [
          nextRevNo,
          input.proposedDeliveryDate?.trim() || po.expected_delivery_date,
          `Đề xuất thương lượng v${nextRevNo}: ${input.reason.trim()}`,
          po.id,
        ],
      );

      return {
        revision: this.mapPoRevisionRow(inserted.rows[0]),
        poStatus: 'NEGOTIATING',
        revisionNo: nextRevNo,
      };
    });
  }

  async adminRevisePurchaseOrder(
    poIdOrNumber: string,
    input: PoCounterOfferInput,
    opts?: { actorId?: string | null },
  ): Promise<{ revision: PoRevisionDto; poStatus: string; revisionNo: number }> {
    return this.db.transaction(async (tx) => {
      const po = await this.fetchPoBasic(poIdOrNumber, tx, true);
      if (!po) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${poIdOrNumber}".`,
        );
      }

      const revisable = new Set<string>([
        PurchaseOrderStatus.NHAP_AI,
        PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
        'NEGOTIATING',
        PurchaseOrderStatus.SUPPLIER_REJECTED,
      ]);
      if (!revisable.has(po.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `PO "${po.po_number}" đang ở trạng thái ${po.status}, không thể chỉnh sửa phiên bản.`,
        );
      }

      const poItemsRes = await tx.query<{
        id: string;
        sku_id: string;
        sku_code: string;
        ordered_qty: number;
        unit_cost_vnd: string | number;
      }>('SELECT id, sku_id, sku_code, ordered_qty, unit_cost_vnd FROM purchase_order_items WHERE po_id = $1', [
        po.id,
      ]);

      const proposedItems = this.buildProposedRevisionItems(poItemsRes.rows, input.items);
      const proposedTotalVnd = proposedItems.reduce(
        (sum, it) => sum + it.orderedQty * it.unitCostVnd,
        0,
      );

      const maxRevRes = await tx.query<{ max_rev: number | string }>(
        'SELECT COALESCE(MAX(revision_no), 1)::int AS max_rev FROM po_revisions WHERE po_id = $1',
        [po.id],
      );
      const nextRevNo = Math.max(Number(po.revision_no ?? 1), Number(maxRevRes.rows[0]?.max_rev ?? 1)) + 1;

      const inserted = await tx.query<PoRevisionRow>(
        `INSERT INTO po_revisions (
          id, po_id, revision_no, proposed_by_role, proposed_by_id, status,
          proposed_delivery_date, proposed_payment_term_code, proposed_items_jsonb,
          proposed_total_vnd, reason, created_at
        ) VALUES (
          $1, $2, $3::int, 'ADMIN', $4, 'PENDING',
          $5, $6, $7::jsonb,
          $8::bigint, $9, NOW()
        )
        RETURNING *`,
        [
          crypto.randomUUID(),
          po.id,
          nextRevNo,
          opts?.actorId ?? null,
          input.proposedDeliveryDate?.trim() || po.expected_delivery_date,
          (input.paymentTermCode ?? input.proposedPaymentTermCode)?.trim().toUpperCase() || po.payment_term_code,
          JSON.stringify(proposedItems),
          proposedTotalVnd,
          input.reason.trim(),
        ],
      );

      // Apply admin revised terms onto PO lines and re-send for supplier confirmation
      await this.applyProposedItemsToPo(tx, po.id, proposedItems);
      const nextStatus =
        po.status === PurchaseOrderStatus.NHAP_AI
          ? PurchaseOrderStatus.NHAP_AI
          : PurchaseOrderStatus.CHO_NCC_XAC_NHAN;

      await tx.query(
        `UPDATE purchase_orders
         SET status = $1,
             revision_no = $2::int,
             expected_delivery_date = $3,
             payment_term_code = $4,
             total_amount_vnd = $5::bigint,
             updated_at = NOW()
         WHERE id = $6`,
        [
          nextStatus,
          nextRevNo,
          input.proposedDeliveryDate?.trim() || po.expected_delivery_date,
          (input.paymentTermCode ?? input.proposedPaymentTermCode)?.trim().toUpperCase() || po.payment_term_code,
          proposedTotalVnd,
          po.id,
        ],
      );

      return {
        revision: this.mapPoRevisionRow(inserted.rows[0]),
        poStatus: nextStatus,
        revisionNo: nextRevNo,
      };
    });
  }

  async decidePoRevision(
    poIdOrNumber: string,
    revisionId: string,
    input: PoRevisionDecisionInput,
    opts?: { actorId?: string | null },
  ): Promise<{
    revision: PoRevisionDto;
    counterRevision?: PoRevisionDto;
    poStatus: string;
    totalAmountVnd: number;
  }> {
    return this.db.transaction(async (tx) => {
      const po = await this.fetchPoBasic(poIdOrNumber, tx, true);
      if (!po) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${poIdOrNumber}".`,
        );
      }

      const revRes = await tx.query<PoRevisionRow>(
        'SELECT * FROM po_revisions WHERE id = $1 AND po_id = $2 LIMIT 1 FOR UPDATE',
        [revisionId.trim(), po.id],
      );
      if (revRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đề xuất sửa đổi (revision) "${revisionId}" cho PO ${po.po_number}.`,
        );
      }

      const rev = revRes.rows[0];
      if (rev.status !== 'PENDING') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Đề xuất sửa đổi v${rev.revision_no} đã được xử lý (${rev.status}).`,
        );
      }

      const decisionNote = (input.note ?? input.decisionNote)?.trim() || null;

      if (input.decision === 'ACCEPT') {
        const proposedItems = parseProposedItems(rev.proposed_items_jsonb);
        await this.applyProposedItemsToPo(tx, po.id, proposedItems);
        const newTotal = proposedItems.reduce((sum, it) => sum + it.orderedQty * it.unitCostVnd, 0);
        const deliveryDate = rev.proposed_delivery_date || po.expected_delivery_date;
        const termCode = rev.proposed_payment_term_code || po.payment_term_code;

        const updatedRev = await tx.query<PoRevisionRow>(
          `UPDATE po_revisions
           SET status = 'ACCEPTED',
               decision_note = $1,
               decided_by = $2,
               decided_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [decisionNote, opts?.actorId ?? null, rev.id],
        );

        await tx.query(
          `UPDATE purchase_orders
           SET status = $1,
               expected_delivery_date = $2,
               confirmed_delivery_date = $2,
               payment_term_code = $3,
               total_amount_vnd = $4::bigint,
               confirmed_by = COALESCE(confirmed_by, $5),
               confirmed_at = COALESCE(confirmed_at, NOW()),
               updated_at = NOW()
           WHERE id = $6`,
          [
            PurchaseOrderStatus.NCC_DA_XAC_NHAN,
            deliveryDate,
            termCode,
            newTotal,
            rev.proposed_by_id ?? po.supplier_id,
            po.id,
          ],
        );

        return {
          revision: this.mapPoRevisionRow(updatedRev.rows[0]),
          poStatus: PurchaseOrderStatus.NCC_DA_XAC_NHAN,
          totalAmountVnd: newTotal,
        };
      }

      if (input.decision === 'COUNTER') {
        const updatedRev = await tx.query<PoRevisionRow>(
          `UPDATE po_revisions
           SET status = 'COUNTERED',
               decision_note = $1,
               decided_by = $2,
               decided_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [decisionNote, opts?.actorId ?? null, rev.id],
        );

        const poItemsRes = await tx.query<{
          id: string;
          sku_id: string;
          sku_code: string;
          ordered_qty: number;
          unit_cost_vnd: string | number;
        }>('SELECT id, sku_id, sku_code, ordered_qty, unit_cost_vnd FROM purchase_order_items WHERE po_id = $1', [
          po.id,
        ]);

        const counterItems =
          input.counterItems && input.counterItems.length > 0
            ? this.buildProposedRevisionItems(poItemsRes.rows, input.counterItems)
            : parseProposedItems(rev.proposed_items_jsonb);
        const counterTotal = counterItems.reduce(
          (sum, it) => sum + it.orderedQty * it.unitCostVnd,
          0,
        );
        const nextRevNo = Number(rev.revision_no) + 1;
        const counterDeliveryDate =
          input.counterDeliveryDate?.trim() || rev.proposed_delivery_date || po.expected_delivery_date;
        const counterTermCode =
          input.counterPaymentTermCode?.trim().toUpperCase() ||
          rev.proposed_payment_term_code ||
          po.payment_term_code;

        const insertedCounter = await tx.query<PoRevisionRow>(
          `INSERT INTO po_revisions (
            id, po_id, revision_no, proposed_by_role, proposed_by_id, status,
            proposed_delivery_date, proposed_payment_term_code, proposed_items_jsonb,
            proposed_total_vnd, reason, created_at
          ) VALUES (
            $1, $2, $3::int, 'ADMIN', $4, 'PENDING',
            $5, $6, $7::jsonb,
            $8::bigint, $9, NOW()
          )
          RETURNING *`,
          [
            crypto.randomUUID(),
            po.id,
            nextRevNo,
            opts?.actorId ?? null,
            counterDeliveryDate,
            counterTermCode,
            JSON.stringify(counterItems),
            counterTotal,
            decisionNote || `Admin counter-offer v${nextRevNo}`,
          ],
        );

        await this.applyProposedItemsToPo(tx, po.id, counterItems);
        await tx.query(
          `UPDATE purchase_orders
           SET status = $1,
               revision_no = $2::int,
               expected_delivery_date = $3,
               payment_term_code = $4,
               total_amount_vnd = $5::bigint,
               updated_at = NOW()
           WHERE id = $6`,
          [
            PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
            nextRevNo,
            counterDeliveryDate,
            counterTermCode,
            counterTotal,
            po.id,
          ],
        );

        return {
          revision: this.mapPoRevisionRow(updatedRev.rows[0]),
          counterRevision: this.mapPoRevisionRow(insertedCounter.rows[0]),
          poStatus: PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
          totalAmountVnd: counterTotal,
        };
      }

      // REJECT
      const updatedRev = await tx.query<PoRevisionRow>(
        `UPDATE po_revisions
         SET status = 'REJECTED',
             decision_note = $1,
             decided_by = $2,
             decided_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [decisionNote, opts?.actorId ?? null, rev.id],
      );

      const nextPoStatus = input.rejectPo
        ? PurchaseOrderStatus.SUPPLIER_REJECTED
        : PurchaseOrderStatus.CHO_NCC_XAC_NHAN;
      await tx.query(
        `UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE id = $2`,
        [nextPoStatus, po.id],
      );

      return {
        revision: this.mapPoRevisionRow(updatedRev.rows[0]),
        poStatus: nextPoStatus,
        totalAmountVnd: Number(po.total_amount_vnd),
      };
    });
  }

  // ============================================================================
  // 4. ASN & Packing List PDF (`supplier_shipments` & `supplier_shipment_items`)
  // ============================================================================

  async listAsns(filters?: {
    poId?: string;
    supplierId?: string;
    status?: string;
  }): Promise<SupplierShipmentAsnDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.supplierId && UUID_REGEX.test(filters.supplierId.trim())) {
      params.push(filters.supplierId.trim());
      conditions.push(`a.supplier_id = $${params.length}`);
    }
    if (filters?.poId && filters.poId.trim()) {
      params.push(filters.poId.trim());
      conditions.push(`(a.po_id::text = $${params.length} OR po.po_number = $${params.length})`);
    }
    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`a.status = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<AsnJoinedRow>(
      `SELECT a.*, po.po_number, s.code AS supplier_code, s.name AS supplier_name,
              w.code AS warehouse_code, w.name AS warehouse_name
       FROM supplier_shipments a
       INNER JOIN purchase_orders po ON po.id = a.po_id
       INNER JOIN suppliers s ON s.id = a.supplier_id
       INNER JOIN warehouses w ON w.id = a.warehouse_id
       ${whereClause}
       ORDER BY a.created_at DESC
       LIMIT 200`,
      params,
    );

    const out: SupplierShipmentAsnDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateAsn(row));
    }
    return out;
  }

  async getAsnById(idOrNumber: string, partnerSupplierId?: string): Promise<SupplierShipmentAsnDto> {
    const row = await this.fetchAsnRow(idOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu báo giao hàng (ASN) "${idOrNumber}".`,
      );
    }
    if (partnerSupplierId && row.supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền xem phiếu báo giao hàng (ASN) thuộc nhà cung cấp khác.',
      );
    }
    return this.hydrateAsn(row);
  }

  async createPartnerAsn(
    supplierId: string,
    input: CreateAsnInput,
    opts?: { actorId?: string | null },
  ): Promise<SupplierShipmentAsnDto> {
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phiếu ASN cần ít nhất 1 dòng sản phẩm (items).',
      );
    }

    return this.db.transaction(async (tx) => {
      const po = await this.fetchPoBasic(input.poId, tx, true);
      if (!po) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${input.poId}".`,
        );
      }
      this.assertPartnerPoAccess(po, supplierId);

      const allowedAsnPoStatuses = new Set<string>([
        PurchaseOrderStatus.NCC_DA_XAC_NHAN,
        'PARTIALLY_SHIPPED',
        'IN_TRANSIT',
        PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
      ]);
      if (!allowedAsnPoStatuses.has(po.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể lập phiếu giao hàng ASN khi PO đã được xác nhận (trạng thái hiện tại: ${po.status}).`,
        );
      }

      const poItemsRes = await tx.query<{
        id: string;
        sku_id: string;
        sku_code: string;
        ordered_qty: number;
      }>('SELECT id, sku_id, sku_code, ordered_qty FROM purchase_order_items WHERE po_id = $1', [
        po.id,
      ]);
      const byId = new Map(poItemsRes.rows.map((r) => [r.id, r]));
      const bySkuId = new Map(poItemsRes.rows.map((r) => [r.sku_id, r]));
      const bySkuCode = new Map(poItemsRes.rows.map((r) => [r.sku_code.toUpperCase(), r]));

      const asnId = crypto.randomUUID();
      const asnNumber = generateCode('ASN');
      const dispatchNow = input.dispatchImmediately === true || input.dispatchNow === true;
      const asnStatus: AsnStatusValue = dispatchNow ? 'IN_TRANSIT' : 'DRAFT';
      const packingListUrl = `/api/v1/partner/asns/${asnId}/packing-list-pdf`;
      const asnNotes = (input.note ?? input.notes)?.trim() || null;

      await tx.query(
        `INSERT INTO supplier_shipments (
          id, asn_number, po_id, supplier_id, warehouse_id, status,
          carrier_name, vehicle_or_tracking, driver_phone, carton_count,
          packing_list_url, eta_date, dispatched_at, notes, created_by,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10::int,
          $11, $12, $13, $14, $15,
          NOW(), NOW()
        )`,
        [
          asnId,
          asnNumber,
          po.id,
          supplierId,
          po.warehouse_id,
          asnStatus,
          input.carrierName?.trim() || 'Self-Delivery',
          input.vehicleOrTracking?.trim() || asnNumber,
          input.driverPhone?.trim() || null,
          Math.max(1, Math.trunc(input.cartonCount ?? 1)),
          packingListUrl,
          input.etaDate?.trim() || po.confirmed_delivery_date || po.expected_delivery_date,
          dispatchNow ? new Date().toISOString() : null,
          asnNotes,
          opts?.actorId ?? supplierId,
        ],
      );

      for (let idx = 0; idx < input.items.length; idx += 1) {
        const raw = input.items[idx];
        const poItem =
          (raw.poItemId ? byId.get(raw.poItemId) : undefined) ??
          (raw.skuId ? bySkuId.get(raw.skuId) : undefined) ??
          (raw.skuCode ? bySkuCode.get(raw.skuCode.trim().toUpperCase()) : undefined);

        if (!poItem) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Dòng ASN không thuộc PO ${po.po_number}.`,
          );
        }

        const shippedQty = Math.trunc(raw.shippedQty);
        if (!Number.isInteger(shippedQty) || shippedQty <= 0) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Số lượng giao (shippedQty) cho SKU ${poItem.sku_code} phải > 0.`,
          );
        }

        const batchCode = raw.batchCode.trim();
        if (!batchCode) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Mã lô sản xuất (batchCode) bắt buộc cho SKU ${poItem.sku_code}.`,
          );
        }

        await tx.query(
          `INSERT INTO supplier_shipment_items (
            id, asn_id, po_item_id, sku_id, sku_code, shipped_qty, batch_code, carton_label_code, manufacture_date
          ) VALUES ($1, $2, $3, $4, $5, $6::int, $7, $8, $9)`,
          [
            crypto.randomUUID(),
            asnId,
            poItem.id,
            poItem.sku_id,
            poItem.sku_code,
            shippedQty,
            batchCode,
            raw.cartonLabelCode?.trim() || `CTN-${asnNumber}-${idx + 1}`,
            raw.manufactureDate?.trim() || null,
          ],
        );
      }

      if (dispatchNow) {
        await this.syncPoShippingStatusFromAsns(tx, po.id);
      }

      const reloaded = await this.fetchAsnRow(asnId, tx);
      return this.hydrateAsn(reloaded!, tx);
    });
  }

  async dispatchPartnerAsn(
    supplierId: string,
    asnIdOrNumber: string,
  ): Promise<SupplierShipmentAsnDto> {
    return this.db.transaction(async (tx) => {
      const asn = await this.fetchAsnRow(asnIdOrNumber, tx, true);
      if (!asn) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu ASN "${asnIdOrNumber}".`,
        );
      }
      if (asn.supplier_id !== supplierId) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền xuất giao phiếu ASN thuộc nhà cung cấp khác.',
        );
      }
      if (asn.status === 'IN_TRANSIT') {
        return this.hydrateAsn(asn, tx);
      }
      if (asn.status !== 'DRAFT' && asn.status !== 'DISPATCHED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể xác nhận xuất giao ASN đang ở trạng thái ${asn.status}.`,
        );
      }

      await tx.query(
        `UPDATE supplier_shipments
         SET status = 'IN_TRANSIT',
             dispatched_at = COALESCE(dispatched_at, NOW()),
             updated_at = NOW()
         WHERE id = $1`,
        [asn.id],
      );

      await this.syncPoShippingStatusFromAsns(tx, asn.po_id);

      const reloaded = await this.fetchAsnRow(asn.id, tx);
      return this.hydrateAsn(reloaded!, tx);
    });
  }

  async generateAsnPackingListPdfBuffer(
    asnIdOrNumber: string,
    partnerSupplierId?: string,
  ): Promise<{ asnNumber: string; pdfBuffer: Buffer }> {
    const row = await this.fetchAsnRow(asnIdOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu ASN "${asnIdOrNumber}".`,
      );
    }
    if (partnerSupplierId && row.supplier_id !== partnerSupplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền tải Packing List PDF của nhà cung cấp khác.',
      );
    }

    const dto = await this.hydrateAsn(row);
    const pdfBuffer = generateAsnPackingListPdf({
      asnNumber: dto.asnNumber,
      poNumber: dto.poNumber,
      supplierCode: dto.supplierCode,
      supplierName: dto.supplierName,
      warehouseCode: dto.warehouseCode,
      warehouseName: row.warehouse_name,
      status: dto.status,
      carrierName: dto.carrierName,
      vehicleOrTracking: dto.vehicleOrTracking,
      driverPhone: dto.driverPhone,
      cartonCount: dto.cartonCount,
      etaDate: dto.etaDate,
      createdAt: dto.createdAt,
      notes: dto.notes,
      items: dto.items.map((it) => ({
        skuCode: it.skuCode,
        shippedQty: it.shippedQty,
        batchCode: it.batchCode,
        cartonLabelCode: it.cartonLabelCode,
      })),
    });

    return { asnNumber: dto.asnNumber, pdfBuffer };
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  private assertPartnerPoAccess(po: PoBasicRow, supplierId: string): void {
    if (po.supplier_id !== supplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập đơn đặt hàng thuộc nhà cung cấp khác.',
      );
    }
    if (po.status === PurchaseOrderStatus.NHAP_AI) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PO_DRAFT_FORBIDDEN_FOR_SUPPLIER,
        'Đơn hàng đang ở trạng thái bản nháp nội bộ (NHAP_AI), nhà cung cấp không được phép truy cập.',
      );
    }
  }

  private async syncPoShippingStatusFromAsns(tx: AtelierDbExecutor, poId: string): Promise<void> {
    const poRes = await tx.query<{ status: string }>('SELECT status FROM purchase_orders WHERE id = $1', [
      poId,
    ]);
    const currentStatus = poRes.rows[0]?.status;
    if (
      !currentStatus ||
      currentStatus === PurchaseOrderStatus.HOAN_TAT ||
      currentStatus === 'AP_APPROVED' ||
      currentStatus === 'CANCELLED'
    ) {
      return;
    }

    const orderedRes = await tx.query<{ total_ordered: number | string }>(
      'SELECT COALESCE(SUM(ordered_qty), 0)::int AS total_ordered FROM purchase_order_items WHERE po_id = $1',
      [poId],
    );
    const shippedRes = await tx.query<{ total_shipped: number | string }>(
      `SELECT COALESCE(SUM(si.shipped_qty), 0)::int AS total_shipped
       FROM supplier_shipment_items si
       INNER JOIN supplier_shipments s ON s.id = si.asn_id
       WHERE s.po_id = $1 AND s.status IN ('DISPATCHED', 'IN_TRANSIT', 'ARRIVED', 'RECEIVED')`,
      [poId],
    );

    const totalOrdered = Number(orderedRes.rows[0]?.total_ordered ?? 0);
    const totalShipped = Number(shippedRes.rows[0]?.total_shipped ?? 0);
    const nextPoStatus = totalShipped >= totalOrdered && totalOrdered > 0 ? 'IN_TRANSIT' : 'PARTIALLY_SHIPPED';

    await tx.query(
      `UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE id = $2`,
      [nextPoStatus, poId],
    );
  }

  private buildProposedRevisionItems(
    existingPoItems: ReadonlyArray<{
      id: string;
      sku_id: string;
      sku_code: string;
      ordered_qty: number;
      unit_cost_vnd: string | number;
    }>,
    incoming: PoCounterOfferInput['items'],
  ): PoRevisionProposedItem[] {
    const byId = new Map(existingPoItems.map((i) => [i.id, i]));
    const bySkuId = new Map(existingPoItems.map((i) => [i.sku_id, i]));
    const bySkuCode = new Map(existingPoItems.map((i) => [i.sku_code.toUpperCase(), i]));

    const overrideByPoItemId = new Map<string, { orderedQty: number; unitCostVnd: number }>();
    for (const raw of incoming) {
      const target =
        (raw.poItemId ? byId.get(raw.poItemId) : undefined) ??
        (raw.skuId ? bySkuId.get(raw.skuId) : undefined) ??
        (raw.skuCode ? bySkuCode.get(raw.skuCode.trim().toUpperCase()) : undefined);
      if (!target) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Không tìm thấy dòng PO tương ứng cho SKU ${raw.skuCode ?? raw.skuId ?? raw.poItemId ?? 'unknown'}.`,
        );
      }
      overrideByPoItemId.set(target.id, {
        orderedQty: Math.max(1, Math.trunc(raw.proposedQty ?? raw.orderedQty ?? Number(target.ordered_qty))),
        unitCostVnd: Math.max(0, Math.round(raw.proposedUnitCostVnd ?? raw.unitCostVnd ?? Number(target.unit_cost_vnd))),
      });
    }

    return existingPoItems.map((item) => {
      const ov = overrideByPoItemId.get(item.id);
      const qty = ov ? ov.orderedQty : Number(item.ordered_qty);
      const cost = ov ? ov.unitCostVnd : Number(item.unit_cost_vnd);
      return {
        poItemId: item.id,
        skuId: item.sku_id,
        skuCode: item.sku_code,
        orderedQty: qty,
        unitCostVnd: cost,
        proposedQty: qty,
        proposedUnitCostVnd: cost,
      };
    });
  }

  private async applyProposedItemsToPo(
    tx: AtelierDbExecutor,
    poId: string,
    items: readonly PoRevisionProposedItem[],
  ): Promise<void> {
    for (const item of items) {
      if (item.poItemId) {
        await tx.query(
          `UPDATE purchase_order_items
           SET ordered_qty = $1::int, unit_cost_vnd = $2::bigint
           WHERE id = $3 AND po_id = $4`,
          [item.orderedQty, item.unitCostVnd, item.poItemId, poId],
        );
      } else {
        await tx.query(
          `UPDATE purchase_order_items
           SET ordered_qty = $1::int, unit_cost_vnd = $2::bigint
           WHERE sku_id = $3 AND po_id = $4`,
          [item.orderedQty, item.unitCostVnd, item.skuId, poId],
        );
      }
    }
  }

  private async fetchSupplierRow(
    idOrCode: string,
    executor?: AtelierDbExecutor,
  ): Promise<SupplierFullRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrCode.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const res = await runner.query<SupplierFullRow>(
      isUuid
        ? 'SELECT * FROM suppliers WHERE id = $1 LIMIT 1'
        : 'SELECT * FROM suppliers WHERE UPPER(code) = UPPER($1) OR LOWER(contact_email) = LOWER($1) LIMIT 1',
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private mapSupplierProfile(row: SupplierFullRow): SupplierKycProfileDto {
    const isActive =
      row.is_active !== undefined && row.is_active !== null
        ? Boolean(row.is_active)
        : row.status === SupplierStatus.ACTIVE;
    const kycDocs = Array.isArray(row.kyc_docs_jsonb)
      ? (row.kyc_docs_jsonb.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object')))
      : [];
    return {
      id: row.id,
      supplierId: row.id,
      supplierCode: row.code,
      supplierName: row.name,
      code: row.code,
      name: row.name,
      supplierTaxType:
        row.supplier_tax_type === 'VAT_ENTERPRISE' ? 'VAT_ENTERPRISE' : 'HOUSEHOLD_WORKSHOP',
      legalName: row.legal_name || row.name,
      taxCode: row.tax_code || '0000000000',
      zaloPhone: row.zalo_phone ?? row.contact_phone ?? null,
      kycStatus: row.kyc_status ?? 'PENDING',
      kycDocs: kycDocs.map((d, idx) => ({
        ...d,
        fileName:
          typeof d.fileName === 'string' && d.fileName.trim()
            ? d.fileName
            : `kyc-doc-${idx + 1}.pdf`,
      })),
      contactName: row.contact_name ?? null,
      contactEmail: row.contact_email,
      contactPhone: row.contact_phone ?? null,
      address: row.address ?? null,
      bankBin: row.bank_bin ?? null,
      bankName: row.bank_name ?? null,
      bankBranch: row.bank_branch ?? null,
      bankAccountNo: row.bank_account_no ?? null,
      bankAccountHolder: row.bank_account_holder ?? null,
      contractNo: row.contract_no ?? null,
      contractValidFrom: row.contract_valid_from ?? null,
      contractValidUntil: row.contract_valid_until ?? null,
      paymentTermCode: row.payment_term_code || 'NET_30',
      paymentTermsDays: Number(row.payment_terms_days ?? 30),
      leadTimeDays: Number(row.lead_time_days ?? 7),
      defectRatePct: Number(row.defect_rate_pct ?? 0),
      otifTargetPct: Number(row.otif_target_pct ?? 95),
      slaTier: row.sla_tier ?? 'B',
      status: row.status,
      isActive,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async fetchRfqRow(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<RfqJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF r' : '';
    const res = await runner.query<RfqJoinedRow>(
      `SELECT r.*, w.code AS warehouse_code
       FROM rfq_requests r
       INNER JOIN warehouses w ON w.id = r.warehouse_id
       WHERE ${isUuid ? 'r.id = $1' : 'UPPER(r.rfq_number) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateRfq(
    row: RfqJoinedRow,
    executor?: AtelierDbExecutor,
    partnerScopeSupplierId?: string,
  ): Promise<RfqRequestDto> {
    const runner = executor ?? this.db;
    const itemsRes = await runner.query<{
      id: string;
      rfq_id: string;
      sku_id: string;
      sku_code: string;
      product_id: string | null;
      product_name: string | null;
      requested_qty: number | string;
      target_unit_cost_vnd: number | string;
      specs_note: string | null;
    }>('SELECT * FROM rfq_items WHERE rfq_id = $1 ORDER BY sku_code ASC', [row.id]);

    const quotes = await this.loadRfqQuotes(row.id, runner, partnerScopeSupplierId);
    const targetSupplierIds = partnerScopeSupplierId
      ? [partnerScopeSupplierId]
      : parseStringArray(row.target_supplier_ids_jsonb);

    const awardedQuote = row.awarded_quote_id
      ? quotes.find((q) => q.id === row.awarded_quote_id) ?? null
      : null;
    let awardedPoNumber: string | null = null;
    if (row.awarded_po_id) {
      const poNumRes = await runner.query<{ po_number: string }>(
        'SELECT po_number FROM purchase_orders WHERE id = $1 LIMIT 1',
        [row.awarded_po_id],
      );
      awardedPoNumber = poNumRes.rows[0]?.po_number ?? null;
    }

    const deadlineIso = row.response_deadline
      ? toIso(row.response_deadline)
      : toIso(row.created_at);
    const deliveryDate = row.expected_delivery_date || toIso(row.created_at).slice(0, 10);

    return {
      id: row.id,
      rfqNumber: row.rfq_number,
      title: row.title,
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      status: row.status,
      invitedSupplierIds: targetSupplierIds,
      targetSupplierIds,
      targetDeliveryDate: deliveryDate,
      quoteDeadlineAt: deadlineIso,
      responseDeadline: row.response_deadline ? toIso(row.response_deadline) : null,
      expectedDeliveryDate: row.expected_delivery_date ?? null,
      paymentTermCode: row.payment_term_code || 'NET_30',
      note: row.notes ?? null,
      notes: row.notes ?? null,
      awardedSupplierId: awardedQuote?.supplierId ?? null,
      awardedQuoteId: row.awarded_quote_id ?? null,
      awardedPoId: row.awarded_po_id ?? null,
      awardedPoNumber,
      createdBy: row.created_by ?? null,
      publishedAt: row.published_at ? toIso(row.published_at) : null,
      awardedAt: row.awarded_at ? toIso(row.awarded_at) : null,
      items: itemsRes.rows.map((it) => ({
        id: it.id,
        rfqId: it.rfq_id,
        skuId: it.sku_id,
        skuCode: it.sku_code,
        productId: it.product_id ?? null,
        productName: it.product_name ?? null,
        requestedQty: Number(it.requested_qty),
        targetUnitCostVnd: Number(it.target_unit_cost_vnd),
        specsNote: it.specs_note ?? null,
      })),
      quotes,
      ...(partnerScopeSupplierId ? { myQuote: quotes[0] ?? null } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async loadRfqQuotes(
    rfqId: string,
    executor?: AtelierDbExecutor,
    filterSupplierId?: string,
  ): Promise<RfqQuoteDto[]> {
    const runner = executor ?? this.db;
    const params: unknown[] = [rfqId];
    let supClause = '';
    if (filterSupplierId) {
      params.push(filterSupplierId);
      supClause = `AND q.supplier_id = $2`;
    }

    const qRes = await runner.query<{
      id: string;
      rfq_id: string;
      supplier_id: string;
      supplier_code: string;
      supplier_name: string;
      quote_number: string;
      status: RfqQuoteStatusValue;
      total_quoted_vnd: number | string;
      lead_time_days: number | string;
      proposed_delivery_date?: string | null;
      valid_until: string | null;
      payment_term_code: string | null;
      supplier_note: string | null;
      submitted_by: string | null;
      submitted_at: Date | string;
    }>(
      `SELECT q.*, s.code AS supplier_code, s.name AS supplier_name
       FROM rfq_quotes q
       INNER JOIN suppliers s ON s.id = q.supplier_id
       WHERE q.rfq_id = $1 ${supClause}
       ORDER BY q.total_quoted_vnd ASC, q.submitted_at ASC`,
      params,
    );

    const out: RfqQuoteDto[] = [];
    for (const q of qRes.rows) {
      const qiRes = await runner.query<{
        id: string;
        quote_id: string;
        rfq_item_id: string;
        sku_id: string;
        sku_code: string;
        quoted_qty: number | string;
        moq: number | string;
        unit_cost_vnd: number | string;
        lead_time_days: number | string;
        note: string | null;
      }>('SELECT * FROM rfq_quote_items WHERE quote_id = $1 ORDER BY sku_code ASC', [q.id]);

      out.push({
        id: q.id,
        rfqId: q.rfq_id,
        supplierId: q.supplier_id,
        supplierCode: q.supplier_code,
        supplierName: q.supplier_name,
        quoteNumber: q.quote_number,
        status: q.status,
        totalQuotedVnd: Number(q.total_quoted_vnd),
        leadTimeDays: Number(q.lead_time_days),
        proposedDeliveryDate: q.proposed_delivery_date ?? null,
        validUntil: q.valid_until ?? null,
        paymentTermCode: q.payment_term_code ?? null,
        note: q.supplier_note ?? null,
        supplierNote: q.supplier_note ?? null,
        submittedBy: q.submitted_by ?? null,
        submittedAt: toIso(q.submitted_at),
        items: qiRes.rows.map((it) => {
          const quotedQty = Number(it.quoted_qty);
          const unitCostVnd = Number(it.unit_cost_vnd);
          return {
            id: it.id,
            quoteId: it.quote_id,
            rfqItemId: it.rfq_item_id,
            skuId: it.sku_id,
            skuCode: it.sku_code,
            quotedQty,
            moq: Number(it.moq),
            unitCostVnd,
            lineTotalVnd: quotedQty * unitCostVnd,
            leadTimeDays: Number(it.lead_time_days),
            note: it.note ?? null,
          };
        }),
      });
    }
    return out;
  }

  private async fetchPoBasic(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<PoBasicRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE' : '';
    const res = await runner.query<PoBasicRow>(
      `SELECT id, po_number, supplier_id, warehouse_id, status, revision_no,
              payment_term_code, expected_delivery_date, confirmed_delivery_date, total_amount_vnd
       FROM purchase_orders
       WHERE ${isUuid ? 'id = $1' : 'po_number = $1'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private mapPoRevisionRow(row: PoRevisionRow): PoRevisionDto {
    const items = parseProposedItems(row.proposed_items_jsonb);
    return {
      id: row.id,
      poId: row.po_id,
      revisionNo: Number(row.revision_no),
      proposedByRole: row.proposed_by_role,
      proposedByUserId: row.proposed_by_id ?? null,
      proposedById: row.proposed_by_id ?? null,
      status: row.status,
      proposedDeliveryDate: row.proposed_delivery_date ?? null,
      paymentTermCode: row.proposed_payment_term_code ?? null,
      proposedPaymentTermCode: row.proposed_payment_term_code ?? null,
      items,
      proposedItems: items,
      proposedTotalVnd: Number(row.proposed_total_vnd),
      reason: row.reason ?? '',
      decisionNote: row.decision_note ?? null,
      decidedByUserId: row.decided_by ?? null,
      decidedBy: row.decided_by ?? null,
      decidedAt: row.decided_at ? toIso(row.decided_at) : null,
      createdAt: toIso(row.created_at),
    };
  }

  private async fetchAsnRow(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<AsnJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF a' : '';
    const res = await runner.query<AsnJoinedRow>(
      `SELECT a.*, po.po_number, s.code AS supplier_code, s.name AS supplier_name,
              w.code AS warehouse_code, w.name AS warehouse_name
       FROM supplier_shipments a
       INNER JOIN purchase_orders po ON po.id = a.po_id
       INNER JOIN suppliers s ON s.id = a.supplier_id
       INNER JOIN warehouses w ON w.id = a.warehouse_id
       WHERE ${isUuid ? 'a.id = $1' : 'UPPER(a.asn_number) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateAsn(
    row: AsnJoinedRow,
    executor?: AtelierDbExecutor,
  ): Promise<SupplierShipmentAsnDto> {
    const runner = executor ?? this.db;
    const itemsRes = await runner.query<{
      id: string;
      asn_id: string;
      po_item_id: string;
      sku_id: string;
      sku_code: string;
      shipped_qty: number | string;
      batch_code: string;
      carton_label_code: string | null;
      manufacture_date?: string | null;
    }>('SELECT * FROM supplier_shipment_items WHERE asn_id = $1 ORDER BY sku_code ASC', [row.id]);

    const items: SupplierShipmentItemDto[] = itemsRes.rows.map((it) => ({
      id: it.id,
      asnId: it.asn_id,
      poItemId: it.po_item_id,
      skuId: it.sku_id,
      skuCode: it.sku_code,
      shippedQty: Number(it.shipped_qty),
      batchCode: it.batch_code,
      cartonLabelCode: it.carton_label_code ?? null,
      manufactureDate: it.manufacture_date ?? null,
    }));

    return {
      id: row.id,
      asnNumber: row.asn_number,
      poId: row.po_id,
      poNumber: row.po_number,
      supplierId: row.supplier_id,
      supplierCode: row.supplier_code,
      supplierName: row.supplier_name,
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      status: row.status,
      carrierName: row.carrier_name || 'Self-Delivery',
      vehicleOrTracking: row.vehicle_or_tracking || row.asn_number,
      driverPhone: row.driver_phone ?? null,
      cartonCount: Number(row.carton_count),
      packingListUrl: row.packing_list_url ?? null,
      etaDate: row.eta_date || toIso(row.created_at).slice(0, 10),
      dispatchedAt: row.dispatched_at ? toIso(row.dispatched_at) : null,
      arrivedAt: row.arrived_at ? toIso(row.arrived_at) : null,
      receivedAt: row.received_at ? toIso(row.received_at) : null,
      note: row.notes ?? null,
      notes: row.notes ?? null,
      totalShippedQty: items.reduce((sum, it) => sum + it.shippedQty, 0),
      items,
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async resolveWarehouse(
    tx: AtelierDbExecutor,
    rawCode?: string,
  ): Promise<{ id: string; code: string }> {
    const upper = (rawCode?.trim() || 'CENTRAL_WH').toUpperCase();
    const mapped = WAREHOUSE_CODE_ALIASES[upper] ?? upper;
    const exact = await tx.query<{ id: string; code: string }>(
      'SELECT id, code FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
      [mapped],
    );
    if (exact.rows.length > 0) return exact.rows[0];
    const fallback = await tx.query<{ id: string; code: string }>(
      'SELECT id, code FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC LIMIT 1',
    );
    if (fallback.rows.length === 0) {
      throw new ApiDomainException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Không tìm thấy kho hợp lệ.');
    }
    return fallback.rows[0];
  }

  private async resolveSku(
    tx: AtelierDbExecutor,
    rawSku: string,
    rawSkuCode?: string,
  ): Promise<{ skuId: string; skuCode: string; productId: string }> {
    const trimmed = rawSku.trim();
    if (UUID_REGEX.test(trimmed)) {
      const byId = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
        'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE sku_id = $1 LIMIT 1',
        [trimmed],
      );
      if (byId.rows.length > 0) {
        return {
          skuId: byId.rows[0].sku_id,
          skuCode: rawSkuCode?.trim() || byId.rows[0].sku_code || trimmed.slice(0, 12).toUpperCase(),
          productId: byId.rows[0].product_id,
        };
      }
      return {
        skuId: trimmed,
        skuCode: rawSkuCode?.trim() || trimmed.slice(0, 12).toUpperCase(),
        productId: trimmed,
      };
    }

    const codeLookup = rawSkuCode?.trim() || trimmed;
    const byCode = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
      'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
      [codeLookup],
    );
    if (byCode.rows.length > 0) {
      return {
        skuId: byCode.rows[0].sku_id,
        skuCode: byCode.rows[0].sku_code || codeLookup.toUpperCase(),
        productId: byCode.rows[0].product_id,
      };
    }
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Không tìm thấy SKU "${rawSku}" trong danh mục tồn kho.`,
    );
  }
}

interface RfqJoinedRow {
  id: string;
  rfq_number: string;
  title: string;
  warehouse_id: string;
  warehouse_code: string;
  status: RfqStatusValue;
  target_supplier_ids_jsonb: unknown;
  response_deadline: Date | string | null;
  expected_delivery_date: string | null;
  payment_term_code: string;
  notes: string | null;
  awarded_quote_id: string | null;
  awarded_po_id: string | null;
  created_by: string | null;
  published_at: Date | string | null;
  awarded_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PoBasicRow {
  id: string;
  po_number: string;
  supplier_id: string;
  warehouse_id: string;
  status: string;
  revision_no: number | string;
  payment_term_code: string;
  expected_delivery_date: string;
  confirmed_delivery_date: string | null;
  total_amount_vnd: string | number;
}

interface PoRevisionRow {
  id: string;
  po_id: string;
  revision_no: number | string;
  proposed_by_role: 'ADMIN' | 'SUPPLIER';
  proposed_by_id: string | null;
  status: PoRevisionStatusValue;
  proposed_delivery_date: string | null;
  proposed_payment_term_code: string | null;
  proposed_items_jsonb: unknown;
  proposed_total_vnd: number | string;
  reason: string | null;
  decision_note: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
}

interface AsnJoinedRow {
  id: string;
  asn_number: string;
  po_id: string;
  po_number: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  warehouse_id: string;
  warehouse_code: string;
  warehouse_name: string;
  status: AsnStatusValue;
  carrier_name: string | null;
  vehicle_or_tracking: string | null;
  driver_phone: string | null;
  carton_count: number | string;
  packing_list_url: string | null;
  eta_date: string | null;
  dispatched_at: Date | string | null;
  arrived_at: Date | string | null;
  received_at: Date | string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function parseProposedItems(raw: unknown): PoRevisionProposedItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
    .map((v) => {
      const qty = Math.max(1, Math.trunc(Number(v.proposedQty ?? v.orderedQty ?? 1)));
      const cost = Math.max(0, Math.round(Number(v.proposedUnitCostVnd ?? v.unitCostVnd ?? 0)));
      return {
        ...(typeof v.poItemId === 'string' ? { poItemId: v.poItemId } : {}),
        skuId: String(v.skuId ?? ''),
        skuCode: String(v.skuCode ?? ''),
        orderedQty: qty,
        unitCostVnd: cost,
        proposedQty: qty,
        proposedUnitCostVnd: cost,
      };
    });
}
