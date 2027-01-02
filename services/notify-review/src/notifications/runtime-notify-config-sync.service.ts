import {
  BadRequestException,
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type nodemailer from 'nodemailer';
import { z } from 'zod';
import {
  AgencySettingGroup,
  BRAND_IDENTITY,
  DecryptedAgencyRuntimeSnapshotSchema,
  EmailOAuthRuntimeConfigSchema,
  ErrorCode,
  OmnichannelRuntimeConfigSchema,
  TestAgencyIntegrationRequestSchema,
  type AgencySettingGroup as AgencySettingGroupType,
  type EmailOAuthRuntimeConfig,
  type OmnichannelRuntimeConfig,
  type TestAgencyIntegrationResponse,
} from '@atelier/contracts';
import {
  asObjectRecord,
  createLogger,
  mergeRuntimeCandidatePayload,
  RuntimeConfigSyncEngine,
  unwrapRuntimeSnapshotCandidate,
  type RuntimeConfigProbeContext,
} from '@atelier/observability';
import { NOTIFY_CONFIG_TOKEN, SERVICE_NAME, type NotifyReviewConfig } from '../config/env';
import { NotificationService } from './notification.service';
import { ZaloZnsClient, type ZaloZnsDeliveryMode } from './zalo-zns.client';

export interface RuntimeNotifyConfigApplyResult {
  applied: true;
  appliedGroups: AgencySettingGroupType[];
  appliedAt: string;
  smtp: {
    smtpHost: string;
    smtpPort: number;
    smtpSecure: boolean;
    smtpAuthConfigured: boolean;
    smtpFrom: string;
  };
  zaloZns: {
    liveConfigured: boolean;
    deliveryMode: ZaloZnsDeliveryMode;
    templates: NotifyReviewConfig['zaloZns']['templates'];
  };
}

interface ParsedNotifyRuntimeSnapshot {
  emailOAuth: EmailOAuthRuntimeConfig | null;
  omnichannel: OmnichannelRuntimeConfig | null;
}

const SMTP_SECRET_KEYS = ['smtpPass', 'googleClientSecret', 'githubClientSecret'] as const;
const ZALO_SECRET_KEYS = ['zaloZnsSecretKey', 'zaloZnsRefreshToken', 'zaloZnsAccessToken'] as const;

function splitFromHeader(rawFrom: string): { fromName: string; fromEmail: string } {
  const trimmed = rawFrom.trim();
  const angleMatch = trimmed.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>\s*$/);
  if (angleMatch) {
    return {
      fromName: angleMatch[1]!.replace(/^["']+|["']+$/g, '').trim() || BRAND_IDENTITY.fullName,
      fromEmail: angleMatch[2]!.trim(),
    };
  }
  if (trimmed.includes('@') && !trimmed.includes(' ')) {
    return { fromName: BRAND_IDENTITY.fullName, fromEmail: trimmed };
  }
  return { fromName: BRAND_IDENTITY.fullName, fromEmail: 'no-reply@tryvibe.local' };
}

function probeResp(
  group: AgencySettingGroupType,
  provider: string,
  startedAt: number,
  checkedAt: string,
  ok: boolean,
  summaryVi: string,
  errorCode: ErrorCode | null,
  errorDetail: string | null,
  previewPayload: Record<string, unknown> | null = null,
): TestAgencyIntegrationResponse {
  return {
    group,
    provider,
    ok,
    latencyMs: Math.max(0, Date.now() - startedAt),
    summaryVi,
    checkedAt,
    errorCode,
    errorDetail,
    previewPayload,
  };
}

@Injectable()
export class RuntimeNotifyConfigSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:runtime-config`);
  private readonly engine: RuntimeConfigSyncEngine<
    ParsedNotifyRuntimeSnapshot,
    RuntimeNotifyConfigApplyResult,
    TestAgencyIntegrationResponse
  >;

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly notificationService: NotificationService,
    private readonly zaloZnsClient: ZaloZnsClient,
  ) {
    this.engine = new RuntimeConfigSyncEngine({
      serviceName: SERVICE_NAME,
      authBaseUrl: () => this.config.infra.authCustomerServiceUrl,
      internalSecret: () => this.config.internalServiceSecret,
      nodeEnv: this.config.nodeEnv,
      logger: this.logger,
      invalidSnapshotError: () =>
        new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Dữ liệu đồng bộ cấu hình thông báo runtime không hợp lệ.',
        }),
      parseSnapshot: (candidate) => this.parseSnapshotCandidate(candidate),
      onApply: (parsed) => this.applyParsedSnapshot(parsed),
      onProbe: (ctx) => this.handleProbe(ctx),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.engine.init();
  }

  onModuleDestroy(): void {
    this.engine.stopPolling();
  }

  private extractCurrentEmailRuntime(): EmailOAuthRuntimeConfig {
    const { smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFrom } = this.config.infra;
    const split = splitFromHeader(smtpFrom);
    const configuredPublicUrl = this.notificationService.getConfiguredPublicStorefrontUrl();
    return EmailOAuthRuntimeConfigSchema.parse({
      emailMode: smtpUser && smtpPass ? 'LIVE_SMTP' : 'LOCAL_MAILBOX',
      smtpPreset: smtpHost.includes('gmail')
        ? 'GMAIL'
        : smtpHost.includes('office365') || smtpHost.includes('outlook')
          ? 'MICROSOFT_365'
          : 'CUSTOM',
      smtpHost,
      smtpPort,
      smtpSecure,
      smtpUser: smtpUser ?? '',
      smtpPass: smtpPass ?? '',
      smtpFromName: split.fromName,
      smtpFromEmail: split.fromEmail,
      ...(configuredPublicUrl ? { publicStorefrontUrl: configuredPublicUrl } : {}),
    });
  }

  private extractCurrentOmnichannelRuntime(): OmnichannelRuntimeConfig {
    const z = this.config.zaloZns;
    return OmnichannelRuntimeConfigSchema.parse({
      publicWebhookBaseUrl: this.config.infra.bffUrl || 'http://localhost:4000',
      zaloZnsEnabled: this.zaloZnsClient.isLiveConfigured(),
      zaloZnsAppId: z.appId ?? '',
      zaloZnsSecretKey: z.secretKey ?? '',
      zaloZnsRefreshToken: z.refreshToken ?? '',
      zaloZnsAccessToken: z.accessToken ?? '',
      zaloZnsTemplateOrderConfirmed: z.templates.orderConfirmed,
      zaloZnsTemplateOrderShipped: z.templates.orderShipped,
      zaloZnsTemplateRmaUpdate: z.templates.rmaUpdate,
    });
  }

  private parseSnapshotCandidate(candidate: Record<string, unknown>): ParsedNotifyRuntimeSnapshot {
    const fullParsed = DecryptedAgencyRuntimeSnapshotSchema.safeParse(candidate);
    if (fullParsed.success) {
      return { emailOAuth: fullParsed.data.email_oauth, omnichannel: fullParsed.data.omnichannel };
    }

    let emailOAuth: EmailOAuthRuntimeConfig | null = null;
    let omnichannel: OmnichannelRuntimeConfig | null = null;

    if (candidate.email_oauth !== undefined) {
      const eoParsed = EmailOAuthRuntimeConfigSchema.safeParse(candidate.email_oauth);
      if (!eoParsed.success) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: eoParsed.error.issues[0]?.message || 'Cấu hình email_oauth không hợp lệ.',
          details: { issues: eoParsed.error.issues },
        });
      }
      emailOAuth = eoParsed.data;
    }
    if (candidate.omnichannel !== undefined) {
      const omParsed = OmnichannelRuntimeConfigSchema.safeParse(candidate.omnichannel);
      if (!omParsed.success) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: omParsed.error.issues[0]?.message || 'Cấu hình omnichannel không hợp lệ.',
          details: { issues: omParsed.error.issues },
        });
      }
      omnichannel = omParsed.data;
    }

    if (!emailOAuth && !omnichannel) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          fullParsed.error.issues[0]?.message ||
          'Thiếu cấu hình email_oauth hoặc omnichannel hợp lệ để đồng bộ.',
        details: { issues: fullParsed.error.issues },
      });
    }
    return { emailOAuth, omnichannel };
  }

  private async applyParsedSnapshot(
    parsed: ParsedNotifyRuntimeSnapshot,
    transportFactory?: typeof nodemailer.createTransport,
  ): Promise<RuntimeNotifyConfigApplyResult> {
    const appliedGroups: AgencySettingGroupType[] = [];

    if (parsed.emailOAuth) {
      const e = parsed.emailOAuth;
      const smtpInput = {
        emailMode: e.emailMode,
        smtpHost: e.smtpHost,
        smtpPort: e.smtpPort,
        smtpSecure: e.smtpSecure,
        smtpUser: e.smtpUser,
        smtpPass: e.smtpPass,
        smtpFromName: e.smtpFromName,
        smtpFromEmail: e.smtpFromEmail,
        publicStorefrontUrl: e.publicStorefrontUrl ?? '',
      };
      try {
        await this.notificationService.assertSafeRuntimeSmtpTarget(
          smtpInput,
          Boolean(transportFactory),
        );
        this.notificationService.applyRuntimeSmtpConfig(smtpInput, transportFactory);
      } catch (err) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message:
            err instanceof Error
              ? err.message
              : 'Cấu hình máy chủ LIVE_SMTP không an toàn (SSRF blocked).',
        });
      }
      appliedGroups.push(AgencySettingGroup.EMAIL_OAUTH);
    }

    if (parsed.omnichannel) {
      const o = parsed.omnichannel;
      await this.zaloZnsClient.applyRuntimeZaloZnsConfig({
        zaloZnsEnabled: o.zaloZnsEnabled,
        zaloZnsAppId: o.zaloZnsAppId,
        zaloZnsSecretKey: o.zaloZnsSecretKey,
        zaloZnsRefreshToken: o.zaloZnsRefreshToken,
        zaloZnsAccessToken: o.zaloZnsAccessToken,
        zaloZnsTemplateOrderConfirmed: o.zaloZnsTemplateOrderConfirmed,
        zaloZnsTemplateOrderShipped: o.zaloZnsTemplateOrderShipped,
        zaloZnsTemplateRmaUpdate: o.zaloZnsTemplateRmaUpdate,
      });
      appliedGroups.push(AgencySettingGroup.OMNICHANNEL);
    }

    const znsStatus = this.zaloZnsClient.getStatus();
    return {
      applied: true,
      appliedGroups,
      appliedAt: new Date().toISOString(),
      smtp: {
        smtpHost: this.config.infra.smtpHost,
        smtpPort: this.config.infra.smtpPort,
        smtpSecure: this.config.infra.smtpSecure,
        smtpAuthConfigured: Boolean(this.config.infra.smtpUser && this.config.infra.smtpPass),
        smtpFrom: this.config.infra.smtpFrom,
      },
      zaloZns: {
        liveConfigured: znsStatus.liveConfigured,
        deliveryMode: znsStatus.deliveryMode,
        templates: znsStatus.templates,
      },
    };
  }

  async applySnapshot(
    rawInput: unknown,
    transportFactory?: typeof nodemailer.createTransport,
  ): Promise<RuntimeNotifyConfigApplyResult> {
    if (!transportFactory) return this.engine.applySnapshot(rawInput);
    const candidate = unwrapRuntimeSnapshotCandidate(rawInput);
    if (!candidate) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu đồng bộ cấu hình thông báo runtime không hợp lệ.',
      });
    }
    return this.applyParsedSnapshot(this.parseSnapshotCandidate(candidate), transportFactory);
  }

  applyPublicOrigin(rawInput: unknown): {
    applied: boolean;
    learnedPublicOrigin: string | null;
    effectiveStorefrontBaseUrl: string;
  } {
    const parsed = z
      .object({ origin: z.string().trim().min(1).max(2048) })
      .safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Tham số origin không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    return this.notificationService.applyLearnedPublicOrigin(parsed.data.origin);
  }

  probeIntegration(
    rawInput: unknown,
    transportFactory?: typeof nodemailer.createTransport,
  ): Promise<TestAgencyIntegrationResponse> {
    if (!transportFactory) return this.engine.probe(rawInput);
    const rawObject = asObjectRecord(rawInput) ?? {};
    return this.handleProbe(
      {
        rawInput,
        rawObject,
        snapshot: unwrapRuntimeSnapshotCandidate(rawObject.snapshot),
        startedAt: Date.now(),
        checkedAt: new Date().toISOString(),
      },
      transportFactory,
    );
  }

  private async handleProbe(
    ctx: RuntimeConfigProbeContext,
    transportFactory?: typeof nodemailer.createTransport,
  ): Promise<TestAgencyIntegrationResponse> {
    const parsedReq = TestAgencyIntegrationRequestSchema.safeParse(ctx.rawObject);
    if (!parsedReq.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          parsedReq.error.issues[0]?.message || 'Yêu cầu kiểm tra kết nối thông báo không hợp lệ.',
        details: { issues: parsedReq.error.issues },
      });
    }

    const req = parsedReq.data;
    const providerNormalized = (req.provider?.trim().toLowerCase() || '').replace(/[\s-]+/g, '_');
    const targetGroup = req.group ?? req.category;
    const isSmtpProbe =
      providerNormalized === 'smtp' ||
      providerNormalized === 'email' ||
      providerNormalized === 'gmail' ||
      (targetGroup === AgencySettingGroup.EMAIL_OAUTH &&
        providerNormalized !== 'zalo_zns' &&
        providerNormalized !== 'zalo');

    if (isSmtpProbe) {
      return this.probeSmtpIntegration(
        ctx,
        req.recipientEmail,
        asObjectRecord(ctx.snapshot?.email_oauth),
        req.candidatePayload ?? null,
        transportFactory,
      );
    }
    return this.probeZaloZnsIntegration(
      ctx,
      asObjectRecord(ctx.snapshot?.omnichannel),
      req.candidatePayload ?? null,
    );
  }

  private async probeSmtpIntegration(
    ctx: RuntimeConfigProbeContext,
    recipientEmail: string | undefined,
    snapshotEmail: Record<string, unknown> | null,
    candidatePayload: Record<string, unknown> | null,
    transportFactory?: typeof nodemailer.createTransport,
  ): Promise<TestAgencyIntegrationResponse> {
    const mergedRaw = mergeRuntimeCandidatePayload(
      this.extractCurrentEmailRuntime(),
      snapshotEmail,
      candidatePayload,
      SMTP_SECRET_KEYS,
    );
    const parsed = EmailOAuthRuntimeConfigSchema.safeParse(mergedRaw);
    if (!parsed.success) {
      return probeResp(
        AgencySettingGroup.EMAIL_OAUTH,
        'smtp',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        parsed.error.issues[0]?.message || 'Cấu hình máy chủ Email không hợp lệ.',
        ErrorCode.VALIDATION_ERROR,
        parsed.error.issues.map((i) => i.message).join('; '),
      );
    }

    const candidate = parsed.data;
    const probeRes = await this.notificationService.probeRuntimeSmtpConfig({
      candidateConfig: {
        emailMode: candidate.emailMode,
        smtpHost: candidate.smtpHost,
        smtpPort: candidate.smtpPort,
        smtpSecure: candidate.smtpSecure,
        smtpUser: candidate.smtpUser,
        smtpPass: candidate.smtpPass,
        smtpFromName: candidate.smtpFromName,
        smtpFromEmail: candidate.smtpFromEmail,
      },
      recipientEmail,
      transportFactory,
    });

    return {
      group: AgencySettingGroup.EMAIL_OAUTH,
      provider: 'smtp',
      ok: probeRes.ok,
      latencyMs: probeRes.latencyMs,
      summaryVi: probeRes.summaryVi,
      checkedAt: ctx.checkedAt,
      errorCode: probeRes.errorCode,
      errorDetail: probeRes.errorDetail,
      previewPayload: {
        emailMode: candidate.emailMode,
        smtpHost: probeRes.smtpHost,
        smtpPort: probeRes.smtpPort,
        smtpSecure: probeRes.smtpSecure,
        from: probeRes.from,
      },
    };
  }

  private async probeZaloZnsIntegration(
    ctx: RuntimeConfigProbeContext,
    snapshotOmnichannel: Record<string, unknown> | null,
    candidatePayload: Record<string, unknown> | null,
  ): Promise<TestAgencyIntegrationResponse> {
    const group = AgencySettingGroup.OMNICHANNEL;
    const mergedRaw = mergeRuntimeCandidatePayload(
      this.extractCurrentOmnichannelRuntime(),
      snapshotOmnichannel,
      candidatePayload,
      ZALO_SECRET_KEYS,
    );
    const parsed = OmnichannelRuntimeConfigSchema.safeParse(mergedRaw);
    if (!parsed.success) {
      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        parsed.error.issues[0]?.message || 'Cấu hình Zalo ZNS không hợp lệ.',
        ErrorCode.VALIDATION_ERROR,
        parsed.error.issues.map((i) => i.message).join('; '),
      );
    }

    const candidate = parsed.data;
    const templates = {
      orderConfirmed: candidate.zaloZnsTemplateOrderConfirmed.trim(),
      orderShipped: candidate.zaloZnsTemplateOrderShipped.trim(),
      rmaUpdate: candidate.zaloZnsTemplateRmaUpdate.trim(),
    };

    if (!candidate.zaloZnsEnabled) {
      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        true,
        'Zalo ZNS đang tắt (hệ thống tự động lưu nhật ký nội bộ an toàn LOCAL_SANDBOX_DRYRUN, không phát sinh cước Zalo).',
        null,
        null,
        { zaloZnsEnabled: false, deliveryMode: 'LOCAL_SANDBOX_DRYRUN', templates },
      );
    }

    const accessToken = candidate.zaloZnsAccessToken.trim();
    const appId = candidate.zaloZnsAppId.trim();
    const secretKey = candidate.zaloZnsSecretKey.trim();
    const refreshToken = candidate.zaloZnsRefreshToken.trim();
    const hasStaticToken = accessToken.length > 0;
    const hasOAuthTriple = Boolean(appId && secretKey && refreshToken);

    if (!hasStaticToken && !hasOAuthTriple) {
      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        'Đã bật Zalo ZNS nhưng thiếu thông tin xác thực: vui lòng nhập Access Token hoặc đầy đủ bộ 3 App ID + Secret Key + Refresh Token.',
        ErrorCode.INTEGRATION_VERIFY_FAILED,
        'MISSING_ZALO_ZNS_CREDENTIALS',
        { zaloZnsEnabled: true, deliveryMode: 'LOCAL_SANDBOX_DRYRUN', templates },
      );
    }
    if (!templates.orderConfirmed || !templates.orderShipped || !templates.rmaUpdate) {
      return probeResp(group, 'zalo_zns', ctx.startedAt, ctx.checkedAt, false, 'Vui lòng điền đầy đủ Mã mẫu tin (Template ID) Zalo ZNS cho Xác nhận đơn, Giao hàng và Đổi trả RMA.', ErrorCode.VALIDATION_ERROR, 'MISSING_ZALO_ZNS_TEMPLATES');
    }
    if (hasStaticToken) {
      if (accessToken.length < 10) {
        return probeResp(group, 'zalo_zns', ctx.startedAt, ctx.checkedAt, false, 'Zalo OA Access Token không đúng định dạng (quá ngắn).', ErrorCode.VALIDATION_ERROR, 'INVALID_ZALO_ACCESS_TOKEN_FORMAT');
      }
      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        true,
        'Thông tin Zalo ZNS hợp lệ (Access Token & bộ 3 mẫu tin ZNS đã sẵn sàng gửi thông báo tự động).',
        null,
        null,
        {
          zaloZnsEnabled: true,
          deliveryMode: 'LIVE',
          authMode: hasOAuthTriple ? 'OAUTH_AND_ACCESS_TOKEN' : 'STATIC_ACCESS_TOKEN',
          templates,
        },
      );
    }

    // OAuth2 Refresh Token verification against Zalo OAuth v4 endpoint (without mutating live cache)
    try {
      const response = await fetch(this.config.zaloZns.oauthUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          secret_key: secretKey,
        },
        body: new URLSearchParams({
          app_id: appId,
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        }).toString(),
        signal: AbortSignal.timeout(4000),
      });
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(await response.text()) as Record<string, unknown>;
      } catch {
        json = {};
      }
      const issuedToken =
        typeof json.access_token === 'string' && json.access_token.trim().length > 0
          ? json.access_token.trim()
          : null;

      if (!response.ok || !issuedToken) {
        const errMsg =
          typeof json.error_description === 'string'
            ? json.error_description
            : typeof json.message === 'string'
              ? json.message
              : `HTTP ${response.status}`;
        return probeResp(
          group,
          'zalo_zns',
          ctx.startedAt,
          ctx.checkedAt,
          false,
          `Zalo OA từ chối cấp Access Token từ Refresh Token đã nhập (${errMsg}).`,
          ErrorCode.INTEGRATION_VERIFY_FAILED,
          errMsg.slice(0, 240),
        );
      }

      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        true,
        'Đã xác thực thành công Zalo OA OAuth2 (App ID, Secret Key & Refresh Token hoạt động tốt).',
        null,
        null,
        { zaloZnsEnabled: true, deliveryMode: 'LIVE', authMode: 'OAUTH_REFRESH_VERIFIED', templates },
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return probeResp(
        group,
        'zalo_zns',
        ctx.startedAt,
        ctx.checkedAt,
        false,
        'Không thể kết nối máy chủ xác thực Zalo OA. Vui lòng kiểm tra kết nối mạng hoặc nhập trực tiếp Access Token.',
        ErrorCode.INTEGRATION_VERIFY_FAILED,
        msg.slice(0, 240),
      );
    }
  }
}
