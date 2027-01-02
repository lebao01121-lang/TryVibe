import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorCode, isValidUuid, toIso } from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { InventoryDatabaseService } from '../infra/database.service';

export type ProposalStatusValue = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export interface SupplierProposalColorItem {
  name: string;
  hex?: string;
}

export interface SupplierProposalPriceTierItem {
  minQty: number;
  maxQty: number | null;
  unitCostVnd: number;
}

export interface SupplierPortalTokenStatusDto {
  hasActiveToken: boolean;
  tokenId: string | null;
  tokenPrefix: string | null;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string | null;
}

export interface IssuedSupplierPortalTokenDto extends SupplierPortalTokenStatusDto {
  hasActiveToken: true;
  tokenId: string;
  rawToken: string;
  tokenPrefix: string;
  createdAt: string;
}

export interface PublicPortalSupplierSummaryDto {
  id: string;
  code: string;
  name: string;
  legalName: string;
  contactName: string | null;
  leadTimeDays: number;
  paymentTermCode: string;
}

export interface OpenRfqItemSummaryDto {
  id: string;
  skuId: string;
  skuCode: string;
  productId: string | null;
  productName: string | null;
  requestedQty: number;
  targetUnitCostVnd: number;
  specsNote: string | null;
}

export interface OpenRfqSummaryDto {
  id: string;
  rfqNumber: string;
  title: string;
  dueDate: string | null;
  notes: string | null;
  items: OpenRfqItemSummaryDto[];
  createdAt: string;
}

export interface SupplierProductProposalDto {
  id: string;
  proposalCode: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  productName: string;
  categoryId: string | null;
  categorySlug: string;
  fabricComposition: string | null;
  supplierSkuCode: string | null;
  proposedUnitCostVnd: number;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  priceTiers: SupplierProposalPriceTierItem[];
  priceTiersJsonb: SupplierProposalPriceTierItem[];
  colors: SupplierProposalColorItem[];
  colorsJsonb: SupplierProposalColorItem[];
  sizes: string[];
  sizesJsonb: string[];
  primaryImageUrl: string | null;
  supplierNote: string | null;
  status: ProposalStatusValue;
  approvedProductId: string | null;
  reviewNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicSupplierPortalPayloadDto {
  supplier: PublicPortalSupplierSummaryDto;
  openRfqs: OpenRfqSummaryDto[];
  proposals: SupplierProductProposalDto[];
}

export interface CreateSupplierProposalItemInput {
  productName: string;
  categorySlug: string;
  categoryId?: string | null;
  fabricComposition?: string | null;
  supplierSkuCode?: string | null;
  proposedUnitCostVnd: number;
  moq?: number;
  readyStockQty?: number;
  leadTimeDays?: number;
  colors: SupplierProposalColorItem[];
  sizes: string[];
  priceTiers?: Array<{
    minQty: number;
    maxQty?: number | null;
    unitCostVnd: number;
  }>;
  primaryImageUrl?: string | null;
  supplierNote?: string | null;
}

export interface ApproveProposalInput {
  approvedProductId: string;
  reviewedBy?: string | null;
  reviewNote?: string | null;
  skus: Array<{
    skuId: string;
    skuCode: string;
    unitCostVnd?: number;
  }>;
}

interface SupplierIdentityRow {
  id: string;
  code: string;
  name: string;
  legal_name: string | null;
  contact_name: string | null;
  lead_time_days: number | string;
  payment_term_code: string | null;
  status: string;
  is_active: boolean;
}

interface PortalTokenJoinedRow {
  token_id: string;
  token_prefix: string;
  expires_at: Date | string | null;
  last_used_at: Date | string | null;
  token_created_at: Date | string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  legal_name: string | null;
  contact_name: string | null;
  lead_time_days: number | string;
  payment_term_code: string | null;
  status: string;
  is_active: boolean;
}

interface ProposalJoinedRow {
  id: string;
  proposal_code: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  product_name: string;
  category_id: string | null;
  category_slug: string;
  fabric_composition: string | null;
  supplier_sku_code: string | null;
  proposed_unit_cost_vnd: number | string;
  moq: number | string;
  ready_stock_qty: number | string;
  lead_time_days: number | string;
  price_tiers_jsonb: unknown;
  colors_jsonb: unknown;
  sizes_jsonb: unknown;
  primary_image_url: string | null;
  supplier_note: string | null;
  status: string;
  approved_product_id: string | null;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const TOKEN_FORMAT_RE = /^[a-f0-9]{32,128}$/i;
const VN_OFFSET_MS = 7 * 3600_000;

export function hashPortalTokenSha256(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

function formatVnYyyyMmDd(now: Date = new Date()): string {
  const vn = new Date(now.getTime() + VN_OFFSET_MS);
  const y = vn.getUTCFullYear();
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizePriceTiers(raw: unknown): SupplierProposalPriceTierItem[] {
  return parseJsonArray<Record<string, unknown>>(raw)
    .filter((t) => Boolean(t && typeof t === 'object'))
    .map((t) => {
      const minQty = Math.max(1, Math.trunc(Number(t.minQty ?? 1)));
      const rawMax = t.maxQty;
      const maxQty =
        rawMax !== null && rawMax !== undefined && rawMax !== ''
          ? Math.max(minQty, Math.trunc(Number(rawMax)))
          : null;
      const unitCostVnd = Math.max(1, Math.round(Number(t.unitCostVnd ?? 1)));
      return { minQty, maxQty, unitCostVnd };
    })
    .sort((a, b) => a.minQty - b.minQty);
}

function normalizeColors(raw: unknown): SupplierProposalColorItem[] {
  return parseJsonArray<Record<string, unknown>>(raw)
    .filter((c) => Boolean(c && typeof c === 'object' && typeof c.name === 'string' && c.name.trim()))
    .map((c) => ({
      name: String(c.name).trim(),
      ...(typeof c.hex === 'string' && c.hex.trim() ? { hex: c.hex.trim() } : {}),
    }));
}

function normalizeSizes(raw: unknown): string[] {
  return parseJsonArray<unknown>(raw)
    .map((s) => (typeof s === 'string' ? s.trim() : String(s ?? '').trim()))
    .filter(Boolean);
}

@Injectable()
export class SupplierOnboardingService {
  constructor(private readonly db: InventoryDatabaseService) {}

  // ============================================================================
  // 1. Admin Portal Token Management (SHA-256 Only — Zero Raw Token Storage)
  // ============================================================================

  async getSupplierPortalTokenStatus(
    supplierIdOrCode: string,
  ): Promise<SupplierPortalTokenStatusDto> {
    const supplier = await this.requireSupplier(supplierIdOrCode);
    const activeRes = await this.db.query<{
      id: string;
      token_prefix: string;
      expires_at: Date | string | null;
      last_used_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT id, token_prefix, expires_at, last_used_at, created_at
       FROM supplier_portal_tokens
       WHERE supplier_id = $1
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC
       LIMIT 1`,
      [supplier.id],
    );

    const active = activeRes.rows[0];
    if (!active) {
      return {
        hasActiveToken: false,
        tokenId: null,
        tokenPrefix: null,
        supplierId: supplier.id,
        supplierCode: supplier.code,
        supplierName: supplier.name,
        expiresAt: null,
        lastUsedAt: null,
        createdAt: null,
      };
    }

    return {
      hasActiveToken: true,
      tokenId: active.id,
      tokenPrefix: active.token_prefix,
      supplierId: supplier.id,
      supplierCode: supplier.code,
      supplierName: supplier.name,
      expiresAt: active.expires_at ? toIso(active.expires_at) : null,
      lastUsedAt: active.last_used_at ? toIso(active.last_used_at) : null,
      createdAt: toIso(active.created_at),
    };
  }

  async issueSupplierPortalToken(
    supplierIdOrCode: string,
    opts?: { expiresInDays?: number | null; createdBy?: string | null },
  ): Promise<IssuedSupplierPortalTokenDto> {
    return this.db.transaction(async (tx) => {
      const supplier = await this.requireSupplier(supplierIdOrCode, tx);
      if (!supplier.is_active || supplier.status === 'SUSPENDED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Xưởng "${supplier.name}" đang tạm ngưng hoạt động, không thể cấp liên kết chào mẫu.`,
        );
      }

      await tx.query(
        `UPDATE supplier_portal_tokens
         SET revoked_at = NOW()
         WHERE supplier_id = $1 AND revoked_at IS NULL`,
        [supplier.id],
      );

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashPortalTokenSha256(rawToken);
      const tokenPrefix = rawToken.slice(0, 10);
      const tokenId = crypto.randomUUID();
      const expiresAtIso =
        opts?.expiresInDays && Number.isFinite(opts.expiresInDays) && opts.expiresInDays > 0
          ? new Date(Date.now() + Math.trunc(opts.expiresInDays) * 86_400_000).toISOString()
          : null;

      const inserted = await tx.query<{
        id: string;
        expires_at: Date | string | null;
        created_at: Date | string;
      }>(
        `INSERT INTO supplier_portal_tokens (
           id, supplier_id, token_hash, token_prefix, expires_at, created_by
         ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6)
         RETURNING id, expires_at, created_at`,
        [
          tokenId,
          supplier.id,
          tokenHash,
          tokenPrefix,
          expiresAtIso,
          opts?.createdBy?.trim().slice(0, 180) || null,
        ],
      );

      const row = inserted.rows[0]!;
      return {
        hasActiveToken: true,
        tokenId: row.id,
        rawToken,
        tokenPrefix,
        supplierId: supplier.id,
        supplierCode: supplier.code,
        supplierName: supplier.name,
        expiresAt: row.expires_at ? toIso(row.expires_at) : null,
        lastUsedAt: null,
        createdAt: toIso(row.created_at),
      };
    });
  }

  async revokeSupplierPortalToken(
    supplierIdOrCode: string,
    opts?: { hardDelete?: boolean },
  ): Promise<{ revoked: true; hardDeleted: boolean; affectedCount: number; supplierId: string }> {
    const supplier = await this.requireSupplier(supplierIdOrCode);
    if (opts?.hardDelete) {
      const delRes = await this.db.query<{ id: string }>(
        'DELETE FROM supplier_portal_tokens WHERE supplier_id = $1 RETURNING id',
        [supplier.id],
      );
      return {
        revoked: true,
        hardDeleted: true,
        affectedCount: delRes.rows.length,
        supplierId: supplier.id,
      };
    }

    const revRes = await this.db.query<{ id: string }>(
      `UPDATE supplier_portal_tokens
       SET revoked_at = NOW()
       WHERE supplier_id = $1 AND revoked_at IS NULL
       RETURNING id`,
      [supplier.id],
    );
    return {
      revoked: true,
      hardDeleted: false,
      affectedCount: revRes.rows.length,
      supplierId: supplier.id,
    };
  }

  // ============================================================================
  // 2. Public Partner Portal Endpoints (SHA-256 Token Isolated)
  // ============================================================================

  async getPublicPortalByToken(rawToken: string): Promise<PublicSupplierPortalPayloadDto> {
    const verified = await this.verifyActivePortalToken(rawToken, true);
    const [openRfqs, proposals] = await Promise.all([
      this.fetchOpenRfqs({ supplierId: verified.supplier_id }),
      this.fetchProposalsWhere('WHERE p.supplier_id = $1', [verified.supplier_id], 200),
    ]);

    return {
      supplier: {
        id: verified.supplier_id,
        code: verified.supplier_code,
        name: verified.supplier_name,
        legalName: verified.legal_name || verified.supplier_name,
        contactName: verified.contact_name ?? null,
        leadTimeDays: Number(verified.lead_time_days ?? 7),
        paymentTermCode: verified.payment_term_code || 'NET_30',
      },
      openRfqs,
      proposals,
    };
  }

  async createPublicPortalProposals(
    rawToken: string,
    items: readonly CreateSupplierProposalItemInput[],
  ): Promise<{ createdCount: number; items: SupplierProductProposalDto[] }> {
    const verified = await this.verifyActivePortalToken(rawToken, true);
    return this.insertProposalsBatch(
      {
        id: verified.supplier_id,
        code: verified.supplier_code,
        name: verified.supplier_name,
      },
      items,
    );
  }

  // ============================================================================
  // 3. Admin Proposals Inbox, Creation, Atomic Approval, Rejection & Cleanup
  // ============================================================================

  async listAdminProposals(filters?: {
    status?: string;
    supplierId?: string;
  }): Promise<{
    items: SupplierProductProposalDto[];
    pendingCount: number;
    totalCount: number;
    openRfqs: OpenRfqSummaryDto[];
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.status && filters.status.trim() && filters.status.trim().toUpperCase() !== 'ALL') {
      const st = filters.status.trim().toUpperCase();
      if (st !== 'PENDING_REVIEW' && st !== 'APPROVED' && st !== 'REJECTED') {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Trạng thái lọc đề xuất không hợp lệ.',
        );
      }
      params.push(st);
      clauses.push(`p.status = $${params.length}`);
    }

    let resolvedSupplierId: string | undefined;
    if (filters?.supplierId && filters.supplierId.trim() && filters.supplierId.trim().toUpperCase() !== 'ALL') {
      const sup = await this.requireSupplier(filters.supplierId);
      resolvedSupplierId = sup.id;
      params.push(sup.id);
      clauses.push(`p.supplier_id = $${params.length}`);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const [items, countsRes, openRfqs] = await Promise.all([
      this.fetchProposalsWhere(whereClause, params, 500),
      this.db.query<{ pending_count: number | string; total_count: number | string }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'PENDING_REVIEW')::int AS pending_count,
           COUNT(*)::int AS total_count
         FROM supplier_product_proposals`,
      ),
      this.fetchOpenRfqs({ supplierId: resolvedSupplierId }),
    ]);

    const counts = countsRes.rows[0];
    return {
      items,
      pendingCount: Number(counts?.pending_count ?? 0),
      totalCount: Number(counts?.total_count ?? 0),
      openRfqs,
    };
  }

  async getProposalById(proposalId: string): Promise<SupplierProductProposalDto> {
    const trimmed = proposalId.trim();
    if (!isValidUuid(trimmed)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã đề xuất mẫu không phải UUID hợp lệ.',
      );
    }
    const rows = await this.fetchProposalsWhere('WHERE p.id = $1', [trimmed], 1);
    if (!rows[0]) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đề xuất mẫu "${trimmed}".`,
      );
    }
    return rows[0];
  }

  async createAdminProposals(
    supplierIdOrCode: string,
    items: readonly CreateSupplierProposalItemInput[],
  ): Promise<{ createdCount: number; items: SupplierProductProposalDto[] }> {
    const supplier = await this.requireSupplier(supplierIdOrCode);
    return this.insertProposalsBatch(
      { id: supplier.id, code: supplier.code, name: supplier.name },
      items,
    );
  }

  async approveProposal(
    proposalId: string,
    input: ApproveProposalInput,
  ): Promise<SupplierProductProposalDto> {
    const trimmedId = proposalId.trim();
    if (!isValidUuid(trimmedId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã đề xuất mẫu không phải UUID hợp lệ.',
      );
    }
    if (!isValidUuid(input.approvedProductId.trim())) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'approvedProductId phải là UUID sản phẩm hợp lệ.',
      );
    }

    await this.db.transaction(async (tx) => {
      const propRes = await tx.query<{
        id: string;
        supplier_id: string;
        supplier_sku_code: string | null;
        proposed_unit_cost_vnd: number | string;
        moq: number | string;
        lead_time_days: number | string;
        price_tiers_jsonb: unknown;
        status: string;
        approved_product_id: string | null;
      }>(
        `SELECT id, supplier_id, supplier_sku_code, proposed_unit_cost_vnd, moq,
                lead_time_days, price_tiers_jsonb, status, approved_product_id
         FROM supplier_product_proposals
         WHERE id = $1
         LIMIT 1
         FOR UPDATE`,
        [trimmedId],
      );

      const proposal = propRes.rows[0];
      if (!proposal) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đề xuất mẫu "${trimmedId}".`,
        );
      }

      const approvedProductId = input.approvedProductId.trim();
      if (proposal.status === 'REJECTED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Đề xuất mẫu đã bị từ chối trước đó, không thể duyệt.',
        );
      }
      if (
        proposal.status === 'APPROVED' &&
        proposal.approved_product_id &&
        proposal.approved_product_id !== approvedProductId
      ) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Đề xuất mẫu đã được duyệt gắn với sản phẩm ${proposal.approved_product_id}.`,
        );
      }

      const baseCost = Math.max(1, Math.round(Number(proposal.proposed_unit_cost_vnd)));
      const moq = Math.max(1, Math.trunc(Number(proposal.moq ?? 10)));
      const leadTimeDays = Math.max(1, Math.trunc(Number(proposal.lead_time_days ?? 7)));
      const storedTiers = normalizePriceTiers(proposal.price_tiers_jsonb);
      const effectiveTiers: SupplierProposalPriceTierItem[] =
        storedTiers.length > 0
          ? storedTiers
          : [{ minQty: moq, maxQty: null, unitCostVnd: baseCost }];

      for (const sku of input.skus) {
        const skuId = sku.skuId.trim();
        const skuCode = sku.skuCode.trim();
        const skuCost =
          sku.unitCostVnd !== undefined && Number.isFinite(sku.unitCostVnd) && sku.unitCostVnd > 0
            ? Math.round(sku.unitCostVnd)
            : baseCost;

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
          [skuId, approvedProductId, skuCode],
        );

        const catRes = await tx.query<{ id: string }>(
          `INSERT INTO supplier_sku_catalog (
             id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
             moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3::uuid, $4, $5::uuid, $6,
             $7::int, $8::bigint, $9::int, TRUE, TRUE,
             NOW(), NOW()
           )
           ON CONFLICT (supplier_id, sku_id) DO UPDATE SET
             sku_code = EXCLUDED.sku_code,
             product_id = EXCLUDED.product_id,
             supplier_sku_code = COALESCE(EXCLUDED.supplier_sku_code, supplier_sku_catalog.supplier_sku_code),
             moq = EXCLUDED.moq,
             base_unit_cost_vnd = EXCLUDED.base_unit_cost_vnd,
             lead_time_days = EXCLUDED.lead_time_days,
             is_preferred = TRUE,
             is_active = TRUE,
             updated_at = NOW()
           RETURNING id`,
          [
            crypto.randomUUID(),
            proposal.supplier_id,
            skuId,
            skuCode,
            approvedProductId,
            proposal.supplier_sku_code ?? null,
            moq,
            skuCost,
            leadTimeDays,
          ],
        );

        const catalogItemId = catRes.rows[0]!.id;
        await tx.query('DELETE FROM supplier_price_tiers WHERE catalog_item_id = $1', [
          catalogItemId,
        ]);
        for (const tier of effectiveTiers) {
          await tx.query(
            `INSERT INTO supplier_price_tiers (
               id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, created_at
             ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, NOW())
             ON CONFLICT (catalog_item_id, min_qty) DO UPDATE SET
               max_qty = EXCLUDED.max_qty,
               unit_cost_vnd = EXCLUDED.unit_cost_vnd`,
            [
              crypto.randomUUID(),
              catalogItemId,
              tier.minQty,
              tier.maxQty,
              tier.unitCostVnd,
            ],
          );
        }
      }

      await tx.query(
        `UPDATE supplier_product_proposals
         SET status = 'APPROVED',
             approved_product_id = $1::uuid,
             review_note = $2,
             reviewed_by = $3,
             reviewed_at = NOW(),
             updated_at = NOW()
         WHERE id = $4`,
        [
          approvedProductId,
          input.reviewNote?.trim() || null,
          input.reviewedBy?.trim().slice(0, 180) || null,
          trimmedId,
        ],
      );
    });

    return this.getProposalById(trimmedId);
  }

  async rejectProposal(
    proposalId: string,
    input?: { reviewNote?: string | null; reviewedBy?: string | null },
  ): Promise<SupplierProductProposalDto> {
    const trimmedId = proposalId.trim();
    if (!isValidUuid(trimmedId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã đề xuất mẫu không phải UUID hợp lệ.',
      );
    }

    const res = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM supplier_product_proposals WHERE id = $1 LIMIT 1`,
      [trimmedId],
    );
    const existing = res.rows[0];
    if (!existing) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đề xuất mẫu "${trimmedId}".`,
      );
    }
    if (existing.status === 'APPROVED') {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Đề xuất mẫu đã được duyệt thành sản phẩm, không thể chuyển sang từ chối.',
      );
    }

    await this.db.query(
      `UPDATE supplier_product_proposals
       SET status = 'REJECTED',
           review_note = $1,
           reviewed_by = $2,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $3`,
      [
        input?.reviewNote?.trim() || null,
        input?.reviewedBy?.trim().slice(0, 180) || null,
        trimmedId,
      ],
    );

    return this.getProposalById(trimmedId);
  }

  async deleteProposal(proposalId: string): Promise<{ deleted: true; id: string }> {
    const trimmedId = proposalId.trim();
    if (!isValidUuid(trimmedId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã đề xuất mẫu không phải UUID hợp lệ.',
      );
    }
    const delRes = await this.db.query<{ id: string }>(
      'DELETE FROM supplier_product_proposals WHERE id = $1 RETURNING id',
      [trimmedId],
    );
    if (!delRes.rows[0]) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đề xuất mẫu "${trimmedId}".`,
      );
    }
    return { deleted: true, id: delRes.rows[0].id };
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  private async requireSupplier(
    idOrCode: string,
    executor?: AtelierDbExecutor,
  ): Promise<SupplierIdentityRow> {
    const runner = executor ?? this.db;
    const trimmed = idOrCode.trim();
    const byUuid = isValidUuid(trimmed);
    const res = await runner.query<SupplierIdentityRow>(
      byUuid
        ? `SELECT id, code, name, legal_name, contact_name, lead_time_days, payment_term_code, status, is_active
           FROM suppliers WHERE id = $1 LIMIT 1`
        : `SELECT id, code, name, legal_name, contact_name, lead_time_days, payment_term_code, status, is_active
           FROM suppliers WHERE UPPER(code) = UPPER($1) LIMIT 1`,
      [trimmed],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy xưởng / nhà cung cấp "${trimmed}".`,
      );
    }
    return row;
  }

  private async verifyActivePortalToken(
    rawToken: string,
    touchLastUsed = true,
  ): Promise<PortalTokenJoinedRow> {
    const cleaned = (rawToken ?? '').trim();
    if (!TOKEN_FORMAT_RE.test(cleaned)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Liên kết chào mẫu không đúng định dạng bảo mật.',
      );
    }
    const tokenHash = hashPortalTokenSha256(cleaned);
    const res = await this.db.query<PortalTokenJoinedRow>(
      `SELECT
         t.id AS token_id,
         t.token_prefix,
         t.expires_at,
         t.last_used_at,
         t.created_at AS token_created_at,
         s.id AS supplier_id,
         s.code AS supplier_code,
         s.name AS supplier_name,
         s.legal_name,
         s.contact_name,
         s.lead_time_days,
         s.payment_term_code,
         s.status,
         s.is_active
       FROM supplier_portal_tokens t
       JOIN suppliers s ON s.id = t.supplier_id
       WHERE t.token_hash = $1
         AND t.revoked_at IS NULL
         AND (t.expires_at IS NULL OR t.expires_at > NOW())
         AND s.is_active = TRUE
         AND s.status = 'ACTIVE'
       LIMIT 1`,
      [tokenHash],
    );

    const row = res.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Liên kết chào mẫu không hợp lệ, đã hết hạn hoặc đã được thu hồi.',
      );
    }

    if (touchLastUsed) {
      await this.db.query(
        'UPDATE supplier_portal_tokens SET last_used_at = NOW() WHERE id = $1',
        [row.token_id],
      );
    }

    return row;
  }

  private async insertProposalsBatch(
    supplier: { id: string; code: string; name: string },
    items: readonly CreateSupplierProposalItemInput[],
  ): Promise<{ createdCount: number; items: SupplierProductProposalDto[] }> {
    const ymd = formatVnYyyyMmDd();
    const createdIds: string[] = [];

    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const colors: SupplierProposalColorItem[] = item.colors.map((c) => ({
          name: c.name.trim(),
          ...(c.hex && c.hex.trim() ? { hex: c.hex.trim() } : {}),
        }));
        const sizes = Array.from(
          new Set(item.sizes.map((s) => s.trim()).filter(Boolean)),
        );
        const tiers: SupplierProposalPriceTierItem[] = (item.priceTiers ?? [])
          .map((t) => {
            const minQty = Math.max(1, Math.trunc(t.minQty));
            const maxQty =
              t.maxQty !== undefined && t.maxQty !== null
                ? Math.max(minQty, Math.trunc(t.maxQty))
                : null;
            return {
              minQty,
              maxQty,
              unitCostVnd: Math.max(1, Math.round(t.unitCostVnd)),
            };
          })
          .sort((a, b) => a.minQty - b.minQty);

        let insertedId: string | null = null;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const id = crypto.randomUUID();
          const randSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
          const proposalCode = `SPP-${ymd}-${randSuffix}`;
          try {
            await tx.query(
              `INSERT INTO supplier_product_proposals (
                 id, proposal_code, supplier_id, product_name, category_id, category_slug,
                 fabric_composition, supplier_sku_code, proposed_unit_cost_vnd, moq,
                 ready_stock_qty, lead_time_days, price_tiers_jsonb, colors_jsonb, sizes_jsonb,
                 primary_image_url, supplier_note, status, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5::uuid, $6,
                 $7, $8, $9::bigint, $10::int,
                 $11::int, $12::int, $13::jsonb, $14::jsonb, $15::jsonb,
                 $16, $17, 'PENDING_REVIEW', NOW(), NOW()
               )`,
              [
                id,
                proposalCode,
                supplier.id,
                item.productName.trim(),
                item.categoryId && isValidUuid(item.categoryId.trim())
                  ? item.categoryId.trim()
                  : null,
                item.categorySlug.trim(),
                item.fabricComposition?.trim() || null,
                item.supplierSkuCode?.trim() || null,
                Math.max(1, Math.round(item.proposedUnitCostVnd)),
                Math.max(1, Math.trunc(item.moq ?? 10)),
                Math.max(0, Math.trunc(item.readyStockQty ?? 0)),
                Math.max(1, Math.trunc(item.leadTimeDays ?? 7)),
                JSON.stringify(tiers),
                JSON.stringify(colors),
                JSON.stringify(sizes),
                item.primaryImageUrl?.trim() || null,
                item.supplierNote?.trim() || null,
              ],
            );
            insertedId = id;
            break;
          } catch (err: unknown) {
            const pgCode =
              err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
            if (pgCode === '23505' && attempt < 4) {
              continue;
            }
            throw err;
          }
        }

        if (!insertedId) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Không thể cấp mã đề xuất mẫu duy nhất, vui lòng thử lại.',
          );
        }
        createdIds.push(insertedId);
      }
    });

    const loaded = await this.fetchProposalsWhere(
      'WHERE p.id = ANY($1::uuid[])',
      [createdIds],
      createdIds.length,
    );
    const byId = new Map(loaded.map((p) => [p.id, p]));
    const ordered = createdIds
      .map((id) => byId.get(id))
      .filter((p): p is SupplierProductProposalDto => Boolean(p));

    return {
      createdCount: ordered.length,
      items: ordered,
    };
  }

  private async fetchProposalsWhere(
    whereClause: string,
    params: unknown[],
    limit = 200,
  ): Promise<SupplierProductProposalDto[]> {
    const queryParams = [...params, Math.max(1, Math.min(1000, Math.trunc(limit)))];
    const res = await this.db.query<ProposalJoinedRow>(
      `SELECT
         p.*,
         s.code AS supplier_code,
         s.name AS supplier_name
       FROM supplier_product_proposals p
       JOIN suppliers s ON s.id = p.supplier_id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${queryParams.length}`,
      queryParams,
    );

    return res.rows.map((row) => {
      const priceTiers = normalizePriceTiers(row.price_tiers_jsonb);
      const colors = normalizeColors(row.colors_jsonb);
      const sizes = normalizeSizes(row.sizes_jsonb);
      const status: ProposalStatusValue =
        row.status === 'APPROVED' || row.status === 'REJECTED'
          ? row.status
          : 'PENDING_REVIEW';

      return {
        id: row.id,
        proposalCode: row.proposal_code,
        supplierId: row.supplier_id,
        supplierCode: row.supplier_code,
        supplierName: row.supplier_name,
        productName: row.product_name,
        categoryId: row.category_id ?? null,
        categorySlug: row.category_slug,
        fabricComposition: row.fabric_composition ?? null,
        supplierSkuCode: row.supplier_sku_code ?? null,
        proposedUnitCostVnd: Number(row.proposed_unit_cost_vnd),
        moq: Number(row.moq),
        readyStockQty: Number(row.ready_stock_qty),
        leadTimeDays: Number(row.lead_time_days),
        priceTiers,
        priceTiersJsonb: priceTiers,
        colors,
        colorsJsonb: colors,
        sizes,
        sizesJsonb: sizes,
        primaryImageUrl: row.primary_image_url ?? null,
        supplierNote: row.supplier_note ?? null,
        status,
        approvedProductId: row.approved_product_id ?? null,
        reviewNote: row.review_note ?? null,
        reviewedBy: row.reviewed_by ?? null,
        reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      };
    });
  }

  private async fetchOpenRfqs(opts?: { supplierId?: string }): Promise<OpenRfqSummaryDto[]> {
    const params: unknown[] = [];
    let targetClause = '';
    if (opts?.supplierId) {
      params.push(opts.supplierId);
      targetClause = `AND (
        jsonb_typeof(r.target_supplier_ids_jsonb) <> 'array'
        OR jsonb_array_length(r.target_supplier_ids_jsonb) = 0
        OR r.target_supplier_ids_jsonb @> jsonb_build_array($1::text)
      )`;
    }

    const rfqRes = await this.db.query<{
      id: string;
      rfq_number: string;
      title: string;
      response_deadline: Date | string | null;
      expected_delivery_date: string | null;
      notes: string | null;
      created_at: Date | string;
    }>(
      `SELECT r.id, r.rfq_number, r.title, r.response_deadline, r.expected_delivery_date, r.notes, r.created_at
       FROM rfq_requests r
       WHERE r.status = 'RFQ_OPEN'
       ${targetClause}
       ORDER BY r.created_at DESC
       LIMIT 50`,
      params,
    );

    if (rfqRes.rows.length === 0) return [];
    const rfqIds = rfqRes.rows.map((r) => r.id);
    const itemsRes = await this.db.query<{
      id: string;
      rfq_id: string;
      sku_id: string;
      sku_code: string;
      product_id: string | null;
      product_name: string | null;
      requested_qty: number | string;
      target_unit_cost_vnd: number | string;
      specs_note: string | null;
    }>(
      `SELECT id, rfq_id, sku_id, sku_code, product_id, product_name,
              requested_qty, target_unit_cost_vnd, specs_note
       FROM rfq_items
       WHERE rfq_id = ANY($1::uuid[])
       ORDER BY sku_code ASC`,
      [rfqIds],
    );

    const itemsByRfq = new Map<string, OpenRfqItemSummaryDto[]>();
    for (const item of itemsRes.rows) {
      const list = itemsByRfq.get(item.rfq_id) ?? [];
      list.push({
        id: item.id,
        skuId: item.sku_id,
        skuCode: item.sku_code,
        productId: item.product_id ?? null,
        productName: item.product_name ?? null,
        requestedQty: Number(item.requested_qty),
        targetUnitCostVnd: Number(item.target_unit_cost_vnd),
        specsNote: item.specs_note ?? null,
      });
      itemsByRfq.set(item.rfq_id, list);
    }

    return rfqRes.rows.map((r) => ({
      id: r.id,
      rfqNumber: r.rfq_number,
      title: r.title,
      dueDate: r.response_deadline
        ? toIso(r.response_deadline)
        : (r.expected_delivery_date ?? null),
      notes: r.notes ?? null,
      items: itemsByRfq.get(r.id) ?? [],
      createdAt: toIso(r.created_at),
    }));
  }
}
