import * as crypto from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ALL_SIZE_CODES,
  asRecord,
  type JwtAccessPayload,
  type SizeCode,
} from '@atelier/contracts';
import {
  HttpProxyService,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import { buildCanonicalQueryString } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import { validateProposalBatchOrSingle } from '../storefront/public-supplier-portal.controller';

const VALID_SIZE_CODES: ReadonlySet<string> = new Set<string>(ALL_SIZE_CODES);
const MAX_VND = 50_000_000_000;

const SIZE_ALIASES: Readonly<Record<string, SizeCode>> = {
  FREE: 'FREESIZE',
  FREE_SIZE: 'FREESIZE',
  'FREE SIZE': 'FREESIZE',
  ONESIZE: 'FREESIZE',
  ONE_SIZE: 'FREESIZE',
  OS: 'FREESIZE',
  '2XL': 'XXL',
  XXXL: '3XL',
};

export function normalizeCatalogSizeCode(raw: unknown): SizeCode {
  const cleaned =
    typeof raw === 'string'
      ? raw.trim().toUpperCase().replace(/\s+/g, '')
      : '';
  if (VALID_SIZE_CODES.has(cleaned)) {
    return cleaned as SizeCode;
  }
  const aliased = SIZE_ALIASES[cleaned];
  if (aliased) {
    return aliased;
  }
  const strippedPrefix = cleaned.replace(/^(?:SIZE|SZ|W|EU)[-_]?/, '');
  if (VALID_SIZE_CODES.has(strippedPrefix)) {
    return strippedPrefix as SizeCode;
  }
  return 'FREESIZE';
}

export function sanitizeSkuSizeSegment(sizeCode: string): string {
  const seg = sizeCode.toUpperCase().replace(/[^A-Z0-9]+/g, '');
  return seg || 'FS';
}

export function buildUniqueSkuShortPrefix(proposalCode: unknown): string {
  const codeAlnum =
    typeof proposalCode === 'string'
      ? proposalCode
          .toUpperCase()
          .replace(/^SPP[-_]?/, '')
          .replace(/[^A-Z0-9]+/g, '')
      : '';
  const tail = codeAlnum.slice(-3);
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  const combined = `${tail}${rand}`.replace(/[^A-Z0-9]/g, '');
  return combined.padEnd(6, 'X').slice(0, 6);
}

function unwrapDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return root.data !== undefined ? asRecord(root.data) : root;
}

function extractUpstreamErrorMessage(
  body: unknown,
  fallback: string,
): string {
  const root = asRecord(body);
  const errObj = asRecord(root?.error);
  if (typeof errObj?.message === 'string' && errObj.message.trim()) {
    return errObj.message.trim();
  }
  if (typeof root?.message === 'string' && root.message.trim()) {
    return root.message.trim();
  }
  return fallback;
}

export function redactRawTokenForAudit(
  payload: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!payload) return null;
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'rawToken' || k === 'token' || k === 'tokenHash') {
      continue;
    }
    clone[k] = v;
  }
  return clone;
}

function extractProductCreatedSkus(
  productBody: unknown,
): Array<{ skuId: string; skuCode: string; sizeCode: string }> {
  const prod = unwrapDataObject(productBody);
  if (!prod) return [];
  const variants = Array.isArray(prod.variants) ? prod.variants : [];
  const collected: Array<{ skuId: string; skuCode: string; sizeCode: string }> =
    [];
  for (const rawVar of variants) {
    const variant = asRecord(rawVar);
    if (!variant) continue;
    const skus = Array.isArray(variant.skus) ? variant.skus : [];
    for (const rawSku of skus) {
      const sku = asRecord(rawSku);
      if (!sku) continue;
      const skuId =
        typeof sku.id === 'string' && sku.id.trim()
          ? sku.id.trim()
          : typeof sku.skuId === 'string' && sku.skuId.trim()
            ? sku.skuId.trim()
            : '';
      const skuCode =
        typeof sku.skuCode === 'string' && sku.skuCode.trim()
          ? sku.skuCode.trim()
          : '';
      const sizeCode =
        typeof sku.sizeCode === 'string' && sku.sizeCode.trim()
          ? sku.sizeCode.trim()
          : 'FREESIZE';
      if (skuId && skuCode) {
        collected.push({ skuId, skuCode, sizeCode });
      }
    }
  }
  return collected;
}

@Injectable()
export class SupplierOnboardingService {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
  ) {}

  private get inventoryBaseUrl(): string {
    return (
      this.config.upstreams?.inventoryUrl || this.config.inventoryServiceUrl
    );
  }

  private get catalogBaseUrl(): string {
    return this.config.upstreams.catalogLookbookUrl;
  }

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private throwFromUpstream(
    res: ProxyResponseResult,
    fallbackMsg: string,
  ): never {
    const msg = extractUpstreamErrorMessage(res.body, fallbackMsg);
    const status =
      res.status >= 400 && res.status < 600
        ? res.status
        : new BadGatewayException().getStatus();
    throw new HttpException(msg, status);
  }

  async getSupplierPortalToken(
    supId: string,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<ProxyResponseResult> {
    return this.proxy.request({
      method: 'GET',
      url: `${this.inventoryBaseUrl}/v1/procurement/suppliers/${encodeURIComponent(supId)}/portal-token`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });
  }

  async issueSupplierPortalToken(
    supId: string,
    rawBody: unknown,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const bodyObj = asRecord(rawBody) ?? {};
    let expiresInDays: number | undefined;
    if (
      bodyObj.expiresInDays !== undefined &&
      bodyObj.expiresInDays !== null &&
      bodyObj.expiresInDays !== ''
    ) {
      const n = Number(bodyObj.expiresInDays);
      if (!Number.isInteger(n) || n < 1 || n > 365) {
        throw new BadRequestException(
          'Tham số thời hạn liên kết chào mẫu không hợp lệ (1–365 ngày).',
        );
      }
      expiresInDays = n;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.inventoryBaseUrl}/v1/procurement/suppliers/${encodeURIComponent(supId)}/portal-token`,
      body: {
        ...(expiresInDays !== undefined ? { expiresInDays } : {}),
        createdBy: user.email || user.sub,
      },
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.throwFromUpstream(
        upstream,
        'Không thể cấp liên kết chào mẫu cho đối tác xưởng.',
      );
    }

    const issued = unwrapDataObject(upstream.body) ?? {};
    // CRITICAL: Never persist rawToken in audit_logs — only log tokenId & tokenPrefix
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PORTAL_TOKEN_ISSUED',
      resourceType: 'supplier_portal_tokens',
      resourceId:
        typeof issued.tokenId === 'string' ? issued.tokenId : supId,
      afterJsonb: redactRawTokenForAudit(issued),
      correlationId,
      ipAddress,
    });

    return issued;
  }

  async revokeSupplierPortalToken(
    supId: string,
    query: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const hardDelete =
      query.hardDelete === true ||
      String(query.hardDelete ?? '').toLowerCase() === 'true';
    const qs = hardDelete ? '?hardDelete=true' : '';
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.inventoryBaseUrl}/v1/procurement/suppliers/${encodeURIComponent(supId)}/portal-token${qs}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.throwFromUpstream(
        upstream,
        'Không thể thu hồi liên kết chào mẫu của xưởng.',
      );
    }

    const result = unwrapDataObject(upstream.body) ?? { revoked: true };
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PORTAL_TOKEN_REVOKED',
      resourceType: 'supplier_portal_tokens',
      resourceId: supId,
      afterJsonb: { supplierId: supId, hardDelete, ...result },
      correlationId,
      ipAddress,
    });

    return result;
  }

  async listProposals(
    query: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<ProxyResponseResult> {
    const qs = buildCanonicalQueryString({
      status: query.status,
      supplierId: query.supplierId,
    });
    return this.proxy.request({
      method: 'GET',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals${qs ? `?${qs}` : ''}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });
  }

  async createAdminProposal(
    rawBody: unknown,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const bodyObj = asRecord(rawBody);
    const supplierId =
      typeof bodyObj?.supplierId === 'string' ? bodyObj.supplierId.trim() : '';
    if (!supplierId) {
      throw new BadRequestException(
        'Vui lòng chọn nhà cung cấp / xưởng may cho đề xuất mẫu.',
      );
    }

    const parsed = validateProposalBatchOrSingle(bodyObj);
    if (!parsed.success) {
      throw new BadRequestException(
        'Thông tin mẫu chào hàng hoặc tệp CSV chưa hợp lệ. Vui lòng kiểm tra tên mẫu, danh mục, bảng màu, kích cỡ và đơn giá sỉ.',
      );
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals`,
      body: { supplierId, ...parsed.data },
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 10_000,
    });

    if (!upstream.ok) {
      this.throwFromUpstream(
        upstream,
        'Không thể lưu đề xuất mẫu mới từ trang quản trị.',
      );
    }

    const created = unwrapDataObject(upstream.body) ?? {};
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PROPOSAL_CREATED_ADMIN',
      resourceType: 'supplier_product_proposals',
      resourceId: supplierId,
      afterJsonb: created,
      correlationId,
      ipAddress,
    });

    return created;
  }

  async approveProposal(
    proposalId: string,
    rawBody: unknown,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const bodyObj = asRecord(rawBody);
    const retailPriceNum = Number(bodyObj?.retailPriceVnd);
    if (
      !Number.isInteger(retailPriceNum) ||
      retailPriceNum <= 0 ||
      retailPriceNum > MAX_VND
    ) {
      throw new BadRequestException(
        'Giá bán lẻ dự kiến (retailPriceVnd) phải là số nguyên dương hợp lệ.',
      );
    }
    const overrideCatId =
      typeof bodyObj?.categoryId === 'string' && bodyObj.categoryId.trim()
        ? bodyObj.categoryId.trim()
        : null;
    const overrideCatSlug =
      typeof bodyObj?.categorySlug === 'string' && bodyObj.categorySlug.trim()
        ? bodyObj.categorySlug.trim().slice(0, 80)
        : null;
    const reviewNote =
      typeof bodyObj?.reviewNote === 'string' && bodyObj.reviewNote.trim()
        ? bodyObj.reviewNote.trim().slice(0, 1000)
        : null;

    const headers = this.buildInternalHeaders(user);

    // Step A: Load proposal & assert PENDING_REVIEW
    const propRes = await this.proxy.request({
      method: 'GET',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals/${encodeURIComponent(proposalId)}`,
      correlationId,
      extraHeaders: headers,
      timeoutMs: 8000,
    });
    if (!propRes.ok) {
      if (propRes.status === 404) {
        throw new NotFoundException('Không tìm thấy đề xuất mẫu chào hàng.');
      }
      this.throwFromUpstream(
        propRes,
        'Không thể đọc chi tiết đề xuất mẫu chào hàng.',
      );
    }

    const proposal = unwrapDataObject(propRes.body);
    if (!proposal) {
      throw new NotFoundException('Dữ liệu đề xuất mẫu không tồn tại.');
    }
    const currentStatus = String(proposal.status ?? '').toUpperCase();
    if (currentStatus !== 'PENDING_REVIEW') {
      throw new ConflictException(
        currentStatus === 'APPROVED'
          ? 'Đề xuất mẫu này đã được duyệt trước đó.'
          : 'Đề xuất mẫu này đã bị từ chối nên không thể duyệt tạo sản phẩm.',
      );
    }

    const productName =
      typeof proposal.productName === 'string' && proposal.productName.trim()
        ? proposal.productName.trim()
        : typeof proposal.product_name === 'string' &&
            proposal.product_name.trim()
          ? proposal.product_name.trim()
          : 'Mẫu sản phẩm mới từ xưởng đối tác';
    const supplierId =
      typeof proposal.supplierId === 'string'
        ? proposal.supplierId.trim()
        : typeof proposal.supplier_id === 'string'
          ? proposal.supplier_id.trim()
          : '';
    const proposalCode =
      proposal.proposalCode ?? proposal.proposal_code ?? proposalId;
    const proposedUnitCostVnd = Math.max(
      1,
      Math.round(
        Number(
          proposal.proposedUnitCostVnd ?? proposal.proposed_unit_cost_vnd ?? 1,
        ),
      ),
    );
    const retailPriceVnd = Math.round(retailPriceNum);
    const categoryId =
      overrideCatId ||
      (typeof proposal.categoryId === 'string' && proposal.categoryId.trim()
        ? proposal.categoryId.trim()
        : undefined);
    const categorySlug =
      overrideCatSlug ||
      (typeof proposal.categorySlug === 'string' && proposal.categorySlug.trim()
        ? proposal.categorySlug.trim()
        : typeof proposal.category_slug === 'string' &&
            proposal.category_slug.trim()
          ? proposal.category_slug.trim()
          : 'ao-thun');
    const fabricComposition =
      (typeof proposal.fabricComposition === 'string' &&
        proposal.fabricComposition.trim()) ||
      (typeof proposal.fabric_composition === 'string' &&
        proposal.fabric_composition.trim()) ||
      'Chất liệu tiêu chuẩn xưởng đối tác';
    const primaryImageUrl =
      (typeof proposal.primaryImageUrl === 'string' &&
        proposal.primaryImageUrl.trim()) ||
      (typeof proposal.primary_image_url === 'string' &&
        proposal.primary_image_url.trim()) ||
      undefined;

    const rawColors = Array.isArray(proposal.colors)
      ? proposal.colors
      : Array.isArray(proposal.colorsJsonb)
        ? proposal.colorsJsonb
        : Array.isArray(proposal.colors_jsonb)
          ? proposal.colors_jsonb
          : [];
    const parsedColors: Array<{ name: string; hex: string }> = [];
    for (const c of rawColors) {
      const rec = asRecord(c);
      const cName =
        rec && typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : typeof c === 'string' && c.trim()
            ? c.trim()
            : '';
      if (!cName) continue;
      const cHex =
        rec &&
        typeof rec.hex === 'string' &&
        /^#[0-9a-fA-F]{3,8}$/.test(rec.hex.trim())
          ? rec.hex.trim()
          : '#1C1C1E';
      parsedColors.push({ name: cName, hex: cHex });
    }
    const effectiveColors =
      parsedColors.length > 0
        ? parsedColors
        : [{ name: 'Đen Chuẩn', hex: '#1C1C1E' }];

    const rawSizes = Array.isArray(proposal.sizes)
      ? proposal.sizes
      : Array.isArray(proposal.sizesJsonb)
        ? proposal.sizesJsonb
        : Array.isArray(proposal.sizes_jsonb)
          ? proposal.sizes_jsonb
          : [];
    const dedupedSizes: SizeCode[] = [];
    const seenSizeSet = new Set<string>();
    for (const s of rawSizes) {
      const norm = normalizeCatalogSizeCode(s);
      if (!seenSizeSet.has(norm)) {
        seenSizeSet.add(norm);
        dedupedSizes.push(norm);
      }
    }
    if (dedupedSizes.length === 0) {
      dedupedSizes.push('FREESIZE');
    }

    const shortPrefix = buildUniqueSkuShortPrefix(proposalCode);

    // Step B: Create DRAFT SPU + Variants + SKUs on catalog-lookbook (:4002)
    const createCatalogPayload = {
      name: productName,
      ...(categoryId ? { categoryId } : {}),
      categorySlug,
      status: 'DRAFT',
      fabricComposition,
      basePriceVnd: retailPriceVnd,
      costPriceVnd: proposedUnitCostVnd,
      ...(primaryImageUrl
        ? {
            lookbookMainUrl: primaryImageUrl,
            rackFrontUrl: primaryImageUrl,
          }
        : {}),
      variants: effectiveColors.map((c, cIdx) => ({
        colorName: c.name,
        colorHex: c.hex,
        isDefault: cIdx === 0,
        ...(primaryImageUrl
          ? {
              lookbookMainUrl: primaryImageUrl,
              rackFrontUrl: primaryImageUrl,
            }
          : {}),
        skus: dedupedSizes.map((sizeCode) => ({
          skuCode: `AT-${shortPrefix}-C${cIdx + 1}-${sanitizeSkuSizeSegment(sizeCode)}`,
          sizeCode,
          basePriceVnd: retailPriceVnd,
          costPriceVnd: proposedUnitCostVnd,
          supplierId: supplierId || null,
          inStock: false,
        })),
      })),
    };

    const catalogCreateRes = await this.proxy.request({
      method: 'POST',
      url: `${this.catalogBaseUrl}/v1/catalog/admin/products`,
      body: createCatalogPayload,
      correlationId,
      extraHeaders: headers,
      timeoutMs: 12_000,
    });
    if (!catalogCreateRes.ok) {
      this.throwFromUpstream(
        catalogCreateRes,
        'Không thể khởi tạo mẫu sản phẩm nháp trên danh mục.',
      );
    }

    // Step C: Extract productId & created { skuId, skuCode } pairs (fallback GET if not inline)
    const createdProdObj = unwrapDataObject(catalogCreateRes.body);
    const productId =
      typeof createdProdObj?.id === 'string' && createdProdObj.id.trim()
        ? createdProdObj.id.trim()
        : typeof createdProdObj?.productId === 'string' &&
            createdProdObj.productId.trim()
          ? createdProdObj.productId.trim()
          : '';
    if (!productId) {
      throw new BadGatewayException(
        'Dịch vụ danh mục không trả về mã sản phẩm (productId) sau khi khởi tạo.',
      );
    }

    let createdSkus = extractProductCreatedSkus(catalogCreateRes.body);
    if (createdSkus.length === 0) {
      const fetchProdRes = await this.proxy.request({
        method: 'GET',
        url: `${this.catalogBaseUrl}/v1/catalog/admin/products/${encodeURIComponent(productId)}`,
        correlationId,
        extraHeaders: headers,
        timeoutMs: 8000,
      });
      if (fetchProdRes.ok) {
        createdSkus = extractProductCreatedSkus(fetchProdRes.body);
      }
    }
    if (createdSkus.length === 0) {
      throw new BadGatewayException(
        'Không tìm thấy danh sách biến thể SKU của sản phẩm vừa khởi tạo.',
      );
    }

    // Step D: Atomically approve proposal + map SKUs into supplier_sku_catalog & stock_levels on inventory (:4004)
    const invApproveRes = await this.proxy.request({
      method: 'PATCH',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals/${encodeURIComponent(proposalId)}/approve`,
      body: {
        approvedProductId: productId,
        reviewedBy: user.email || user.sub,
        reviewNote,
        skus: createdSkus.map((s) => ({
          skuId: s.skuId,
          skuCode: s.skuCode,
          unitCostVnd: proposedUnitCostVnd,
        })),
      },
      correlationId,
      extraHeaders: headers,
      timeoutMs: 10_000,
    });
    if (!invApproveRes.ok) {
      this.throwFromUpstream(
        invApproveRes,
        'Sản phẩm nháp đã tạo nhưng chưa thể đồng bộ vào danh mục cung ứng của xưởng.',
      );
    }

    const approvedProposal = unwrapDataObject(invApproveRes.body) ?? {
      ...proposal,
      status: 'APPROVED',
      approvedProductId: productId,
    };

    // Step E: Audit log & return response
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PROPOSAL_APPROVED',
      resourceType: 'supplier_product_proposals',
      resourceId: proposalId,
      afterJsonb: {
        proposalId,
        approvedProductId: productId,
        createdSkusCount: createdSkus.length,
        retailPriceVnd,
      },
      correlationId,
      ipAddress,
    });

    return {
      proposal: approvedProposal,
      productId,
      createdSkusCount: createdSkus.length,
      skus: createdSkus,
    };
  }

  async rejectProposal(
    proposalId: string,
    rawBody: unknown,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const bodyObj = asRecord(rawBody) ?? {};
    if (
      bodyObj.reviewNote !== undefined &&
      bodyObj.reviewNote !== null &&
      typeof bodyObj.reviewNote !== 'string'
    ) {
      throw new BadRequestException('Ghi chú từ chối không hợp lệ.');
    }
    const reviewNote =
      typeof bodyObj.reviewNote === 'string' && bodyObj.reviewNote.trim()
        ? bodyObj.reviewNote.trim().slice(0, 1000)
        : null;

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals/${encodeURIComponent(proposalId)}/reject`,
      body: {
        reviewNote,
        reviewedBy: user.email || user.sub,
      },
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.throwFromUpstream(upstream, 'Không thể từ chối đề xuất mẫu.');
    }

    const rejected = unwrapDataObject(upstream.body) ?? {
      id: proposalId,
      status: 'REJECTED',
    };
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PROPOSAL_REJECTED',
      resourceType: 'supplier_product_proposals',
      resourceId: proposalId,
      afterJsonb: rejected,
      correlationId,
      ipAddress,
    });

    return rejected;
  }

  async deleteProposal(
    proposalId: string,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.inventoryBaseUrl}/v1/procurement/proposals/${encodeURIComponent(proposalId)}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.throwFromUpstream(upstream, 'Không thể xóa đề xuất mẫu.');
    }

    const deleted = unwrapDataObject(upstream.body) ?? {
      deleted: true,
      id: proposalId,
    };
    await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'SUPPLIER_PROPOSAL_DELETED',
      resourceType: 'supplier_product_proposals',
      resourceId: proposalId,
      beforeJsonb: { id: proposalId },
      correlationId,
      ipAddress,
    });

    return deleted;
  }
}
