import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AutomationFlowCodeSchema,
  BackInStockSubscribeSchema,
  createApiResponse,
  ErrorCode,
  NewsletterSubscribeSchema,
  PriceDropSubscribeSchema,
  UpdateAutomationFlowSchema,
  type ApiResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret, readHeader } from '../common/internal-secret';
import { NOTIFY_CONFIG_TOKEN, type NotifyReviewConfig } from '../config/env';
import type { CustomerChannelPreferencesRecord } from './marketing-policy.guard';
import {
  RemarketingAutomationService,
  type AutomationEnrollmentViewDto,
  type AutomationFlowViewDto,
  type MarketingBroadcastViewDto,
  type RunAutomationTickResult,
} from './remarketing-automation.service';

const RunTickRequestSchema = z
  .object({
    now: z.string().optional(),
    flowCodes: z.array(AutomationFlowCodeSchema).optional(),
    abandonedCarts: z.array(z.any()).optional(),
    activeCampaignPromo: z
      .object({
        campaignId: z.string().uuid().nullable().optional(),
        campaignName: z.string().trim().max(200).nullable().optional(),
        voucherCode: z.string().trim().max(64).nullable().optional(),
        discountLabel: z.string().trim().max(120).nullable().optional(),
      })
      .nullable()
      .optional(),
    tryonDemandEvents: z.array(z.any()).optional(),
    stockLevels: z.union([z.array(z.any()), z.record(z.coerce.number())]).optional(),
    vipCandidates: z.array(z.any()).optional(),
  })
  .optional();

const CreateBroadcastBodySchema = z
  .object({
    campaignId: z.string().trim().uuid().nullable().optional(),
    title: z.string().trim().min(2).max(200),
    subject: z.string().trim().min(2).max(255),
    body: z.string().trim().min(1).max(20_000).optional(),
    bodyHtml: z.string().trim().min(1).max(20_000).optional(),
    bodyText: z.string().max(20_000).nullable().optional(),
    channel: z.enum(['EMAIL', 'ZALO_ZNS', 'EMAIL_AND_ZNS']).default('EMAIL'),
    targetRfmSegments: z.array(z.string().trim().min(1)).default([]),
    voucherCode: z.string().trim().max(64).nullable().optional(),
    ctaUrl: z.string().trim().max(1000).nullable().optional(),
    ctaLabel: z.string().trim().max(120).nullable().optional(),
    scheduledFor: z.string().nullable().optional(),
    sendNow: z.boolean().optional(),
  })
  .refine((v) => Boolean((v.body && v.body.trim()) || (v.bodyHtml && v.bodyHtml.trim())), {
    message: 'Broadcast body or bodyHtml is required.',
  });

const SendBroadcastBodySchema = z
  .object({
    now: z.string().optional(),
    recipients: z
      .array(
        z.object({
          userId: z.string().nullable().optional(),
          email: z.string().email().nullable().optional(),
          phone: z.string().nullable().optional(),
          name: z.string().nullable().optional(),
          rfmSegment: z.string().nullable().optional(),
        }),
      )
      .optional(),
  })
  .optional();

const UpdatePreferencesBodySchema = z.object({
  email: z.string().trim().email().nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  marketingEmailOptIn: z.boolean().optional(),
  marketingZnsOptIn: z.boolean().optional(),
  maxMktPerWeek: z.coerce.number().int().min(0).max(20).optional(),
  quietHoursStart: z.union([z.string().trim().min(1).max(8), z.coerce.number().int().min(0).max(23)]).optional(),
  quietHoursEnd: z.union([z.string().trim().min(1).max(8), z.coerce.number().int().min(0).max(23)]).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});

const ExtendedBackInStockSchema = BackInStockSubscribeSchema.extend({
  productName: z.string().trim().max(200).optional(),
  customerName: z.string().trim().max(160).optional(),
});

const ExtendedPriceDropSchema = PriceDropSubscribeSchema.extend({
  productSlug: z.string().trim().max(160).optional(),
  productName: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  customerName: z.string().trim().max(160).optional(),
  baselinePriceVnd: z.coerce.number().int().nonnegative().nullable().optional(),
});

@Controller('v1')
export class MarketingController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    @Inject(RemarketingAutomationService)
    private readonly remarketing: RemarketingAutomationService,
  ) {}

  @Get('marketing/automations')
  async listAutomations(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: AutomationFlowViewDto[]; flows: AutomationFlowViewDto[] }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const items = await this.remarketing.listAutomationFlows();
    return createApiResponse(
      { items, flows: items },
      { correlationId, service: this.config.serviceName },
    );
  }

  @Patch('marketing/automations/:flowCode')
  async updateAutomation(
    @Param('flowCode') flowCode: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AutomationFlowViewDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateAutomationFlowSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid automation flow update payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const actor = readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id') ?? null;
    const updated = await this.remarketing.updateAutomationFlow(flowCode, parsed.data, actor);
    return createApiResponse(updated, { correlationId, service: this.config.serviceName });
  }

  @Get('marketing/automations/enrollments')
  async listEnrollments(
    @Query('flowCode') flowCode: string | undefined,
    @Query('status') status: string | undefined,
    @Query('userId') userId: string | undefined,
    @Query('campaignId') campaignId: string | undefined,
    @Query('page') pageRaw: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('pageSize') pageSizeRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: AutomationEnrollmentViewDto[];
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const page = pageRaw ? Number.parseInt(pageRaw, 10) || 1 : 1;
    const limit = Number.parseInt(limitRaw ?? pageSizeRaw ?? '50', 10) || 50;
    const data = await this.remarketing.listEnrollments({
      flowCode,
      status,
      userId,
      campaignId,
      page,
      limit,
    });
    return createApiResponse(data, { correlationId, service: this.config.serviceName });
  }

  @Post('marketing/automations/run-tick')
  @HttpCode(HttpStatus.OK)
  async runTick(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RunAutomationTickResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const parsed = RunTickRequestSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid automation tick payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const result = await this.remarketing.runTick({
      ...(parsed.data ?? {}),
      correlationId,
      traceparent,
    });
    return createApiResponse(result, { correlationId, service: this.config.serviceName });
  }

  @Get('marketing/broadcasts')
  async listBroadcasts(
    @Query('campaignId') campaignId: string | undefined,
    @Query('status') status: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: MarketingBroadcastViewDto[] }>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const items = await this.remarketing.listBroadcasts({ campaignId, status });
    return createApiResponse({ items }, { correlationId, service: this.config.serviceName });
  }

  @Post('marketing/broadcasts')
  @HttpCode(HttpStatus.CREATED)
  async createBroadcast(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarketingBroadcastViewDto>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const parsed = CreateBroadcastBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid marketing broadcast payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const createdBy =
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id') ?? null;
    const created = await this.remarketing.createBroadcast(parsed.data, createdBy);
    if (parsed.data.sendNow) {
      const sent = await this.remarketing.sendBroadcast(created.id, {
        correlationId,
        traceparent,
      });
      return createApiResponse(sent.broadcast, {
        correlationId,
        service: this.config.serviceName,
      });
    }
    return createApiResponse(created, { correlationId, service: this.config.serviceName });
  }

  @Post('marketing/broadcasts/:id/send')
  @HttpCode(HttpStatus.OK)
  async sendBroadcast(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<RemarketingAutomationService['sendBroadcast']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    const parsed = SendBroadcastBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid send broadcast payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const result = await this.remarketing.sendBroadcast(id, {
      ...(parsed.data ?? {}),
      correlationId,
      traceparent,
    });
    return createApiResponse(result, { correlationId, service: this.config.serviceName });
  }

  @Post('alerts/back-in-stock')
  @HttpCode(HttpStatus.CREATED)
  async subscribeBackInStock(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<RemarketingAutomationService['subscribeBackInStock']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = ExtendedBackInStockSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid back-in-stock subscription payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const headerUserId = readHeader(headers, 'x-user-id');
    const result = await this.remarketing.subscribeBackInStock({
      ...parsed.data,
      userId: parsed.data.userId ?? headerUserId ?? null,
    });
    return createApiResponse(result, { correlationId, service: this.config.serviceName });
  }

  @Post('alerts/price-drop')
  @HttpCode(HttpStatus.CREATED)
  async subscribePriceDrop(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<RemarketingAutomationService['subscribePriceDrop']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = ExtendedPriceDropSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid price-drop subscription payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const userId = parsed.data.userId ?? readHeader(headers, 'x-user-id');
    if (!userId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'userId is required for price-drop subscriptions.',
      });
    }
    const result = await this.remarketing.subscribePriceDrop({
      ...parsed.data,
      userId,
      email: parsed.data.email ?? readHeader(headers, 'x-user-email') ?? null,
    });
    return createApiResponse(result, { correlationId, service: this.config.serviceName });
  }

  @Get('customers/:userId/preferences')
  async getPreferences(
    @Param('userId') userId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CustomerChannelPreferencesRecord>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const prefs = await this.remarketing.getCustomerPreferences(userId);
    return createApiResponse(prefs, { correlationId, service: this.config.serviceName });
  }

  @Put('customers/:userId/preferences')
  async updatePreferences(
    @Param('userId') userId: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CustomerChannelPreferencesRecord>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdatePreferencesBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid customer channel preferences payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const updated = await this.remarketing.updateCustomerPreferences(userId, parsed.data);
    return createApiResponse(updated, { correlationId, service: this.config.serviceName });
  }

  @Post('newsletter/subscribe')
  @HttpCode(HttpStatus.CREATED)
  async subscribeNewsletter(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<RemarketingAutomationService['subscribeNewsletter']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = NewsletterSubscribeSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid newsletter subscription payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const result = await this.remarketing.subscribeNewsletter(parsed.data);
    return createApiResponse(result, { correlationId, service: this.config.serviceName });
  }
}

@Controller('internal/marketing')
export class InternalMarketingController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    @Inject(RemarketingAutomationService)
    private readonly remarketing: RemarketingAutomationService,
  ) {}

  @Get('campaign-stats/:campaignId')
  async getCampaignStats(
    @Param('campaignId') campaignId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Awaited<ReturnType<RemarketingAutomationService['getCampaignMarketingStats']>>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.remarketing.getCampaignMarketingStats(campaignId);
    return createApiResponse(data, { correlationId, service: this.config.serviceName });
  }
}
