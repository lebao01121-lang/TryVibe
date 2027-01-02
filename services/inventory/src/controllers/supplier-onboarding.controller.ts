import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { createApiResponse, readSingleHeader, type ApiResponse } from '@atelier/contracts';
import { isProductionRuntime } from '@atelier/observability';
import {
  getCorrelationIdFromRequest,
  parseWithZod,
} from '../common/api-exception';
import {
  assertInternalSecret,
  resolveExpectedInternalSecret,
} from '../common/internal-secret';
import {
  INVENTORY_CONFIG_TOKEN,
  SERVICE_NAME,
  type InventoryConfig,
} from '../config/env';
import {
  SupplierOnboardingService,
  type CreateSupplierProposalItemInput,
  type IssuedSupplierPortalTokenDto,
  type OpenRfqSummaryDto,
  type PublicSupplierPortalPayloadDto,
  type SupplierPortalTokenStatusDto,
  type SupplierProductProposalDto,
} from '../services/supplier-onboarding.service';

const IssuePortalTokenBodySchema = z
  .object({
    expiresInDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
    createdBy: z.string().trim().max(180).nullable().optional(),
  })
  .optional();

const ProposalColorSchema = z.object({
  name: z.string().trim().min(1).max(80),
  hex: z.string().trim().max(16).optional(),
});

const ProposalPriceTierSchema = z.object({
  minQty: z.coerce.number().int().min(1),
  maxQty: z.coerce.number().int().min(1).nullable().optional(),
  unitCostVnd: z.coerce.number().int().positive(),
});

const SAFE_SUPPLIER_ASSET_PATH_RE =
  /^\/(?:storage|products|models|media|assets|images|uploads|atelier-public)\/[^\s<>"{}|\\^`]+$/;

function hasControlOrBackslash(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

export function isSafeSupplierPrimaryImageUrl(
  raw: string,
  isProd = isProductionRuntime(),
): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (hasControlOrBackslash(trimmed) || /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && SAFE_SUPPLIER_ASSET_PATH_RE.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === '169.254.169.254' ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === 'metadata.google.internal' ||
      host === 'metadata.goog'
    ) {
      return false;
    }
    if (
      isProd &&
      (parsed.protocol !== 'https:' ||
        host === 'localhost' ||
        host === '::1' ||
        host === 'host.docker.internal' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^172\.(?:1[6-9]|2\d|3[01])\./.test(host))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const SupplierProposalItemSchema = z.object({
  productName: z.string().trim().min(2).max(200),
  categorySlug: z.string().trim().min(1).max(80),
  categoryId: z.string().trim().uuid().nullable().optional(),
  fabricComposition: z.string().trim().max(300).nullable().optional(),
  supplierSkuCode: z.string().trim().max(80).nullable().optional(),
  proposedUnitCostVnd: z.coerce.number().int().positive(),
  moq: z.coerce.number().int().min(1).max(100_000).default(10),
  readyStockQty: z.coerce.number().int().min(0).max(1_000_000).default(0),
  leadTimeDays: z.coerce.number().int().min(1).max(180).default(7),
  colors: z.array(ProposalColorSchema).min(1).max(12),
  sizes: z.array(z.string().trim().min(1).max(32)).min(1).max(16),
  priceTiers: z.array(ProposalPriceTierSchema).max(10).optional(),
  primaryImageUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((val) => isSafeSupplierPrimaryImageUrl(val), {
      message:
        'primaryImageUrl chỉ chấp nhận http(s):// an toàn hoặc đường dẫn nội bộ (/storage/..., /products/..., /models/...).',
    })
    .nullable()
    .optional(),
  supplierNote: z.string().trim().max(1000).nullable().optional(),
});

const PublicSubmitProposalsSchema = z.union([
  z.object({
    items: z.array(SupplierProposalItemSchema).min(1).max(50),
  }),
  SupplierProposalItemSchema,
]);

const AdminCreateProposalsSchema = z.union([
  z.object({
    supplierId: z.string().trim().min(1),
    items: z.array(SupplierProposalItemSchema).min(1).max(50),
  }),
  SupplierProposalItemSchema.extend({
    supplierId: z.string().trim().min(1),
  }),
]);

const ApproveProposalBodySchema = z.object({
  approvedProductId: z.string().trim().uuid(),
  reviewedBy: z.string().trim().max(180).nullable().optional(),
  reviewNote: z.string().trim().max(1000).nullable().optional(),
  skus: z
    .array(
      z.object({
        skuId: z.string().trim().uuid(),
        skuCode: z.string().trim().min(1).max(80),
        unitCostVnd: z.coerce.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(200),
});

const RejectProposalBodySchema = z
  .object({
    reviewNote: z.string().trim().max(1000).nullable().optional(),
    reviewedBy: z.string().trim().max(180).nullable().optional(),
  })
  .optional();

function normalizeProposalItems(
  parsed: z.infer<typeof PublicSubmitProposalsSchema>,
): CreateSupplierProposalItemInput[] {
  return 'items' in parsed ? parsed.items : [parsed];
}

@Controller('v1/procurement')
export class SupplierOnboardingController {
  constructor(
    private readonly onboarding: SupplierOnboardingService,
    @Optional()
    @Inject(INVENTORY_CONFIG_TOKEN)
    private readonly config?: InventoryConfig,
  ) {}

  private assertInternalAuth(req: Request): void {
    assertInternalSecret(
      req,
      resolveExpectedInternalSecret(this.config?.internalServiceSecret),
    );
  }

  // --- Portal Token Lifecycle ---

  @Get('suppliers/:id/portal-token')
  async getSupplierPortalToken(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierPortalTokenStatusDto>> {
    this.assertInternalAuth(req);
    const data = await this.onboarding.getSupplierPortalTokenStatus(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('suppliers/:id/portal-token')
  @HttpCode(HttpStatus.CREATED)
  async issueSupplierPortalToken(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<IssuedSupplierPortalTokenDto>> {
    this.assertInternalAuth(req);
    const parsed = parseWithZod(IssuePortalTokenBodySchema, body);
    const actor =
      parsed?.createdBy ??
      readSingleHeader(req.headers, 'x-user-email') ??
      readSingleHeader(req.headers, 'x-user-id');
    const data = await this.onboarding.issueSupplierPortalToken(id, {
      expiresInDays: parsed?.expiresInDays ?? null,
      createdBy: actor,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Delete('suppliers/:id/portal-token')
  @HttpCode(HttpStatus.OK)
  async revokeSupplierPortalToken(
    @Param('id') id: string,
    @Query('hardDelete') hardDelete: string | undefined,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      revoked: true;
      hardDeleted: boolean;
      affectedCount: number;
      supplierId: string;
    }>
  > {
    this.assertInternalAuth(req);
    const isHard = hardDelete === 'true' || hardDelete === '1';
    const data = await this.onboarding.revokeSupplierPortalToken(id, {
      hardDelete: isHard,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Public Partner Magic-Link Portal (proxied via BFF with x-internal-secret) ---

  @Get('public-portal/:token')
  async getPublicSupplierPortal(
    @Param('token') token: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PublicSupplierPortalPayloadDto>> {
    this.assertInternalAuth(req);
    const data = await this.onboarding.getPublicPortalByToken(token);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('public-portal/:token/proposals')
  @HttpCode(HttpStatus.CREATED)
  async submitPublicPortalProposals(
    @Param('token') token: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{ createdCount: number; items: SupplierProductProposalDto[] }>
  > {
    this.assertInternalAuth(req);
    const parsed = parseWithZod(PublicSubmitProposalsSchema, body);
    const items = normalizeProposalItems(parsed);
    const data = await this.onboarding.createPublicPortalProposals(token, items);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Admin Proposals Inbox, Creation, Approval, Rejection & Cleanup ---

  @Get('proposals')
  async listProposals(
    @Query('status') status: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      items: SupplierProductProposalDto[];
      pendingCount: number;
      totalCount: number;
      openRfqs: OpenRfqSummaryDto[];
    }>
  > {
    this.assertInternalAuth(req);
    const data = await this.onboarding.listAdminProposals({ status, supplierId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('proposals/:id')
  async getProposalDetail(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierProductProposalDto>> {
    this.assertInternalAuth(req);
    const data = await this.onboarding.getProposalById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('proposals')
  @HttpCode(HttpStatus.CREATED)
  async createAdminProposals(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{ createdCount: number; items: SupplierProductProposalDto[] }>
  > {
    this.assertInternalAuth(req);
    const parsed = parseWithZod(AdminCreateProposalsSchema, body);
    const { supplierId, ...rest } = parsed;
    const items: CreateSupplierProposalItemInput[] =
      'items' in rest
        ? rest.items
        : [rest as CreateSupplierProposalItemInput];
    const data = await this.onboarding.createAdminProposals(supplierId, items);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('proposals/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveProposal(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierProductProposalDto>> {
    this.assertInternalAuth(req);
    const parsed = parseWithZod(ApproveProposalBodySchema, body);
    const reviewedBy =
      parsed.reviewedBy ??
      readSingleHeader(req.headers, 'x-user-email') ??
      readSingleHeader(req.headers, 'x-user-id');
    const data = await this.onboarding.approveProposal(id, {
      approvedProductId: parsed.approvedProductId,
      reviewedBy,
      reviewNote: parsed.reviewNote ?? null,
      skus: parsed.skus,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('proposals/:id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectProposal(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierProductProposalDto>> {
    this.assertInternalAuth(req);
    const parsed = parseWithZod(RejectProposalBodySchema, body);
    const reviewedBy =
      parsed?.reviewedBy ??
      readSingleHeader(req.headers, 'x-user-email') ??
      readSingleHeader(req.headers, 'x-user-id');
    const data = await this.onboarding.rejectProposal(id, {
      reviewNote: parsed?.reviewNote ?? null,
      reviewedBy,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Delete('proposals/:id')
  @HttpCode(HttpStatus.OK)
  async deleteProposal(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<{ deleted: true; id: string }>> {
    this.assertInternalAuth(req);
    const data = await this.onboarding.deleteProposal(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
