import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  isValidUuid,
  PurchaseOrderStatus,
  SupplierStatus,
  toIso,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { InventoryDatabaseService } from '../infra/database.service';
import { resolveSkuFromStockLevelsTx } from './inventory-accounting.util';

export type KycStatusValue = 'PENDING' | 'SUBMITTED' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED';
export type SlaTierValue = 'A' | 'B' | 'C' | 'D';
export type PoRevisionStatusValue = 'PENDING' | 'ACCEPTED' | 'COUNTERED' | 'REJECTED';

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
  productId?: string | null;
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

      const nextKycStatus: KycStatusValue = input.kycStatus ?? row.kyc_status ?? 'PENDING';
      const nextSlaTier: SlaTierValue = input.slaTier ?? row.sla_tier ?? 'B';
      const nextOtifTarget = input.otifTargetPct ?? Number(row.otif_target_pct ?? 95);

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
          input.contractNo !== undefined ? (input.contractNo?.trim() || null) : row.contract_no,
          input.contractValidFrom !== undefined
            ? (input.contractValidFrom?.trim() || null)
            : row.contract_valid_from,
          input.contractValidUntil !== undefined
            ? (input.contractValidUntil?.trim() || null)
            : row.contract_valid_until,
          input.paymentTermCode?.trim().toUpperCase() || row.payment_term_code || 'NET_30',
          input.paymentTermsDays ?? Number(row.payment_terms_days ?? 30),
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
      const sku = await this.resolveSku(tx, rawSku, input.skuCode, input.productId);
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
  // 2. PO Revisions (`po_revisions`)
  // ============================================================================

  async listPoRevisions(poIdOrNumber: string): Promise<PoRevisionDto[]> {
    const po = await this.fetchPoBasic(poIdOrNumber);
    if (!po) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy PO "${poIdOrNumber}".`,
      );
    }

    const res = await this.db.query<PoRevisionRow>(
      `SELECT * FROM po_revisions WHERE po_id = $1 ORDER BY revision_no DESC`,
      [po.id],
    );
    return res.rows.map((r) => this.mapPoRevisionRow(r));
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
  // Private Helpers
  // ============================================================================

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
    const isUuid = isValidUuid(trimmed);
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

  private async fetchPoBasic(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<PoBasicRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrNumber.trim();
    const isUuid = isValidUuid(trimmed);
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

  private async resolveSku(
    tx: AtelierDbExecutor,
    rawSku: string,
    rawSkuCode?: string,
    rawProductId?: string | null,
  ): Promise<{ skuId: string; skuCode: string; productId: string | null }> {
    const trimmed = rawSku.trim();
    const candidateProductId =
      rawProductId && isValidUuid(rawProductId.trim()) ? rawProductId.trim() : null;

    if (isValidUuid(trimmed)) {
      const existing = await tx.query<{
        sku_id: string;
        sku_code: string | null;
        product_id: string | null;
      }>(
        'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE sku_id = $1 LIMIT 1',
        [trimmed],
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0]!;
        return {
          skuId: row.sku_id,
          skuCode:
            rawSkuCode?.trim() || row.sku_code || trimmed.slice(0, 12).toUpperCase(),
          productId: candidateProductId ?? row.product_id ?? null,
        };
      }

      if (rawSkuCode && rawSkuCode.trim()) {
        const cleanSkuCode = rawSkuCode.trim();
        const stockProductId = candidateProductId ?? trimmed;
        await tx.query(
          `INSERT INTO stock_levels (
             sku_id, warehouse_id, product_id, sku_code,
             available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty,
             safety_threshold, version, updated_at
           )
           SELECT $1::uuid, w.id, $2::uuid, $3,
                  0, 0, 0, 0, 0,
                  3, 1, NOW()
           FROM warehouses w
           WHERE w.is_active = TRUE
           ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
          [trimmed, stockProductId, cleanSkuCode],
        );
        return {
          skuId: trimmed,
          skuCode: cleanSkuCode,
          productId: candidateProductId,
        };
      }
    }

    return resolveSkuFromStockLevelsTx(tx, rawSku, rawSkuCode);
  }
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
