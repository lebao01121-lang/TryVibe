import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  CanonicalPoStatus,
  CANONICAL_PO_STATUSES,
  createEventEnvelope,
  ErrorCode,
  EVENT_NAMES,
  InboundMode,
  InventoryLedgerReason,
  isPoStatusEligibleForGrn,
  isValidUuid,
  normalizeCanonicalPoStatus,
  PurchaseOrderCreatedSource,
  PurchaseOrderStatus,
  SupplierPayableStatus,
  SupplierPaymentType,
  SupplierStatus,
  SupplierTaxType,
  toIso,
  type ConfirmPurchaseOrderInternalInput,
  type CreateGoodsReceiptDTO,
  type CreatePurchaseOrderDTO,
  type GoodsReceiptDTO,
  type InboundMode as InboundModeValue,
  type MoqPriceQuoteResponse,
  type PurchaseOrderDTO,
  type PurchaseOrderItemDTO,
  type PurchaseOrderStatus as PurchaseOrderStatusValue,
  type QuickDirectGrnInput,
  type SupplierDTO,
  type SupplierPayableDTO,
  type SupplierPayableStatus as SupplierPayableStatusValue,
  type SupplierPaymentType as SupplierPaymentTypeValue,
  type SupplierStatus as SupplierStatusValue,
  type SupplierTaxType as SupplierTaxTypeValue,
  type ZaloDocumentFormat,
} from '@atelier/contracts';
import {
  insertOutboxEvent,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import { InventoryRedisService } from '../infra/redis.service';
import {
  allocateGrnLandedCosts,
  computeMovingWacInbound,
  extractSizeCodeFromSku,
  postInternalJsonNonFatal,
  resolveActiveWarehouseTx,
  resolveSkuFromStockLevelsTx,
} from './inventory-accounting.util';
import {
  generatePoZaloSheetPdf,
  generatePoZaloSheetPng,
  type PoZaloSheetPdfInput,
} from './inbound-documents.util';

interface SupplierRow {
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
  status: SupplierStatusValue;
  is_active: boolean;
  supplier_tax_type?: string | null;
  legal_name?: string | null;
  tax_code?: string | null;
  zalo_phone?: string | null;
  kyc_status?: string | null;
  bank_bin?: string | null;
  bank_name?: string | null;
  bank_branch?: string | null;
  bank_account_no?: string | null;
  bank_account_holder?: string | null;
  contract_no?: string | null;
  contract_valid_from?: string | null;
  contract_valid_until?: string | null;
  payment_term_code?: string | null;
  otif_target_pct?: string | number | null;
  sla_tier?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  address?: string | null;
}

interface PurchaseOrderJoinedRow {
  id: string;
  po_number: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_email: string;
  supplier_tax_type?: string | null;
  supplier_zalo_phone?: string | null;
  supplier_address?: string | null;
  warehouse_id: string;
  warehouse_code: string;
  warehouse_name?: string | null;
  warehouse_address?: string | null;
  inbound_mode?: string | null;
  rfq_id?: string | null;
  revision_no?: number | string | null;
  payment_term_code?: string | null;
  deposit_paid_vnd?: string | number | null;
  carrier_tracking_note?: string | null;
  zalo_confirm_proof_url?: string | null;
  status: PurchaseOrderStatusValue;
  created_source: 'USER' | 'AI_COPILOT';
  expected_delivery_date: string;
  confirmed_delivery_date: string | null;
  supplier_note: string | null;
  total_amount_vnd: string | number;
  notes: string | null;
  rationale: string | null;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  cancelled_at: Date | string | null;
  supplier_rejection_reason: string | null;
  proposed_delivery_date: string | null;
  rejected_by: string | null;
  rejected_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PurchaseOrderItemRow {
  id: string;
  po_id: string;
  sku_id: string;
  sku_code: string;
  product_id: string;
  product_name: string | null;
  ordered_qty: number;
  received_qty: number;
  received_accepted_qty: number;
  rejected_defect_qty: number;
  unit_cost_vnd: string | number;
}

interface GoodsReceiptJoinedRow {
  id: string;
  grn_number: string;
  po_id: string;
  po_number: string;
  asn_id?: string | null;
  supplier_id: string;
  warehouse_id: string;
  warehouse_code: string;
  inspected_by: string | null;
  notes: string | null;
  carrier_receipt_photo_url?: string | null;
  freight_cost_vnd?: string | number | null;
  import_duty_vnd?: string | number | null;
  packaging_cost_vnd?: string | number | null;
  other_landed_cost_vnd?: string | number | null;
  created_at: Date | string;
}

interface GoodsReceiptItemRow {
  id: string;
  grn_id: string;
  po_item_id: string;
  sku_id: string;
  received_qty: number;
  accepted_qty: number;
  rejected_defect_qty: number;
  batch_code: string;
  defect_reason_code?: string | null;
  qc_photos_jsonb?: unknown;
}

interface SupplierPayableRow {
  id: string;
  supplier_id: string;
  supplier_code?: string | null;
  supplier_name?: string | null;
  supplier_tax_type?: string | null;
  grn_id: string;
  grn_number?: string | null;
  po_id: string;
  po_number?: string | null;
  invoice_id?: string | null;
  amount_payable_vnd: string | number;
  deposit_deducted_vnd?: string | number | null;
  debit_offset_vnd?: string | number | null;
  paid_amount_vnd?: string | number | null;
  balance_due_vnd?: string | number | null;
  status: SupplierPayableStatusValue;
  due_date: string;
  bank_reference: string | null;
  paid_at: Date | string | null;
  paid_by: string | null;
  settlement_note: string | null;
  created_at: Date | string;
}

export interface SupplierExtendedDto extends SupplierDTO {
  contactName: string | null;
  contactPhone: string | null;
  address: string | null;
  paymentTermsDays: number;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateSupplierInput {
  code: string;
  name: string;
  supplierTaxType?: SupplierTaxTypeValue;
  legalName?: string | null;
  taxCode?: string | null;
  zaloPhone?: string | null;
  bankBin?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankAccountNumber?: string | null;
  bankAccountHolder?: string | null;
  paymentTermCode?: string;
  contactName?: string | null;
  contactEmail?: string | null;
  email?: string | null;
  contactPhone?: string | null;
  address?: string | null;
  leadTimeDays?: number;
  paymentTermsDays?: number;
  isActive?: boolean;
  status?: SupplierStatusValue;
}

export interface UpdateSupplierInput {
  code?: string;
  name?: string;
  supplierTaxType?: SupplierTaxTypeValue;
  legalName?: string | null;
  taxCode?: string | null;
  zaloPhone?: string | null;
  bankBin?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankAccountNumber?: string | null;
  bankAccountHolder?: string | null;
  paymentTermCode?: string;
  contactName?: string | null;
  contactEmail?: string | null;
  email?: string | null;
  contactPhone?: string | null;
  address?: string | null;
  leadTimeDays?: number;
  paymentTermsDays?: number;
  isActive?: boolean;
  status?: SupplierStatusValue;
}

export interface SupplierPayableExtendedDto extends SupplierPayableDTO {
  supplierCode?: string | null;
  supplierName?: string | null;
  poNumber: string | null;
  grnNumber: string | null;
  bankReference: string | null;
  paymentReference: string | null;
  paidAt: string | null;
  paidBy: string | null;
  settlementNote: string | null;
}

export interface PurchaseOrderExtendedDto extends PurchaseOrderDTO {
  totalAmountVnd: number;
  notes: string | null;
  cancelledBy?: string | null;
  rejectedBy?: string | null;
}

export interface GoodsReceiptExtendedDto extends GoodsReceiptDTO {
  poStatus?: PurchaseOrderStatusValue;
}

function formatDateYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function generateDocumentNumber(prefix: 'PO' | 'GRN'): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

@Injectable()
export class ProcurementService {
  private readonly logger = createLogger('@atelier/inventory:procurement');

  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly db: InventoryDatabaseService,
    private readonly redis: InventoryRedisService,
    private readonly rabbitmq: InventoryRabbitMqService,
  ) {}

  async listSuppliers(filters?: {
    status?: string;
    isActive?: boolean;
    q?: string;
  }): Promise<SupplierExtendedDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`status = $${params.length}`);
    }

    if (filters?.isActive !== undefined) {
      params.push(filters.isActive);
      conditions.push(`is_active = $${params.length}`);
    }

    if (filters?.q && filters.q.trim()) {
      params.push(`%${filters.q.trim()}%`);
      const p = `$${params.length}`;
      conditions.push(
        `(code ILIKE ${p} OR name ILIKE ${p} OR contact_email ILIKE ${p} OR COALESCE(contact_name, '') ILIKE ${p})`,
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<SupplierRow>(
      `SELECT * FROM suppliers ${whereClause} ORDER BY code ASC`,
      params,
    );
    return res.rows.map((row) => this.mapSupplierRow(row));
  }

  async createSupplier(input: CreateSupplierInput): Promise<SupplierExtendedDto> {
    const code = input.code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã nhà cung cấp (code) chỉ gồm chữ in hoa, số, dấu gạch dưới hoặc gạch ngang (2–32 ký tự).',
      );
    }

    const dup = await this.db.query<{ id: string }>(
      'SELECT id FROM suppliers WHERE UPPER(code) = $1 LIMIT 1',
      [code],
    );
    if (dup.rows.length > 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Mã nhà cung cấp "${code}" đã tồn tại.`,
      );
    }

    const isActive =
      input.status !== undefined
        ? input.status === SupplierStatus.ACTIVE
        : (input.isActive ?? true);
    const status: SupplierStatusValue = isActive
      ? SupplierStatus.ACTIVE
      : SupplierStatus.SUSPENDED;
    const id = crypto.randomUUID();
    const rawEmail = (input.contactEmail ?? input.email ?? '').trim().toLowerCase();
    const phoneDigits = (input.zaloPhone ?? input.contactPhone ?? '').replace(/\D+/g, '');
    const resolvedEmail =
      rawEmail ||
      `zalo-${phoneDigits || code.toLowerCase().replace(/[^a-z0-9_-]/g, '')}@xuong.tryvibe.local`;
    const resolvedBankAccountNo =
      (input.bankAccountNo ?? input.bankAccountNumber ?? '').trim() || null;

    const inserted = await this.db.query<SupplierRow>(
      `INSERT INTO suppliers (
        id, code, name, contact_name, contact_email, contact_phone, address,
        lead_time_days, payment_terms_days, defect_rate_pct, status, is_active,
        supplier_tax_type, legal_name, tax_code, zalo_phone,
        bank_bin, bank_name, bank_account_no, bank_account_holder, payment_term_code,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, 0, $10, $11,
        $12, $13, $14, $15,
        $16, $17, $18, $19, $20,
        NOW(), NOW()
      )
      RETURNING *`,
      [
        id,
        code,
        input.name.trim(),
        input.contactName?.trim() || null,
        resolvedEmail,
        input.contactPhone?.trim() || input.zaloPhone?.trim() || null,
        input.address?.trim() || null,
        input.leadTimeDays ?? 7,
        input.paymentTermsDays ?? 30,
        status,
        isActive,
        input.supplierTaxType ?? SupplierTaxType.HOUSEHOLD_WORKSHOP,
        input.legalName?.trim() || input.name.trim(),
        input.taxCode?.trim() || null,
        input.zaloPhone?.trim() || input.contactPhone?.trim() || null,
        input.bankBin?.trim() || null,
        input.bankName?.trim() || null,
        resolvedBankAccountNo,
        input.bankAccountHolder?.trim() || null,
        input.paymentTermCode?.trim() || 'COD_B2B',
      ],
    );

    return this.mapSupplierRow(inserted.rows[0]);
  }

  async updateSupplier(
    idOrCode: string,
    input: UpdateSupplierInput,
  ): Promise<{ before: SupplierExtendedDto; after: SupplierExtendedDto }> {
    const trimmed = idOrCode.trim();
    const isUuid = isValidUuid(trimmed);
    const existingRes = await this.db.query<SupplierRow>(
      isUuid
        ? 'SELECT * FROM suppliers WHERE id = $1 LIMIT 1'
        : 'SELECT * FROM suppliers WHERE UPPER(code) = UPPER($1) LIMIT 1',
      [trimmed],
    );

    if (existingRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy nhà cung cấp "${idOrCode}".`,
      );
    }

    const row = existingRes.rows[0];
    const before = this.mapSupplierRow(row);

    const nextCode = input.code !== undefined ? input.code.trim().toUpperCase() : row.code;
    if (nextCode !== row.code) {
      if (!/^[A-Z0-9_-]{2,32}$/.test(nextCode)) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Mã nhà cung cấp (code) không hợp lệ (2–32 ký tự A-Z, 0-9, -, _).',
        );
      }
      const dup = await this.db.query<{ id: string }>(
        'SELECT id FROM suppliers WHERE UPPER(code) = $1 AND id <> $2 LIMIT 1',
        [nextCode, row.id],
      );
      if (dup.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã nhà cung cấp "${nextCode}" đã được sử dụng.`,
        );
      }
    }

    let nextIsActive = row.is_active !== false && row.status === SupplierStatus.ACTIVE;
    if (input.isActive !== undefined) {
      nextIsActive = input.isActive;
    } else if (input.status !== undefined) {
      nextIsActive = input.status === SupplierStatus.ACTIVE;
    }
    const nextStatus: SupplierStatusValue = nextIsActive
      ? SupplierStatus.ACTIVE
      : SupplierStatus.SUSPENDED;

    const updatedRes = await this.db.query<SupplierRow>(
      `UPDATE suppliers
       SET code = $1,
           name = $2,
           contact_name = $3,
           contact_email = $4,
           contact_phone = $5,
           address = $6,
           lead_time_days = $7,
           payment_terms_days = $8,
           status = $9,
           is_active = $10,
           supplier_tax_type = $11,
           legal_name = $12,
           tax_code = $13,
           zalo_phone = $14,
           bank_bin = $15,
           bank_name = $16,
           bank_account_no = $17,
           bank_account_holder = $18,
           payment_term_code = $19,
           updated_at = NOW()
       WHERE id = $20
       RETURNING *`,
      [
        nextCode,
        input.name !== undefined ? input.name.trim() : row.name,
        input.contactName !== undefined ? (input.contactName?.trim() || null) : row.contact_name,
        input.contactEmail !== undefined || input.email !== undefined
          ? ((input.contactEmail ?? input.email)?.trim().toLowerCase() || row.contact_email)
          : row.contact_email,
        input.contactPhone !== undefined ? (input.contactPhone?.trim() || null) : row.contact_phone,
        input.address !== undefined ? (input.address?.trim() || null) : row.address,
        input.leadTimeDays !== undefined ? input.leadTimeDays : Number(row.lead_time_days),
        input.paymentTermsDays !== undefined
          ? input.paymentTermsDays
          : Number(row.payment_terms_days ?? 30),
        nextStatus,
        nextIsActive,
        input.supplierTaxType ?? row.supplier_tax_type ?? SupplierTaxType.HOUSEHOLD_WORKSHOP,
        input.legalName !== undefined ? (input.legalName?.trim() || null) : (row.legal_name ?? null),
        input.taxCode !== undefined ? (input.taxCode?.trim() || null) : (row.tax_code ?? null),
        input.zaloPhone !== undefined ? (input.zaloPhone?.trim() || null) : (row.zalo_phone ?? null),
        input.bankBin !== undefined ? (input.bankBin?.trim() || null) : (row.bank_bin ?? null),
        input.bankName !== undefined ? (input.bankName?.trim() || null) : (row.bank_name ?? null),
        input.bankAccountNo !== undefined || input.bankAccountNumber !== undefined
          ? ((input.bankAccountNo ?? input.bankAccountNumber)?.trim() || null)
          : (row.bank_account_no ?? null),
        input.bankAccountHolder !== undefined
          ? (input.bankAccountHolder?.trim() || null)
          : (row.bank_account_holder ?? null),
        input.paymentTermCode?.trim() || row.payment_term_code || 'COD_B2B',
        row.id,
      ],
    );

    return {
      before,
      after: this.mapSupplierRow(updatedRes.rows[0]),
    };
  }

  async listPurchaseOrders(filters: {
    status?: string;
    supplierId?: string;
    createdSource?: string;
    excludeAiDraft?: boolean;
  }): Promise<PurchaseOrderExtendedDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.excludeAiDraft) {
      conditions.push(`po.status <> '${PurchaseOrderStatus.NHAP_AI}'`);
    }

    if (filters.status && filters.status.trim()) {
      const normalizedStatus = filters.status.trim().toUpperCase();
      const canonicalBuckets: Record<string, readonly string[]> = {
        [CanonicalPoStatus.PO_DRAFT]: [PurchaseOrderStatus.PO_DRAFT, PurchaseOrderStatus.NHAP_AI],
        [CanonicalPoStatus.PO_SENT]: [
          PurchaseOrderStatus.PO_SENT_ZALO,
          PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
          PurchaseOrderStatus.NEGOTIATING,
        ],
        [CanonicalPoStatus.PO_CONFIRMED]: [
          PurchaseOrderStatus.PO_CONFIRMED,
          PurchaseOrderStatus.NCC_DA_XAC_NHAN,
          PurchaseOrderStatus.PARTIALLY_SHIPPED,
          PurchaseOrderStatus.IN_TRANSIT,
        ],
        [CanonicalPoStatus.PARTIAL_GRN]: [
          PurchaseOrderStatus.PARTIAL_GRN,
          PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
        ],
        [CanonicalPoStatus.COMPLETED]: [
          PurchaseOrderStatus.COMPLETED,
          PurchaseOrderStatus.HOAN_TAT,
          PurchaseOrderStatus.MATCHING_3WAY,
          PurchaseOrderStatus.AP_APPROVED,
          PurchaseOrderStatus.VARIANCE_HOLD,
        ],
        [CanonicalPoStatus.CANCELLED]: [
          PurchaseOrderStatus.CANCELLED,
          PurchaseOrderStatus.DA_HUY,
          PurchaseOrderStatus.SUPPLIER_REJECTED,
        ],
      };
      if (
        (CANONICAL_PO_STATUSES as readonly string[]).includes(normalizedStatus) &&
        normalizedStatus !== PurchaseOrderStatus.PO_DRAFT &&
        normalizedStatus !== PurchaseOrderStatus.PO_CONFIRMED &&
        normalizedStatus !== PurchaseOrderStatus.PARTIAL_GRN &&
        normalizedStatus !== PurchaseOrderStatus.CANCELLED
      ) {
        params.push([...canonicalBuckets[normalizedStatus]!]);
        conditions.push(`po.status = ANY($${params.length}::text[])`);
      } else {
        params.push(normalizedStatus === 'DA_HUY' ? PurchaseOrderStatus.CANCELLED : normalizedStatus);
        conditions.push(`po.status = $${params.length}`);
      }
    }

    if (filters.supplierId && filters.supplierId.trim()) {
      if (!isValidUuid(filters.supplierId.trim())) {
        return [];
      }
      params.push(filters.supplierId.trim());
      conditions.push(`po.supplier_id = $${params.length}`);
    }

    if (filters.createdSource && filters.createdSource.trim()) {
      params.push(filters.createdSource.trim().toUpperCase());
      conditions.push(`po.created_source = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<PurchaseOrderJoinedRow>(
      `SELECT po.*,
              s.code AS supplier_code,
              s.name AS supplier_name,
              s.contact_email AS supplier_email,
              s.supplier_tax_type,
              s.zalo_phone AS supplier_zalo_phone,
              s.address AS supplier_address,
              w.code AS warehouse_code,
              w.name AS warehouse_name,
              w.address AS warehouse_address
       FROM purchase_orders po
       INNER JOIN suppliers s ON s.id = po.supplier_id
       INNER JOIN warehouses w ON w.id = po.warehouse_id
       ${whereClause}
       ORDER BY po.created_at DESC
       LIMIT 200`,
      params,
    );

    const out: PurchaseOrderExtendedDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydratePurchaseOrder(row));
    }
    return out;
  }

  async getPurchaseOrderById(idOrNumber: string): Promise<PurchaseOrderExtendedDto> {
    const row = await this.fetchPurchaseOrderJoinedRow(idOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn đặt hàng nhập (PO) "${idOrNumber}".`,
      );
    }
    return this.hydratePurchaseOrder(row);
  }

  async createPurchaseOrder(
    input: Omit<CreatePurchaseOrderDTO, 'items'> & {
      status?: PurchaseOrderStatusValue;
      saveAsDraft?: boolean;
      depositPaidVnd?: number;
      items: Array<
        CreatePurchaseOrderDTO['items'][number] & {
          productId?: string;
        }
      >;
    },
    opts: {
      forceAiDraft: boolean;
      actorId?: string | null;
      correlationId: string;
      traceparent?: string;
    },
  ): Promise<PurchaseOrderExtendedDto> {
    const targetStatus: PurchaseOrderStatusValue = opts.forceAiDraft
      ? PurchaseOrderStatus.NHAP_AI
      : input.saveAsDraft === true || input.status === PurchaseOrderStatus.PO_DRAFT
        ? PurchaseOrderStatus.PO_DRAFT
        : input.status === PurchaseOrderStatus.NHAP_AI
          ? PurchaseOrderStatus.NHAP_AI
          : PurchaseOrderStatus.CHO_NCC_XAC_NHAN;

    const createdSource = opts.forceAiDraft
      ? PurchaseOrderCreatedSource.AI_COPILOT
      : PurchaseOrderCreatedSource.USER;

    const created = await this.db.transaction(async (tx) => {
      const supplier = await this.resolveSupplier(tx, input.supplierId);
      const warehouse = await this.resolveWarehouse(tx, input.warehouseCode);

      const poId = crypto.randomUUID();
      const poNumber = generateDocumentNumber('PO');
      const expectedDate =
        input.expectedDeliveryDate?.trim() ||
        formatDateYmd(new Date(Date.now() + supplier.lead_time_days * 86_400_000));

      const resolvedItems = await this.resolvePoItemsWithCostsBatch(
        tx,
        supplier.id,
        input.items.map((rawItem) => ({
          skuId: rawItem.skuId,
          skuCode: rawItem.skuCode,
          productId: rawItem.productId,
          qty: rawItem.orderedQty,
          unitCostVnd: rawItem.unitCostVnd,
        })),
      );
      let totalAmountVnd = 0;
      const preparedItems = input.items.map((rawItem, idx) => {
        const resolved = resolvedItems[idx]!;
        totalAmountVnd += rawItem.orderedQty * resolved.unitCostVnd;
        return {
          id: crypto.randomUUID(),
          skuId: resolved.skuId,
          skuCode: resolved.skuCode,
          productId: resolved.productId,
          productName: rawItem.productName?.trim() || null,
          orderedQty: rawItem.orderedQty,
          unitCostVnd: resolved.unitCostVnd,
        };
      });

      const approvedBy =
        targetStatus === PurchaseOrderStatus.CHO_NCC_XAC_NHAN ? (opts.actorId ?? null) : null;
      const approvedAt =
        targetStatus === PurchaseOrderStatus.CHO_NCC_XAC_NHAN ? new Date().toISOString() : null;
      const depositPaidVnd = Math.max(0, Math.round(input.depositPaidVnd ?? 0));

      await tx.query(
        `INSERT INTO purchase_orders (
          id, po_number, supplier_id, warehouse_id, status, created_source,
          expected_delivery_date, total_amount_vnd, deposit_paid_vnd, notes, rationale,
          created_by, approved_by, approved_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9::bigint, $10, $11,
          $12, $13, $14, NOW(), NOW()
        )`,
        [
          poId,
          poNumber,
          supplier.id,
          warehouse.id,
          targetStatus,
          createdSource,
          expectedDate,
          totalAmountVnd,
          depositPaidVnd,
          input.note ?? null,
          input.rationale ?? input.note ?? null,
          opts.actorId ?? null,
          approvedBy,
          approvedAt,
        ],
      );

      if (preparedItems.length > 0) {
        await tx.query(
          `INSERT INTO purchase_order_items (
            id, po_id, sku_id, sku_code, product_id, product_name,
            ordered_qty, received_qty, received_accepted_qty, rejected_defect_qty, unit_cost_vnd
          )
          SELECT u.id, $1::uuid, u.sku_id, u.sku_code, u.product_id, u.product_name,
                 u.ordered_qty, 0, 0, 0, u.unit_cost_vnd
          FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::uuid[], $6::text[], $7::int[], $8::bigint[])
            AS u(id, sku_id, sku_code, product_id, product_name, ordered_qty, unit_cost_vnd)`,
          [
            poId,
            preparedItems.map((i) => i.id),
            preparedItems.map((i) => i.skuId),
            preparedItems.map((i) => i.skuCode),
            preparedItems.map((i) => i.productId),
            preparedItems.map((i) => i.productName),
            preparedItems.map((i) => i.orderedQty),
            preparedItems.map((i) => i.unitCostVnd),
          ],
        );
      }

      const row = await this.fetchPurchaseOrderJoinedRow(poId, tx);
      if (!row) {
        throw new Error('Failed to reload newly created Purchase Order');
      }
      const dto = await this.hydratePurchaseOrder(row, tx);
      return { dto, supplierEmail: supplier.contact_email, supplierName: supplier.name };
    });

    if (opts.forceAiDraft) {
      await this.recordAuthAuditLog({
        actorId: opts.actorId ?? null,
        actorType: 'AI_COPILOT',
        action: 'PO_DRAFT_CREATED',
        targetType: 'purchase_order',
        targetId: created.dto.id,
        metadataJson: {
          poNumber: created.dto.poNumber,
          supplierId: created.dto.supplierId,
          status: PurchaseOrderStatus.NHAP_AI,
          createdSource: PurchaseOrderCreatedSource.AI_COPILOT,
          totalCostVnd: created.dto.totalCostVnd ?? 0,
          itemCount: created.dto.items.length,
        },
        correlationId: opts.correlationId,
        traceparent: opts.traceparent,
      });
    } else if (targetStatus === PurchaseOrderStatus.CHO_NCC_XAC_NHAN) {
      await this.notifyAndAuditSubmittedPo(
        created.dto,
        created.supplierEmail,
        created.supplierName,
        opts.actorId ?? null,
        opts.correlationId,
        opts.traceparent,
      );
    }

    return created.dto;
  }

  async submitPurchaseOrder(
    poIdOrNumber: string,
    opts: { actorId?: string | null; correlationId: string; traceparent?: string },
  ): Promise<PurchaseOrderExtendedDto> {
    const result = await this.db.transaction(async (tx) => {
      const existing = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber, tx, true);
      if (!existing) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đơn đặt hàng nhập (PO) "${poIdOrNumber}".`,
        );
      }

      if (existing.status === PurchaseOrderStatus.CHO_NCC_XAC_NHAN) {
        const dto = await this.hydratePurchaseOrder(existing, tx);
        return {
          dto,
          supplierEmail: existing.supplier_email,
          supplierName: existing.supplier_name,
          wasAlreadySubmitted: true,
        };
      }

      if (
        existing.status !== PurchaseOrderStatus.NHAP_AI &&
        existing.status !== PurchaseOrderStatus.PO_DRAFT
      ) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể duyệt gửi PO đang ở trạng thái ${existing.status}.`,
        );
      }

      await tx.query(
        `UPDATE purchase_orders
         SET status = $1,
             approved_by = $2,
             approved_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [PurchaseOrderStatus.CHO_NCC_XAC_NHAN, opts.actorId ?? null, existing.id],
      );

      const reloaded = await this.fetchPurchaseOrderJoinedRow(existing.id, tx);
      if (!reloaded) {
        throw new Error('Failed to reload submitted Purchase Order');
      }
      const dto = await this.hydratePurchaseOrder(reloaded, tx);
      return {
        dto,
        supplierEmail: reloaded.supplier_email,
        supplierName: reloaded.supplier_name,
        wasAlreadySubmitted: false,
      };
    });

    if (!result.wasAlreadySubmitted) {
      await this.notifyAndAuditSubmittedPo(
        result.dto,
        result.supplierEmail,
        result.supplierName,
        opts.actorId ?? null,
        opts.correlationId,
        opts.traceparent,
      );
    }

    return result.dto;
  }

  async createGoodsReceipt(
    input: CreateGoodsReceiptDTO,
    opts: { actorId?: string | null; correlationId: string; traceparent?: string },
  ): Promise<GoodsReceiptExtendedDto> {
    // Hard validation: acceptedQty + rejectedDefectQty <= receivedQty
    for (const item of input.items) {
      if (
        item.receivedQty <= 0 ||
        item.acceptedQty < 0 ||
        item.rejectedDefectQty < 0 ||
        item.acceptedQty + item.rejectedDefectQty > item.receivedQty
      ) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Số lượng nhập kho không hợp lệ cho SKU ${item.skuId}: acceptedQty (${item.acceptedQty}) + rejectedDefectQty (${item.rejectedDefectQty}) phải <= receivedQty (${item.receivedQty}).`,
        );
      }
    }

    const freightCostVnd = Math.max(0, Math.round(input.freightCostVnd ?? 0));
    const importDutyVnd = Math.max(0, Math.round(input.importDutyVnd ?? 0));
    const packagingCostVnd = Math.max(0, Math.round(input.packagingCostVnd ?? 0));
    const otherLandedCostVnd = Math.max(0, Math.round(input.otherLandedCostVnd ?? 0));
    const totalLandedCostVnd =
      freightCostVnd + importDutyVnd + packagingCostVnd + otherLandedCostVnd;

    const txOutcome = await this.db.transaction(async (tx) => {
      const poRow = await this.fetchPurchaseOrderJoinedRow(input.poId, tx, true);
      if (!poRow) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đơn đặt hàng nhập (PO) "${input.poId}".`,
        );
      }

      // Phase C: Frictionless GRN intake directly from PO_SENT, PO_CONFIRMED, or PARTIAL_GRN
      // while blocking unsubmitted drafts (PO_DRAFT / NHAP_AI), completed, or cancelled POs.
      if (!isPoStatusEligibleForGrn(poRow.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ được phép tạo phiếu nhập kho (GRN) khi PO ở giai đoạn PO_SENT / PO_CONFIRMED / PARTIAL_GRN (trạng thái hiện tại: ${poRow.status}).`,
        );
      }

      let resolvedAsnId: string | null = null;
      if (input.asnId && input.asnId.trim()) {
        const asnRes = await tx.query<{ id: string; po_id: string; status: string }>(
          isValidUuid(input.asnId.trim())
            ? 'SELECT id, po_id, status FROM supplier_shipments WHERE id = $1 LIMIT 1 FOR UPDATE'
            : 'SELECT id, po_id, status FROM supplier_shipments WHERE UPPER(asn_number) = UPPER($1) LIMIT 1 FOR UPDATE',
          [input.asnId.trim()],
        );
        if (asnRes.rows.length === 0 || asnRes.rows[0].po_id !== poRow.id) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Phiếu ASN "${input.asnId}" không tồn tại hoặc không thuộc PO ${poRow.po_number}.`,
          );
        }
        resolvedAsnId = asnRes.rows[0].id;
      }

      const warehouse = input.warehouseCode
        ? await this.resolveWarehouse(tx, input.warehouseCode)
        : { id: poRow.warehouse_id, code: poRow.warehouse_code, name: poRow.warehouse_code };

      const poItemsRes = await tx.query<PurchaseOrderItemRow>(
        'SELECT * FROM purchase_order_items WHERE po_id = $1 ORDER BY sku_id ASC',
        [poRow.id],
      );
      const poItemById = new Map<string, PurchaseOrderItemRow>();
      const poItemBySkuId = new Map<string, PurchaseOrderItemRow>();
      for (const item of poItemsRes.rows) {
        poItemById.set(item.id, item);
        poItemBySkuId.set(item.sku_id, item);
      }

      // Sort items strictly by normalized ASCII skuId ASC for deadlock-free stock_levels & sku_valuations locking
      const sortedItems = [...input.items].sort((a, b) => {
        const al = a.skuId.toLowerCase();
        const bl = b.skuId.toLowerCase();
        return al < bl ? -1 : al > bl ? 1 : a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0;
      });
      const resolvedLines: Array<{
        line: CreateGoodsReceiptDTO['items'][number];
        poItem: PurchaseOrderItemRow;
        key: string;
        poUnitCostVnd: number;
      }> = [];

      for (let idx = 0; idx < sortedItems.length; idx += 1) {
        const line = sortedItems[idx];
        const poItem = poItemById.get(line.poItemId) ?? poItemBySkuId.get(line.skuId);
        if (!poItem) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Không tìm thấy dòng sản phẩm PO tương ứng với poItemId=${line.poItemId} / skuId=${line.skuId}.`,
          );
        }
        resolvedLines.push({
          line,
          poItem,
          key: `${idx}:${poItem.id}`,
          poUnitCostVnd: Math.max(0, Math.round(Number(poItem.unit_cost_vnd))),
        });
      }

      const landedAllocations = allocateGrnLandedCosts(
        resolvedLines.map((entry) => ({
          key: entry.key,
          acceptedQty: entry.line.acceptedQty,
          poUnitCostVnd: entry.poUnitCostVnd,
        })),
        totalLandedCostVnd,
      );

      const grnId = crypto.randomUUID();
      const grnNumber = generateDocumentNumber('GRN');
      const nowIso = new Date().toISOString();

      await tx.query(
        `INSERT INTO goods_receipts (
          id, grn_number, po_id, warehouse_id, inspected_by, notes,
          freight_cost_vnd, import_duty_vnd, packaging_cost_vnd, other_landed_cost_vnd,
          asn_id, carrier_receipt_photo_url, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())`,
        [
          grnId,
          grnNumber,
          poRow.id,
          warehouse.id,
          opts.actorId ?? null,
          input.note ?? null,
          freightCostVnd,
          importDutyVnd,
          packagingCostVnd,
          otherLandedCostVnd,
          resolvedAsnId,
          input.carrierReceiptPhotoUrl?.trim() || null,
        ],
      );

      if (resolvedAsnId) {
        await tx.query(
          `UPDATE supplier_shipments
           SET status = 'RECEIVED', received_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [resolvedAsnId],
        );
      }

      const {
        totalAcceptedQty,
        totalRejectedQty,
        payableAmountVnd,
        replenishedSkus,
      } = await this.applyGrnInboundLinesBatch(tx, {
        grnId,
        grnNumber,
        supplierId: poRow.supplier_id,
        warehouse,
        nowIso,
        actorId: opts.actorId ?? null,
        correlationId: opts.correlationId,
        traceparent: opts.traceparent,
        updatePoItems: true,
        includeLandedUnitCostOnGrnItem: false,
        lines: resolvedLines.map(({ line, poItem, key, poUnitCostVnd }) => ({
          poItemId: poItem.id,
          skuId: poItem.sku_id,
          skuCode: poItem.sku_code,
          productId: poItem.product_id,
          receivedQty: line.receivedQty,
          acceptedQty: line.acceptedQty,
          rejectedDefectQty: line.rejectedDefectQty,
          batchCode: line.batchCode,
          defectReasonCode: line.defectReasonCode?.trim() || null,
          qcPhotos: Array.isArray(line.qcPhotos) ? line.qcPhotos : [],
          poUnitCostVnd,
          effectiveUnitCostVnd: landedAllocations.get(key)!.effectiveUnitCostVnd,
          note: `Nhập kho ${grnNumber} (PO ${poRow.po_number}) lô ${line.batchCode}: nhận ${line.receivedQty}, đạt ${line.acceptedQty}, lỗi ${line.rejectedDefectQty}, đơn giá vốn ${landedAllocations.get(key)!.effectiveUnitCostVnd}đ`,
        })),
      });

      // Auto-recompute suppliers.defect_rate_pct from cumulative GRN history inside the SAME tx
      const defectStatsRes = await tx.query<{
        total_received: number | string;
        total_rejected: number | string;
      }>(
        `SELECT COALESCE(SUM(gri.received_qty), 0)::bigint AS total_received,
                COALESCE(SUM(gri.rejected_defect_qty), 0)::bigint AS total_rejected
         FROM goods_receipt_items gri
         INNER JOIN goods_receipts gr ON gr.id = gri.grn_id
         INNER JOIN purchase_orders po ON po.id = gr.po_id
         WHERE po.supplier_id = $1`,
        [poRow.supplier_id],
      );
      const cumReceived = Number(defectStatsRes.rows[0]?.total_received ?? 0);
      const cumRejected = Number(defectStatsRes.rows[0]?.total_rejected ?? 0);
      if (cumReceived > 0) {
        const computedDefectPct = Math.round((cumRejected / cumReceived) * 10_000) / 100;
        await tx.query(
          `UPDATE suppliers
           SET defect_rate_pct = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [computedDefectPct, poRow.supplier_id],
        );
      }

      const updatedPoItems = await tx.query<PurchaseOrderItemRow>(
        'SELECT * FROM purchase_order_items WHERE po_id = $1',
        [poRow.id],
      );
      const allCompleted = updatedPoItems.rows.every(
        (item) => Number(item.received_accepted_qty) >= Number(item.ordered_qty),
      );
      const nextPoStatus: PurchaseOrderStatusValue = allCompleted
        ? PurchaseOrderStatus.HOAN_TAT
        : PurchaseOrderStatus.HOAN_TAT_MOT_PHAN;

      await tx.query(
        'UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE id = $2',
        [nextPoStatus, poRow.id],
      );

      const payableId = crypto.randomUUID();
      const supTermsRes = await tx.query<{ payment_terms_days: number | null }>(
        'SELECT payment_terms_days FROM suppliers WHERE id = $1 LIMIT 1',
        [poRow.supplier_id],
      );
      const termsDays = Math.max(0, Number(supTermsRes.rows[0]?.payment_terms_days ?? 30));
      const dueDate = formatDateYmd(new Date(Date.now() + termsDays * 86_400_000));
      const poDepositVnd = Math.max(0, Number(poRow.deposit_paid_vnd ?? 0));
      const alreadyDeductedRes = await tx.query<{ total_deducted: string | number }>(
        'SELECT COALESCE(SUM(deposit_deducted_vnd), 0)::bigint AS total_deducted FROM supplier_payables WHERE po_id = $1',
        [poRow.id],
      );
      const remainingDepositVnd = Math.max(
        0,
        poDepositVnd - Number(alreadyDeductedRes.rows[0]?.total_deducted ?? 0),
      );
      const depositDeductedVnd = Math.min(remainingDepositVnd, payableAmountVnd);
      const initialBalanceDueVnd = Math.max(0, payableAmountVnd - depositDeductedVnd);
      await tx.query(
        `INSERT INTO supplier_payables (
          id, supplier_id, grn_id, po_id, amount_payable_vnd, status, due_date,
          deposit_deducted_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd, created_at
        ) VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, $8::bigint, 0, 0, $9::bigint, NOW())`,
        [
          payableId,
          poRow.supplier_id,
          grnId,
          poRow.id,
          payableAmountVnd,
          SupplierPayableStatus.UNPAID,
          dueDate,
          depositDeductedVnd,
          initialBalanceDueVnd,
        ],
      );

      const primaryReplenished =
        replenishedSkus.find((s) => s.acceptedQty > 0) ?? replenishedSkus[0];
      const replenishedPayload = {
        grnId,
        poId: poRow.id,
        warehouseId: warehouse.id,
        warehouseCode: warehouse.code,
        supplierId: poRow.supplier_id,
        source: 'GRN',
        ...(primaryReplenished
          ? {
              skuId: primaryReplenished.skuId,
              productId: primaryReplenished.productId,
              skuCode: primaryReplenished.skuCode,
              sizeCode: primaryReplenished.sizeCode,
              availableQty: primaryReplenished.availableQty,
            }
          : {}),
        items: replenishedSkus.map((s) => ({
          skuId: s.skuId,
          productId: s.productId,
          skuCode: s.skuCode,
          sizeCode: s.sizeCode,
          receivedQty: Math.max(1, s.acceptedQty),
          availableQty: s.availableQty,
        })),
        replenishedAt: nowIso,
      };
      await insertOutboxEvent(tx, {
        aggregateType: 'goods_receipt',
        aggregateId: grnId,
        eventType: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
        routingKey: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
        correlationId: opts.correlationId,
        traceparent: opts.traceparent ?? null,
        payload: replenishedPayload,
      });

      const grnDto: GoodsReceiptExtendedDto = {
        id: grnId,
        grnNumber,
        poId: poRow.id,
        poNumber: poRow.po_number,
        asnId: resolvedAsnId,
        supplierId: poRow.supplier_id,
        warehouseCode: warehouse.code,
        receivedByUserId: opts.actorId ?? null,
        note: input.note ?? null,
        carrierReceiptPhotoUrl: input.carrierReceiptPhotoUrl?.trim() || null,
        totalAcceptedQty,
        totalRejectedQty,
        freightCostVnd,
        importDutyVnd,
        packagingCostVnd,
        otherLandedCostVnd,
        payableId,
        payableAmountVnd,
        poStatus: nextPoStatus,
        items: sortedItems,
        createdAt: nowIso,
      };

      return {
        grnDto,
        replenishedSkus,
      };
    });

    // Sync exact Redis totals from DB for all replenished SKUs
    this.rabbitmq.notifyOutboxNewEvent?.();
    const skuIds = [...new Set(txOutcome.replenishedSkus.map((s) => s.skuId))];
    const totalAvailMap = await this.syncRedisAvailableFromDb(skuIds);

    // Notify catalog-lookbook synchronously (short timeout, non-fatal) so Storefront & Meilisearch
    // immediately mark replenished SKUs back In Stock
    const enrichedItems = txOutcome.replenishedSkus.map((s) => ({
      skuId: s.skuId,
      skuCode: s.skuCode,
      productId: s.productId,
      sizeCode: s.sizeCode,
      receivedQty: Math.max(1, s.acceptedQty),
      availableQty: totalAvailMap.get(s.skuId) ?? s.availableQty,
    }));
    await this.notifyCatalogStockReplenished(
      enrichedItems,
      opts.correlationId,
      opts.traceparent,
    );

    // Stage 8: Non-blocking notify-review Back-in-Stock trigger for accepted GRN stock
    const positiveReplenished = enrichedItems.filter(
      (_, idx) => (txOutcome.replenishedSkus[idx]?.acceptedQty ?? 0) > 0,
    );
    if (positiveReplenished.length > 0) {
      void this.notifyNotifyReviewStockReplenished(
        {
          grnId: txOutcome.grnDto.id,
          warehouseCode: txOutcome.grnDto.warehouseCode,
          source: 'GRN',
          items: positiveReplenished,
        },
        opts.correlationId,
        opts.traceparent,
      );
    }

    return txOutcome.grnDto;
  }

  async listGoodsReceipts(filters: {
    supplierId?: string;
    poId?: string;
  }): Promise<GoodsReceiptDTO[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.supplierId && filters.supplierId.trim()) {
      if (!isValidUuid(filters.supplierId.trim())) {
        return [];
      }
      params.push(filters.supplierId.trim());
      conditions.push(`po.supplier_id = $${params.length}`);
    }

    if (filters.poId && filters.poId.trim()) {
      params.push(filters.poId.trim());
      conditions.push(`(gr.po_id::text = $${params.length} OR po.po_number = $${params.length})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<GoodsReceiptJoinedRow>(
      `SELECT gr.*, po.po_number, po.supplier_id, w.code AS warehouse_code
       FROM goods_receipts gr
       INNER JOIN purchase_orders po ON po.id = gr.po_id
       INNER JOIN warehouses w ON w.id = gr.warehouse_id
       ${whereClause}
       ORDER BY gr.created_at DESC
       LIMIT 200`,
      params,
    );

    if (res.rows.length === 0) {
      return [];
    }

    const grnIds = res.rows.map((r) => r.id);
    const [allItemsRes, allPayablesRes] = await Promise.all([
      this.db.query<GoodsReceiptItemRow>(
        `SELECT * FROM goods_receipt_items
         WHERE grn_id = ANY($1::uuid[])
         ORDER BY grn_id ASC, sku_id ASC`,
        [grnIds],
      ),
      this.db.query<{ grn_id: string; id: string; amount_payable_vnd: string | number }>(
        `SELECT grn_id, id, amount_payable_vnd
         FROM supplier_payables
         WHERE grn_id = ANY($1::uuid[])`,
        [grnIds],
      ),
    ]);

    const itemsByGrn = new Map<string, GoodsReceiptItemRow[]>();
    for (const it of allItemsRes.rows) {
      const list = itemsByGrn.get(it.grn_id) ?? [];
      list.push(it);
      itemsByGrn.set(it.grn_id, list);
    }
    const payableByGrn = new Map<string, { id: string; amount_payable_vnd: string | number }>();
    for (const p of allPayablesRes.rows) {
      if (!payableByGrn.has(p.grn_id)) payableByGrn.set(p.grn_id, p);
    }

    return res.rows.map((row) => {
      const items = (itemsByGrn.get(row.id) ?? []).map((it) => ({
        poItemId: it.po_item_id,
        skuId: it.sku_id,
        receivedQty: Number(it.received_qty),
        acceptedQty: Number(it.accepted_qty),
        rejectedDefectQty: Number(it.rejected_defect_qty),
        batchCode: it.batch_code,
        defectReasonCode: it.defect_reason_code ?? null,
        qcPhotos: Array.isArray(it.qc_photos_jsonb)
          ? it.qc_photos_jsonb.filter((u): u is string => typeof u === 'string')
          : [],
      }));
      const totalAcceptedQty = items.reduce((sum, it) => sum + it.acceptedQty, 0);
      const totalRejectedQty = items.reduce((sum, it) => sum + it.rejectedDefectQty, 0);
      const payable = payableByGrn.get(row.id);

      return {
        id: row.id,
        grnNumber: row.grn_number,
        poId: row.po_id,
        poNumber: row.po_number,
        asnId: row.asn_id ?? null,
        supplierId: row.supplier_id,
        warehouseCode: row.warehouse_code,
        receivedByUserId: row.inspected_by,
        note: row.notes,
        carrierReceiptPhotoUrl: row.carrier_receipt_photo_url ?? null,
        totalAcceptedQty,
        totalRejectedQty,
        freightCostVnd: Number(row.freight_cost_vnd ?? 0),
        importDutyVnd: Number(row.import_duty_vnd ?? 0),
        packagingCostVnd: Number(row.packaging_cost_vnd ?? 0),
        otherLandedCostVnd: Number(row.other_landed_cost_vnd ?? 0),
        payableId: payable?.id ?? null,
        payableAmountVnd: payable ? Number(payable.amount_payable_vnd) : 0,
        items,
        createdAt: toIso(row.created_at),
      };
    });
  }

  async cancelPurchaseOrder(
    poIdOrNumber: string,
    input: { reason: string; actorId?: string | null },
    opts: { correlationId: string; traceparent?: string },
  ): Promise<{ before: PurchaseOrderExtendedDto; after: PurchaseOrderExtendedDto }> {
    const reason = input.reason.trim();
    const outcome = await this.db.transaction(async (tx) => {
      const existing = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber, tx, true);
      if (!existing) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đơn đặt hàng nhập (PO) "${poIdOrNumber}".`,
        );
      }

      const nonCancellable = new Set<string>([
        PurchaseOrderStatus.HOAN_TAT,
        PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
        PurchaseOrderStatus.CANCELLED,
        'RECEIVED',
        'COMPLETED',
      ]);
      if (nonCancellable.has(existing.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể hủy PO "${existing.po_number}" đang ở trạng thái ${existing.status}.`,
        );
      }

      const before = await this.hydratePurchaseOrder(existing, tx);

      await tx.query(
        `UPDATE purchase_orders
         SET status = $1,
             cancel_reason = $2,
             cancelled_by = $3,
             cancelled_at = NOW(),
             updated_at = NOW()
         WHERE id = $4`,
        [PurchaseOrderStatus.CANCELLED, reason, input.actorId ?? null, existing.id],
      );

      const reloaded = await this.fetchPurchaseOrderJoinedRow(existing.id, tx);
      if (!reloaded) {
        throw new Error('Failed to reload cancelled Purchase Order');
      }
      const after = await this.hydratePurchaseOrder(reloaded, tx);
      return { before, after };
    });

    await this.recordAuthAuditLog({
      actorId: input.actorId ?? null,
      actorType: 'USER',
      action: 'PO_CANCELLED',
      targetType: 'purchase_order',
      targetId: outcome.after.id,
      metadataJson: {
        poNumber: outcome.after.poNumber,
        previousStatus: outcome.before.status,
        status: outcome.after.status,
        cancelReason: reason,
      },
      correlationId: opts.correlationId,
      traceparent: opts.traceparent,
    });

    return outcome;
  }

  async markPayablePaid(
    payableId: string,
    input: {
      bankReference: string;
      paymentType?: SupplierPaymentTypeValue;
      paymentAdviceUrl?: string | null;
      paymentProofUrl?: string | null;
      paymentProofImageUrl?: string | null;
      paymentProofObjectKey?: string | null;
      paidAt?: string;
      note?: string;
      actorId?: string | null;
    },
    opts: { correlationId: string; traceparent?: string },
  ): Promise<{ before: SupplierPayableExtendedDto; after: SupplierPayableExtendedDto }> {
    if (!isValidUuid(payableId.trim())) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu công nợ "${payableId}".`,
      );
    }

    let paidAtIso = new Date().toISOString();
    if (input.paidAt && input.paidAt.trim()) {
      const parsed = new Date(input.paidAt.trim());
      if (Number.isNaN(parsed.getTime())) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Định dạng thời điểm thanh toán (paidAt) không hợp lệ.',
        );
      }
      paidAtIso = parsed.toISOString();
    }

    const bankRef = input.bankReference.trim();
    const settlementNote = input.note?.trim() || null;

    const outcome = await this.db.transaction(async (tx) => {
      const existingRes = await tx.query<SupplierPayableRow>(
        `SELECT sp.*,
                po.po_number,
                gr.grn_number,
                s.code AS supplier_code,
                s.name AS supplier_name
         FROM supplier_payables sp
         LEFT JOIN purchase_orders po ON po.id = sp.po_id
         LEFT JOIN goods_receipts gr ON gr.id = sp.grn_id
         LEFT JOIN suppliers s ON s.id = sp.supplier_id
         WHERE sp.id = $1
         LIMIT 1
         FOR UPDATE OF sp`,
        [payableId.trim()],
      );

      if (existingRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu công nợ "${payableId}".`,
        );
      }

      const row = existingRes.rows[0];
      if (row.status === SupplierPayableStatus.PAID) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu công nợ "${payableId}" đã được tất toán (PAID) trước đó.`,
        );
      }

      const before = this.mapPayableRow(row);

      await tx.query(
        `UPDATE supplier_payables
         SET status = $1,
             bank_reference = $2,
             paid_at = $3,
             paid_by = $4,
             settlement_note = $5,
             paid_amount_vnd = GREATEST(0, amount_payable_vnd - COALESCE(deposit_deducted_vnd, 0) - COALESCE(debit_offset_vnd, 0)),
             balance_due_vnd = 0,
             updated_at = NOW()
         WHERE id = $6`,
        [
          SupplierPayableStatus.PAID,
          bankRef,
          paidAtIso,
          input.actorId ?? null,
          settlementNote,
          row.id,
        ],
      );

      const remainingPaidDelta = Math.max(
        0,
        Number(row.amount_payable_vnd) -
          Number(row.deposit_deducted_vnd ?? 0) -
          Number(row.debit_offset_vnd ?? 0) -
          Number(row.paid_amount_vnd ?? 0),
      );
      if (remainingPaidDelta > 0) {
        const nextInstRes = await tx.query<{ next_no: number | string }>(
          'SELECT COALESCE(MAX(installment_no), 0) + 1 AS next_no FROM supplier_payment_installments WHERE payable_id = $1',
          [row.id],
        );
        const nextInstNo = Number(nextInstRes.rows[0]?.next_no ?? 1);
        const resolvedProofImageUrl =
          input.paymentProofImageUrl?.trim() || input.paymentProofUrl?.trim() || null;
        const resolvedProofObjectKey = input.paymentProofObjectKey?.trim() || null;
        const resolvedAdviceUrl =
          input.paymentAdviceUrl?.trim() || resolvedProofImageUrl || null;
        await tx.query(
          `INSERT INTO supplier_payment_installments (
            id, payable_id, supplier_id, installment_no, payment_type,
            amount_vnd, payment_method, bank_reference, payment_advice_url,
            payment_proof_image_url, payment_proof_object_key,
            paid_at, paid_by, note, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6::bigint, 'BANK_TRANSFER', $7, $8, $9, $10, $11, $12, $13, NOW())`,
          [
            crypto.randomUUID(),
            row.id,
            row.supplier_id,
            nextInstNo,
            input.paymentType ?? SupplierPaymentType.FINAL_SETTLEMENT,
            remainingPaidDelta,
            bankRef,
            resolvedAdviceUrl,
            resolvedProofImageUrl,
            resolvedProofObjectKey,
            paidAtIso,
            input.actorId ?? null,
            settlementNote,
          ],
        );
      }

      const reloadedRes = await tx.query<SupplierPayableRow>(
        `SELECT sp.*,
                po.po_number,
                gr.grn_number,
                s.code AS supplier_code,
                s.name AS supplier_name
         FROM supplier_payables sp
         LEFT JOIN purchase_orders po ON po.id = sp.po_id
         LEFT JOIN goods_receipts gr ON gr.id = sp.grn_id
         LEFT JOIN suppliers s ON s.id = sp.supplier_id
         WHERE sp.id = $1
         LIMIT 1`,
        [row.id],
      );

      const after = this.mapPayableRow(reloadedRes.rows[0]);
      return { before, after };
    });

    await this.recordAuthAuditLog({
      actorId: input.actorId ?? null,
      actorType: 'USER',
      action: 'PAYABLE_MARKED_PAID',
      targetType: 'supplier_payable',
      targetId: outcome.after.id,
      metadataJson: {
        poNumber: outcome.after.poNumber,
        grnNumber: outcome.after.grnNumber,
        supplierId: outcome.after.supplierId,
        amountPayableVnd: outcome.after.amountPayableVnd,
        bankReference: bankRef,
        paidAt: paidAtIso,
      },
      correlationId: opts.correlationId,
      traceparent: opts.traceparent,
    });

    return outcome;
  }

  async listPayables(filters: {
    supplierId?: string;
    poId?: string;
    status?: string;
  }): Promise<SupplierPayableExtendedDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.supplierId && filters.supplierId.trim()) {
      if (!isValidUuid(filters.supplierId.trim())) {
        return [];
      }
      params.push(filters.supplierId.trim());
      conditions.push(`sp.supplier_id = $${params.length}`);
    }

    if (filters.poId && filters.poId.trim()) {
      params.push(filters.poId.trim());
      conditions.push(`(sp.po_id::text = $${params.length} OR po.po_number = $${params.length})`);
    }

    if (filters.status && filters.status.trim()) {
      const normalizedPayStatus = filters.status.trim().toUpperCase();
      if (normalizedPayStatus === 'OPEN') {
        conditions.push(`sp.status <> '${SupplierPayableStatus.PAID}'`);
      } else {
        params.push(normalizedPayStatus);
        conditions.push(`sp.status = $${params.length}`);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<SupplierPayableRow>(
      `SELECT sp.*,
              po.po_number,
              gr.grn_number,
              s.code AS supplier_code,
              s.name AS supplier_name,
              s.supplier_tax_type
       FROM supplier_payables sp
       LEFT JOIN purchase_orders po ON po.id = sp.po_id
       LEFT JOIN goods_receipts gr ON gr.id = sp.grn_id
       LEFT JOIN suppliers s ON s.id = sp.supplier_id
       ${whereClause}
       ORDER BY sp.created_at DESC
       LIMIT 200`,
      params,
    );

    return res.rows.map((row) => this.mapPayableRow(row));
  }

  /**
   * Architecture v9.0 (2 Portals :3000 & :3001):
   * Internal Admin Procurement confirmation (WAREHOUSE_MANAGER / SUPER_ADMIN) moving a
   * submitted PO (`CHO_NCC_XAC_NHAN` / `NEGOTIATING`) to `PO_CONFIRMED` so GRN can proceed
   * cleanly within the 2-portal architecture (:3000 & :3001).
   */
  async confirmPurchaseOrderInternal(
    poIdOrNumber: string,
    input: ConfirmPurchaseOrderInternalInput & { supplierNote?: string | null },
    opts: { actorId?: string | null; correlationId: string; traceparent?: string },
  ): Promise<PurchaseOrderExtendedDto> {
    const updated = await this.db.transaction(async (tx) => {
      const row = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber, tx, true);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đơn đặt hàng nhập (PO) "${poIdOrNumber}".`,
        );
      }

      if (
        row.status === PurchaseOrderStatus.PO_CONFIRMED ||
        row.status === PurchaseOrderStatus.NCC_DA_XAC_NHAN
      ) {
        return this.hydratePurchaseOrder(row, tx);
      }

      const confirmableStatuses = new Set<string>([
        PurchaseOrderStatus.PO_DRAFT,
        PurchaseOrderStatus.PO_SENT_ZALO,
        PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
        PurchaseOrderStatus.NEGOTIATING,
      ]);
      if (!confirmableStatuses.has(row.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `PO đang ở trạng thái ${row.status}, chỉ cho phép Thu mua chốt nội bộ từ trạng thái PO_DRAFT / PO_SENT_ZALO / CHO_NCC_XAC_NHAN / NEGOTIATING.`,
        );
      }

      const deliveryDate = input.confirmedDeliveryDate?.trim() || row.expected_delivery_date;
      const confirmNote = input.note?.trim() || input.supplierNote?.trim() || row.supplier_note;
      const zaloProof =
        input.zaloConfirmProofUrl !== undefined
          ? input.zaloConfirmProofUrl?.trim() || null
          : (row.zalo_confirm_proof_url ?? null);
      const carrierNote =
        input.carrierTrackingNote !== undefined
          ? input.carrierTrackingNote?.trim() || null
          : (row.carrier_tracking_note ?? null);
      const depositPaid =
        input.depositPaidVnd !== undefined
          ? Math.max(0, Math.round(input.depositPaidVnd))
          : Number(row.deposit_paid_vnd ?? 0);

      await tx.query(
        `UPDATE purchase_orders
         SET status = $1,
             confirmed_delivery_date = $2,
             supplier_note = $3,
             zalo_confirm_proof_url = $4,
             carrier_tracking_note = $5,
             deposit_paid_vnd = $6::bigint,
             confirmed_by = $7,
             confirmed_at = NOW(),
             updated_at = NOW()
         WHERE id = $8`,
        [
          PurchaseOrderStatus.PO_CONFIRMED,
          deliveryDate,
          confirmNote ?? null,
          zaloProof,
          carrierNote,
          depositPaid,
          opts.actorId ?? 'admin-procurement',
          row.id,
        ],
      );

      const reloaded = await this.fetchPurchaseOrderJoinedRow(row.id, tx);
      if (!reloaded) {
        throw new Error('Failed to reload internally confirmed Purchase Order');
      }
      return this.hydratePurchaseOrder(reloaded, tx);
    });

    const confirmedEnvelope = createEventEnvelope({
      eventName: EVENT_NAMES.PROCUREMENT_PO_CONFIRMED,
      producer: SERVICE_NAME,
      correlationId: opts.correlationId,
      idempotencyKey: `po-confirmed-internal-${updated.id}`,
      payload: {
        poId: updated.id,
        poNumber: updated.poNumber,
        supplierId: updated.supplierId,
        confirmedDeliveryDate: updated.confirmedDeliveryDate ?? updated.expectedDeliveryDate,
        confirmedAt: updated.confirmedAt ?? new Date().toISOString(),
      },
    });
    await this.rabbitmq.publishDomainEvent(
      EVENT_NAMES.PROCUREMENT_PO_CONFIRMED,
      confirmedEnvelope as unknown as Record<string, unknown>,
    );

    return updated;
  }

  /**
   * Architecture v9.0 (Stage 6.3 — Mode 1 Planned PO):
   * Marks a PO as sent via Zalo (`PO_SENT_ZALO`) so procurement tracks pending workshop confirmations.
   */
  async markPoSentZalo(
    poIdOrNumber: string,
    opts: { actorId?: string | null; note?: string | null },
  ): Promise<PurchaseOrderExtendedDto> {
    return this.db.transaction(async (tx) => {
      const row = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber, tx, true);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đơn đặt hàng nhập (PO) "${poIdOrNumber}".`,
        );
      }
      if (row.status === PurchaseOrderStatus.PO_SENT_ZALO) {
        return this.hydratePurchaseOrder(row, tx);
      }
      const allowed = new Set<string>([
        PurchaseOrderStatus.NHAP_AI,
        PurchaseOrderStatus.PO_DRAFT,
        PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
      ]);
      if (!allowed.has(row.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể đánh dấu đã gửi Zalo khi PO đang ở trạng thái ${row.status}.`,
        );
      }
      await tx.query(
        `UPDATE purchase_orders
         SET status = $1,
             approved_by = COALESCE(approved_by, $2),
             approved_at = COALESCE(approved_at, NOW()),
             notes = COALESCE($3, notes),
             updated_at = NOW()
         WHERE id = $4`,
        [
          PurchaseOrderStatus.PO_SENT_ZALO,
          opts.actorId ?? null,
          opts.note?.trim() || null,
          row.id,
        ],
      );
      const reloaded = await this.fetchPurchaseOrderJoinedRow(row.id, tx);
      if (!reloaded) throw new Error('Failed to reload PO after marking PO_SENT_ZALO');
      return this.hydratePurchaseOrder(reloaded, tx);
    });
  }

  /**
   * Architecture v9.0 (Stage 6.3 — Mode 1 Planned PO):
   * Internal revision editing unit costs / quantities / delivery date / deposit with immutable
   * `before_jsonb` / `after_jsonb` / `proof_url` audit row in `po_revisions`.
   */
  async createInternalPoRevision(
    poIdOrNumber: string,
    input: {
      reason: string;
      proofUrl?: string | null;
      expectedDeliveryDate?: string | null;
      depositPaidVnd?: number;
      carrierTrackingNote?: string | null;
      items?: Array<{
        poItemId?: string;
        skuId?: string;
        orderedQty: number;
        unitCostVnd: number;
      }>;
    },
    opts: { actorId?: string | null },
  ): Promise<{ po: PurchaseOrderExtendedDto; revisionId: string; revisionNo: number }> {
    return this.db.transaction(async (tx) => {
      const row = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber, tx, true);
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy PO "${poIdOrNumber}".`,
        );
      }
      const editableStatuses = new Set<string>([
        PurchaseOrderStatus.NHAP_AI,
        PurchaseOrderStatus.PO_DRAFT,
        PurchaseOrderStatus.PO_SENT_ZALO,
        PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
        PurchaseOrderStatus.NEGOTIATING,
        PurchaseOrderStatus.PO_CONFIRMED,
        PurchaseOrderStatus.NCC_DA_XAC_NHAN,
      ]);
      if (!editableStatuses.has(row.status)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể điều chỉnh đơn khi PO đã ở trạng thái ${row.status}.`,
        );
      }

      const beforePo = await this.hydratePurchaseOrder(row, tx);
      const nextRevisionNo = Math.max(1, Number(row.revision_no ?? 1)) + 1;

      if (input.items && input.items.length > 0) {
        const existingItemsRes = await tx.query<PurchaseOrderItemRow>(
          'SELECT * FROM purchase_order_items WHERE po_id = $1',
          [row.id],
        );
        const byId = new Map(existingItemsRes.rows.map((it) => [it.id, it]));
        const bySku = new Map(existingItemsRes.rows.map((it) => [it.sku_id, it]));
        const editsById = new Map<string, { orderedQty: number; unitCostVnd: number }>();
        for (const edit of input.items) {
          const target =
            (edit.poItemId ? byId.get(edit.poItemId) : undefined) ??
            (edit.skuId ? bySku.get(edit.skuId) : undefined);
          if (!target) continue;
          editsById.set(target.id, {
            orderedQty: Math.max(1, Math.round(edit.orderedQty)),
            unitCostVnd: Math.max(0, Math.round(edit.unitCostVnd)),
          });
        }
        if (editsById.size > 0) {
          const entries = Array.from(editsById.entries());
          await tx.query(
            `UPDATE purchase_order_items poi
             SET ordered_qty = u.ordered_qty,
                 unit_cost_vnd = u.unit_cost_vnd
             FROM unnest($1::uuid[], $2::int[], $3::bigint[]) AS u(id, ordered_qty, unit_cost_vnd)
             WHERE poi.id = u.id`,
            [
              entries.map(([id]) => id),
              entries.map(([, v]) => v.orderedQty),
              entries.map(([, v]) => v.unitCostVnd),
            ],
          );
        }
      }

      const sumRes = await tx.query<{ total: string | number }>(
        'SELECT COALESCE(SUM(ordered_qty * unit_cost_vnd), 0)::bigint AS total FROM purchase_order_items WHERE po_id = $1',
        [row.id],
      );
      const nextTotalVnd = Number(sumRes.rows[0]?.total ?? row.total_amount_vnd);

      await tx.query(
        `UPDATE purchase_orders
         SET revision_no = $1,
             expected_delivery_date = $2,
             deposit_paid_vnd = $3::bigint,
             carrier_tracking_note = $4,
             total_amount_vnd = $5::bigint,
             updated_at = NOW()
         WHERE id = $6`,
        [
          nextRevisionNo,
          input.expectedDeliveryDate?.trim() || row.expected_delivery_date,
          input.depositPaidVnd !== undefined
            ? Math.max(0, Math.round(input.depositPaidVnd))
            : Number(row.deposit_paid_vnd ?? 0),
          input.carrierTrackingNote !== undefined
            ? input.carrierTrackingNote?.trim() || null
            : (row.carrier_tracking_note ?? null),
          nextTotalVnd,
          row.id,
        ],
      );

      const reloaded = await this.fetchPurchaseOrderJoinedRow(row.id, tx);
      if (!reloaded) throw new Error('Failed to reload revised PO');
      const afterPo = await this.hydratePurchaseOrder(reloaded, tx);

      const revisionId = crypto.randomUUID();
      await tx.query(
        `INSERT INTO po_revisions (
          id, po_id, revision_no, proposed_by_role, proposed_by_id, status,
          proposed_delivery_date, proposed_payment_term_code, proposed_items_jsonb,
          proposed_total_vnd, reason, proof_url, before_jsonb, after_jsonb,
          decided_by, decided_at, created_at
        ) VALUES (
          $1, $2, $3, 'ADMIN', $4, 'ACCEPTED',
          $5, $6, $7::jsonb,
          $8::bigint, $9, $10, $11::jsonb, $12::jsonb,
          $4, NOW(), NOW()
        )`,
        [
          revisionId,
          row.id,
          nextRevisionNo,
          opts.actorId ?? 'admin-procurement',
          afterPo.expectedDeliveryDate,
          afterPo.paymentTermCode ?? 'NET_30',
          JSON.stringify(
            afterPo.items.map((it) => ({
              poItemId: it.id,
              skuId: it.skuId,
              skuCode: it.skuCode,
              proposedQty: it.orderedQty,
              proposedUnitCostVnd: it.unitCostVnd ?? 0,
            })),
          ),
          nextTotalVnd,
          input.reason.trim(),
          input.proofUrl?.trim() || null,
          JSON.stringify({
            revisionNo: beforePo.revisionNo ?? 1,
            expectedDeliveryDate: beforePo.expectedDeliveryDate,
            depositPaidVnd: beforePo.depositPaidVnd ?? 0,
            totalAmountVnd: beforePo.totalAmountVnd,
            items: beforePo.items.map((it) => ({
              skuCode: it.skuCode,
              orderedQty: it.orderedQty,
              unitCostVnd: it.unitCostVnd ?? 0,
            })),
          }),
          JSON.stringify({
            revisionNo: nextRevisionNo,
            expectedDeliveryDate: afterPo.expectedDeliveryDate,
            depositPaidVnd: afterPo.depositPaidVnd ?? 0,
            totalAmountVnd: afterPo.totalAmountVnd,
            items: afterPo.items.map((it) => ({
              skuCode: it.skuCode,
              orderedQty: it.orderedQty,
              unitCostVnd: it.unitCostVnd ?? 0,
            })),
          }),
        ],
      );

      return { po: afterPo, revisionId, revisionNo: nextRevisionNo };
    });
  }

  /**
   * Architecture v9.0 (Stage 6.3 — Mode 1 Planned PO):
   * Lookup MOQ tier pricing for a (supplier, sku, qty) pair directly from `supplier_sku_catalog`
   * + `supplier_price_tiers` (eliminating hardcoded unit costs).
   */
  async quoteSupplierMoqPrice(
    supplierIdOrCode: string,
    skuIdOrCode: string,
    qty: number,
  ): Promise<MoqPriceQuoteResponse> {
    const safeQty = Math.max(1, Math.trunc(qty));
    const supplier = await this.resolveSupplier(this.db, supplierIdOrCode);
    const sku = await this.resolveSkuMetadata(this.db, skuIdOrCode);

    const catRes = await this.db.query<{
      id: string;
      moq: number;
      base_unit_cost_vnd: number | string;
    }>(
      `SELECT id, moq, base_unit_cost_vnd
       FROM supplier_sku_catalog
       WHERE supplier_id = $1 AND sku_id = $2 AND is_active = TRUE
       LIMIT 1`,
      [supplier.id, sku.skuId],
    );

    if (catRes.rows.length > 0) {
      const cat = catRes.rows[0];
      const baseCost = Math.max(0, Number(cat.base_unit_cost_vnd));
      const tierRes = await this.db.query<{ min_qty: number; unit_cost_vnd: number | string }>(
        `SELECT min_qty, unit_cost_vnd
         FROM supplier_price_tiers
         WHERE catalog_item_id = $1
           AND min_qty <= $2::int
           AND (max_qty IS NULL OR max_qty >= $2::int)
         ORDER BY min_qty DESC
         LIMIT 1`,
        [cat.id, safeQty],
      );
      if (tierRes.rows.length > 0) {
        return {
          supplierId: supplier.id,
          skuId: sku.skuId,
          skuCode: sku.skuCode,
          qty: safeQty,
          moq: Math.max(1, Number(cat.moq ?? 1)),
          baseUnitCostVnd: baseCost,
          matchedTierMinQty: Number(tierRes.rows[0].min_qty),
          unitCostVnd: Math.max(0, Number(tierRes.rows[0].unit_cost_vnd)),
          source: 'PRICE_TIER',
        };
      }
      return {
        supplierId: supplier.id,
        skuId: sku.skuId,
        skuCode: sku.skuCode,
        qty: safeQty,
        moq: Math.max(1, Number(cat.moq ?? 1)),
        baseUnitCostVnd: baseCost,
        matchedTierMinQty: null,
        unitCostVnd: baseCost,
        source: 'CATALOG_BASE',
      };
    }

    const fallbackCost = await this.resolveCatalogTierUnitCost(this.db, supplier.id, sku.skuId, safeQty);
    return {
      supplierId: supplier.id,
      skuId: sku.skuId,
      skuCode: sku.skuCode,
      qty: safeQty,
      moq: 1,
      baseUnitCostVnd: fallbackCost,
      matchedTierMinQty: null,
      unitCostVnd: fallbackCost,
      source: 'FALLBACK',
    };
  }

  private async loadPoZaloSheetInput(poIdOrNumber: string): Promise<PoZaloSheetPdfInput> {
    const row = await this.fetchPurchaseOrderJoinedRow(poIdOrNumber);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn đặt hàng nhập (PO) "${poIdOrNumber}".`,
      );
    }
    const dto = await this.hydratePurchaseOrder(row);
    return {
      poNumber: dto.poNumber,
      status: dto.status,
      inboundMode: dto.inboundMode ?? InboundMode.PLANNED_PO,
      supplierCode: row.supplier_code,
      supplierName: row.supplier_name,
      supplierTaxType: row.supplier_tax_type ?? SupplierTaxType.HOUSEHOLD_WORKSHOP,
      supplierZaloPhone: row.supplier_zalo_phone ?? null,
      supplierAddress: row.supplier_address ?? null,
      warehouseCode: row.warehouse_code,
      warehouseName: row.warehouse_name ?? row.warehouse_code,
      warehouseAddress: row.warehouse_address ?? null,
      expectedDeliveryDate: dto.confirmedDeliveryDate ?? dto.expectedDeliveryDate,
      paymentTermCode: dto.paymentTermCode ?? 'COD_B2B',
      depositPaidVnd: dto.depositPaidVnd ?? 0,
      totalAmountVnd: dto.totalAmountVnd,
      notes: dto.notes ?? dto.rationale ?? null,
      createdAt: dto.createdAt,
      items: dto.items.map((it) => ({
        skuCode: it.skuCode,
        productName: it.productName ?? null,
        orderedQty: it.orderedQty,
        unitCostVnd: it.unitCostVnd ?? 0,
      })),
    };
  }

  /**
   * Architecture v9.0 (Stage 6.3 & Wave 2 — Mode 1 Planned PO):
   * Generates either a printable A4 `%PDF-1.4` or a high-res `960x1280` `%PNG` (`0 MB VRAM`)
   * Purchase Order Sheet (Color x Size Matrix, quantities, unit costs, delivery date, warehouse address)
   * ready to send inline via Zalo to workshops.
   */
  async buildPoZaloSheetPdf(poIdOrNumber: string): Promise<{ filename: string; pdfBuffer: Buffer }> {
    const input = await this.loadPoZaloSheetInput(poIdOrNumber);
    const pdfBuffer = generatePoZaloSheetPdf(input);
    return {
      filename: `${input.poNumber}-zalo-sheet.pdf`,
      pdfBuffer,
    };
  }

  async buildPoZaloSheetPng(poIdOrNumber: string): Promise<{ filename: string; pngBuffer: Buffer }> {
    const input = await this.loadPoZaloSheetInput(poIdOrNumber);
    const pngBuffer = generatePoZaloSheetPng(input);
    return {
      filename: `${input.poNumber}-zalo-sheet.png`,
      pngBuffer,
    };
  }

  async buildPoZaloSheetDocument(
    poIdOrNumber: string,
    format: ZaloDocumentFormat = 'pdf',
  ): Promise<{ filename: string; contentType: string; buffer: Buffer }> {
    if (format === 'png') {
      const { filename, pngBuffer } = await this.buildPoZaloSheetPng(poIdOrNumber);
      return { filename, contentType: 'image/png', buffer: pngBuffer };
    }
    const { filename, pdfBuffer } = await this.buildPoZaloSheetPdf(poIdOrNumber);
    return { filename, contentType: 'application/pdf', buffer: pdfBuffer };
  }

  /**
   * Architecture v9.0 (Stage 6.3 — Mode 2 Quick Direct GRN):
   * 1-step wholesale / walk-in inbound receipt running inside ONE atomic PostgreSQL transaction:
   * - Auto-generates hidden `purchase_orders (inbound_mode = 'DIRECT_GRN', status = 'COMPLETED')`
   * - Inserts `purchase_order_items`, `goods_receipts`, `goods_receipt_items`
   * - Atomically updates `stock_levels` (`available_qty`, `damaged_qty`), Moving WAC (`sku_valuations`),
   *   FIFO Cost Lot (`inventory_cost_lots`), balanced `inventory_ledger` (`GRN_INBOUND`),
   *   `suppliers.defect_rate_pct`, Outbox (`inventory.wac.updated`, `inventory.stock.replenished`,
   *   `inventory.stock.availability_changed`), and `supplier_payables`!
   */
  async createQuickDirectGrn(
    input: QuickDirectGrnInput,
    opts: { actorId?: string | null; correlationId: string; traceparent?: string },
  ): Promise<{
    purchaseOrder: PurchaseOrderExtendedDto;
    goodsReceipt: GoodsReceiptExtendedDto;
    payable: SupplierPayableExtendedDto;
  }> {
    for (const item of input.items) {
      if (item.acceptedQty + item.rejectedDefectQty <= 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Dòng SKU ${item.skuId} phải có tổng số lượng nhập (acceptedQty + rejectedDefectQty) > 0.`,
        );
      }
    }

    const freightCostVnd = Math.max(0, Math.round(input.freightCostVnd ?? 0));
    const importDutyVnd = Math.max(0, Math.round(input.importDutyVnd ?? 0));
    const packagingCostVnd = Math.max(0, Math.round(input.packagingCostVnd ?? 0));
    const otherLandedCostVnd = Math.max(0, Math.round(input.otherLandedCostVnd ?? 0));
    const totalLandedCostVnd =
      freightCostVnd + importDutyVnd + packagingCostVnd + otherLandedCostVnd;
    const depositPaidVnd = Math.max(0, Math.round(input.depositPaidVnd ?? 0));

    const txOutcome = await this.db.transaction(async (tx) => {
      const supplier = await this.resolveSupplier(tx, input.supplierId);
      const warehouse = await this.resolveWarehouse(tx, input.warehouseCode);
      const nowIso = new Date().toISOString();
      const todayYmd = formatDateYmd(new Date());

      // Resolve SKUs and sort strictly by skuId ASC for deadlock-free locking
      const resolvedBatch = await this.resolvePoItemsWithCostsBatch(
        tx,
        supplier.id,
        input.items.map((raw) => ({
          skuId: raw.skuId,
          skuCode: raw.skuCode,
          productId: raw.productId,
          qty: raw.acceptedQty + raw.rejectedDefectQty,
          unitCostVnd: raw.unitCostVnd,
        })),
      );
      const resolvedEntries = input.items.map((raw, idx) => {
        const meta = resolvedBatch[idx]!;
        const receivedQty = raw.acceptedQty + raw.rejectedDefectQty;
        return {
          raw,
          skuId: meta.skuId,
          skuCode: meta.skuCode,
          productId: meta.productId,
          poItemId: crypto.randomUUID(),
          receivedQty,
          unitCostVnd: meta.unitCostVnd,
          batchCode:
            raw.batchCode?.trim() ||
            `LOT-QGRN-${todayYmd.replace(/-/g, '')}-${meta.skuCode.slice(-6).toUpperCase()}`,
        };
      });
      resolvedEntries.sort((a, b) => {
        const al = a.skuId.toLowerCase();
        const bl = b.skuId.toLowerCase();
        return al < bl ? -1 : al > bl ? 1 : a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0;
      });

      const poId = crypto.randomUUID();
      const poNumber = generateDocumentNumber('PO');
      const grnId = crypto.randomUUID();
      const grnNumber = generateDocumentNumber('GRN');
      const poTotalVnd = resolvedEntries.reduce(
        (sum, e) => sum + e.receivedQty * e.unitCostVnd,
        0,
      );

      // 1. Insert hidden DIRECT_GRN Purchase Order (COMPLETED immediately)
      await tx.query(
        `INSERT INTO purchase_orders (
          id, po_number, supplier_id, warehouse_id, inbound_mode, status, created_source,
          expected_delivery_date, confirmed_delivery_date, payment_term_code,
          deposit_paid_vnd, carrier_tracking_note, total_amount_vnd, notes, rationale,
          created_by, approved_by, approved_at, confirmed_by, confirmed_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'USER',
          $7, $7, $8,
          $9::bigint, $10, $11::bigint, $12, $13,
          $14, $14, NOW(), $14, NOW(), NOW(), NOW()
        )`,
        [
          poId,
          poNumber,
          supplier.id,
          warehouse.id,
          InboundMode.DIRECT_GRN,
          PurchaseOrderStatus.COMPLETED,
          todayYmd,
          supplier.payment_term_code ?? 'COD_B2B',
          depositPaidVnd,
          input.carrierTrackingNote?.trim() || null,
          poTotalVnd,
          input.note?.trim() || 'Nhập hàng nhanh trực tiếp (Quick Direct GRN)',
          'Quick Direct GRN — Nhập thẳng tại kho không qua bước đặt PO trước',
          opts.actorId ?? 'admin-warehouse',
        ],
      );

      if (resolvedEntries.length > 0) {
        await tx.query(
          `INSERT INTO purchase_order_items (
            id, po_id, sku_id, sku_code, product_id, product_name,
            ordered_qty, received_qty, received_accepted_qty, rejected_defect_qty, unit_cost_vnd
          )
          SELECT u.id, $1::uuid, u.sku_id, u.sku_code, u.product_id, u.product_name,
                 u.received_qty, u.received_qty, u.accepted_qty, u.rejected_qty, u.unit_cost_vnd
          FROM unnest(
            $2::uuid[], $3::uuid[], $4::text[], $5::uuid[], $6::text[],
            $7::int[], $8::int[], $9::int[], $10::bigint[]
          ) AS u(id, sku_id, sku_code, product_id, product_name, received_qty, accepted_qty, rejected_qty, unit_cost_vnd)`,
          [
            poId,
            resolvedEntries.map((e) => e.poItemId),
            resolvedEntries.map((e) => e.skuId),
            resolvedEntries.map((e) => e.skuCode),
            resolvedEntries.map((e) => e.productId),
            resolvedEntries.map((e) => e.raw.productName?.trim() || null),
            resolvedEntries.map((e) => e.receivedQty),
            resolvedEntries.map((e) => e.raw.acceptedQty),
            resolvedEntries.map((e) => e.raw.rejectedDefectQty),
            resolvedEntries.map((e) => e.unitCostVnd),
          ],
        );
      }

      // 2. Insert Goods Receipt + Landed Cost Allocation
      await tx.query(
        `INSERT INTO goods_receipts (
          id, grn_number, po_id, warehouse_id, inspected_by, notes,
          freight_cost_vnd, import_duty_vnd, packaging_cost_vnd, other_landed_cost_vnd,
          carrier_receipt_photo_url, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())`,
        [
          grnId,
          grnNumber,
          poId,
          warehouse.id,
          opts.actorId ?? 'admin-warehouse',
          input.note?.trim() || null,
          freightCostVnd,
          importDutyVnd,
          packagingCostVnd,
          otherLandedCostVnd,
          input.carrierReceiptPhotoUrl?.trim() || null,
        ],
      );

      const landedAllocations = allocateGrnLandedCosts(
        resolvedEntries.map((entry, idx) => ({
          key: `${idx}:${entry.poItemId}`,
          acceptedQty: entry.raw.acceptedQty,
          poUnitCostVnd: entry.unitCostVnd,
        })),
        totalLandedCostVnd,
      );

      const {
        totalAcceptedQty,
        totalRejectedQty,
        payableAmountVnd,
        replenishedSkus,
      } = await this.applyGrnInboundLinesBatch(tx, {
        grnId,
        grnNumber,
        supplierId: supplier.id,
        warehouse,
        nowIso,
        actorId: opts.actorId ?? null,
        correlationId: opts.correlationId,
        traceparent: opts.traceparent,
        updatePoItems: false,
        includeLandedUnitCostOnGrnItem: true,
        lines: resolvedEntries.map((entry, idx) => {
          const alloc = landedAllocations.get(`${idx}:${entry.poItemId}`)!;
          return {
            poItemId: entry.poItemId,
            skuId: entry.skuId,
            skuCode: entry.skuCode,
            productId: entry.productId,
            receivedQty: entry.receivedQty,
            acceptedQty: entry.raw.acceptedQty,
            rejectedDefectQty: entry.raw.rejectedDefectQty,
            batchCode: entry.batchCode,
            defectReasonCode: entry.raw.defectReasonCode?.trim() || null,
            qcPhotos: Array.isArray(entry.raw.qcPhotos) ? entry.raw.qcPhotos : [],
            poUnitCostVnd: entry.unitCostVnd,
            effectiveUnitCostVnd: alloc.effectiveUnitCostVnd,
            note: `Quick Direct GRN ${grnNumber} (PO ${poNumber}) lô ${entry.batchCode}: đạt ${entry.raw.acceptedQty}, lỗi ${entry.raw.rejectedDefectQty}, giá vốn ${alloc.effectiveUnitCostVnd}đ`,
          };
        }),
      });

      const grnItemsDto: CreateGoodsReceiptDTO['items'] = resolvedEntries.map((entry) => ({
        poItemId: entry.poItemId,
        skuId: entry.skuId,
        receivedQty: entry.receivedQty,
        acceptedQty: entry.raw.acceptedQty,
        rejectedDefectQty: entry.raw.rejectedDefectQty,
        batchCode: entry.batchCode,
        defectReasonCode: entry.raw.defectReasonCode ?? null,
        qcPhotos: entry.raw.qcPhotos ?? [],
      }));

      // Recompute supplier defect_rate_pct
      const defectStatsRes = await tx.query<{
        total_received: number | string;
        total_rejected: number | string;
      }>(
        `SELECT COALESCE(SUM(gri.received_qty), 0)::bigint AS total_received,
                COALESCE(SUM(gri.rejected_defect_qty), 0)::bigint AS total_rejected
         FROM goods_receipt_items gri
         INNER JOIN goods_receipts gr ON gr.id = gri.grn_id
         INNER JOIN purchase_orders po ON po.id = gr.po_id
         WHERE po.supplier_id = $1`,
        [supplier.id],
      );
      const cumReceived = Number(defectStatsRes.rows[0]?.total_received ?? 0);
      const cumRejected = Number(defectStatsRes.rows[0]?.total_rejected ?? 0);
      if (cumReceived > 0) {
        await tx.query('UPDATE suppliers SET defect_rate_pct = $1, updated_at = NOW() WHERE id = $2', [
          Math.round((cumRejected / cumReceived) * 10_000) / 100,
          supplier.id,
        ]);
      }

      // 3. Create supplier_payables with deposit deduction
      const payableId = crypto.randomUUID();
      const termsDays = Math.max(0, Number(supplier.payment_terms_days ?? 7));
      const dueDate = formatDateYmd(new Date(Date.now() + termsDays * 86_400_000));
      const depositDeductedVnd = Math.min(depositPaidVnd, payableAmountVnd);
      const balanceDueVnd = Math.max(0, payableAmountVnd - depositDeductedVnd);
      const payableStatus: SupplierPayableStatusValue =
        balanceDueVnd === 0 && payableAmountVnd > 0
          ? SupplierPayableStatus.PAID
          : SupplierPayableStatus.PENDING_RECONCILE;

      await tx.query(
        `INSERT INTO supplier_payables (
          id, supplier_id, grn_id, po_id, amount_payable_vnd, status, due_date,
          deposit_deducted_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd, created_at
        ) VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, $8::bigint, 0, 0, $9::bigint, NOW())`,
        [
          payableId,
          supplier.id,
          grnId,
          poId,
          payableAmountVnd,
          payableStatus,
          dueDate,
          depositDeductedVnd,
          balanceDueVnd,
        ],
      );

      const primaryReplenished =
        replenishedSkus.find((s) => s.acceptedQty > 0) ?? replenishedSkus[0];
      await insertOutboxEvent(tx, {
        aggregateType: 'goods_receipt',
        aggregateId: grnId,
        eventType: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
        routingKey: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
        correlationId: opts.correlationId,
        traceparent: opts.traceparent ?? null,
        payload: {
          grnId,
          poId,
          warehouseId: warehouse.id,
          warehouseCode: warehouse.code,
          supplierId: supplier.id,
          source: 'QUICK_DIRECT_GRN',
          ...(primaryReplenished
            ? {
                skuId: primaryReplenished.skuId,
                productId: primaryReplenished.productId,
                skuCode: primaryReplenished.skuCode,
                sizeCode: primaryReplenished.sizeCode,
                availableQty: primaryReplenished.availableQty,
              }
            : {}),
          items: replenishedSkus.map((s) => ({
            skuId: s.skuId,
            productId: s.productId,
            skuCode: s.skuCode,
            sizeCode: s.sizeCode,
            receivedQty: Math.max(1, s.acceptedQty),
            availableQty: s.availableQty,
          })),
          replenishedAt: nowIso,
        },
      });

      const poRow = await this.fetchPurchaseOrderJoinedRow(poId, tx);
      if (!poRow) throw new Error('Failed to reload Quick Direct GRN PO');
      const purchaseOrder = await this.hydratePurchaseOrder(poRow, tx);

      const payableRowRes = await tx.query<SupplierPayableRow>(
        `SELECT sp.*, po.po_number, gr.grn_number, s.code AS supplier_code, s.name AS supplier_name, s.supplier_tax_type
         FROM supplier_payables sp
         LEFT JOIN purchase_orders po ON po.id = sp.po_id
         LEFT JOIN goods_receipts gr ON gr.id = sp.grn_id
         LEFT JOIN suppliers s ON s.id = sp.supplier_id
         WHERE sp.id = $1 LIMIT 1`,
        [payableId],
      );
      const payable = this.mapPayableRow(payableRowRes.rows[0]);

      const goodsReceipt: GoodsReceiptExtendedDto = {
        id: grnId,
        grnNumber,
        poId,
        poNumber,
        asnId: null,
        supplierId: supplier.id,
        warehouseCode: warehouse.code,
        receivedByUserId: opts.actorId ?? null,
        note: input.note?.trim() || null,
        carrierReceiptPhotoUrl: input.carrierReceiptPhotoUrl?.trim() || null,
        totalAcceptedQty,
        totalRejectedQty,
        freightCostVnd,
        importDutyVnd,
        packagingCostVnd,
        otherLandedCostVnd,
        payableId,
        payableAmountVnd,
        poStatus: PurchaseOrderStatus.COMPLETED,
        items: grnItemsDto,
        createdAt: nowIso,
      };

      return { purchaseOrder, goodsReceipt, payable, replenishedSkus };
    });

    this.rabbitmq.notifyOutboxNewEvent?.();
    const skuIds = [...new Set(txOutcome.replenishedSkus.map((s) => s.skuId))];
    const totalAvailMap = await this.syncRedisAvailableFromDb(skuIds);
    const enrichedItems = txOutcome.replenishedSkus.map((s) => ({
      skuId: s.skuId,
      skuCode: s.skuCode,
      productId: s.productId,
      sizeCode: s.sizeCode,
      receivedQty: Math.max(1, s.acceptedQty),
      availableQty: totalAvailMap.get(s.skuId) ?? s.availableQty,
    }));
    await this.notifyCatalogStockReplenished(enrichedItems, opts.correlationId, opts.traceparent);

    // Stage 8: Non-blocking notify-review Back-in-Stock trigger for accepted Quick Direct GRN stock
    const positiveReplenished = enrichedItems.filter(
      (_, idx) => (txOutcome.replenishedSkus[idx]?.acceptedQty ?? 0) > 0,
    );
    if (positiveReplenished.length > 0) {
      void this.notifyNotifyReviewStockReplenished(
        {
          grnId: txOutcome.goodsReceipt.id,
          warehouseCode: txOutcome.goodsReceipt.warehouseCode,
          source: 'QUICK_DIRECT_GRN',
          items: positiveReplenished,
        },
        opts.correlationId,
        opts.traceparent,
      );
    }

    return {
      purchaseOrder: txOutcome.purchaseOrder,
      goodsReceipt: txOutcome.goodsReceipt,
      payable: txOutcome.payable,
    };
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  private async fetchPurchaseOrderJoinedRow(
    idOrNumber: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<PurchaseOrderJoinedRow | null> {
    const runner = executor ?? this.db;
    const isUuid = isValidUuid(idOrNumber);
    const whereClause = isUuid ? 'po.id = $1' : 'po.po_number = $1';
    const lockClause = forUpdate ? 'FOR UPDATE OF po' : '';

    const res = await runner.query<PurchaseOrderJoinedRow>(
      `SELECT po.*,
              s.code AS supplier_code,
              s.name AS supplier_name,
              s.contact_email AS supplier_email,
              s.supplier_tax_type,
              s.zalo_phone AS supplier_zalo_phone,
              s.address AS supplier_address,
              w.code AS warehouse_code,
              w.name AS warehouse_name,
              w.address AS warehouse_address
       FROM purchase_orders po
       INNER JOIN suppliers s ON s.id = po.supplier_id
       INNER JOIN warehouses w ON w.id = po.warehouse_id
       WHERE ${whereClause}
       LIMIT 1
       ${lockClause}`,
      [idOrNumber],
    );
    return res.rows[0] ?? null;
  }

  private async hydratePurchaseOrder(
    row: PurchaseOrderJoinedRow,
    executor?: AtelierDbExecutor,
  ): Promise<PurchaseOrderExtendedDto> {
    const runner = executor ?? this.db;
    const itemsRes = await runner.query<PurchaseOrderItemRow>(
      'SELECT * FROM purchase_order_items WHERE po_id = $1 ORDER BY sku_code ASC',
      [row.id],
    );

    const items: PurchaseOrderItemDTO[] = itemsRes.rows.map((it) => {
      const unitCostVnd = Number(it.unit_cost_vnd);
      const orderedQty = Number(it.ordered_qty);
      return {
        id: it.id,
        poId: it.po_id,
        skuId: it.sku_id,
        skuCode: it.sku_code,
        productName: it.product_name,
        orderedQty,
        receivedQty: Number(it.received_qty),
        acceptedQty: Number(it.received_accepted_qty),
        rejectedDefectQty: Number(it.rejected_defect_qty),
        unitCostVnd,
        lineCostVnd: orderedQty * unitCostVnd,
      };
    });

    const totalOrderedQty = items.reduce((sum, it) => sum + it.orderedQty, 0);
    const totalReceivedQty = items.reduce((sum, it) => sum + it.receivedQty, 0);
    const totalAmountVnd = Number(row.total_amount_vnd);

    return {
      id: row.id,
      poNumber: row.po_number,
      supplierId: row.supplier_id,
      supplierCode: row.supplier_code,
      supplierName: row.supplier_name,
      supplierTaxType:
        (row.supplier_tax_type as SupplierTaxTypeValue | undefined) ??
        SupplierTaxType.HOUSEHOLD_WORKSHOP,
      warehouseCode: row.warehouse_code,
      inboundMode: (row.inbound_mode as InboundModeValue | undefined) ?? InboundMode.PLANNED_PO,
      rfqId: row.rfq_id ?? null,
      revisionNo: Number(row.revision_no ?? 1),
      paymentTermCode: (row.payment_term_code as PurchaseOrderExtendedDto['paymentTermCode']) ?? 'NET_30',
      depositPaidVnd: Number(row.deposit_paid_vnd ?? 0),
      carrierTrackingNote: row.carrier_tracking_note ?? null,
      zaloConfirmProofUrl: row.zalo_confirm_proof_url ?? null,
      status: row.status,
      canonicalStatus: normalizeCanonicalPoStatus(row.status),
      createdSource: row.created_source,
      requiresHumanApproval: row.status === PurchaseOrderStatus.NHAP_AI,
      expectedDeliveryDate: row.expected_delivery_date,
      confirmedDeliveryDate: row.confirmed_delivery_date,
      rationale: row.rationale,
      supplierNote: row.supplier_note,
      notes: row.notes,
      totalOrderedQty,
      totalReceivedQty,
      totalCostVnd: totalAmountVnd,
      totalAmountVnd,
      approvedByUserId: row.approved_by,
      approvedAt: row.approved_at ? toIso(row.approved_at) : null,
      confirmedBySupplierUserId: row.confirmed_by,
      confirmedAt: row.confirmed_at ? toIso(row.confirmed_at) : null,
      cancelReason: row.cancel_reason ?? null,
      cancelledBy: row.cancelled_by ?? null,
      cancelledAt: row.cancelled_at ? toIso(row.cancelled_at) : null,
      supplierRejectionReason: row.supplier_rejection_reason ?? null,
      proposedDeliveryDate: row.proposed_delivery_date ?? null,
      rejectedBy: row.rejected_by ?? null,
      rejectedAt: row.rejected_at ? toIso(row.rejected_at) : null,
      items,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapSupplierRow(row: SupplierRow): SupplierExtendedDto {
    const isActive =
      row.is_active !== undefined && row.is_active !== null
        ? Boolean(row.is_active)
        : row.status === SupplierStatus.ACTIVE;
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      supplierTaxType:
        (row.supplier_tax_type as SupplierTaxTypeValue | undefined) ??
        SupplierTaxType.HOUSEHOLD_WORKSHOP,
      legalName: row.legal_name ?? null,
      taxCode: row.tax_code ?? null,
      zaloPhone: row.zalo_phone ?? row.contact_phone ?? null,
      ...(row.kyc_status ? { kycStatus: row.kyc_status as SupplierExtendedDto['kycStatus'] } : {}),
      bankBin: row.bank_bin ?? null,
      bankName: row.bank_name ?? null,
      bankBranch: row.bank_branch ?? null,
      bankAccountNo: row.bank_account_no ?? null,
      bankAccountHolder: row.bank_account_holder ?? null,
      contractNo: row.contract_no ?? null,
      contractValidFrom: row.contract_valid_from ?? null,
      contractValidUntil: row.contract_valid_until ?? null,
      ...(row.payment_term_code
        ? { paymentTermCode: row.payment_term_code as SupplierExtendedDto['paymentTermCode'] }
        : {}),
      ...(row.otif_target_pct !== undefined && row.otif_target_pct !== null
        ? { otifTargetPct: Number(row.otif_target_pct) }
        : {}),
      ...(row.sla_tier ? { slaTier: row.sla_tier as SupplierExtendedDto['slaTier'] } : {}),
      contactName: row.contact_name ?? null,
      contactEmail: row.contact_email,
      contactPhone: row.contact_phone ?? null,
      address: row.address ?? null,
      leadTimeDays: Number(row.lead_time_days),
      paymentTermsDays: Number(row.payment_terms_days ?? 30),
      defectRatePct: Number(row.defect_rate_pct),
      status: row.status,
      isActive,
      ...(row.created_at ? { createdAt: toIso(row.created_at) } : {}),
      ...(row.updated_at ? { updatedAt: toIso(row.updated_at) } : {}),
    };
  }

  private mapPayableRow(row: SupplierPayableRow): SupplierPayableExtendedDto {
    const bankRef = row.bank_reference ?? null;
    const total = Number(row.amount_payable_vnd);
    const depositDeducted = Number(row.deposit_deducted_vnd ?? 0);
    const debitOffset = Number(row.debit_offset_vnd ?? 0);
    const paidAmt =
      row.paid_amount_vnd !== undefined && row.paid_amount_vnd !== null
        ? Number(row.paid_amount_vnd)
        : row.status === SupplierPayableStatus.PAID
          ? Math.max(0, total - depositDeducted - debitOffset)
          : 0;
    const balanceDue =
      row.balance_due_vnd !== undefined && row.balance_due_vnd !== null
        ? Number(row.balance_due_vnd)
        : Math.max(0, total - depositDeducted - debitOffset - paidAmt);

    return {
      id: row.id,
      supplierId: row.supplier_id,
      ...(row.supplier_code ? { supplierCode: row.supplier_code } : {}),
      ...(row.supplier_name ? { supplierName: row.supplier_name } : {}),
      ...(row.supplier_tax_type
        ? { supplierTaxType: row.supplier_tax_type as SupplierTaxTypeValue }
        : {}),
      grnId: row.grn_id,
      grnNumber: row.grn_number ?? null,
      poId: row.po_id,
      poNumber: row.po_number ?? null,
      invoiceId: row.invoice_id ?? null,
      amountPayableVnd: total,
      depositDeductedVnd: depositDeducted,
      debitOffsetVnd: debitOffset,
      paidAmountVnd: paidAmt,
      balanceDueVnd: balanceDue,
      status: row.status,
      dueDate: row.due_date,
      bankReference: bankRef,
      paymentReference: bankRef,
      paidAt: row.paid_at ? toIso(row.paid_at) : null,
      paidBy: row.paid_by ?? null,
      settlementNote: row.settlement_note ?? null,
      createdAt: toIso(row.created_at),
    };
  }

  private async resolvePoItemsWithCostsBatch(
    tx: AtelierDbExecutor,
    supplierId: string,
    items: ReadonlyArray<{
      skuId: string;
      skuCode?: string;
      productId?: string;
      qty: number;
      unitCostVnd: number;
    }>,
  ): Promise<Array<{ skuId: string; skuCode: string; productId: string; unitCostVnd: number }>> {
    if (items.length === 0) return [];

    const uuidRefs: string[] = [];
    const upperCodeRefs: string[] = [];
    for (const item of items) {
      const trimmed = item.skuId.trim();
      if (isValidUuid(trimmed)) uuidRefs.push(trimmed);
      else upperCodeRefs.push((item.skuCode?.trim() || trimmed).toUpperCase());
    }

    const byId = new Map<string, { sku_id: string; sku_code: string | null; product_id: string }>();
    const byUpperCode = new Map<
      string,
      { sku_id: string; sku_code: string | null; product_id: string }
    >();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (uuidRefs.length > 0) {
      params.push(Array.from(new Set(uuidRefs)));
      clauses.push(`sku_id = ANY($${params.length}::uuid[])`);
    }
    if (upperCodeRefs.length > 0) {
      params.push(Array.from(new Set(upperCodeRefs)));
      clauses.push(`UPPER(sku_code) = ANY($${params.length}::text[])`);
    }
    if (clauses.length > 0) {
      const metaRes = await tx.query<{
        sku_id: string;
        sku_code: string | null;
        product_id: string;
      }>(
        `SELECT sku_id, sku_code, product_id FROM stock_levels WHERE ${clauses.join(' OR ')}`,
        params,
      );
      for (const row of metaRes.rows) {
        if (!byId.has(row.sku_id)) byId.set(row.sku_id, row);
        if (row.sku_code && !byUpperCode.has(row.sku_code.toUpperCase())) {
          byUpperCode.set(row.sku_code.toUpperCase(), row);
        }
      }
    }

    const prelimMeta = items.map((item) => {
      const trimmed = item.skuId.trim();
      const explicitProductId =
        item.productId?.trim() && isValidUuid(item.productId.trim())
          ? item.productId.trim()
          : undefined;
      if (isValidUuid(trimmed)) {
        const hit = byId.get(trimmed);
        return hit
          ? {
              skuId: hit.sku_id,
              skuCode: item.skuCode?.trim() || hit.sku_code || trimmed.slice(0, 12).toUpperCase(),
              realProductId: hit.product_id?.trim() || explicitProductId || null,
            }
          : {
              skuId: trimmed,
              skuCode: item.skuCode?.trim() || trimmed.slice(0, 12).toUpperCase(),
              realProductId: explicitProductId ?? null,
            };
      }
      const lookupCode = item.skuCode?.trim() || trimmed;
      const hit = byUpperCode.get(lookupCode.toUpperCase());
      if (hit) {
        return {
          skuId: hit.sku_id,
          skuCode: hit.sku_code || lookupCode,
          realProductId: hit.product_id?.trim() || explicitProductId || null,
        };
      }
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Không tìm thấy SKU "${item.skuId}" trong danh mục tồn kho.`,
      );
    });

    const allSkuIds = Array.from(new Set(prelimMeta.map((m) => m.skuId)));
    const zeroCostSkuIds = Array.from(
      new Set(
        prelimMeta
          .filter((_, idx) => Math.max(0, Math.round(items[idx]!.unitCostVnd)) === 0)
          .map((m) => m.skuId),
      ),
    );
    const catalogBySku = new Map<
      string,
      { id: string; baseCost: number; productId: string | null }
    >();
    const tiersByCatId = new Map<
      string,
      Array<{ minQty: number; maxQty: number | null; unitCostVnd: number }>
    >();
    const wacBySku = new Map<string, number>();

    const [catRes, wacRes] = await Promise.all([
      allSkuIds.length > 0
        ? tx.query<{
            id: string;
            sku_id: string;
            product_id: string | null;
            base_unit_cost_vnd: number | string;
          }>(
            `SELECT id, sku_id, product_id, base_unit_cost_vnd
             FROM supplier_sku_catalog
             WHERE supplier_id = $1 AND sku_id = ANY($2::uuid[]) AND is_active = TRUE`,
            [supplierId, allSkuIds],
          )
        : Promise.resolve({
            rows: [] as Array<{
              id: string;
              sku_id: string;
              product_id: string | null;
              base_unit_cost_vnd: number | string;
            }>,
          }),
      zeroCostSkuIds.length > 0
        ? tx.query<{ sku_id: string; weighted_avg_cost_vnd: number | string }>(
            `SELECT sku_id, weighted_avg_cost_vnd
             FROM sku_valuations
             WHERE sku_id = ANY($1::uuid[]) AND weighted_avg_cost_vnd > 0
             ORDER BY updated_at DESC`,
            [zeroCostSkuIds],
          )
        : Promise.resolve({
            rows: [] as Array<{ sku_id: string; weighted_avg_cost_vnd: number | string }>,
          }),
    ]);
    for (const r of catRes.rows) {
      if (!catalogBySku.has(r.sku_id)) {
        catalogBySku.set(r.sku_id, {
          id: r.id,
          baseCost: Math.max(0, Number(r.base_unit_cost_vnd)),
          productId: r.product_id?.trim() || null,
        });
      }
    }
    for (const r of wacRes.rows) {
      if (!wacBySku.has(r.sku_id)) {
        wacBySku.set(r.sku_id, Math.max(0, Number(r.weighted_avg_cost_vnd ?? 0)));
      }
    }

    if (zeroCostSkuIds.length > 0) {
      const zeroCostSet = new Set(zeroCostSkuIds);
      const catIds = Array.from(
        new Set(
          catRes.rows
            .filter((r) => zeroCostSet.has(r.sku_id))
            .map((r) => r.id),
        ),
      );
      if (catIds.length > 0) {
        const tierRes = await tx.query<{
          catalog_item_id: string;
          min_qty: number | string;
          max_qty: number | string | null;
          unit_cost_vnd: number | string;
        }>(
          `SELECT catalog_item_id, min_qty, max_qty, unit_cost_vnd
           FROM supplier_price_tiers
           WHERE catalog_item_id = ANY($1::uuid[])
           ORDER BY min_qty DESC`,
          [catIds],
        );
        for (const t of tierRes.rows) {
          const list = tiersByCatId.get(t.catalog_item_id) ?? [];
          list.push({
            minQty: Number(t.min_qty),
            maxQty: t.max_qty === null ? null : Number(t.max_qty),
            unitCostVnd: Math.max(0, Number(t.unit_cost_vnd)),
          });
          tiersByCatId.set(t.catalog_item_id, list);
        }
      }
    }

    const resolvedMeta = prelimMeta.map((m) => {
      const realProductId = m.realProductId || catalogBySku.get(m.skuId)?.productId || null;
      return {
        skuId: m.skuId,
        skuCode: m.skuCode,
        productId: realProductId || m.skuId,
        realProductId,
      };
    });

    // Aggregate combined model quantity across all sizes/colors sharing a genuine productId
    const totalQtyByProductId = new Map<string, number>();
    for (let idx = 0; idx < resolvedMeta.length; idx += 1) {
      const modelPid = resolvedMeta[idx]!.realProductId;
      if (!modelPid) continue;
      const lineQty = Math.max(0, Math.trunc(items[idx]!.qty));
      totalQtyByProductId.set(modelPid, (totalQtyByProductId.get(modelPid) ?? 0) + lineQty);
    }

    return resolvedMeta.map((meta, idx) => {
      let unitCostVnd = Math.max(0, Math.round(items[idx]!.unitCostVnd));
      if (unitCostVnd === 0) {
        const cat = catalogBySku.get(meta.skuId);
        if (cat) {
          const safeItemQty = Math.max(1, Math.trunc(items[idx]!.qty));
          const effectiveTierQty = Math.max(
            safeItemQty,
            meta.realProductId
              ? (totalQtyByProductId.get(meta.realProductId) ?? safeItemQty)
              : safeItemQty,
          );
          const tier = (tiersByCatId.get(cat.id) ?? []).find(
            (t) =>
              t.minQty <= effectiveTierQty &&
              (t.maxQty === null || t.maxQty >= effectiveTierQty),
          );
          unitCostVnd = tier ? tier.unitCostVnd : cat.baseCost;
        } else {
          unitCostVnd = wacBySku.get(meta.skuId) ?? 0;
        }
      }
      return {
        skuId: meta.skuId,
        skuCode: meta.skuCode,
        productId: meta.productId,
        unitCostVnd,
      };
    });
  }

  /**
   * Batched GRN inbound executor shared by `createGoodsReceipt` and `createQuickDirectGrn`.
   * Preserves deterministic `sku_id ASC` FOR UPDATE lock order and exact sequential moving WAC.
   */
  private async applyGrnInboundLinesBatch(
    tx: AtelierDbExecutor,
    params: {
      grnId: string;
      grnNumber: string;
      supplierId: string;
      warehouse: WarehouseRow;
      nowIso: string;
      actorId: string | null;
      correlationId: string;
      traceparent?: string;
      updatePoItems: boolean;
      includeLandedUnitCostOnGrnItem: boolean;
      lines: ReadonlyArray<{
        poItemId: string;
        skuId: string;
        skuCode: string;
        productId: string;
        receivedQty: number;
        acceptedQty: number;
        rejectedDefectQty: number;
        batchCode: string;
        defectReasonCode: string | null;
        qcPhotos: string[];
        poUnitCostVnd: number;
        effectiveUnitCostVnd: number;
        note: string;
      }>;
    },
  ): Promise<{
    totalAcceptedQty: number;
    totalRejectedQty: number;
    payableAmountVnd: number;
    replenishedSkus: Array<{
      skuId: string;
      skuCode: string;
      productId: string;
      sizeCode: string;
      acceptedQty: number;
      availableQty: number;
    }>;
  }> {
    const {
      grnId,
      grnNumber,
      supplierId,
      warehouse,
      nowIso,
      actorId,
      correlationId,
      traceparent,
      updatePoItems,
      includeLandedUnitCostOnGrnItem,
      lines,
    } = params;

    if (lines.length === 0) {
      return { totalAcceptedQty: 0, totalRejectedQty: 0, payableAmountVnd: 0, replenishedSkus: [] };
    }

    const sortedUniqueSkuIds = Array.from(new Set(lines.map((l) => l.skuId))).sort((a, b) =>
      a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : a < b ? -1 : a > b ? 1 : 0,
    );

    // 1. Pre-lock existing stock_levels & sku_valuations in deterministic sku_id ASC order
    const lockedStockRes = await tx.query<{
      sku_id: string;
      available_qty: number | string;
      reserved_qty: number | string;
      committed_qty: number | string;
    }>(
      `SELECT sku_id, available_qty, reserved_qty, committed_qty
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = $2
       ORDER BY sku_id ASC
       FOR UPDATE`,
      [sortedUniqueSkuIds, warehouse.id],
    );
    const lockedValRes = await tx.query<{
      sku_id: string;
      on_hand_qty: number | string;
      weighted_avg_cost_vnd: number | string;
      total_inventory_value_vnd: number | string;
    }>(
      `SELECT sku_id, on_hand_qty, weighted_avg_cost_vnd, total_inventory_value_vnd
       FROM sku_valuations
       WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = $2
       ORDER BY sku_id ASC
       FOR UPDATE`,
      [sortedUniqueSkuIds, warehouse.id],
    );

    // Pre-fetch cross-warehouse totals (excluding current warehouse) for exact global WAC & availability outbox events
    const [otherWhValRes, otherWhAvailRes] = await Promise.all([
      tx.query<{
        sku_id: string;
        other_on_hand: number | string;
        other_total_value: number | string;
      }>(
        `SELECT sku_id,
                COALESCE(SUM(on_hand_qty), 0)::int AS other_on_hand,
                COALESCE(SUM(total_inventory_value_vnd), 0)::bigint AS other_total_value
         FROM sku_valuations
         WHERE sku_id = ANY($1::uuid[]) AND warehouse_id <> $2
         GROUP BY sku_id`,
        [sortedUniqueSkuIds, warehouse.id],
      ),
      tx.query<{ sku_id: string; other_avail: number | string }>(
        `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS other_avail
         FROM stock_levels
         WHERE sku_id = ANY($1::uuid[]) AND warehouse_id <> $2
         GROUP BY sku_id`,
        [sortedUniqueSkuIds, warehouse.id],
      ),
    ]);

    const stockStateBySku = new Map<
      string,
      { availableQty: number; reservedQty: number; committedQty: number }
    >();
    for (const r of lockedStockRes.rows) {
      stockStateBySku.set(r.sku_id, {
        availableQty: Number(r.available_qty),
        reservedQty: Number(r.reserved_qty),
        committedQty: Number(r.committed_qty),
      });
    }
    const valStateBySku = new Map<
      string,
      { onHandQty: number; wac: number; totalValue: number }
    >();
    for (const r of lockedValRes.rows) {
      valStateBySku.set(r.sku_id, {
        onHandQty: Number(r.on_hand_qty),
        wac: Number(r.weighted_avg_cost_vnd),
        totalValue: Number(r.total_inventory_value_vnd),
      });
    }
    const otherWhValBySku = new Map(
      otherWhValRes.rows.map((r) => [
        r.sku_id,
        { onHand: Number(r.other_on_hand), totalValue: Number(r.other_total_value) },
      ]),
    );
    const otherWhAvailBySku = new Map(
      otherWhAvailRes.rows.map((r) => [r.sku_id, Number(r.other_avail)]),
    );

    const grnItemRows: Array<{
      id: string;
      poItemId: string;
      skuId: string;
      receivedQty: number;
      acceptedQty: number;
      rejectedDefectQty: number;
      batchCode: string;
      defectReasonCode: string | null;
      qcPhotosJson: string;
      landedUnitCostVnd: number;
    }> = [];
    const stockUpsertAgg = new Map<
      string,
      { skuId: string; productId: string; skuCode: string; acceptedQty: number; rejectedQty: number }
    >();
    const valUpsertFinal = new Map<
      string,
      { skuId: string; onHandQty: number; wac: number; totalValue: number; lastGrnUnitCostVnd: number }
    >();
    const costLotRows: Array<{
      lotId: string;
      skuId: string;
      grnItemId: string;
      batchCode: string;
      qty: number;
      unitCostVnd: number;
    }> = [];
    const ledgerRows: Array<{
      skuId: string;
      acceptedQty: number;
      rejectedDefectQty: number;
      newAvail: number;
      prevAvailable: number;
      effectiveUnitCostVnd: number;
      inboundTotalValueVnd: number;
      newWacVnd: number;
      batchCode: string;
      note: string;
    }> = [];
    const poItemUpdateAgg = new Map<
      string,
      { poItemId: string; receivedQty: number; acceptedQty: number; rejectedDefectQty: number }
    >();
    const pendingOutbox: Array<Parameters<typeof insertOutboxEvent>[1]> = [];
    const replenishedSkus: Array<{
      skuId: string;
      skuCode: string;
      productId: string;
      sizeCode: string;
      acceptedQty: number;
      availableQty: number;
    }> = [];

    let totalAcceptedQty = 0;
    let totalRejectedQty = 0;
    let payableAmountVnd = 0;

    for (const line of lines) {
      const grnItemId = crypto.randomUUID();
      grnItemRows.push({
        id: grnItemId,
        poItemId: line.poItemId,
        skuId: line.skuId,
        receivedQty: line.receivedQty,
        acceptedQty: line.acceptedQty,
        rejectedDefectQty: line.rejectedDefectQty,
        batchCode: line.batchCode,
        defectReasonCode: line.defectReasonCode,
        qcPhotosJson: JSON.stringify(line.qcPhotos),
        landedUnitCostVnd: line.effectiveUnitCostVnd,
      });

      const stockState = stockStateBySku.get(line.skuId) ?? {
        availableQty: 0,
        reservedQty: 0,
        committedQty: 0,
      };
      const prevAvailable = stockState.availableQty;
      const prevOnHandFromStock =
        prevAvailable + stockState.reservedQty + stockState.committedQty;

      const existingVal = valStateBySku.get(line.skuId) ?? null;
      const onHandOld = existingVal ? existingVal.onHandQty : prevOnHandFromStock;
      const wacOld = existingVal
        ? existingVal.wac
        : prevOnHandFromStock > 0
          ? line.poUnitCostVnd
          : 0;
      const totalValueOld = existingVal ? existingVal.totalValue : onHandOld * wacOld;

      const newAvail = prevAvailable + line.acceptedQty;
      stockState.availableQty = newAvail;
      stockStateBySku.set(line.skuId, stockState);

      const prevStockAgg = stockUpsertAgg.get(line.skuId);
      if (prevStockAgg) {
        prevStockAgg.acceptedQty += line.acceptedQty;
        prevStockAgg.rejectedQty += line.rejectedDefectQty;
      } else {
        stockUpsertAgg.set(line.skuId, {
          skuId: line.skuId,
          productId: line.productId,
          skuCode: line.skuCode,
          acceptedQty: line.acceptedQty,
          rejectedQty: line.rejectedDefectQty,
        });
      }

      const wacCalc = computeMovingWacInbound({
        onHandOld,
        wacOld,
        totalValueOld,
        inboundQty: line.acceptedQty,
        effectiveUnitCostVnd: line.effectiveUnitCostVnd,
      });

      if (line.acceptedQty > 0) {
        valStateBySku.set(line.skuId, {
          onHandQty: wacCalc.newOnHandQty,
          wac: wacCalc.newWeightedAvgCostVnd,
          totalValue: wacCalc.newTotalValueVnd,
        });
        valUpsertFinal.set(line.skuId, {
          skuId: line.skuId,
          onHandQty: wacCalc.newOnHandQty,
          wac: wacCalc.newWeightedAvgCostVnd,
          totalValue: wacCalc.newTotalValueVnd,
          lastGrnUnitCostVnd: line.effectiveUnitCostVnd,
        });
        costLotRows.push({
          lotId: crypto.randomUUID(),
          skuId: line.skuId,
          grnItemId,
          batchCode: line.batchCode,
          qty: line.acceptedQty,
          unitCostVnd: line.effectiveUnitCostVnd,
        });
      }

      ledgerRows.push({
        skuId: line.skuId,
        acceptedQty: line.acceptedQty,
        rejectedDefectQty: line.rejectedDefectQty,
        newAvail,
        prevAvailable,
        effectiveUnitCostVnd: line.effectiveUnitCostVnd,
        inboundTotalValueVnd: wacCalc.inboundTotalValueVnd,
        newWacVnd: wacCalc.newWeightedAvgCostVnd,
        batchCode: line.batchCode,
        note: line.note,
      });

      if (updatePoItems) {
        const prevPo = poItemUpdateAgg.get(line.poItemId);
        if (prevPo) {
          prevPo.receivedQty += line.receivedQty;
          prevPo.acceptedQty += line.acceptedQty;
          prevPo.rejectedDefectQty += line.rejectedDefectQty;
        } else {
          poItemUpdateAgg.set(line.poItemId, {
            poItemId: line.poItemId,
            receivedQty: line.receivedQty,
            acceptedQty: line.acceptedQty,
            rejectedDefectQty: line.rejectedDefectQty,
          });
        }
      }

      if (line.acceptedQty > 0) {
        const otherVal = otherWhValBySku.get(line.skuId) ?? { onHand: 0, totalValue: 0 };
        const globalOnHand = otherVal.onHand + wacCalc.newOnHandQty;
        const globalTotalValue = otherVal.totalValue + wacCalc.newTotalValueVnd;
        const globalWac =
          globalOnHand > 0
            ? Math.round(globalTotalValue / globalOnHand)
            : wacCalc.newWeightedAvgCostVnd;

        pendingOutbox.push({
          aggregateType: 'sku_valuation',
          aggregateId: line.skuId,
          eventType: EVENT_NAMES.INVENTORY_WAC_UPDATED,
          routingKey: EVENT_NAMES.INVENTORY_WAC_UPDATED,
          correlationId,
          traceparent: traceparent ?? null,
          payload: {
            skuId: line.skuId,
            skuCode: line.skuCode,
            warehouseId: warehouse.id,
            warehouseCode: warehouse.code,
            previousWacVnd: wacOld,
            weightedAvgCostVnd: globalWac,
            onHandQty: globalOnHand,
            totalInventoryValueVnd: globalTotalValue,
            lastGrnUnitCostVnd: line.effectiveUnitCostVnd,
            sourceGrnId: grnId,
            updatedAt: nowIso,
          },
        });

        const otherAvail = otherWhAvailBySku.get(line.skuId) ?? 0;
        const prevTotalAvailable = otherAvail + prevAvailable;
        const totalAvailable = otherAvail + newAvail;
        const safetyThreshold = 5;
        const crossedOutToIn = prevAvailable === 0 && totalAvailable > 0;
        const crossedLowToIn =
          prevTotalAvailable <= safetyThreshold && totalAvailable > safetyThreshold;
        if (crossedOutToIn || crossedLowToIn) {
          pendingOutbox.push({
            aggregateType: 'stock_level',
            aggregateId: line.skuId,
            eventType: EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
            routingKey: EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
            correlationId,
            traceparent: traceparent ?? null,
            payload: {
              skuId: line.skuId,
              skuCode: line.skuCode,
              warehouseId: warehouse.id,
              availableQty: totalAvailable,
              previousAvailableQty: prevTotalAvailable,
              safetyThreshold,
              inStock: totalAvailable > 0,
              lowStock: totalAvailable > 0 && totalAvailable <= safetyThreshold,
              occurredAt: nowIso,
            },
          });
        }
      }

      totalAcceptedQty += line.acceptedQty;
      totalRejectedQty += line.rejectedDefectQty;
      payableAmountVnd += line.acceptedQty * line.poUnitCostVnd;
      replenishedSkus.push({
        skuId: line.skuId,
        skuCode: line.skuCode,
        productId: line.productId,
        sizeCode: extractSizeCodeFromSku(line.skuCode),
        acceptedQty: line.acceptedQty,
        availableQty: newAvail,
      });
    }

    // 2. Flush all batched SQL writes in one pass
    await tx.query(
      includeLandedUnitCostOnGrnItem
        ? `INSERT INTO goods_receipt_items (
            id, grn_id, po_item_id, sku_id, received_qty, accepted_qty, rejected_defect_qty,
            batch_code, defect_reason_code, qc_photos_jsonb, landed_unit_cost_vnd
          )
          SELECT u.id, $1::uuid, u.po_item_id, u.sku_id, u.received_qty, u.accepted_qty, u.rejected_defect_qty,
                 u.batch_code, u.defect_reason_code, u.qc_photos::jsonb, u.landed_unit_cost_vnd
          FROM unnest(
            $2::uuid[], $3::uuid[], $4::uuid[], $5::int[], $6::int[], $7::int[],
            $8::text[], $9::text[], $10::text[], $11::bigint[]
          ) AS u(id, po_item_id, sku_id, received_qty, accepted_qty, rejected_defect_qty, batch_code, defect_reason_code, qc_photos, landed_unit_cost_vnd)`
        : `INSERT INTO goods_receipt_items (
            id, grn_id, po_item_id, sku_id, received_qty, accepted_qty, rejected_defect_qty,
            batch_code, defect_reason_code, qc_photos_jsonb
          )
          SELECT u.id, $1::uuid, u.po_item_id, u.sku_id, u.received_qty, u.accepted_qty, u.rejected_defect_qty,
                 u.batch_code, u.defect_reason_code, u.qc_photos::jsonb
          FROM unnest(
            $2::uuid[], $3::uuid[], $4::uuid[], $5::int[], $6::int[], $7::int[],
            $8::text[], $9::text[], $10::text[]
          ) AS u(id, po_item_id, sku_id, received_qty, accepted_qty, rejected_defect_qty, batch_code, defect_reason_code, qc_photos)`,
      includeLandedUnitCostOnGrnItem
        ? [
            grnId,
            grnItemRows.map((r) => r.id),
            grnItemRows.map((r) => r.poItemId),
            grnItemRows.map((r) => r.skuId),
            grnItemRows.map((r) => r.receivedQty),
            grnItemRows.map((r) => r.acceptedQty),
            grnItemRows.map((r) => r.rejectedDefectQty),
            grnItemRows.map((r) => r.batchCode),
            grnItemRows.map((r) => r.defectReasonCode),
            grnItemRows.map((r) => r.qcPhotosJson),
            grnItemRows.map((r) => r.landedUnitCostVnd),
          ]
        : [
            grnId,
            grnItemRows.map((r) => r.id),
            grnItemRows.map((r) => r.poItemId),
            grnItemRows.map((r) => r.skuId),
            grnItemRows.map((r) => r.receivedQty),
            grnItemRows.map((r) => r.acceptedQty),
            grnItemRows.map((r) => r.rejectedDefectQty),
            grnItemRows.map((r) => r.batchCode),
            grnItemRows.map((r) => r.defectReasonCode),
            grnItemRows.map((r) => r.qcPhotosJson),
          ],
    );

    const stockRows = Array.from(stockUpsertAgg.values());
    if (stockRows.length > 0) {
      await tx.query(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        )
        SELECT u.sku_id, $1::uuid, u.product_id, u.sku_code,
               u.accepted_qty, 0, 0, u.rejected_qty, 3, 1, NOW()
        FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::int[], $6::int[])
          AS u(sku_id, product_id, sku_code, accepted_qty, rejected_qty)
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = stock_levels.available_qty + EXCLUDED.available_qty,
          damaged_qty = stock_levels.damaged_qty + EXCLUDED.damaged_qty,
          version = stock_levels.version + 1,
          updated_at = NOW()`,
        [
          warehouse.id,
          stockRows.map((r) => r.skuId),
          stockRows.map((r) => r.productId),
          stockRows.map((r) => r.skuCode),
          stockRows.map((r) => r.acceptedQty),
          stockRows.map((r) => r.rejectedQty),
        ],
      );
    }

    const valRows = Array.from(valUpsertFinal.values());
    if (valRows.length > 0) {
      await tx.query(
        `INSERT INTO sku_valuations (
          sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
          total_inventory_value_vnd, last_grn_unit_cost_vnd,
          first_inbound_at, last_inbound_at, updated_at
        )
        SELECT u.sku_id, $1::uuid, u.on_hand_qty, u.wac, u.total_value, u.last_cost, NOW(), NOW(), NOW()
        FROM unnest($2::uuid[], $3::int[], $4::bigint[], $5::bigint[], $6::bigint[])
          AS u(sku_id, on_hand_qty, wac, total_value, last_cost)
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          on_hand_qty = EXCLUDED.on_hand_qty,
          weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
          total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
          last_grn_unit_cost_vnd = EXCLUDED.last_grn_unit_cost_vnd,
          first_inbound_at = COALESCE(sku_valuations.first_inbound_at, EXCLUDED.first_inbound_at),
          last_inbound_at = NOW(),
          updated_at = NOW()`,
        [
          warehouse.id,
          valRows.map((r) => r.skuId),
          valRows.map((r) => r.onHandQty),
          valRows.map((r) => r.wac),
          valRows.map((r) => r.totalValue),
          valRows.map((r) => r.lastGrnUnitCostVnd),
        ],
      );
    }

    if (costLotRows.length > 0) {
      await tx.query(
        `INSERT INTO inventory_cost_lots (
          lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
          batch_code, received_at, initial_qty, remaining_qty,
          landed_unit_cost_vnd, created_at
        )
        SELECT u.lot_id, u.sku_id, $1::uuid, u.grn_item_id, $2::uuid,
               u.batch_code, NOW(), u.qty, u.qty, u.unit_cost_vnd, NOW()
        FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::text[], $7::int[], $8::bigint[])
          AS u(lot_id, sku_id, grn_item_id, batch_code, qty, unit_cost_vnd)`,
        [
          warehouse.id,
          supplierId,
          costLotRows.map((r) => r.lotId),
          costLotRows.map((r) => r.skuId),
          costLotRows.map((r) => r.grnItemId),
          costLotRows.map((r) => r.batchCode),
          costLotRows.map((r) => r.qty),
          costLotRows.map((r) => r.unitCostVnd),
        ],
      );
    }

    if (ledgerRows.length > 0) {
      await tx.query(
        `INSERT INTO inventory_ledger (
          id, sku_id, warehouse_id,
          delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
          balance_available_after, before_qty, after_qty,
          unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
          reason, reason_code, reference_type, reference_id, actor_id, note, created_at
        )
        SELECT u.id, u.sku_id, $1::uuid,
               u.accepted_qty, 0, 0, u.rejected_qty, 0,
               u.new_avail, u.prev_avail, u.new_avail,
               u.unit_cost, u.total_value, u.wac_after, u.batch_code,
               $2, $2, 'GOODS_RECEIPT', $3, $4, u.note, NOW()
        FROM unnest(
          $5::uuid[], $6::uuid[], $7::int[], $8::int[], $9::int[], $10::int[],
          $11::bigint[], $12::bigint[], $13::bigint[], $14::text[], $15::text[]
        ) AS u(id, sku_id, accepted_qty, rejected_qty, new_avail, prev_avail, unit_cost, total_value, wac_after, batch_code, note)`,
        [
          warehouse.id,
          InventoryLedgerReason.GRN_INBOUND,
          grnNumber,
          actorId,
          ledgerRows.map(() => crypto.randomUUID()),
          ledgerRows.map((r) => r.skuId),
          ledgerRows.map((r) => r.acceptedQty),
          ledgerRows.map((r) => r.rejectedDefectQty),
          ledgerRows.map((r) => r.newAvail),
          ledgerRows.map((r) => r.prevAvailable),
          ledgerRows.map((r) => r.effectiveUnitCostVnd),
          ledgerRows.map((r) => r.inboundTotalValueVnd),
          ledgerRows.map((r) => r.newWacVnd),
          ledgerRows.map((r) => r.batchCode),
          ledgerRows.map((r) => r.note),
        ],
      );
    }

    if (poItemUpdateAgg.size > 0) {
      const poRows = Array.from(poItemUpdateAgg.values());
      await tx.query(
        `UPDATE purchase_order_items poi
         SET received_qty = poi.received_qty + u.received_qty,
             received_accepted_qty = poi.received_accepted_qty + u.accepted_qty,
             rejected_defect_qty = poi.rejected_defect_qty + u.rejected_qty
         FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[])
           AS u(id, received_qty, accepted_qty, rejected_qty)
         WHERE poi.id = u.id`,
        [
          poRows.map((r) => r.poItemId),
          poRows.map((r) => r.receivedQty),
          poRows.map((r) => r.acceptedQty),
          poRows.map((r) => r.rejectedDefectQty),
        ],
      );
    }

    for (const ev of pendingOutbox) {
      await insertOutboxEvent(tx, ev);
    }

    return { totalAcceptedQty, totalRejectedQty, payableAmountVnd, replenishedSkus };
  }

  private async resolveCatalogTierUnitCost(
    tx: AtelierDbExecutor,
    supplierId: string,
    skuId: string,
    qty: number,
  ): Promise<number> {
    const catRes = await tx.query<{ id: string; base_unit_cost_vnd: number | string }>(
      `SELECT id, base_unit_cost_vnd
       FROM supplier_sku_catalog
       WHERE supplier_id = $1 AND sku_id = $2 AND is_active = TRUE
       LIMIT 1`,
      [supplierId, skuId],
    );
    if (catRes.rows.length > 0) {
      const cat = catRes.rows[0];
      const tierRes = await tx.query<{ unit_cost_vnd: number | string }>(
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
        return Math.max(0, Number(tierRes.rows[0].unit_cost_vnd));
      }
      return Math.max(0, Number(cat.base_unit_cost_vnd));
    }

    const wacRes = await tx.query<{ weighted_avg_cost_vnd: number | string }>(
      `SELECT weighted_avg_cost_vnd
       FROM sku_valuations
       WHERE sku_id = $1 AND weighted_avg_cost_vnd > 0
       ORDER BY updated_at DESC
       LIMIT 1`,
      [skuId],
    );
    return Math.max(0, Number(wacRes.rows[0]?.weighted_avg_cost_vnd ?? 0));
  }

  private async resolveSupplier(
    tx: AtelierDbExecutor,
    supplierIdOrCode: string,
  ): Promise<SupplierRow> {
    const trimmed = supplierIdOrCode.trim();
    const isUuid = isValidUuid(trimmed);
    const res = await tx.query<SupplierRow>(
      isUuid
        ? 'SELECT * FROM suppliers WHERE id = $1 LIMIT 1'
        : 'SELECT * FROM suppliers WHERE UPPER(code) = UPPER($1) OR LOWER(contact_email) = LOWER($1) LIMIT 1',
      [trimmed],
    );
    if (res.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy nhà cung cấp "${supplierIdOrCode}".`,
      );
    }
    return res.rows[0];
  }

  private async resolveWarehouse(
    tx: AtelierDbExecutor,
    rawCode?: string,
  ): Promise<WarehouseRow> {
    return resolveActiveWarehouseTx(tx, rawCode);
  }

  private async resolveSkuMetadata(
    tx: AtelierDbExecutor,
    rawSkuId: string,
    rawSkuCode?: string,
  ): Promise<{ skuId: string; skuCode: string; productId: string }> {
    return resolveSkuFromStockLevelsTx(tx, rawSkuId, rawSkuCode);
  }

  private async syncRedisAvailableFromDb(skuIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const valid = skuIds.filter((id) => isValidUuid(id));
    if (valid.length === 0) {
      return map;
    }

    const res = await this.db.query<{ sku_id: string; total_avail: number | string }>(
      `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[])
       GROUP BY sku_id`,
      [valid],
    );
    for (const row of res.rows) {
      const val = Number(row.total_avail);
      map.set(row.sku_id, val);
      await this.redis.setStockAvailable(row.sku_id, val);
    }
    return map;
  }

  private async notifyAndAuditSubmittedPo(
    po: PurchaseOrderExtendedDto,
    supplierEmail: string,
    supplierName: string,
    actorId: string | null,
    correlationId: string,
    traceparent?: string,
  ): Promise<void> {
    await this.recordAuthAuditLog({
      actorId,
      actorType: 'USER',
      action: 'PO_SUBMITTED',
      targetType: 'purchase_order',
      targetId: po.id,
      metadataJson: {
        poNumber: po.poNumber,
        supplierId: po.supplierId,
        supplierEmail,
        status: po.status,
        totalAmountVnd: po.totalAmountVnd,
      },
      correlationId,
      traceparent,
    });

    await this.notifySupplierPoSubmitted({
      eventId: `po-submitted:${po.id}`,
      poNumber: po.poNumber,
      supplierEmail,
      supplierName,
      expectedDeliveryDate: po.expectedDeliveryDate,
      totalAmountVnd: po.totalAmountVnd,
      items: po.items.map((it) => ({
        skuId: it.skuId,
        skuCode: it.skuCode,
        orderedQty: it.orderedQty,
        unitCostVnd: it.unitCostVnd ?? 0,
      })),
      correlationId,
      traceparent,
    });

    const submittedEnvelope = createEventEnvelope({
      eventName: EVENT_NAMES.PROCUREMENT_PO_SUBMITTED,
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey: `po-submitted:${po.id}`,
      payload: {
        poId: po.id,
        poNumber: po.poNumber,
        supplierId: po.supplierId,
        approvedByUserId: actorId ?? 'system',
        items: po.items.map((it) => ({
          skuCode: it.skuCode,
          orderedQty: it.orderedQty,
        })),
        expectedDeliveryDate: po.expectedDeliveryDate,
        submittedAt: new Date().toISOString(),
      },
    });
    void this.rabbitmq.publishDomainEvent(
      EVENT_NAMES.PROCUREMENT_PO_SUBMITTED,
      submittedEnvelope as unknown as Record<string, unknown>,
    );
  }

  private async recordAuthAuditLog(params: {
    actorId: string | null;
    actorType: 'USER' | 'AI_COPILOT' | 'SYSTEM';
    action: string;
    targetType: string;
    targetId: string;
    metadataJson: Record<string, unknown>;
    correlationId: string;
    traceparent?: string;
  }): Promise<void> {
    if (!this.config.authCustomerServiceUrl) return;
    await postInternalJsonNonFatal(
      `${this.config.authCustomerServiceUrl}/internal/auth/audit-logs`,
      this.config.internalServiceSecret,
      params,
      {
        correlationId: params.correlationId,
        traceparent: params.traceparent,
        timeoutMs: 2500,
        onError: (error) =>
          this.logger.warn(
            { err: error, action: params.action, targetId: params.targetId },
            'Failed to forward procurement audit log to auth-customer (non-fatal)',
          ),
      },
    );
  }

  private async notifySupplierPoSubmitted(params: {
    eventId: string;
    poNumber: string;
    supplierEmail: string;
    supplierName: string;
    expectedDeliveryDate: string;
    totalAmountVnd: number;
    items: Array<{ skuId: string; skuCode: string; orderedQty: number; unitCostVnd: number }>;
    correlationId: string;
    traceparent?: string;
  }): Promise<void> {
    if (!this.config.notifyReviewServiceUrl) return;
    await postInternalJsonNonFatal(
      `${this.config.notifyReviewServiceUrl}/internal/notify/po-submitted`,
      this.config.internalServiceSecret,
      params,
      {
        correlationId: params.correlationId,
        traceparent: params.traceparent,
        timeoutMs: 3000,
        onError: (error) =>
          this.logger.warn(
            { err: error, poNumber: params.poNumber },
            'Failed to notify supplier PO email via notify-review (non-fatal)',
          ),
      },
    );
  }

  private async notifyCatalogStockReplenished(
    items: Array<{ skuId: string; skuCode: string; productId: string; availableQty: number }>,
    correlationId: string,
    traceparent?: string,
  ): Promise<void> {
    if (!this.config.catalogServiceUrl || items.length === 0) return;
    const safetyThreshold = 5;
    const latestBySku = new Map<string, number>();
    for (const item of items) {
      latestBySku.set(item.skuId, Math.max(0, Number(item.availableQty ?? 0)));
    }
    const alerts = [...latestBySku.entries()].map(([skuId, totalAvailable]) => ({
      skuId,
      totalAvailable,
      safetyThreshold,
    }));

    await Promise.allSettled([
      postInternalJsonNonFatal(
        `${this.config.catalogServiceUrl}/v1/catalog/internal/stock-replenished`,
        this.config.internalServiceSecret,
        {
          skuIds: [...new Set(items.map((i) => i.skuId))],
          productIds: [...new Set(items.map((i) => i.productId))],
          items,
        },
        {
          correlationId,
          traceparent,
          timeoutMs: 3000,
          onError: (error) =>
            this.logger.warn(
              { err: error, count: items.length },
              'Failed to notify catalog-lookbook stock-replenished (non-fatal)',
            ),
        },
      ),
      postInternalJsonNonFatal(
        `${this.config.catalogServiceUrl}/v1/catalog/internal/inventory-changed`,
        this.config.internalServiceSecret,
        { alerts },
        {
          correlationId,
          traceparent,
          timeoutMs: 1500,
          onError: (error) =>
            this.logger.warn(
              { err: error, count: alerts.length },
              'Failed to notify catalog-lookbook inventory-changed on GRN (non-fatal)',
            ),
        },
      ),
    ]);
  }

  private async notifyNotifyReviewStockReplenished(
    payload: {
      grnId: string;
      warehouseCode: string;
      source: string;
      items: Array<{
        skuId: string;
        skuCode: string;
        productId: string;
        sizeCode: string;
        receivedQty: number;
        availableQty: number;
      }>;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<void> {
    if (!this.config.notifyReviewServiceUrl || payload.items.length === 0) return;
    const primary = payload.items[0];
    await postInternalJsonNonFatal(
      `${this.config.notifyReviewServiceUrl}/internal/notify/stock-replenished`,
      this.config.internalServiceSecret,
      {
        grnId: payload.grnId,
        warehouseCode: payload.warehouseCode,
        source: payload.source,
        skuId: primary.skuId,
        productId: primary.productId,
        skuCode: primary.skuCode,
        sizeCode: primary.sizeCode,
        availableQty: primary.availableQty,
        items: payload.items,
        replenishedAt: new Date().toISOString(),
      },
      {
        correlationId,
        traceparent,
        timeoutMs: 2000,
        onError: (error) =>
          this.logger.warn(
            { err: error, count: payload.items.length },
            'Failed to notify notify-review stock-replenished (non-fatal)',
          ),
      },
    );
  }
}
