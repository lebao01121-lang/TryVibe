import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  Permission,
  Role,
  type AgencyGroupMaskedState,
  type AgencySettingsOverviewResponse,
  type ApiResponse,
  type JwtAccessPayload,
  type PublicAgencyProfileResponse,
  type TestAgencyIntegrationResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  CurrentUser,
  RequirePermissions,
  type AuthenticatedRequest,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { AgencyConfigSyncService } from './agency-config-sync.service';

export function assertAgencyOwnerSuperAdminWithMfa(
  user: JwtAccessPayload | undefined,
  correlationId: string,
  serviceName: string,
): JwtAccessPayload {
  if (!user || !user.sub) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.UNAUTHORIZED,
        'Vui lòng đăng nhập để truy cập Trung tâm Cài đặt & Kết nối Đại lý.',
        undefined,
        { correlationId, service: serviceName },
      ),
      HttpStatus.UNAUTHORIZED,
    );
  }
  if (!user.roles.includes(Role.SUPER_ADMIN)) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'Chỉ Chủ đại lý (SUPER_ADMIN) mới có quyền truy cập và thay đổi cài đặt hệ thống hoặc thông tin tài khoản nhân sự.',
        { roles: user.roles },
        { correlationId, service: serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }
  if (user.mfaVerified !== true) {
    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.MFA_REQUIRED,
        'Chủ đại lý bắt buộc hoàn tất xác thực bảo mật 2 lớp (2FA) trước khi thao tác cài đặt hệ thống.',
        { roles: user.roles },
        { correlationId, service: serviceName },
      ),
      HttpStatus.FORBIDDEN,
    );
  }
  return user;
}

@Controller(['api/v1', 'bff/v1'])
export class AdminAgencySettingsController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(AgencyConfigSyncService)
    private readonly agencyConfigSync: AgencyConfigSyncService,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  /**
   * Public Storefront & Admin login agency profile (`GET /api/v1/public/agency-profile`).
   * Gracefully falls back to `BRAND_IDENTITY` defaults when `auth-customer (:4001)` is unreachable.
   */
  @Get(['public/agency-profile', 'storefront/public/agency-profile'])
  async getPublicAgencyProfile(
    @Req() req: Request,
  ): Promise<ApiResponse<PublicAgencyProfileResponse>> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const data = await this.agencyConfigSync.getPublicAgencyProfile(
      req,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Masked overview across all 5 AES-256-GCM Vault groups + NAPAS 14-bank directory + live 4-channel social status.
   * Locked strictly to `SUPER_ADMIN + 2FA`.
   */
  @Get('admin/agency-settings')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async getAgencySettingsOverview(
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<AgencySettingsOverviewResponse>> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = assertAgencyOwnerSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    const data = await this.agencyConfigSync.getAdminAgencySettingsOverview(
      req,
      actor,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Unified live connection probe (`POST /api/v1/admin/agency-settings/test`).
   * Locked strictly to `SUPER_ADMIN + 2FA`.
   */
  @Post('admin/agency-settings/test')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async testAgencyIntegration(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<TestAgencyIntegrationResponse>> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = assertAgencyOwnerSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    const data = await this.agencyConfigSync.testAgencyIntegration(
      body,
      req,
      actor,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Updates an Agency Settings Vault group (`PUT /api/v1/admin/agency-settings/:group`),
   * enforcing Verify-Before-Save for `LIVE_SMTP`, forwarding Step-Up `currentPassword`,
   * coordinating Omnichannel runtime connectors, and broadcasting 0s hot-reload to `:4006`/`:4007`/`:4008`.
   * Locked strictly to `SUPER_ADMIN + 2FA`.
   */
  @Put('admin/agency-settings/:group')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async updateAgencySettingsGroup(
    @Param('group') group: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<ApiResponse<AgencyGroupMaskedState>> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = assertAgencyOwnerSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );
    const data = await this.agencyConfigSync.updateAgencySettingsGroup(
      group,
      body,
      req,
      actor,
      correlationId,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  /**
   * Staff Temporary Password Handover Reset (`POST /api/v1/admin/users/:id/reset-password`
   * & `POST /api/v1/users/:id/reset-password`), locked strictly to `SUPER_ADMIN + 2FA`.
   */
  @Post(['admin/users/:id/reset-password', 'users/:id/reset-password'])
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async adminResetStaffPassword(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = assertAgencyOwnerSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}/reset-password`,
      req,
      body: body ?? {},
      correlationId,
      extraHeaders: {
        'x-user-id': actor.sub,
        'x-user-email': actor.email,
        'x-actor-roles': actor.roles.join(','),
      },
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }

  /**
   * Staff Contact Profile Update (`PATCH /api/v1/admin/users/:id/profile`
   * & `PATCH /api/v1/users/:id/profile`), locked strictly to `SUPER_ADMIN + 2FA`.
   */
  @Patch(['admin/users/:id/profile', 'users/:id/profile'])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async adminUpdateStaffProfile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = assertAgencyOwnerSuperAdminWithMfa(
      currentUser ?? req.user,
      correlationId,
      this.config.serviceName,
    );

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.authCustomerUrl}/v1/users/${encodeURIComponent(id)}/profile`,
      req,
      body: body ?? {},
      correlationId,
      extraHeaders: {
        'x-user-id': actor.sub,
        'x-user-email': actor.email,
        'x-actor-roles': actor.roles.join(','),
      },
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream);
  }
}
