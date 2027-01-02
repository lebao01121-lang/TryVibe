import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  AgencySettingGroupSchema,
  createApiResponse,
  ErrorCode,
  InternalMarkAgencyGroupVerifiedRequestSchema,
  InternalVerifyStepUpRequestSchema,
  isStepUpRequiredForSettingGroup,
  Permission,
  Role,
  TestAgencyIntegrationRequestSchema,
  UpdateAgencySettingsGroupRequestSchema,
  type AgencyGroupMaskedState,
  type AgencySettingsOverviewResponse,
  type ApiResponse,
  type DecryptedAgencyRuntimeSnapshot,
  type InternalVerifyStepUpResponse,
  type PublicAgencyProfileResponse,
  type TestAgencyIntegrationResponse,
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
import { AgencySettingsVaultService } from '../services/agency-settings-vault.service';
import { AuthService } from '../services/auth.service';

@Controller('v1')
export class AgencySettingsController {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly authService: AuthService,
    private readonly vaultService: AgencySettingsVaultService,
  ) {}

  private hasValidInternalSecret(req: Request): boolean {
    return hasAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  private assertInternalSecret(req: Request): void {
    assertAuthInternalSecret(req, this.config.security.internalServiceSecret);
  }

  private async authenticateSuperAdminOrInternal(req: Request): Promise<{
    actorId: string | null;
    actorEmail: string | null;
    trustedInternal: boolean;
  }> {
    const isInternal = this.hasValidInternalSecret(req);
    const hasBearer = Boolean(extractBearerToken(req));

    if (hasBearer || !isInternal) {
      const actor = await this.authService.authenticateRequest(req, {
        requireMfa: true,
        requiredPermissions: [Permission.ADMIN_RBAC_MANAGE],
      });
      if (!actor.roles.includes(Role.SUPER_ADMIN) || actor.mfaVerified !== true) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Chỉ Chủ đại lý (SUPER_ADMIN) đã xác thực 2FA mới được phép truy cập Trung tâm Cài đặt & Kết nối Đại lý.',
        );
      }
      return {
        actorId: actor.sub,
        actorEmail: actor.email,
        trustedInternal: isInternal,
      };
    }

    const hdrActorId = req.headers['x-actor-id'] ?? req.headers['x-user-id'];
    const hdrActorEmail = req.headers['x-actor-email'] ?? req.headers['x-user-email'];
    return {
      actorId: (Array.isArray(hdrActorId) ? hdrActorId[0] : hdrActorId)?.trim() || null,
      actorEmail: (Array.isArray(hdrActorEmail) ? hdrActorEmail[0] : hdrActorEmail)?.trim() || null,
      trustedInternal: true,
    };
  }

  @Get('public/agency-profile')
  async getPublicAgencyProfile(
    @Req() req: Request,
  ): Promise<ApiResponse<PublicAgencyProfileResponse>> {
    const data = await this.vaultService.getPublicAgencyProfile();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('admin/agency-settings')
  async getMaskedAgencySettingsOverview(
    @Req() req: Request,
  ): Promise<ApiResponse<AgencySettingsOverviewResponse>> {
    await this.authenticateSuperAdminOrInternal(req);
    const data = await this.vaultService.getMaskedOverview();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Put('admin/agency-settings/:group')
  async updateAgencySettingsGroup(
    @Param('group') rawGroup: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<AgencyGroupMaskedState>> {
    const group = parseWithZod(AgencySettingGroupSchema, rawGroup);
    const input = parseWithZod(UpdateAgencySettingsGroupRequestSchema, body ?? {});
    const caller = await this.authenticateSuperAdminOrInternal(req);

    if (isStepUpRequiredForSettingGroup(group)) {
      if (caller.actorId && (!caller.trustedInternal || input.currentPassword !== undefined)) {
        await this.authService.verifyStepUpPassword(caller.actorId, input.currentPassword);
      } else if (!caller.trustedInternal) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.STEP_UP_AUTH_REQUIRED,
          'Thao tác cập nhật nhóm cài đặt nhạy cảm yêu cầu xác nhận mật khẩu Chủ đại lý.',
        );
      }
    }

    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = extractClientIp(req, this.config.security.trustedProxyCidrs);
    const data = await this.vaultService.updateGroup({
      group,
      input,
      actorId: caller.actorId,
      actorEmail: caller.actorEmail,
      correlationId,
      ipAddress,
    });

    return createApiResponse(data as AgencyGroupMaskedState, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('admin/agency-settings/test-email')
  @HttpCode(HttpStatus.OK)
  async testAgencyEmailIntegration(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<TestAgencyIntegrationResponse>> {
    const caller = await this.authenticateSuperAdminOrInternal(req);
    const input = parseWithZod(TestAgencyIntegrationRequestSchema, body ?? {});
    const data = await this.vaultService.testEmailIntegration({
      recipientEmail: input.recipientEmail,
      actorEmail: caller.actorEmail,
      candidatePayload: input.candidatePayload,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('internal/auth/verify-step-up')
  @HttpCode(HttpStatus.OK)
  async verifyInternalStepUp(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<InternalVerifyStepUpResponse>> {
    this.assertInternalSecret(req);
    const input = parseWithZod(InternalVerifyStepUpRequestSchema, body ?? {});
    const data = await this.authService.verifyStepUpPassword(
      input.userId,
      input.currentPassword,
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('internal/agency-settings/runtime-snapshot')
  async getInternalRuntimeSnapshot(
    @Req() req: Request,
  ): Promise<ApiResponse<DecryptedAgencyRuntimeSnapshot>> {
    this.assertInternalSecret(req);
    const data = await this.vaultService.getDecryptedRuntimeSnapshot();
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Put('internal/agency-settings/:group/verify-mark')
  async markInternalGroupVerification(
    @Param('group') rawGroup: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<AgencyGroupMaskedState>> {
    this.assertInternalSecret(req);
    const group = parseWithZod(AgencySettingGroupSchema, rawGroup);
    const input = parseWithZod(InternalMarkAgencyGroupVerifiedRequestSchema, body ?? {});
    const data = await this.vaultService.markVerificationResult(group, input.ok);
    return createApiResponse(data as AgencyGroupMaskedState, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
