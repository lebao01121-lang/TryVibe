import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  AuditActorType,
  AuditActorTypeSchema,
  createApiResponse,
  ErrorCode,
  GrantKolVipPerkInputSchema,
  Role,
  type ApiResponse,
  type GrantKolVipPerkResult,
} from '@atelier/contracts';
import {
  ApiDomainException,
  assertAuthInternalSecret,
  extractClientIp,
  getCorrelationIdFromRequest,
  parseWithZod,
} from '../common/api-exception';
import { AUTH_CONFIG_TOKEN, SERVICE_NAME, type AuthCustomerConfig } from '../config/env';
import {
  JwksService,
  type JwksRotationResult,
} from '../crypto/jwks.service';
import { AuditService, type AuditLogViewDto } from '../services/audit.service';
import { MailService } from '../infra/mail.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import {
  CustomerService,
  type MarketingRecipientDto,
  type TryOnQuotaViewDto,
  type UserCheckoutProfileDto,
} from '../services/customer.service';

const InternalMarketingRecipientsQuerySchema = z.object({
  minLoyaltyTier: z
    .preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toUpperCase() : undefined),
      z
        .enum(['ALL', 'SLEEPING', 'MEMBER', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'])
        .optional(),
    )
    .optional(),
});

const InternalGrantKolVipPerkBodySchema = GrantKolVipPerkInputSchema.partial({
  affiliateId: true,
  affiliateCode: true,
}).extend({
  dailyTryonLimit: z.coerce.number().int().min(20).max(500).optional(),
  bonusCredits: z.coerce.number().int().min(0).max(200).optional(),
  reason: z.string().trim().max(500).optional(),
  actorId: z.string().trim().nullable().optional(),
  actorEmail: z.string().trim().nullable().optional(),
});

const TryOnQuotaBonusSchema = z.object({
  userId: z.string().trim().min(1),
  bonusCredits: z.number().int().positive().max(100).default(5),
  reason: z.string().trim().max(240).optional(),
});

const InternalPhase5AuditLogSchema = z.object({
  actorId: z.string().nullable().optional(),
  actorEmail: z.string().nullable().optional(),
  actorType: AuditActorTypeSchema.default(AuditActorType.USER),
  action: z.string().trim().min(1).max(120),
  targetType: z.string().trim().min(1).max(120).optional(),
  resourceType: z.string().trim().min(1).max(120).optional(),
  targetId: z.string().nullable().optional(),
  resourceId: z.string().nullable().optional(),
  beforeJsonb: z.record(z.unknown()).nullable().optional(),
  afterJsonb: z.record(z.unknown()).nullable().optional(),
  metadataJson: z.record(z.unknown()).optional(),
  metadata: z.record(z.unknown()).optional(),
  correlationId: z.string().nullable().optional(),
  ipAddress: z.string().nullable().optional(),
});

const InternalGuestOrderOtpEmailSchema = z.object({
  email: z.string().trim().email(),
  orderCode: z.string().trim().min(4).max(64),
  otp: z.string().trim().regex(/^\d{6}$/, 'Mã OTP phải gồm đúng 6 chữ số.'),
  ttlSeconds: z.coerce.number().int().min(30).max(3600).default(300),
});

const InternalJwksRotateBodySchema = z.object({
  graceWindowSeconds: z.coerce
    .number()
    .int()
    .min(1)
    .max(30 * 24 * 60 * 60)
    .optional(),
});

@Controller('internal')
export class InternalAuthController {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly customerService: CustomerService,
    private readonly auditService: AuditService,
    private readonly mailService: MailService,
    @Optional() @Inject(JwksService) private readonly jwksService?: JwksService,
  ) {}

  private assertInternalSecret(req: Request): void {
    assertAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  @Post('jwks/rotate')
  @HttpCode(HttpStatus.OK)
  rotateJwks(
    @Body() body: unknown,
    @Req() req: Request,
  ): ApiResponse<JwksRotationResult> {
    this.assertInternalSecret(req);
    if (!this.jwksService) {
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'JwksService chưa sẵn sàng để xoay vòng khóa JWKS.',
      );
    }
    const input = parseWithZod(InternalJwksRotateBodySchema, body ?? {});
    const correlationId = getCorrelationIdFromRequest(req);
    const data = this.jwksService.rotateKeyPair(input.graceWindowSeconds);

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('auth/tryon-quota/bonus')
  @HttpCode(HttpStatus.OK)
  async grantTryOnQuotaBonus(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<TryOnQuotaViewDto & { bonusCredits: number }>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(TryOnQuotaBonusSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const data = await this.customerService.grantTryOnQuotaBonus({
      userId: input.userId,
      bonusCredits: input.bonusCredits,
      reason: input.reason,
      correlationId,
      ipAddress: extractClientIp(req),
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('auth/users/:userId/checkout-profile')
  async getUserCheckoutProfile(
    @Param('userId') userId: string,
    @Req() req: Request,
  ): Promise<ApiResponse<UserCheckoutProfileDto>> {
    this.assertInternalSecret(req);
    const data = await this.customerService.getCheckoutProfile(userId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('auth/audit-logs')
  @HttpCode(HttpStatus.CREATED)
  async createInternalAuditLog(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<AuditLogViewDto>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(InternalPhase5AuditLogSchema, body);
    const reqCorrelationId = getCorrelationIdFromRequest(req);

    const data = await this.auditService.record({
      actorId: input.actorId ?? null,
      actorEmail: input.actorEmail ?? null,
      actorType: input.actorType,
      action: input.action,
      resourceType: input.targetType ?? input.resourceType ?? 'system',
      resourceId: input.targetId ?? input.resourceId ?? null,
      beforeJsonb: input.beforeJsonb ?? null,
      afterJsonb: input.afterJsonb ?? input.metadataJson ?? null,
      metadata: input.metadataJson ?? input.metadata ?? {},
      correlationId: input.correlationId ?? reqCorrelationId,
      ipAddress: input.ipAddress ?? extractClientIp(req),
    });

    return createApiResponse(data, {
      correlationId: reqCorrelationId,
      service: SERVICE_NAME,
    });
  }

  @Post('auth/guest-order-otp-email')
  @HttpCode(HttpStatus.OK)
  async sendGuestOrderOtpEmail(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ sent: boolean; orderCode: string; ttlSeconds: number }>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(InternalGuestOrderOtpEmailSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);

    try {
      await this.mailService.sendGuestOrderOtpEmail({
        to: input.email,
        orderCode: input.orderCode,
        otp: input.otp,
        ttlSeconds: input.ttlSeconds,
      });
    } catch (error) {
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể gửi email OTP xác thực đơn hàng qua máy chủ SMTP lúc này.',
        { detail: error instanceof Error ? error.message : String(error) },
      );
    }

    return createApiResponse(
      {
        sent: true,
        orderCode: input.orderCode,
        ttlSeconds: input.ttlSeconds,
      },
      {
        correlationId,
        service: SERVICE_NAME,
      },
    );
  }
}

@Controller('internal/customers')
export class InternalCustomerController {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly loyaltyService: LoyaltyService,
    @Optional() private readonly customerService?: CustomerService,
  ) {}

  private assertInternalSecret(req: Request): void {
    assertAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  @Get('marketing-recipients')
  async listMarketingRecipients(
    @Query() rawQuery: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<MarketingRecipientDto[]>> {
    this.assertInternalSecret(req);
    if (!this.customerService) {
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'CustomerService chưa sẵn sàng.',
      );
    }
    const query = parseWithZod(InternalMarketingRecipientsQuerySchema, rawQuery ?? {});
    const data = await this.customerService.listMarketingRecipients({
      minLoyaltyTier:
        query.minLoyaltyTier && query.minLoyaltyTier !== 'ALL'
          ? query.minLoyaltyTier
          : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  private assertSuperAdminWithMfaHeaders(req: Request): {
    actorId: string | null;
    actorEmail: string | null;
  } {
    const rolesRaw = [req.headers['x-actor-roles'], req.headers['x-user-role'], req.headers['x-user-roles']]
      .flat()
      .filter((v): v is string => typeof v === 'string')
      .join(',');
    const roles = rolesRaw.split(',').map((r) => r.trim().toUpperCase()).filter(Boolean);
    if (!roles.includes(Role.SUPER_ADMIN)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phép cấp đặc quyền KOL DIAMOND.',
      );
    }
    const mfaRaw = req.headers['x-mfa-verified'];
    const mfaVal = (Array.isArray(mfaRaw) ? mfaRaw[0] : mfaRaw)?.trim().toLowerCase();
    if (mfaVal !== 'true') {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MFA_REQUIRED,
        'Cấp đặc quyền KOL DIAMOND bắt buộc phiên SUPER_ADMIN đã xác thực 2 lớp (2FA).',
      );
    }
    const hdrActorId = req.headers['x-actor-id'] ?? req.headers['x-user-id'];
    const hdrActorEmail = req.headers['x-actor-email'] ?? req.headers['x-user-email'];
    return {
      actorId: (Array.isArray(hdrActorId) ? hdrActorId[0] : hdrActorId)?.trim() || null,
      actorEmail: (Array.isArray(hdrActorEmail) ? hdrActorEmail[0] : hdrActorEmail)?.trim() || null,
    };
  }

  @Post(':id/kol-vip-perk')
  @HttpCode(HttpStatus.OK)
  async grantKolVipPerk(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<GrantKolVipPerkResult>> {
    this.assertInternalSecret(req);
    const verifiedActor = this.assertSuperAdminWithMfaHeaders(req);
    const input = parseWithZod(InternalGrantKolVipPerkBodySchema, body ?? {});
    const correlationId = getCorrelationIdFromRequest(req);
    const actorId = verifiedActor.actorId ?? input.actorId ?? null;
    const actorEmail = verifiedActor.actorEmail ?? input.actorEmail ?? null;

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
}
