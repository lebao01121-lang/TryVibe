import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { createApiResponse, type ApiResponse } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  PromotionsService,
  type PromotionMutationResult,
  type ResolveAffiliateByVoucherResult,
} from '../promotions/promotions.service';
import { CampaignsFlashSaleService } from './campaigns-flash-sale.service';
import {
  HeroStageService,
  type HeroAssetDeletedResult,
  type HeroAssetUsageResult,
  type HeroStageSlotDto,
  type HeroStageTrackResult,
  type HomeStageResolvedDto,
} from './hero-stage.service';
import {
  KolEcosystemService,
  type CampaignTrueNetRoasDto,
  type CampaignWorkspaceDto,
  type KolPayoutSettlementDto,
  type KolSeedingShipmentDto,
} from './kol-ecosystem.service';
import {
  SocialPostsService,
  type GenerateAiCopyResult,
  type PublishSocialPostResult,
  type SocialPostDto,
  type TestWebhookResult,
} from './social-posts.service';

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

function readIncludeCostFlag(
  query: Record<string, unknown> | undefined,
  headers: HeaderBag,
): boolean {
  const qVal = query?.includeCostDetails;
  if (qVal === true || qVal === 'true' || qVal === '1') return true;
  const hVal = headers['x-include-cost-details'] ?? headers['X-Include-Cost-Details'];
  const str = Array.isArray(hVal) ? hVal[0] : hVal;
  return str === 'true' || str === '1';
}

@Controller('internal')
export class MarketingInternalController {
  constructor(
    private readonly heroStageService: HeroStageService,
    private readonly campaignsService: CampaignsFlashSaleService,
    private readonly promotionsService: PromotionsService,
    private readonly socialPostsService: SocialPostsService,
    private readonly kolEcosystemService: KolEcosystemService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  private assertInternalSecret(headers: HeaderBag): void {
    assertInternalSecret(headers, this.config);
  }

  // ==========================================================================
  // 1. Dynamic Hero Stage & Asset Reference Lock
  // ==========================================================================

  @Get('marketing/home-stage')
  async resolveHomeStage(
    @Query('preview_campaign_id') previewCampaignId: string | undefined,
    @Query('preview_slot_id') previewSlotId: string | undefined,
    @Query('at') at: string | undefined,
    @Query('token') token: string | undefined,
    @Query('nowIso') nowIso: string | undefined,
    @Query('excludeSlotIds') excludeSlotIds: string | string[] | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HomeStageResolvedDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.resolveHomeStage({
      previewCampaignId,
      previewSlotId,
      at,
      token,
      nowIso,
      excludeSlotIds,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/home-stage/track')
  @HttpCode(HttpStatus.OK)
  async trackHomeStageEvent(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageTrackResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.trackHeroStageEvent(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/hero-slots')
  async listHeroSlots(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: HeroStageSlotDto[]; total: number }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.listHeroSlots(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/hero-slots/schedule')
  async getHeroSlotsSchedule(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: HeroStageSlotDto[]; total: number }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.listHeroSlots(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/hero-slots')
  @HttpCode(HttpStatus.CREATED)
  async createHeroSlot(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.createHeroSlot(body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/hero-slots/preview-token')
  @HttpCode(HttpStatus.OK)
  async signPreviewToken(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      token: string;
      expiresAt: string;
      at: string;
      campaignId: string | null;
      slotId: string | null;
      previewPath: string;
    }>
  > {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = this.heroStageService.signPreviewToken(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/hero-slots/asset-usage/:assetId')
  async getAssetUsage(
    @Param('assetId') assetId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroAssetUsageResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.getAssetUsage(assetId);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/hero-slots/on-asset-deleted')
  @HttpCode(HttpStatus.OK)
  async onAssetDeleted(
    @Body() body: { assetId?: string; deletedBy?: string },
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroAssetDeletedResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.handleAssetDeleted(
      body?.assetId ?? '',
      body?.deletedBy ?? readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/hero-slots/:id')
  async getHeroSlotById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.getHeroSlotById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('marketing/hero-slots/:id')
  async updateHeroSlot(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.updateHeroSlot(id, body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Delete('marketing/hero-slots/:id')
  async deleteHeroSlot(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: true }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.heroStageService.deleteHeroSlot(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // 2. Master Campaign Workspace, Sync-Status, Kill-Switch, Extend & ROAS
  // ==========================================================================

  @Get('marketing/campaigns/:id/workspace')
  async getCampaignWorkspace(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignWorkspaceDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.getCampaignWorkspace(id, {
      actorRole: readRoleHeader(headers),
      includeCostDetails: readIncludeCostFlag(query, headers),
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/campaigns/:id/sync-status')
  @HttpCode(HttpStatus.OK)
  async syncCampaignStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.campaignsService.syncCampaignStatus(
      id,
      body,
      readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/campaigns/:id/kill-switch')
  @HttpCode(HttpStatus.OK)
  async killSwitchCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.campaignsService.killSwitchCampaign(
      id,
      body,
      readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/campaigns/:id/extend')
  @HttpCode(HttpStatus.OK)
  async extendCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.campaignsService.extendCampaign(id, body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/campaigns/:id/roas')
  async getCampaignRoas(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignTrueNetRoasDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.getCampaignTrueNetRoas(id, {
      actorRole: readRoleHeader(headers),
      includeCostDetails: readIncludeCostFlag(query, headers),
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // 3. Promotions HITL Approval & KOL Voucher Lookup
  // ==========================================================================

  @Post('promotions/:id/approve-hitl')
  @HttpCode(HttpStatus.OK)
  async approvePromotionHitl(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<PromotionMutationResult & { approved: true; approvalAuditLogId: string }>
  > {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.approveHitlPromotion(
      id,
      body,
      readActorHeader(headers),
      readRoleHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('promotions/resolve-affiliate/:code')
  async resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.resolveAffiliateByVoucherCode(code);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // 4. Social Posts Kit & AI Copywriter
  // ==========================================================================

  @Get('marketing/social-posts')
  async listSocialPosts(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: SocialPostDto[];
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    }>
  > {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.listSocialPosts(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts')
  @HttpCode(HttpStatus.CREATED)
  async createSocialPost(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SocialPostDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.createSocialPost(body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts/generate-copy')
  @HttpCode(HttpStatus.OK)
  async generateAiCopy(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GenerateAiCopyResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.generateAiCopy(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts/test-webhook')
  @HttpCode(HttpStatus.OK)
  async testSocialWebhook(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<TestWebhookResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.testWebhook(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts/dispatch-due')
  @HttpCode(HttpStatus.OK)
  async dispatchDueSocialPosts(
    @Body() body: { nowIso?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      evaluatedCount: number;
      publishedCount: number;
      failedCount: number;
      postIds: string[];
    }>
  > {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.dispatchDueScheduledPosts(body?.nowIso);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/social-posts/:id')
  async getSocialPostById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SocialPostDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.getSocialPostById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('marketing/social-posts/:id')
  async updateSocialPost(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SocialPostDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.updateSocialPost(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Delete('marketing/social-posts/:id')
  async deleteSocialPost(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: true }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.deleteSocialPost(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts/:id/publish')
  @HttpCode(HttpStatus.OK)
  async publishSocialPost(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublishSocialPostResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.socialPostsService.publishSocialPost(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/social-posts/:id/test-webhook')
  @HttpCode(HttpStatus.OK)
  async testSocialPostWebhook(
    @Param('id') id: string,
    @Body() body: { webhookTargetUrl?: string; webhookSecret?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<TestWebhookResult>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const post = await this.socialPostsService.getSocialPostById(id);
    const data = await this.socialPostsService.testWebhook({
      webhookTargetUrl: body?.webhookTargetUrl ?? post.webhookTargetUrl ?? '',
      webhookSecret: body?.webhookSecret,
      postId: post.id,
    });
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==========================================================================
  // 5. 4-Tier KOL Compensation Ecosystem
  // ==========================================================================

  @Post('marketing/kols/:id/assign-campaign')
  @HttpCode(HttpStatus.OK)
  async assignKolToCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.assignKolToCampaign(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kols/:id/vip-perk')
  @HttpCode(HttpStatus.OK)
  async grantKolVipPerk(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.grantKolVipDiamondPerk(
      id,
      readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/kol-seedings')
  async listKolSeedings(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolSeedingShipmentDto[]; total: number }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.listSeedingShipments(
      query,
      readRoleHeader(headers),
      readIncludeCostFlag(query, headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kol-seedings')
  @HttpCode(HttpStatus.CREATED)
  async createKolSeeding(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.createSeedingShipment(
      body,
      readActorHeader(headers),
      readRoleHeader(headers),
      readIncludeCostFlag(query, headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('marketing/kol-seedings/:id')
  async updateKolSeeding(
    @Param('id') id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.updateSeedingDeliverable(
      id,
      body,
      readRoleHeader(headers),
      readIncludeCostFlag(query, headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('marketing/kol-settlements')
  async listKolSettlements(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolPayoutSettlementDto[]; total: number }>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.listSettlements(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kol-settlements')
  @HttpCode(HttpStatus.CREATED)
  async createKolSettlement(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.createSettlement(body, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kol-settlements/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveKolSettlement(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.approveSettlement(id, readActorHeader(headers));
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kol-settlements/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  async markKolSettlementPaid(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.markSettlementPaid(
      id,
      body,
      readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('marketing/kol-settlements/:id/pay')
  @HttpCode(HttpStatus.OK)
  async markKolSettlementPaidAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.markSettlementPaid(
      id,
      body,
      readActorHeader(headers),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
