import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  AdminCreateUserDtoSchema,
  AdminResetStaffPasswordRequestSchema,
  AdminUpdateStaffProfileRequestSchema,
  AuditActorType,
  AuditActorTypeSchema,
  createApiResponse,
  ErrorCode,
  isMfaRequiredForRoles,
  Permission,
  Role,
  UpdateRolePermissionsSchema,
  UpdateUserRolesSchema,
  UpdateUserStatusSchema,
  type AdminResetStaffPasswordResponse,
  type ApiResponse,
  type AuditChainVerifyResultDto,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  ApiDomainException,
  assertAuthInternalSecret,
  extractBearerToken,
  extractClientIp,
  getCorrelationIdFromRequest,
  hasAuthInternalSecret,
  parseWithZod,
} from '../common/api-exception';
import { AUTH_CONFIG_TOKEN, SERVICE_NAME, type AuthCustomerConfig } from '../config/env';
import {
  AuditService,
  type AuditLogViewDto,
  type PaginatedAuditLogsView,
} from '../services/audit.service';
import { AuthService, type ExtendedUserSummaryDto } from '../services/auth.service';
import {
  CustomerService,
  type PaginatedAdminCustomersResult,
  type TryOnQuotaViewDto,
} from '../services/customer.service';
import {
  IamService,
  type ResetUserTwoFactorResult,
  type RoleDetailDto,
  type SoftDeleteUserResult,
} from '../services/iam.service';

const InternalAuditLogSchema = z.object({
  actorId: z.string().nullable().optional(),
  actorEmail: z.string().nullable().optional(),
  actorType: AuditActorTypeSchema.default(AuditActorType.USER),
  action: z.string().trim().min(1).max(120),
  resourceType: z.string().trim().min(1).max(120),
  resourceId: z.string().nullable().optional(),
  beforeJsonb: z.record(z.unknown()).nullable().optional(),
  afterJsonb: z.record(z.unknown()).nullable().optional(),
  before_jsonb: z.record(z.unknown()).nullable().optional(),
  after_jsonb: z.record(z.unknown()).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
  correlationId: z.string().nullable().optional(),
  ipAddress: z.string().nullable().optional(),
});

@Controller('v1')
export class IamController {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly authService: AuthService,
    private readonly iamService: IamService,
    private readonly auditService: AuditService,
    private readonly customerService: CustomerService,
  ) {}

  private hasValidInternalSecret(req: Request): boolean {
    return hasAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  private assertInternalSecret(req: Request): void {
    assertAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  @Get('me/tryon-quota')
  async getMeTryOnQuota(@Req() req: Request): Promise<ApiResponse<TryOnQuotaViewDto>> {
    const authUser = await this.authService.authenticateRequest(req);
    const data = await this.customerService.getTryOnQuota(authUser.sub);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('customers')
  async listCustomersAdmin(
    @Query('q') q: string | undefined,
    @Query('search') search: string | undefined,
    @Query('vipTier') vipTier: string | undefined,
    @Query('loyaltyTier') loyaltyTier: string | undefined,
    @Query('isActive') isActiveRaw: string | undefined,
    @Query('status') status: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('pageSize') pageSize: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PaginatedAdminCustomersResult>> {
    if (Boolean(extractBearerToken(req)) || !this.hasValidInternalSecret(req)) {
      await this.authService.authenticateRequest(req, {
        requireMfa: true,
        requiredPermissions: [
          Permission.ORDER_READ,
          Permission.ADMIN_AUDIT_READ,
          Permission.ADMIN_RBAC_MANAGE,
        ],
      });
    } else {
      const rolesRaw = [
        req.headers['x-actor-roles'],
        req.headers['x-user-role'],
        req.headers['x-user-roles'],
      ]
        .flat()
        .filter((v): v is string => typeof v === 'string')
        .join(',');
      const roles = rolesRaw
        .split(',')
        .map((r) => r.trim().toUpperCase())
        .filter(Boolean) as Role[];
      if (roles.length > 0 && isMfaRequiredForRoles(roles)) {
        const mfaRaw = req.headers['x-mfa-verified'];
        const mfaVal = (Array.isArray(mfaRaw) ? mfaRaw[0] : mfaRaw)?.trim().toLowerCase();
        if (mfaVal !== 'true') {
          throw new ApiDomainException(
            HttpStatus.FORBIDDEN,
            ErrorCode.MFA_REQUIRED,
            'Truy cập danh sách khách hàng bắt buộc phiên xác thực 2 lớp (2FA).',
          );
        }
      }
    }

    let isActive: boolean | undefined;
    if (isActiveRaw !== undefined && isActiveRaw !== '') {
      const lowered = isActiveRaw.trim().toLowerCase();
      if (lowered === 'true' || lowered === '1') isActive = true;
      else if (lowered === 'false' || lowered === '0') isActive = false;
    }

    const rawLimit = limit ?? pageSize;
    const data = await this.customerService.listCustomersAdmin({
      q,
      search,
      vipTier,
      loyaltyTier,
      isActive,
      status,
      page: page ? Number.parseInt(page, 10) : undefined,
      limit: rawLimit ? Number.parseInt(rawLimit, 10) : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('users')
  async listUsers(
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Query('role') role: string | undefined,
    @Query('status') status: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('pageSize') pageSize: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<ExtendedUserSummaryDto[]>> {
    await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const rawLimit = limit ?? pageSize;
    const parsedPage = page ? Number.parseInt(page, 10) : undefined;
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const data = await this.iamService.listUsers({
      search: search ?? q,
      role,
      status,
      ...(parsedPage !== undefined && Number.isFinite(parsedPage) ? { page: parsedPage } : {}),
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('users')
  @HttpCode(HttpStatus.CREATED)
  async createUser(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ExtendedUserSummaryDto>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(AdminCreateUserDtoSchema, body);
    const data = await this.iamService.createUser(actor, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Delete('users/:id')
  async softDeleteUser(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SoftDeleteUserResult>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const data = await this.iamService.softDeleteUser(actor, id, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('users/:id/reset-2fa')
  @HttpCode(HttpStatus.OK)
  async resetUserTwoFactor(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<ResetUserTwoFactorResult>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    if (!actor.roles.includes(Role.SUPER_ADMIN) || actor.mfaVerified !== true) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phép đặt lại 2FA.',
      );
    }
    const data = await this.iamService.resetUserTwoFactor(actor, id, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('users/:id/reset-password')
  @HttpCode(HttpStatus.OK)
  async adminResetStaffPassword(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<AdminResetStaffPasswordResponse>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(AdminResetStaffPasswordRequestSchema, body ?? {});
    const data = await this.iamService.adminResetStaffPassword(actor, id, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('users/:id/profile')
  async adminUpdateStaffProfile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ExtendedUserSummaryDto>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(AdminUpdateStaffProfileRequestSchema, body ?? {});
    const data = await this.iamService.adminUpdateStaffProfile(actor, id, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('users/:id/roles')
  async updateUserRoles(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<UserSummaryDto>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(UpdateUserRolesSchema, body);
    const data = await this.iamService.updateUserRoles(actor, id, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('users/:id/status')
  async updateUserStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<UserSummaryDto>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(UpdateUserStatusSchema, body);
    const data = await this.iamService.updateUserStatus(actor, id, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('roles')
  async listRoles(@Req() req: Request): Promise<ApiResponse<RoleDetailDto[]>> {
    await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const data = await this.iamService.listRoles();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Put('roles/:id/permissions')
  async updateRolePermissions(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<RoleDetailDto>> {
    const actor = await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
    });
    const input = parseWithZod(UpdateRolePermissionsSchema, body);
    const data = await this.iamService.updateRolePermissions(actor, id, input, req);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('audit-logs')
  async listAuditLogs(
    @Query('action') action: string | undefined,
    @Query('actor') actor: string | undefined,
    @Query('actorType') actorType: string | undefined,
    @Query('resourceType') resourceType: string | undefined,
    @Query('correlationId') correlationId: string | undefined,
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('offset') offset: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PaginatedAuditLogsView>> {
    await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_AUDIT_READ, Permission.ADMIN_RBAC_MANAGE],
    });
    const data = await this.auditService.listPaginated({
      action,
      actor,
      actorType,
      resourceType,
      correlationId,
      search: search ?? q,
      from,
      to,
      page: page ? Number.parseInt(page, 10) : undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      offset: offset ? Number.parseInt(offset, 10) : undefined,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('admin/audit-logs')
  async listAdminAuditLogsAlias(
    @Query('action') action: string | undefined,
    @Query('actor') actor: string | undefined,
    @Query('actorType') actorType: string | undefined,
    @Query('resourceType') resourceType: string | undefined,
    @Query('correlationId') correlationId: string | undefined,
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('offset') offset: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PaginatedAuditLogsView>> {
    return this.listAuditLogs(
      action,
      actor,
      actorType,
      resourceType,
      correlationId,
      search,
      q,
      from,
      to,
      page,
      limit,
      offset,
      req,
    );
  }

  @Get('audit-logs/verify-chain')
  async verifyAuditLogChain(
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<AuditChainVerifyResultDto>> {
    await this.authService.authenticateRequest(req, {
      requireMfa: true,
      requiredPermissions: [Permission.ADMIN_AUDIT_READ, Permission.ADMIN_RBAC_MANAGE],
    });
    const parsedLimit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
    const clampedLimit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 10_000)
        : undefined;
    const data = await this.auditService.verifyChainIntegrity(
      clampedLimit !== undefined ? { limit: clampedLimit } : {},
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('admin/audit-logs/verify-chain')
  async verifyAdminAuditLogChainAlias(
    @Query('limit') limitRaw: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<AuditChainVerifyResultDto>> {
    return this.verifyAuditLogChain(limitRaw, req);
  }

  @Post('internal/audit-logs')
  @HttpCode(HttpStatus.CREATED)
  async recordInternalAuditLog(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<AuditLogViewDto>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(InternalAuditLogSchema, body);
    const reqCorrelationId = getCorrelationIdFromRequest(req);
    const data = await this.auditService.record({
      actorId: input.actorId ?? null,
      actorEmail: input.actorEmail ?? null,
      actorType: input.actorType,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      beforeJsonb: input.beforeJsonb ?? input.before_jsonb ?? null,
      afterJsonb: input.afterJsonb ?? input.after_jsonb ?? null,
      metadata: input.metadata ?? {},
      correlationId: input.correlationId ?? reqCorrelationId,
      ipAddress: input.ipAddress ?? extractClientIp(req),
    });

    return createApiResponse(data, {
      correlationId: reqCorrelationId,
      service: SERVICE_NAME,
    });
  }
}
