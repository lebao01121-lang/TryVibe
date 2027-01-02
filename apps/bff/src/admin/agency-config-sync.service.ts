import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import {
  AGENCY_GROUP_SECRET_FIELDS,
  AgencySettingGroupSchema,
  BRAND_IDENTITY,
  createApiErrorResponse,
  ErrorCode,
  ExternalMarketplacePlatform,
  isStepUpRequiredForSettingGroup,
  LegalEinvoiceDisplayConfigSchema,
  PublicAgencyProfileResponseSchema,
  redactRestrictedFields,
  Role,
  TestAgencyIntegrationRequestSchema,
  TestAgencyIntegrationResponseSchema,
  UpdateAgencySettingsGroupRequestSchema,
  UpdateOmnichannelConnectorsRequestSchema,
  type AgencyGroupMaskedState,
  type AgencySettingGroup,
  type AgencySettingsOverviewResponse,
  type DecryptedAgencyRuntimeSnapshot,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformValue,
  type JwtAccessPayload,
  type PublicAgencyProfileResponse,
  type TestAgencyIntegrationResponse,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import type { Request } from 'express';
import { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';
import { LivePlatformConnectorsService } from '../omnichannel/live-platform-connectors.service';

const HOT_RELOAD_TIMEOUT_MS = 4_000;

export type HotReloadTargetService =
  | 'order-rma'
  | 'payment-promo'
  | 'notify-review';

export interface HotReloadNodeResult {
  service: HotReloadTargetService;
  url: string;
  ok: boolean;
  status: number;
  error?: string;
}

export interface AgencyRuntimeBroadcastSummary {
  snapshotFetched: boolean;
  pushedAt: string;
  results: HotReloadNodeResult[];
}

const PLATFORM_LABELS_VI: Readonly<
  Record<ExternalMarketplacePlatformValue, string>
> = {
  FACEBOOK_MESSENGER: 'Facebook Messenger',
  ZALO_OA: 'Zalo Official Account (OA)',
  SHOPEE_SHOP: 'Shopee Shop',
  TIKTOK_SHOP: 'TikTok Shop',
};

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractEnvelopeData(body: unknown): Record<string, unknown> | null {
  const root = asPlainRecord(body);
  if (!root) {
    return null;
  }
  const inner = asPlainRecord(root.data);
  return inner ?? root;
}

function sanitizeNoCodeSummaryVi(raw: string): string {
  return raw
    .replace(/MISSING_LIVE_API_CREDENTIALS:\s*/gi, '')
    .replace(/\bOMNICHANNEL_[A-Z0-9_]+\b/g, 'khóa kết nối kênh')
    .replace(/\btrong\s+\.env\b/gi, 'trong Trung tâm Cài đặt Đại lý')
    .replace(/\bin\s+\.env\b/gi, 'trong Trung tâm Cài đặt Đại lý')
    .replace(/\.env/gi, 'cấu hình hệ thống');
}

function resolveSocialMarketplacePlatform(
  rawProvider?: string | null,
): ExternalMarketplacePlatformValue | null {
  if (typeof rawProvider !== 'string') {
    return null;
  }
  const normalized = rawProvider
    .trim()
    .replace(/[\s-]+/g, '_')
    .toUpperCase();
  if (!normalized) {
    return null;
  }
  switch (normalized) {
    case ExternalMarketplacePlatform.FACEBOOK_MESSENGER:
      return ExternalMarketplacePlatform.FACEBOOK_MESSENGER;
    case ExternalMarketplacePlatform.ZALO_OA:
      return ExternalMarketplacePlatform.ZALO_OA;
    case ExternalMarketplacePlatform.SHOPEE_SHOP:
      return ExternalMarketplacePlatform.SHOPEE_SHOP;
    case ExternalMarketplacePlatform.TIKTOK_SHOP:
      return ExternalMarketplacePlatform.TIKTOK_SHOP;
    default:
      return null;
  }
}

function scrubGroupDisplaySecrets(
  group: AgencySettingGroup,
  state: Record<string, unknown>,
): Record<string, unknown> {
  const display = asPlainRecord(state.display);
  if (!display) {
    return state;
  }
  const secretKeys = new Set<string>(AGENCY_GROUP_SECRET_FIELDS[group] ?? []);
  const cleanedDisplay: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(display)) {
    if (!secretKeys.has(k)) {
      cleanedDisplay[k] = v;
    }
  }
  return {
    ...state,
    display: cleanedDisplay,
  };
}

export function buildDefaultPublicAgencyProfile(): PublicAgencyProfileResponse {
  const legalDefaults = LegalEinvoiceDisplayConfigSchema.parse({});
  return PublicAgencyProfileResponseSchema.parse({
    agencyDisplayName: legalDefaults.agencyDisplayName || BRAND_IDENTITY.fullName,
    sellerLegalName:
      legalDefaults.sellerLegalName || BRAND_IDENTITY.fullNameUpper,
    sellerTaxCode: legalDefaults.sellerTaxCode,
    sellerAddress: legalDefaults.sellerAddress,
    hotlinePhone: legalDefaults.hotlinePhone,
    billingEmail: legalDefaults.billingEmail,
    updatedAt: null,
  });
}

@Injectable()
export class AgencyConfigSyncService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Optional()
    @Inject(LivePlatformConnectorsService)
    private readonly livePlatformConnectors?: LivePlatformConnectorsService,
    @Optional()
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  private buildActorHeaders(actor: JwtAccessPayload): Record<string, string> {
    return {
      'x-actor-id': actor.sub,
      'x-actor-email': actor.email,
      'x-user-id': actor.sub,
      'x-user-email': actor.email,
      'x-actor-roles': actor.roles.join(','),
    };
  }

  private buildAuthCustomerAdminHeaders(
    req: Request,
    actor: JwtAccessPayload,
  ): Record<string, string> {
    const hasBearer =
      typeof req.headers?.authorization === 'string' &&
      req.headers.authorization.trim().toLowerCase().startsWith('bearer ');
    return {
      ...this.buildActorHeaders(actor),
      // Only attach x-internal-secret fallback when invoked in an internal/unit context
      // without a client Bearer token; when Bearer is present, auth-customer authenticates
      // the JWT directly and enforces Step-Up password checks with trustedInternal=false.
      ...(!hasBearer
        ? { 'x-internal-secret': this.config.internalServiceSecret }
        : {}),
    };
  }

  private async verifyInlineStepUpOtp(
    otpCode: string,
    otpMethod: 'EMAIL_OTP' | 'TOTP' | undefined,
    req: Request,
    actor: JwtAccessPayload,
    correlationId: string,
  ): Promise<boolean> {
    const method = otpMethod === 'EMAIL_OTP' ? 'EMAIL_OTP' : 'TOTP';
    const primaryPath =
      method === 'EMAIL_OTP'
        ? '/v1/auth/2fa/email-otp/verify'
        : '/v1/auth/2fa/totp/verify';
    const fallbackPath =
      method === 'EMAIL_OTP'
        ? '/v1/2fa/email-otp/verify'
        : '/v1/2fa/totp/verify';
    const authHeader =
      typeof req.headers?.authorization === 'string'
        ? req.headers.authorization
        : undefined;
    const extraHeaders: Record<string, string> = {
      ...this.buildActorHeaders(actor),
      ...(authHeader ? { authorization: authHeader } : {}),
    };
    const payload = { code: otpCode.trim(), method };

    let verifyRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}${primaryPath}`,
      req,
      body: payload,
      correlationId,
      timeoutMs: 8_000,
      extraHeaders,
    });
    if (verifyRes.status === 404) {
      verifyRes = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.authCustomerUrl}${fallbackPath}`,
        req,
        body: payload,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders,
      });
    }
    if (!verifyRes.ok) return false;
    const root = asPlainRecord(verifyRes.body);
    if (root && root.success === false) return false;
    const dataObj = extractEnvelopeData(verifyRes.body);
    if (dataObj && dataObj.verified === false) return false;
    return true;
  }

  private throwUpstreamFailure(
    status: number,
    body: unknown,
    fallbackMessageVi: string,
    correlationId: string,
  ): never {
    const bodyObj = asPlainRecord(body);
    if (bodyObj && (bodyObj.error || bodyObj.code || bodyObj.message)) {
      throw new HttpException(bodyObj, status);
    }
    throw new HttpException(
      createApiErrorResponse(
        status === HttpStatus.FORBIDDEN
          ? ErrorCode.FORBIDDEN
          : status === HttpStatus.UNAUTHORIZED
            ? ErrorCode.UNAUTHORIZED
            : status >= 500
              ? ErrorCode.DEPENDENCY_UNAVAILABLE
              : ErrorCode.VALIDATION_ERROR,
        fallbackMessageVi,
        undefined,
        { correlationId, service: this.config.serviceName },
      ),
      status,
    );
  }

  /**
   * Public Storefront & Admin login profile endpoint (`GET /api/v1/public/agency-profile`).
   * Gracefully falls back to `BRAND_IDENTITY` defaults if `auth-customer (:4001)` is unreachable.
   */
  async getPublicAgencyProfile(
    req: Request,
    correlationId: string,
  ): Promise<PublicAgencyProfileResponse> {
    try {
      const upstream = await this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.authCustomerUrl}/v1/public/agency-profile`,
        req,
        correlationId,
        timeoutMs: 3_500,
        disableRetry: true,
      });

      if (upstream.ok) {
        const rawData = extractEnvelopeData(upstream.body);
        const parsed = PublicAgencyProfileResponseSchema.safeParse(rawData);
        if (parsed.success) {
          const redacted = redactRestrictedFields(
            stripStorefrontSensitiveFields(parsed.data),
            [Role.CUSTOMER],
          );
          return PublicAgencyProfileResponseSchema.parse(redacted);
        }
      }
    } catch (err) {
      this.logger.warn(
        {
          correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Falling back to BRAND_IDENTITY defaults for public agency profile',
      );
    }

    const fallback = buildDefaultPublicAgencyProfile();
    return PublicAgencyProfileResponseSchema.parse(
      redactRestrictedFields(stripStorefrontSensitiveFields(fallback), [
        Role.CUSTOMER,
      ]),
    );
  }

  /**
   * Fetches masked Agency Settings overview from `:4001`, enriches `omnichannel.display.connectorsStatus`
   * from BFF `LivePlatformConnectorsService`, and applies `redactRestrictedFields()`.
   */
  async getAdminAgencySettingsOverview(
    req: Request,
    actor: JwtAccessPayload,
    correlationId: string,
  ): Promise<AgencySettingsOverviewResponse> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/agency-settings`,
      req,
      correlationId,
      extraHeaders: this.buildAuthCustomerAdminHeaders(req, actor),
    });

    if (!upstream.ok) {
      this.throwUpstreamFailure(
        upstream.status,
        upstream.body,
        'Không thể tải cấu hình Trung tâm Cài đặt & Kết nối Đại lý lúc này.',
        correlationId,
      );
    }

    const rawOverview = extractEnvelopeData(upstream.body);
    if (!rawOverview) {
      this.throwUpstreamFailure(
        HttpStatus.BAD_GATEWAY,
        null,
        'Phản hồi cấu hình Đại lý từ dịch vụ xác thực không hợp lệ.',
        correlationId,
      );
    }

    const rawGroups = asPlainRecord(rawOverview.groups) ?? {};
    const cleanedGroups: Record<string, unknown> = {};
    for (const groupKey of [
      'legal_einvoice',
      'payment_banking',
      'shipping_warehouse',
      'omnichannel',
      'email_oauth',
    ] as const) {
      const grpObj = asPlainRecord(rawGroups[groupKey]);
      if (grpObj) {
        cleanedGroups[groupKey] = scrubGroupDisplaySecrets(groupKey, grpObj);
      }
    }

    const omniGroup = asPlainRecord(cleanedGroups.omnichannel);
    if (omniGroup && this.livePlatformConnectors) {
      const omniDisplay = asPlainRecord(omniGroup.display) ?? {};
      cleanedGroups.omnichannel = {
        ...omniGroup,
        display: {
          ...omniDisplay,
          connectorsStatus: this.livePlatformConnectors.getConnectorsStatus(req),
        },
      };
    }

    const enriched = {
      ...rawOverview,
      groups: cleanedGroups,
    };

    return redactRestrictedFields(
      enriched,
      actor.roles,
      actor.permissions,
    ) as unknown as AgencySettingsOverviewResponse;
  }

  /**
   * Routes live integration probes across `:4001`, `:4006`, `:4007`, `:4008`, and BFF `LivePlatformConnectorsService`.
   * Marks `PUT /v1/internal/agency-settings/:group/verify-mark` on `:4001` when probing saved configuration (`!candidatePayload`).
   */
  async testAgencyIntegration(
    rawBody: unknown,
    req: Request,
    actor: JwtAccessPayload,
    correlationId: string,
  ): Promise<TestAgencyIntegrationResponse> {
    const parsedInput = TestAgencyIntegrationRequestSchema.safeParse(
      rawBody ?? {},
    );
    if (!parsedInput.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Yêu cầu kiểm tra kết nối tích hợp không hợp lệ.',
          { issues: parsedInput.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const input = parsedInput.data;
    const group = input.group ?? input.category;
    if (!group) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng chọn nhóm tích hợp cần kiểm tra kết nối (group).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const hasCandidatePayload = Boolean(
      input.candidatePayload && Object.keys(input.candidatePayload).length > 0,
    );

    let result: TestAgencyIntegrationResponse;
    let shouldPersistVerifyMark = !hasCandidatePayload;

    if (group === 'email_oauth') {
      const upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.authCustomerUrl}/v1/admin/agency-settings/test-email`,
        req,
        body: {
          ...input,
          group,
          recipientEmail: input.recipientEmail ?? actor.email,
        },
        correlationId,
        extraHeaders: this.buildAuthCustomerAdminHeaders(req, actor),
      });

      if (!upstream.ok) {
        if (upstream.status >= 500) {
          shouldPersistVerifyMark = false;
          result = this.buildUnavailableProbeResponse(
            group,
            input.provider ?? 'SMTP',
            'Dịch vụ gửi Email kiểm tra đang tạm thời gián đoạn. Vui lòng thử lại sau ít giây.',
          );
        } else {
          this.throwUpstreamFailure(
            upstream.status,
            upstream.body,
            'Không thể thực hiện gửi Email kiểm tra.',
            correlationId,
          );
        }
      } else {
        result = this.normalizeDownstreamProbeResult(
          group,
          input.provider ?? 'SMTP',
          upstream.body,
        );
      }
    } else if (group === 'payment_banking' || group === 'legal_einvoice') {
      const paymentBaseUrl =
        this.config.paymentPromoServiceUrl ||
        this.config.upstreams.paymentPromoUrl;
      result = await this.forwardInternalRuntimeProbe({
        targetUrl: `${paymentBaseUrl}/internal/runtime-config/probe`,
        group,
        defaultProvider: group === 'payment_banking' ? 'VIETQR' : 'EINVOICE',
        input,
        correlationId,
        onTransientUnavailable: () => {
          shouldPersistVerifyMark = false;
        },
      });
    } else if (group === 'shipping_warehouse') {
      const orderBaseUrl =
        this.config.orderRmaServiceUrl || this.config.upstreams.orderRmaUrl;
      result = await this.forwardInternalRuntimeProbe({
        targetUrl: `${orderBaseUrl}/internal/runtime-config/probe`,
        group,
        defaultProvider: 'SHIPPING',
        input,
        correlationId,
        onTransientUnavailable: () => {
          shouldPersistVerifyMark = false;
        },
      });
    } else {
      // group === 'omnichannel'
      const socialPlatform = resolveSocialMarketplacePlatform(input.provider);
      if (socialPlatform) {
        if (!this.livePlatformConnectors) {
          shouldPersistVerifyMark = false;
          result = this.buildUnavailableProbeResponse(
            'omnichannel',
            socialPlatform,
            'Bộ kết nối Đa kênh MXH & Sàn TMĐT chưa sẵn sàng trên cổng điều phối.',
          );
        } else {
          const probe =
            await this.livePlatformConnectors.probePlatform(socialPlatform);
          const labelVi = PLATFORM_LABELS_VI[socialPlatform];
          const summaryVi = probe.ok
            ? `Kết nối ${labelVi} hoạt động tốt${
                probe.accountName ? ` (${probe.accountName})` : ''
              }.`
            : sanitizeNoCodeSummaryVi(
                probe.error
                  ? `Kiểm tra kết nối ${labelVi} chưa thành công: ${probe.error}`
                  : `Kiểm tra kết nối ${labelVi} chưa thành công.`,
              );

          result = TestAgencyIntegrationResponseSchema.parse({
            group: 'omnichannel',
            provider: socialPlatform,
            ok: probe.ok,
            latencyMs: probe.latencyMs,
            summaryVi,
            checkedAt: probe.checkedAt,
            errorCode: probe.ok ? null : ErrorCode.INTEGRATION_VERIFY_FAILED,
            errorDetail: probe.error
              ? sanitizeNoCodeSummaryVi(probe.error)
              : null,
            previewPayload: {
              platform: probe.platform,
              statusCode: probe.statusCode,
              accountId: probe.accountId,
              accountName: probe.accountName,
            },
          });
        }
      } else {
        const notifyBaseUrl =
          this.config.notifyReviewServiceUrl ||
          this.config.upstreams.notifyReviewUrl;
        result = await this.forwardInternalRuntimeProbe({
          targetUrl: `${notifyBaseUrl}/internal/runtime-config/probe`,
          group: 'omnichannel',
          defaultProvider: 'zalo_zns',
          input: {
            ...input,
            provider: input.provider ?? 'zalo_zns',
          },
          correlationId,
          onTransientUnavailable: () => {
            shouldPersistVerifyMark = false;
          },
        });
      }
    }

    if (shouldPersistVerifyMark) {
      await this.markGroupVerificationOnVault(group, result.ok, correlationId);
    }

    return redactRestrictedFields(result, actor.roles, actor.permissions);
  }

  /**
   * Saves a configuration group to the AES-256-GCM Vault on `:4001` with:
   *  1. Verify-Before-Save `LIVE_SMTP` anti-lockout guard for `email_oauth`
   *  2. Step-Up `currentPassword` forwarding to `:4001`
   *  3. In-memory Omnichannel connector coordination (`persistToEnv: false` by default)
   *  4. 0-Second parallel hot-reload broadcast (`Promise.allSettled`) to `:4006`, `:4007`, `:4008`
   */
  async updateAgencySettingsGroup(
    rawGroup: string,
    rawBody: unknown,
    req: Request,
    actor: JwtAccessPayload,
    correlationId: string,
  ): Promise<AgencyGroupMaskedState> {
    const parsedGroup = AgencySettingGroupSchema.safeParse(rawGroup);
    if (!parsedGroup.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Nhóm cài đặt "${rawGroup}" không hợp lệ.`,
          { issues: parsedGroup.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const rawBodyRec = asPlainRecord(rawBody) ?? {};
    const rawOtpCode = rawBodyRec.otpCode;
    const rawOtpMethod = rawBodyRec.otpMethod;
    const otpCode =
      typeof rawOtpCode === 'string' && rawOtpCode.trim().length > 0
        ? rawOtpCode.trim()
        : undefined;
    const otpMethod: 'EMAIL_OTP' | 'TOTP' | undefined =
      rawOtpMethod === 'EMAIL_OTP' || rawOtpMethod === 'TOTP'
        ? rawOtpMethod
        : undefined;
    if (
      (rawOtpCode !== undefined && (!otpCode || !/^\d{6}$/.test(otpCode))) ||
      (rawOtpMethod !== undefined && otpMethod === undefined)
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã xác thực 2FA (otpCode / otpMethod) không hợp lệ (cần đúng 6 chữ số).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const { otpCode: _stripOtp, otpMethod: _stripMethod, ...restBody } = rawBodyRec;
    const parsedInput = UpdateAgencySettingsGroupRequestSchema.safeParse(restBody);
    if (!parsedInput.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu cập nhật cài đặt Đại lý không hợp lệ.',
          { issues: parsedInput.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const group = parsedGroup.data;
    const upstreamInput = parsedInput.data;
    const payloadRec = asPlainRecord(upstreamInput.payload) ?? {};
    const adminHeaders = this.buildAuthCustomerAdminHeaders(req, actor);

    // 0. OAuth2 Owner 2FA Step-Up Verification when saving sensitive sections without local password
    let verifiedViaInlineOtp = false;
    if (
      isStepUpRequiredForSettingGroup(group) &&
      !upstreamInput.currentPassword &&
      otpCode
    ) {
      const otpOk = await this.verifyInlineStepUpOtp(
        otpCode,
        otpMethod,
        req,
        actor,
        correlationId,
      );
      if (!otpOk) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.MFA_REQUIRED,
            'Mã xác thực 2FA (Email OTP / TOTP) không hợp lệ hoặc đã hết hạn.',
            { group, stepUpRequired: true },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
      verifiedViaInlineOtp = true;
    }

    // 1. Verify-Before-Save Anti-Lockout Guard for LIVE_SMTP
    let liveSmtpPreVerified = false;
    const allowSkipLiveVerify =
      Boolean(upstreamInput.skipLiveVerify) &&
      !isProductionRuntime(this.config.nodeEnv, this.config.appEnv);
    if (
      group === 'email_oauth' &&
      !allowSkipLiveVerify &&
      payloadRec.emailMode === 'LIVE_SMTP'
    ) {
      const probeUpstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.authCustomerUrl}/v1/admin/agency-settings/test-email`,
        req,
        body: {
          group: 'email_oauth',
          candidatePayload: payloadRec,
          recipientEmail: actor.email,
        },
        correlationId,
        extraHeaders: adminHeaders,
      });

      if (
        probeUpstream.status === HttpStatus.UNAUTHORIZED ||
        probeUpstream.status === HttpStatus.FORBIDDEN
      ) {
        this.throwUpstreamFailure(
          probeUpstream.status,
          probeUpstream.body,
          'Không đủ quyền xác thực để kiểm tra cấu hình Email hệ thống.',
          correlationId,
        );
      }

      const probeData = probeUpstream.ok
        ? extractEnvelopeData(probeUpstream.body)
        : null;
      const probeOk = Boolean(probeUpstream.ok && probeData?.ok === true);

      if (!probeOk) {
        const upstreamReason =
          (typeof probeData?.summaryVi === 'string' &&
            probeData.summaryVi.trim()) ||
          (typeof probeData?.errorDetail === 'string' &&
            probeData.errorDetail.trim()) ||
          null;
        const friendlyMessage = upstreamReason
          ? `Chưa lưu cấu hình Email thật để bảo vệ tài khoản Chủ đại lý khỏi bị khóa mã OTP 2 lớp: ${sanitizeNoCodeSummaryVi(upstreamReason)}`
          : 'Không thể lưu cấu hình Email thật vì kiểm tra gửi thư thử thất bại. Hệ thống giữ nguyên cấu hình an toàn trước đó để tránh khóa mã OTP Email 2 lớp của Chủ đại lý. Vui lòng kiểm tra lại Địa chỉ Email và Mật khẩu ứng dụng 16 ký tự.';

        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.INTEGRATION_VERIFY_FAILED,
            friendlyMessage,
            {
              group: 'email_oauth',
              emailMode: 'LIVE_SMTP',
              probe: probeData,
            },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.BAD_REQUEST,
        );
      }

      liveSmtpPreVerified = true;
    }

    // 2. Forward PUT /v1/admin/agency-settings/:group to auth-customer (:4001)
    const putUpstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.upstreams.authCustomerUrl}/v1/admin/agency-settings/${encodeURIComponent(group)}`,
      req,
      body: upstreamInput,
      correlationId,
      extraHeaders: verifiedViaInlineOtp
        ? {
            ...adminHeaders,
            'x-internal-secret': this.config.internalServiceSecret,
          }
        : adminHeaders,
    });

    if (!putUpstream.ok) {
      this.throwUpstreamFailure(
        putUpstream.status,
        putUpstream.body,
        'Không thể lưu cấu hình nhóm cài đặt Đại lý.',
        correlationId,
      );
    }

    let savedState = extractEnvelopeData(putUpstream.body);
    if (!savedState) {
      this.throwUpstreamFailure(
        HttpStatus.BAD_GATEWAY,
        null,
        'Phản hồi sau khi lưu cấu hình Đại lý không hợp lệ.',
        correlationId,
      );
    }

    if (liveSmtpPreVerified) {
      const marked = await this.markGroupVerificationOnVault(
        'email_oauth',
        true,
        correlationId,
      );
      if (marked) {
        savedState = marked;
      }
    }

    // 3. Coordinate Omnichannel live social/marketplace connectors in :4000 memory
    if (group === 'omnichannel' && this.livePlatformConnectors) {
      this.livePlatformConnectors.applyRuntimeVaultConfig?.(payloadRec, {
        persistedInVault: true,
      });
      const nestedUpdate = asPlainRecord(payloadRec.connectorsUpdate);
      const hasConnectorFields =
        payloadRec.publicWebhookBaseUrl !== undefined ||
        payloadRec.facebookMessenger !== undefined ||
        payloadRec.zaloOa !== undefined ||
        payloadRec.shopeeShop !== undefined ||
        payloadRec.tiktokShop !== undefined ||
        nestedUpdate !== null;

      if (hasConnectorFields) {
        const persistToEnv =
          typeof payloadRec.persistToEnv === 'boolean'
            ? payloadRec.persistToEnv
            : typeof nestedUpdate?.persistToEnv === 'boolean'
              ? nestedUpdate?.persistToEnv
              : false;

        const connectorPatch = UpdateOmnichannelConnectorsRequestSchema.parse({
          ...(nestedUpdate ?? {}),
          ...(payloadRec.publicWebhookBaseUrl !== undefined
            ? { publicWebhookBaseUrl: payloadRec.publicWebhookBaseUrl }
            : {}),
          ...(payloadRec.facebookMessenger !== undefined
            ? { facebookMessenger: payloadRec.facebookMessenger }
            : {}),
          ...(payloadRec.zaloOa !== undefined
            ? { zaloOa: payloadRec.zaloOa }
            : {}),
          ...(payloadRec.shopeeShop !== undefined
            ? { shopeeShop: payloadRec.shopeeShop }
            : {}),
          ...(payloadRec.tiktokShop !== undefined
            ? { tiktokShop: payloadRec.tiktokShop }
            : {}),
          persistToEnv,
        });

        await this.livePlatformConnectors.updateConnectorsConfig(
          connectorPatch,
          {
            correlationId,
            req,
            skipVaultWriteThrough: true,
          },
        );
      }
    }

    // 4. 0-Second Hot-Reload Broadcast to order-rma (:4006), payment-promo (:4007), notify-review (:4008)
    await this.broadcastRuntimeSnapshot(correlationId);

    if (this.cacheInvalidation) {
      void this.cacheInvalidation
        .invalidateAndRevalidate(
          ['storefront', 'agency-profile', 'bootstrap'],
          ['/', '/cua-hang', '/chinh-sach-bao-hanh', '/chinh-sach-doi-tra'],
          correlationId,
          ['agency-profile*', 'public:agency-profile*'],
        )
        .catch(() => undefined);
    }

    // 5. Enrich omnichannel connectorsStatus & strip restricted fields
    let finalState = scrubGroupDisplaySecrets(group, savedState);
    if (group === 'omnichannel' && this.livePlatformConnectors) {
      const displayObj = asPlainRecord(finalState.display) ?? {};
      finalState = {
        ...finalState,
        display: {
          ...displayObj,
          connectorsStatus: this.livePlatformConnectors.getConnectorsStatus(req),
        },
      };
    }

    return redactRestrictedFields(
      finalState,
      actor.roles,
      actor.permissions,
    ) as unknown as AgencyGroupMaskedState;
  }

  /**
   * Fetches decrypted `runtime-snapshot` from `:4001` (`x-internal-secret`) and pushes
   * `POST /internal/runtime-config/apply` (`{ snapshot }`, `AbortSignal.timeout(4000)`)
   * in parallel via `Promise.allSettled` to `:4006`, `:4007`, and `:4008`.
   */
  async broadcastRuntimeSnapshot(
    correlationId: string,
    onlyTargets?: readonly HotReloadTargetService[],
  ): Promise<AgencyRuntimeBroadcastSummary> {
    const pushedAt = new Date().toISOString();
    const snapshotUrl = `${this.config.upstreams.authCustomerUrl}/v1/internal/agency-settings/runtime-snapshot`;

    let snapshot: DecryptedAgencyRuntimeSnapshot | Record<string, unknown> | null =
      null;
    try {
      const snapRes = await fetch(snapshotUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
        signal: AbortSignal.timeout(HOT_RELOAD_TIMEOUT_MS),
      });

      if (snapRes.ok) {
        const rawJson: unknown = await snapRes.json().catch(() => null);
        snapshot = extractEnvelopeData(rawJson);
      } else {
        this.logger.warn(
          { status: snapRes.status, correlationId },
          'Failed to fetch runtime-snapshot from auth-customer for hot-reload broadcast',
        );
      }
    } catch (err) {
      this.logger.warn(
        {
          correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Error fetching runtime-snapshot from auth-customer for hot-reload broadcast',
      );
    }

    if (!snapshot) {
      return {
        snapshotFetched: false,
        pushedAt,
        results: [],
      };
    }

    const allTargets: ReadonlyArray<{
      service: HotReloadTargetService;
      baseUrl: string;
    }> = [
      {
        service: 'order-rma',
        baseUrl:
          this.config.orderRmaServiceUrl || this.config.upstreams.orderRmaUrl,
      },
      {
        service: 'payment-promo',
        baseUrl:
          this.config.paymentPromoServiceUrl ||
          this.config.upstreams.paymentPromoUrl,
      },
      {
        service: 'notify-review',
        baseUrl:
          this.config.notifyReviewServiceUrl ||
          this.config.upstreams.notifyReviewUrl,
      },
    ];

    const selectedTargets =
      onlyTargets && onlyTargets.length > 0
        ? allTargets.filter((item) => onlyTargets.includes(item.service))
        : allTargets;

    const payloadJson = JSON.stringify({ snapshot });
    const settled = await Promise.allSettled(
      selectedTargets.map(async (target): Promise<HotReloadNodeResult> => {
        const applyUrl = `${target.baseUrl.replace(/\/+$/, '')}/internal/runtime-config/apply`;
        const resp = await fetch(applyUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'x-correlation-id': correlationId,
          },
          body: payloadJson,
          signal: AbortSignal.timeout(HOT_RELOAD_TIMEOUT_MS),
        });
        return {
          service: target.service,
          url: applyUrl,
          ok: resp.ok,
          status: resp.status,
        };
      }),
    );

    const results: HotReloadNodeResult[] = settled.map((entry, idx) => {
      const target = selectedTargets[idx]!;
      const applyUrl = `${target.baseUrl.replace(/\/+$/, '')}/internal/runtime-config/apply`;
      if (entry.status === 'fulfilled') {
        return entry.value;
      }
      const errMsg =
        entry.reason instanceof Error
          ? entry.reason.message
          : String(entry.reason);
      this.logger.warn(
        {
          service: target.service,
          url: applyUrl,
          correlationId,
          err: errMsg,
        },
        'Non-fatal failure pushing runtime-config hot-reload snapshot to downstream service',
      );
      return {
        service: target.service,
        url: applyUrl,
        ok: false,
        status: 503,
        error: errMsg,
      };
    });

    return {
      snapshotFetched: true,
      pushedAt,
      results,
    };
  }

  /**
   * Background hot-sync triggered after `POST /api/v1/auth/first-run-claim` so
   * `payment-promo (:4007)` immediately reflects the newly claimed `legal_einvoice` seller header.
   */
  async syncLegalEinvoiceAfterFirstRunClaim(
    correlationId: string,
  ): Promise<AgencyRuntimeBroadcastSummary> {
    return this.broadcastRuntimeSnapshot(correlationId, ['payment-promo']);
  }

  private async forwardInternalRuntimeProbe(params: {
    targetUrl: string;
    group: AgencySettingGroup;
    defaultProvider: string;
    input: Record<string, unknown>;
    correlationId: string;
    onTransientUnavailable: () => void;
  }): Promise<TestAgencyIntegrationResponse> {
    const upstream = await this.proxy.request({
      method: 'POST',
      url: params.targetUrl,
      body: {
        ...params.input,
        group: params.group,
      },
      correlationId: params.correlationId,
      timeoutMs: 8_000,
      disableRetry: true,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (!upstream.ok) {
      if (upstream.status >= 500) {
        params.onTransientUnavailable();
        return this.buildUnavailableProbeResponse(
          params.group,
          typeof params.input.provider === 'string' &&
            params.input.provider.trim()
            ? params.input.provider.trim()
            : params.defaultProvider,
          'Phân hệ kiểm tra kết nối nội bộ đang tạm thời bận hoặc khởi động lại. Vui lòng thử lại sau ít giây.',
        );
      }
      this.throwUpstreamFailure(
        upstream.status,
        upstream.body,
        'Yêu cầu kiểm tra kết nối tích hợp không thành công.',
        params.correlationId,
      );
    }

    return this.normalizeDownstreamProbeResult(
      params.group,
      typeof params.input.provider === 'string' && params.input.provider.trim()
        ? params.input.provider.trim()
        : params.defaultProvider,
      upstream.body,
    );
  }

  private normalizeDownstreamProbeResult(
    group: AgencySettingGroup,
    fallbackProvider: string,
    rawUpstreamBody: unknown,
  ): TestAgencyIntegrationResponse {
    const data = extractEnvelopeData(rawUpstreamBody) ?? {};
    const directParse = TestAgencyIntegrationResponseSchema.safeParse(data);
    if (directParse.success) {
      return {
        ...directParse.data,
        summaryVi: sanitizeNoCodeSummaryVi(directParse.data.summaryVi),
        ...(directParse.data.errorDetail
          ? { errorDetail: sanitizeNoCodeSummaryVi(directParse.data.errorDetail) }
          : {}),
      };
    }

    const ok = Boolean(data.ok);
    const provider =
      typeof data.provider === 'string' && data.provider.trim()
        ? data.provider.trim()
        : fallbackProvider;
    const latencyMs =
      typeof data.latencyMs === 'number' &&
      Number.isFinite(data.latencyMs) &&
      data.latencyMs >= 0
        ? data.latencyMs
        : 0;
    const rawSummary =
      typeof data.summaryVi === 'string' && data.summaryVi.trim()
        ? data.summaryVi.trim()
        : typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : ok
            ? 'Kiểm tra kết nối thành công.'
            : 'Kiểm tra kết nối chưa thành công.';

    return TestAgencyIntegrationResponseSchema.parse({
      group,
      provider,
      ok,
      latencyMs,
      summaryVi: sanitizeNoCodeSummaryVi(rawSummary),
      checkedAt:
        typeof data.checkedAt === 'string' && data.checkedAt.trim()
          ? data.checkedAt
          : new Date().toISOString(),
      errorCode:
        typeof data.errorCode === 'string'
          ? data.errorCode
          : ok
            ? null
            : ErrorCode.INTEGRATION_VERIFY_FAILED,
      errorDetail:
        typeof data.errorDetail === 'string'
          ? sanitizeNoCodeSummaryVi(data.errorDetail)
          : null,
      previewPayload: asPlainRecord(data.previewPayload),
    });
  }

  private buildUnavailableProbeResponse(
    group: AgencySettingGroup,
    provider: string,
    summaryVi: string,
  ): TestAgencyIntegrationResponse {
    return TestAgencyIntegrationResponseSchema.parse({
      group,
      provider,
      ok: false,
      latencyMs: 0,
      summaryVi,
      checkedAt: new Date().toISOString(),
      errorCode: ErrorCode.DEPENDENCY_UNAVAILABLE,
      errorDetail: null,
      previewPayload: null,
    });
  }

  private async markGroupVerificationOnVault(
    group: AgencySettingGroup,
    ok: boolean,
    correlationId: string,
  ): Promise<Record<string, unknown> | null> {
    try {
      const verifyUrl = `${this.config.upstreams.authCustomerUrl}/v1/internal/agency-settings/${encodeURIComponent(group)}/verify-mark`;
      const resp = await fetch(verifyUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
        body: JSON.stringify({ ok }),
        signal: AbortSignal.timeout(HOT_RELOAD_TIMEOUT_MS),
      });
      if (!resp.ok) {
        return null;
      }
      const rawJson: unknown = await resp.json().catch(() => null);
      return extractEnvelopeData(rawJson);
    } catch {
      return null;
    }
  }
}
