import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  createApiResponse,
  type ApiResponse,
  type MarginGuardResult,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { SERVICE_NAME } from '../config/env';
import {
  PromotionsService,
  type AdminPromotionsListResult,
  type GenerateVoucherCodesResult,
  type ListVoucherCodesResult,
  type LockPromotionResult,
  type PromotionMutationResult,
  type ReleasePromotionResult,
  type ResolveAffiliateByVoucherResult,
  type RichEvaluatePromotionResult,
  type RichPromotionDto,
} from './promotions.service';

function readActorHeader(headers: HeaderBag): string | null {
  const raw =
    headers['x-user-email'] ??
    headers['X-User-Email'] ??
    headers['x-user-id'] ??
    headers['X-User-Id'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function readRoleHeader(headers: HeaderBag): string | null {
  const raw =
    headers['x-user-role'] ??
    headers['X-User-Role'] ??
    headers['x-actor-roles'] ??
    headers['X-Actor-Roles'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== 'string' || !val.trim()) return null;
  const roles = val
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter(Boolean);
  if (roles.includes('SUPER_ADMIN')) return 'SUPER_ADMIN';
  return roles[0] ?? null;
}

@Controller('v1/promotions')
export class PromotionsController {
  constructor(private readonly promotionsService: PromotionsService) {}

  @Get()
  async listPromotions(
    @Query('status') status: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.listPromotions(status);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('active')
  async listActivePromotions(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.listActivePromotions();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('admin')
  async listAdminPromotions(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminPromotionsListResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.listAdminPromotions(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createPromotion(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.createPromotion(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('evaluate')
  @HttpCode(HttpStatus.OK)
  async evaluate(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichEvaluatePromotionResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.evaluatePromotion(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('evaluate-stack')
  @HttpCode(HttpStatus.OK)
  async evaluateStack(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichEvaluatePromotionResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.evaluateStack(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('margin-guard-check')
  @HttpCode(HttpStatus.OK)
  async checkMarginGuard(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarginGuardResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.checkMarginGuard(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('lock')
  @HttpCode(HttpStatus.OK)
  async lock(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LockPromotionResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.lockPromotion(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('release')
  @HttpCode(HttpStatus.OK)
  async release(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ReleasePromotionResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.releasePromotion(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('ai-clearance-draft')
  async createAiClearanceDraft(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.createAiClearanceDraft(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('resolve-affiliate/:code')
  async resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.resolveAffiliateByVoucherCode(code);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get(':id')
  async getPromotionById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.getPromotionById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch(':id')
  async updatePromotion(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.updatePromotion(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Delete(':id')
  async archivePromotion(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.archivePromotion(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post(':id/generate-codes')
  @HttpCode(HttpStatus.CREATED)
  async generateCodes(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GenerateVoucherCodesResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.generateVoucherCodes(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get(':id/codes')
  async listCodes(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListVoucherCodesResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.listVoucherCodes(id, query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post(':id/approve-draft')
  @HttpCode(HttpStatus.OK)
  async approveDraft(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const actor = readActorHeader(headers);
    const data = await this.promotionsService.approveDraftPromotion(id, body, actor);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post(':id/approve-hitl')
  @HttpCode(HttpStatus.OK)
  async approveHitl(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<PromotionMutationResult & { approved: true; approvalAuditLogId: string }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const actor = readActorHeader(headers);
    const role = readRoleHeader(headers);
    const data = await this.promotionsService.approveHitlPromotion(id, body, actor, role);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
