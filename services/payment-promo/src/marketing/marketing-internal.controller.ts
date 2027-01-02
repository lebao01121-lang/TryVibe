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
import {
  readSingleHeader,
  type ApiResponse,
  type IssueKolPortalTokenResponseDto,
  type KolCreatorOAuthConnectionDto,
  type KolPortalTokenSummaryDto,
  type KolProductKpiContractDto,
  type KolVideoPlatform,
  type KolVideoSubmissionDto,
  type KolViewRewardRuleDto,
  type PublicKolPortalSnapshotDto,
} from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import {
  assertSuperAdminMfaForVipPerk,
  readActorHeader,
  readIncludeCostFlag,
  readRoleHeader,
  runInternalApi,
} from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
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

@Controller('internal')
export class MarketingInternalController {
  constructor(
    private readonly heroStageService: HeroStageService,
    private readonly campaignsService: CampaignsFlashSaleService,
    private readonly promotionsService: PromotionsService,
    private readonly kolEcosystemService: KolEcosystemService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Get('marketing/home-stage')
  resolveHomeStage(
    @Query('preview_campaign_id') previewCampaignId: string | undefined,
    @Query('preview_slot_id') previewSlotId: string | undefined,
    @Query('at') at: string | undefined,
    @Query('token') token: string | undefined,
    @Query('nowIso') nowIso: string | undefined,
    @Query('excludeSlotIds') excludeSlotIds: string | string[] | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HomeStageResolvedDto>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.resolveHomeStage({
        previewCampaignId,
        previewSlotId,
        at,
        token,
        nowIso,
        excludeSlotIds,
      }),
    );
  }

  @Post('marketing/home-stage/track')
  @HttpCode(HttpStatus.OK)
  trackHomeStageEvent(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageTrackResult>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.trackHeroStageEvent(body),
    );
  }

  @Get('marketing/hero-slots')
  listHeroSlots(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: HeroStageSlotDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.heroStageService.listHeroSlots(query));
  }

  @Get('marketing/hero-slots/schedule')
  getHeroSlotsSchedule(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: HeroStageSlotDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.heroStageService.listHeroSlots(query));
  }

  @Post('marketing/hero-slots')
  @HttpCode(HttpStatus.CREATED)
  createHeroSlot(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.createHeroSlot(body, readActorHeader(headers)),
    );
  }

  @Post('marketing/hero-slots/preview-token')
  @HttpCode(HttpStatus.OK)
  signPreviewToken(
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
    return runInternalApi(headers, this.config, () => this.heroStageService.signPreviewToken(body));
  }

  @Get('marketing/hero-slots/asset-usage/:assetId')
  getAssetUsage(
    @Param('assetId') assetId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroAssetUsageResult>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.getAssetUsage(assetId),
    );
  }

  @Post('marketing/hero-slots/on-asset-deleted')
  @HttpCode(HttpStatus.OK)
  onAssetDeleted(
    @Body() body: { assetId?: string; deletedBy?: string },
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroAssetDeletedResult>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.handleAssetDeleted(
        body?.assetId ?? '',
        body?.deletedBy ?? readActorHeader(headers),
      ),
    );
  }

  @Get('marketing/hero-slots/:id')
  getHeroSlotById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    return runInternalApi(headers, this.config, () => this.heroStageService.getHeroSlotById(id));
  }

  @Patch('marketing/hero-slots/:id')
  updateHeroSlot(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HeroStageSlotDto>> {
    return runInternalApi(headers, this.config, () =>
      this.heroStageService.updateHeroSlot(id, body, readActorHeader(headers)),
    );
  }

  @Delete('marketing/hero-slots/:id')
  deleteHeroSlot(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ id: string; deleted: true }>> {
    return runInternalApi(headers, this.config, () => this.heroStageService.deleteHeroSlot(id));
  }

  @Get('marketing/campaigns/:id/workspace')
  getCampaignWorkspace(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignWorkspaceDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.getCampaignWorkspace(id, {
        actorRole: readRoleHeader(headers),
        includeCostDetails: readIncludeCostFlag(query, headers),
      }),
    );
  }

  @Post('marketing/campaigns/:id/sync-status')
  @HttpCode(HttpStatus.OK)
  syncCampaignStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    return runInternalApi(headers, this.config, () =>
      this.campaignsService.syncCampaignStatus(id, body, readActorHeader(headers)),
    );
  }

  @Post('marketing/campaigns/:id/kill-switch')
  @HttpCode(HttpStatus.OK)
  killSwitchCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    return runInternalApi(headers, this.config, () =>
      this.campaignsService.killSwitchCampaign(id, body, readActorHeader(headers)),
    );
  }

  @Post('marketing/campaigns/:id/extend')
  @HttpCode(HttpStatus.OK)
  extendCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    return runInternalApi(headers, this.config, () =>
      this.campaignsService.extendCampaign(id, body, readActorHeader(headers)),
    );
  }

  @Get('marketing/campaigns/:id/roas')
  getCampaignRoas(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CampaignTrueNetRoasDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.getCampaignTrueNetRoas(id, {
        actorRole: readRoleHeader(headers),
        includeCostDetails: readIncludeCostFlag(query, headers),
      }),
    );
  }

  @Post('promotions/:id/approve-hitl')
  @HttpCode(HttpStatus.OK)
  approvePromotionHitl(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<PromotionMutationResult & { approved: true; approvalAuditLogId: string }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.approveHitlPromotion(
        id,
        body,
        readActorHeader(headers),
        readRoleHeader(headers),
      ),
    );
  }

  @Get('promotions/resolve-affiliate/:code')
  resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.resolveAffiliateByVoucherCode(code),
    );
  }

  @Post('marketing/kols/:id/assign-campaign')
  @HttpCode(HttpStatus.OK)
  assignKolToCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.assignKolToCampaign(id, body),
    );
  }

  @Post('marketing/kols/:id/vip-perk')
  @HttpCode(HttpStatus.OK)
  grantKolVipPerk(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    return runInternalApi(headers, this.config, () => {
      assertSuperAdminMfaForVipPerk(headers);
      return this.kolEcosystemService.grantKolVipDiamondPerk(id, readActorHeader(headers));
    });
  }

  @Get('marketing/kol-seedings')
  listKolSeedings(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolSeedingShipmentDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.listSeedingShipments(
        query,
        readRoleHeader(headers),
        readIncludeCostFlag(query, headers),
      ),
    );
  }

  @Post('marketing/kol-seedings')
  @HttpCode(HttpStatus.CREATED)
  createKolSeeding(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.createSeedingShipment(
        body,
        readActorHeader(headers),
        readRoleHeader(headers),
        readIncludeCostFlag(query, headers),
      ),
    );
  }

  @Patch('marketing/kol-seedings/:id')
  updateKolSeeding(
    @Param('id') id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.updateSeedingDeliverable(
        id,
        body,
        readRoleHeader(headers),
        readIncludeCostFlag(query, headers),
      ),
    );
  }

  @Get('marketing/kol-settlements')
  listKolSettlements(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolPayoutSettlementDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.listSettlements(query),
    );
  }

  @Post('marketing/kol-settlements')
  @HttpCode(HttpStatus.CREATED)
  createKolSettlement(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.createSettlement(body, readActorHeader(headers)),
    );
  }

  @Post('marketing/kol-settlements/:id/approve')
  @HttpCode(HttpStatus.OK)
  approveKolSettlement(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.approveSettlement(id, readActorHeader(headers)),
    );
  }

  @Post(['marketing/kol-settlements/:id/mark-paid', 'marketing/kol-settlements/:id/pay'])
  @HttpCode(HttpStatus.OK)
  markKolSettlementPaid(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.markSettlementPaid(id, body, readActorHeader(headers)),
    );
  }

  // ---- Stage 2: KOL Product Volume KPI Contracts & 14d Return Escrow ----

  @Get('marketing/kol-kpi-contracts')
  listKolKpiContracts(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolProductKpiContractDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.listKpiContracts(query),
    );
  }

  @Post('marketing/kol-kpi-contracts')
  @HttpCode(HttpStatus.CREATED)
  createKolKpiContract(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolProductKpiContractDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.createKpiContract(body),
    );
  }

  @Post('marketing/kol-kpi-contracts/reconcile')
  @HttpCode(HttpStatus.OK)
  reconcileKolKpiContracts(
    @Body() body: { nowIso?: string; affiliateId?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      promotedItemCount: number;
      reconciledContractsCount: number;
      contracts: KolProductKpiContractDto[];
    }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.reconcileKolKpiContracts(body ?? {}),
    );
  }

  @Patch('marketing/kol-kpi-contracts/:id')
  updateKolKpiContract(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolProductKpiContractDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.updateKpiContract(id, body),
    );
  }

  // ---- Stage 3: KOL Magic-Link Portal Tokens (SHA-256), View Rules & Anti-View-Bot ----

  @Get('marketing/kols/:id/portal-tokens')
  listKolPortalTokens(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: KolPortalTokenSummaryDto[];
      activeToken: KolPortalTokenSummaryDto | null;
    }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.listKolPortalTokens(id),
    );
  }

  @Post('marketing/kols/:id/portal-tokens')
  @HttpCode(HttpStatus.CREATED)
  issueKolPortalToken(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<IssueKolPortalTokenResponseDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.issueKolPortalToken(id, body, {
        userId: readSingleHeader(headers, 'x-user-id'),
        email: readSingleHeader(headers, 'x-user-email') ?? readActorHeader(headers),
      }),
    );
  }

  @Delete('marketing/kols/:id/portal-tokens/:tokenId')
  revokeKolPortalTokenById(
    @Param('id') id: string,
    @Param('tokenId') tokenId: string,
    @Query('hardDelete') hardDelete: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ revokedCount: number; hardDeleted: boolean }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.revokeKolPortalToken(
        id,
        tokenId,
        hardDelete === 'true' || hardDelete === '1',
      ),
    );
  }

  @Delete('marketing/kols/:id/portal-tokens')
  revokeActiveKolPortalTokens(
    @Param('id') id: string,
    @Query('hardDelete') hardDelete: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ revokedCount: number; hardDeleted: boolean }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.revokeKolPortalToken(
        id,
        null,
        hardDelete === 'true' || hardDelete === '1',
      ),
    );
  }

  @Get('marketing/kol-view-rules')
  listKolViewRules(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolViewRewardRuleDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.listViewRewardRules(query),
    );
  }

  @Post('marketing/kol-view-rules')
  @HttpCode(HttpStatus.CREATED)
  createKolViewRule(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolViewRewardRuleDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.createViewRewardRule(body),
    );
  }

  @Patch('marketing/kol-view-rules/:id')
  updateKolViewRule(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolViewRewardRuleDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.updateViewRewardRule(id, body),
    );
  }

  @Get('marketing/kol-videos')
  listKolVideos(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: KolVideoSubmissionDto[];
      total: number;
      anomalyCount: number;
      approvedUnsettledVnd: number;
    }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.listVideoSubmissions(query),
    );
  }

  @Post('marketing/kol-videos')
  @HttpCode(HttpStatus.CREATED)
  createKolVideoAsAdmin(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolVideoSubmissionDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.submitVideoAsAdmin(body),
    );
  }

  @Post('marketing/kol-videos/:id/review')
  @HttpCode(HttpStatus.OK)
  reviewKolVideo(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolVideoSubmissionDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.reviewVideoSubmission(
        id,
        body,
        readSingleHeader(headers, 'x-user-email') ?? readActorHeader(headers),
      ),
    );
  }

  @Post('marketing/kol-videos/:id/sync-metrics')
  @HttpCode(HttpStatus.OK)
  syncKolVideoMetrics(
    @Param('id') id: string,
    @Body()
    body:
      | Partial<{
          viewsCount: number;
          likesCount: number;
          commentsCount: number;
          sharesCount: number;
          isPublic: boolean;
          captionText: string;
        }>
      | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolVideoSubmissionDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.syncVideoMetrics(id, body),
    );
  }

  // ---- Public /kol-portal/[token] Internal Upstream Endpoints ----

  @Get('marketing/public-kol-portal/:token')
  getPublicKolPortalSnapshot(
    @Param('token') token: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicKolPortalSnapshotDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.getPublicKolPortalSnapshotByToken(token),
    );
  }

  @Post('marketing/public-kol-portal/:token/videos')
  @HttpCode(HttpStatus.CREATED)
  submitPublicKolPortalVideo(
    @Param('token') token: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolVideoSubmissionDto>> {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.submitVideoFromPortal(token, body),
    );
  }

  @Post('marketing/public-kol-portal/:token/oauth/:platform/start')
  @HttpCode(HttpStatus.OK)
  startPublicKolCreatorOAuth(
    @Param('token') token: string,
    @Param('platform') platform: string,
    @Body() body: { callbackBaseUrl?: string; portalOrigin?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      configured: boolean;
      platform: KolVideoPlatform;
      authorizeUrl: string | null;
      callbackUrl: string;
      messageVi: string;
    }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.startCreatorOAuth(token, platform, {
        callbackBaseUrl: body?.callbackBaseUrl || this.config?.bffPublicUrl || 'http://localhost:4000',
        portalOrigin: body?.portalOrigin || 'http://localhost:3001',
      }),
    );
  }

  @Post('marketing/public-kol-portal/oauth/:platform/callback')
  @HttpCode(HttpStatus.OK)
  completePublicKolCreatorOAuthCallback(
    @Param('platform') platform: string,
    @Body() body: { code?: string; state?: string; error?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      ok: boolean;
      platform: KolVideoPlatform;
      portalOrigin: string;
      messageVi: string;
      connection: KolCreatorOAuthConnectionDto | null;
    }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.kolEcosystemService.portalViews.completeCreatorOAuthCallback(platform, body ?? {}),
    );
  }
}
