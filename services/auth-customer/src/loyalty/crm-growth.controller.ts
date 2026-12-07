import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  AddWishlistItemSchema,
  AdminAdjustLoyaltyPointsSchema,
  createApiResponse,
  ErrorCode,
  GrantKolVipPerkInputSchema,
  LoyaltyTxTypeSchema,
  Permission,
  Role,
  type ApiResponse,
  type GrantKolVipPerkResult,
} from '@atelier/contracts';
import {
  ApiDomainException,
  extractClientIp,
  getCorrelationIdFromRequest,
  parseWithZod,
} from '../common/api-exception';
import { AUTH_CONFIG_TOKEN, SERVICE_NAME, type AuthCustomerConfig } from '../config/env';
import { constantTimeEqualString } from '../crypto/jwks.service';
import { AuthService } from '../services/auth.service';
import {
  LoyaltyService,
  type CustomerLoyaltyOverview,
  type CustomerReferralOverview,
  type EarnOrBurnLoyaltyResult,
} from './loyalty.service';
import {
  RfmSegmentationService,
  type RfmSegmentsOverview,
} from './rfm.service';
import {
  WishlistService,
  type CustomerWishlistItemView,
} from './wishlist.service';

const InternalEarnOrBurnSchema = z.object({
  userId: z.string().trim().min(1).nullable().optional(),
  txType: LoyaltyTxTypeSchema,
  orderId: z.string().trim().min(1).nullable().optional(),
  orderCode: z.string().trim().min(1).max(64).nullable().optional(),
  rmaId: z.string().trim().min(1).nullable().optional(),
  netPaidVnd: z.coerce.number().nonnegative().optional(),
  orderEligibleVnd: z.coerce.number().nonnegative().optional(),
  refundAmountVnd: z.coerce.number().nonnegative().optional(),
  orderNetTotalVnd: z.coerce.number().nonnegative().optional(),
  refundRatio: z.coerce.number().min(0).max(1).optional(),
  points: z.coerce.number().int().optional(),
  pointsDelta: z.coerce.number().int().optional(),
  returnRedeemedPoints: z.boolean().optional(),
  referralCode: z.string().trim().max(40).nullable().optional(),
  referredUserId: z.string().trim().min(1).nullable().optional(),
  referenceType: z.string().trim().max(64).nullable().optional(),
  referenceId: z.string().trim().max(128).nullable().optional(),
  idempotencyKey: z.string().trim().max(160).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
  actorId: z.string().trim().nullable().optional(),
  actorEmail: z.string().trim().nullable().optional(),
});

const ClaimBirthdayVoucherSchema = z.object({
  userId: z.string().trim().min(1),
  nowIso: z.string().trim().optional(),
});

const AdminAdjustPointsBodySchema = AdminAdjustLoyaltyPointsSchema.extend({
  note: z.string().trim().max(500).optional(),
  actorId: z.string().trim().optional(),
  actorEmail: z.string().trim().optional(),
});

const RfmMetricItemSchema = z.object({
  userId: z.string().trim().min(1),
  orderCount: z.coerce.number().int().nonnegative(),
  totalSpendVnd: z.coerce.number().nonnegative(),
  lastOrderAt: z.string().nullable().optional(),
  recencyDays: z.coerce.number().int().nonnegative().optional(),
});

const RecomputeRfmBodySchema = z
  .object({
    metrics: z.array(RfmMetricItemSchema).optional(),
    includeAllCustomers: z.boolean().optional(),
    nowIso: z.string().trim().optional(),
  })
  .optional();

const UpsertWishlistBodySchema = AddWishlistItemSchema.extend({
  productName: z.string().trim().max(255).nullable().optional(),
  productSlug: z.string().trim().max(255).nullable().optional(),
  imageUrl: z.string().trim().max(2048).nullable().optional(),
  priceDropAlertEnabled: z.boolean().optional(),
});

const VersionedKolVipPerkBodySchema = GrantKolVipPerkInputSchema.partial({
  affiliateId: true,
  affiliateCode: true,
}).extend({
  dailyTryonLimit: z.coerce.number().int().min(20).max(500).optional(),
  bonusCredits: z.coerce.number().int().min(0).max(200).optional(),
  reason: z.string().trim().max(500).optional(),
  actorId: z.string().trim().nullable().optional(),
  actorEmail: z.string().trim().nullable().optional(),
});

@Controller('v1')
export class CrmGrowthController {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly authService: AuthService,
    private readonly loyaltyService: LoyaltyService,
    private readonly rfmService: RfmSegmentationService,
    private readonly wishlistService: WishlistService,
  ) {}

  private hasValidInternalSecret(req: Request): boolean {
    const rawHeader = req.headers['x-internal-secret'];
    const candidate = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() ?? '';
    const expected = this.config.security.internalServiceSecret;
    return Boolean(candidate && expected && constantTimeEqualString(candidate, expected));
  }

  private assertInternalSecret(req: Request): void {
    if (!this.hasValidInternalSecret(req)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).',
      );
    }
  }

  private async assertCustomerSelfOrAdmin(req: Request, targetUserId: string): Promise<void> {
    if (this.hasValidInternalSecret(req)) {
      return;
    }
    const authUser = await this.authService.authenticateRequest(req);
    const isSelf = authUser.sub === targetUserId;
    const isAdmin =
      authUser.roles.includes(Role.SUPER_ADMIN) ||
      authUser.roles.includes(Role.ORDER_STAFF) ||
      authUser.roles.includes(Role.CATALOG_AI_OPERATOR);
    if (!isSelf && !isAdmin) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập dữ liệu của khách hàng khác.',
      );
    }
  }

  private async resolveMeUserId(req: Request): Promise<string> {
    if (this.hasValidInternalSecret(req)) {
      const rawHeader = req.headers['x-user-id'];
      const headerUserId = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim();
      if (headerUserId) {
        return headerUserId;
      }
    }
    const authUser = await this.authService.authenticateRequest(req);
    return authUser.sub;
  }

  private async assertCrmReadAccess(req: Request): Promise<void> {
    if (this.hasValidInternalSecret(req)) {
      return;
    }
    await this.authService.authenticateRequest(req, {
      requiredPermissions: [
        Permission.MARKETING_CAMPAIGN_MANAGE,
        Permission.ORDER_READ,
        Permission.CATALOG_PRODUCT_READ,
        Permission.ADMIN_AUDIT_READ,
        Permission.ADMIN_RBAC_MANAGE,
      ],
    });
  }

  // ============================================================================
  // 1. Internal Loyalty & RFM Endpoints (x-internal-secret)
  // ============================================================================

  @Post('internal/loyalty/earn-or-burn')
  @HttpCode(HttpStatus.OK)
  async internalEarnOrBurnLoyalty(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<EarnOrBurnLoyaltyResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(InternalEarnOrBurnSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const data = await this.loyaltyService.earnOrBurn({
      ...input,
      correlationId,
      ipAddress: extractClientIp(req),
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('internal/loyalty/birthday-voucher/claim')
  @HttpCode(HttpStatus.OK)
  async internalClaimBirthdayVoucher(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      eligible: boolean;
      claimed: boolean;
      year: number;
      voucherCode: string | null;
      reason?: string;
    }>
  > {
    this.assertInternalSecret(req);
    const input = parseWithZod(ClaimBirthdayVoucherSchema, body);
    const now = input.nowIso && !Number.isNaN(Date.parse(input.nowIso))
      ? new Date(input.nowIso)
      : new Date();
    const data = await this.loyaltyService.claimBirthdayVoucher(input.userId, now);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('internal/crm/rfm/recompute')
  @HttpCode(HttpStatus.OK)
  async internalRecomputeRfm(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<Awaited<ReturnType<RfmSegmentationService['recomputeRfmSegments']>>>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(RecomputeRfmBodySchema, body ?? {});
    const now =
      input?.nowIso && !Number.isNaN(Date.parse(input.nowIso)) ? new Date(input.nowIso) : undefined;
    const data = await this.rfmService.recomputeRfmSegments({
      metrics: input?.metrics,
      includeAllCustomers: input?.includeAllCustomers,
      now,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('internal/customers/:id/kol-vip-perk')
  @HttpCode(HttpStatus.OK)
  async internalGrantKolVipPerkAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<GrantKolVipPerkResult>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(VersionedKolVipPerkBodySchema, body ?? {});
    const correlationId = getCorrelationIdFromRequest(req);
    const hdrActorId = req.headers['x-actor-id'] ?? req.headers['x-user-id'];
    const hdrActorEmail = req.headers['x-actor-email'] ?? req.headers['x-user-email'];
    const actorId =
      input.actorId ??
      ((Array.isArray(hdrActorId) ? hdrActorId[0] : hdrActorId)?.trim() || null);
    const actorEmail =
      input.actorEmail ??
      ((Array.isArray(hdrActorEmail) ? hdrActorEmail[0] : hdrActorEmail)?.trim() || null);

    const data = await this.loyaltyService.grantKolVipPerk({
      userId: id,
      affiliateId: input.affiliateId ?? null,
      affiliateCode: input.affiliateCode ?? null,
      grantDiamondTier: input.grantDiamondTier ?? true,
      bonusTryonDailyLimit: input.bonusTryonDailyLimit,
      dailyTryonLimit: input.dailyTryonLimit,
      bonusCredits: input.bonusCredits,
      note: input.note ?? input.reason ?? null,
      actorId,
      actorEmail,
      correlationId,
      ipAddress: extractClientIp(req),
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  // ============================================================================
  // 2. Customer Self (`/customers/me/*`) Endpoints (declared before `:userId`)
  // ============================================================================

  @Get('customers/me/loyalty')
  async getMyLoyalty(
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerLoyaltyOverview>> {
    const userId = await this.resolveMeUserId(req);
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.loyaltyService.getCustomerLoyalty(userId, {
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('customers/me/referral')
  async getMyReferral(@Req() req: Request): Promise<ApiResponse<CustomerReferralOverview>> {
    const userId = await this.resolveMeUserId(req);
    const data = await this.loyaltyService.getCustomerReferral(userId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('customers/me/wishlist')
  async getMyWishlist(@Req() req: Request): Promise<ApiResponse<CustomerWishlistItemView[]>> {
    const userId = await this.resolveMeUserId(req);
    const data = await this.wishlistService.listWishlist(userId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('customers/me/wishlist')
  @HttpCode(HttpStatus.CREATED)
  async addMyWishlistItem(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerWishlistItemView>> {
    const userId = await this.resolveMeUserId(req);
    const input = parseWithZod(UpsertWishlistBodySchema, body);
    const data = await this.wishlistService.addOrUpdateWishlistItem(userId, input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Delete('customers/me/wishlist/:productId')
  async deleteMyWishlistItem(
    @Param('productId') productId: string,
    @Req() req: Request,
  ): Promise<ApiResponse<{ deleted: boolean; productId: string }>> {
    const userId = await this.resolveMeUserId(req);
    const data = await this.wishlistService.removeWishlistItem(userId, productId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // ============================================================================
  // 3. Customer By ID (`/customers/:userId/*`) Endpoints
  // ============================================================================

  @Get('customers/:userId/loyalty')
  async getCustomerLoyaltyById(
    @Param('userId') userId: string,
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerLoyaltyOverview>> {
    await this.assertCustomerSelfOrAdmin(req, userId);
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.loyaltyService.getCustomerLoyalty(userId, {
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('customers/:userId/referral')
  async getCustomerReferralById(
    @Param('userId') userId: string,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerReferralOverview>> {
    await this.assertCustomerSelfOrAdmin(req, userId);
    const data = await this.loyaltyService.getCustomerReferral(userId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('customers/:userId/wishlist')
  async getCustomerWishlistById(
    @Param('userId') userId: string,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerWishlistItemView[]>> {
    await this.assertCustomerSelfOrAdmin(req, userId);
    const data = await this.wishlistService.listWishlist(userId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('customers/:userId/wishlist')
  @HttpCode(HttpStatus.CREATED)
  async addCustomerWishlistItemById(
    @Param('userId') userId: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerWishlistItemView>> {
    await this.assertCustomerSelfOrAdmin(req, userId);
    const input = parseWithZod(UpsertWishlistBodySchema, body);
    const data = await this.wishlistService.addOrUpdateWishlistItem(userId, input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Delete('customers/:userId/wishlist/:productId')
  async deleteCustomerWishlistItemById(
    @Param('userId') userId: string,
    @Param('productId') productId: string,
    @Req() req: Request,
  ): Promise<ApiResponse<{ deleted: boolean; productId: string }>> {
    await this.assertCustomerSelfOrAdmin(req, userId);
    const data = await this.wishlistService.removeWishlistItem(userId, productId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // ============================================================================
  // 4. Admin CRM RFM & Loyalty Endpoints
  // ============================================================================

  @Get('admin/crm/rfm-segments')
  async getAdminRfmSegments(
    @Query('segment') segment: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<RfmSegmentsOverview>> {
    await this.assertCrmReadAccess(req);
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.rfmService.listRfmSegments({
      segment,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('admin/crm/rfm-segments/recompute')
  @HttpCode(HttpStatus.OK)
  async recomputeAdminRfmSegments(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<Awaited<ReturnType<RfmSegmentationService['recomputeRfmSegments']>>>> {
    await this.assertCrmReadAccess(req);
    const input = parseWithZod(RecomputeRfmBodySchema, body ?? {});
    const now =
      input?.nowIso && !Number.isNaN(Date.parse(input.nowIso)) ? new Date(input.nowIso) : undefined;
    const data = await this.rfmService.recomputeRfmSegments({
      metrics: input?.metrics,
      includeAllCustomers: input?.includeAllCustomers,
      now,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('admin/crm/customers/:userId/loyalty')
  async getAdminCustomerLoyalty(
    @Param('userId') userId: string,
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<CustomerLoyaltyOverview>> {
    await this.assertCrmReadAccess(req);
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const data = await this.loyaltyService.getCustomerLoyalty(userId, {
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('admin/crm/customers/:userId/points-adjust')
  @HttpCode(HttpStatus.OK)
  async adminAdjustCustomerPoints(
    @Param('userId') userId: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<EarnOrBurnLoyaltyResult>> {
    let actorId: string | null = null;
    let actorEmail: string | null = null;

    if (this.hasValidInternalSecret(req)) {
      const hdrActorId = req.headers['x-actor-id'] ?? req.headers['x-user-id'];
      const hdrActorEmail = req.headers['x-actor-email'] ?? req.headers['x-user-email'];
      actorId = (Array.isArray(hdrActorId) ? hdrActorId[0] : hdrActorId)?.trim() || null;
      actorEmail = (Array.isArray(hdrActorEmail) ? hdrActorEmail[0] : hdrActorEmail)?.trim() || null;
    } else {
      const actor = await this.authService.authenticateRequest(req, {
        requireMfa: true,
        requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
      });
      if (!actor.roles.includes(Role.SUPER_ADMIN)) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phép điều chỉnh điểm thưởng khách hàng.',
        );
      }
      actorId = actor.sub;
      actorEmail = actor.email;
    }

    const input = parseWithZod(AdminAdjustPointsBodySchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const data = await this.loyaltyService.adminAdjustPoints({
      userId,
      pointsDelta: input.pointsDelta,
      reason: input.reason || input.note || '',
      actorId: actorId ?? input.actorId ?? null,
      actorEmail: actorEmail ?? input.actorEmail ?? null,
      correlationId,
      ipAddress: extractClientIp(req),
      idempotencyKey: input.idempotencyKey ?? null,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
