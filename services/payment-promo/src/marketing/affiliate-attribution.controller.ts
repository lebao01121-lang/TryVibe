import {
  Body,
  Controller,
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
  createApiResponse,
  type ApiResponse,
  type AttributionAnalyticsDTO,
  type PagePagination,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  PromotionsService,
  type ResolveAffiliateByVoucherResult,
} from '../promotions/promotions.service';
import {
  AffiliateAttributionService,
  type RichAffiliateCommissionDto,
  type RichKolAffiliateDto,
} from './affiliate-attribution.service';
import {
  KolEcosystemService,
  type KolPayoutSettlementDto,
  type KolSeedingShipmentDto,
} from './kol-ecosystem.service';

function readHeader(headers: HeaderBag, name: string): string | null {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function readRoleHeader(headers: HeaderBag): string | null {
  const raw =
    readHeader(headers, 'x-user-role') ?? readHeader(headers, 'x-actor-roles');
  if (!raw) return null;
  const roles = raw
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter(Boolean);
  if (roles.includes('SUPER_ADMIN')) return 'SUPER_ADMIN';
  return roles[0] ?? null;
}

@Controller('v1')
export class AffiliateAttributionController {
  constructor(
    private readonly service: AffiliateAttributionService,
    private readonly promotionsService: PromotionsService,
    private readonly kolEcosystemService: KolEcosystemService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  // ==================== Attribution Click Tracking ====================

  @Post('attribution/track')
  @HttpCode(HttpStatus.OK)
  async trackAttribution(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      tracked: true;
      clickId: string;
      affiliateId: string | null;
      affiliateCode: string | null;
      referralCode: string | null;
      utmSource: string | null;
      utmMedium: string | null;
      utmCampaign: string | null;
      utmContent: string | null;
      landingPath: string | null;
      clickedAt: string;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.trackAttribution(
      body,
      readHeader(headers, 'user-agent'),
      readHeader(headers, 'x-user-id'),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== ROAS / CAC Attribution Analytics ====================

  @Get('analytics/attribution')
  async getAttributionAnalytics(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AttributionAnalyticsDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.getAttributionAnalytics(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== Commissions & Payouts ====================

  @Get('affiliates/commissions')
  async listCommissions(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      items: RichAffiliateCommissionDto[];
      pagination: PagePagination;
      summary: {
        totalCount: number;
        pendingVnd: number;
        approvedVnd: number;
        paidVnd: number;
        clawbackVnd: number;
        netActiveVnd: number;
      };
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listCommissions(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/payouts')
  @HttpCode(HttpStatus.OK)
  async createPayout(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      payoutBatchRef: string;
      paidCount: number;
      totalPaidVnd: number;
      commissionIds: string[];
      paidAt: string;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.createPayout(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== Internal Order / RMA / P&L Hooks ====================

  @Get('affiliates/internal/pnl-summary')
  async getAffiliatePnlSummary(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      affiliateCommissionVnd: number;
      pendingCommissionVnd: number;
      approvedCommissionVnd: number;
      paidCommissionVnd: number;
      clawbackVnd: number;
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const summary = await this.service.getAffiliatePnlSummary(query);
    return createApiResponse(
      {
        affiliateCommissionVnd: summary.affiliateCommissionVnd,
        pendingCommissionVnd: summary.pendingCommissionVnd,
        approvedCommissionVnd: summary.approvedCommissionVnd,
        paidCommissionVnd: summary.paidCommissionVnd,
        clawbackVnd: summary.clawbackVnd,
      },
      { correlationId, service: SERVICE_NAME },
    );
  }

  @Post('affiliates/internal/record-order')
  @HttpCode(HttpStatus.OK)
  async recordOrderCommission(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      recorded: boolean;
      blocked: boolean;
      idempotentReplay: boolean;
      reason?: string;
      message?: string;
      commission: RichAffiliateCommissionDto | null;
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.recordOrderCommission(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/internal/order-delivered')
  @HttpCode(HttpStatus.OK)
  async markOrderDelivered(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      updatedCount: number;
      deliveredAt: string;
      unlockAfterAt: string;
      commissionIds: string[];
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.markOrderDelivered(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/internal/unlock-matured')
  @HttpCode(HttpStatus.OK)
  async unlockMaturedCommissions(
    @Body() body: { nowIso?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      unlockedCount: number;
      commissionIds: string[];
      evaluatedAt: string;
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.unlockMaturedCommissions(body?.nowIso);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/internal/clawback-rma')
  @HttpCode(HttpStatus.OK)
  async clawbackForRmaRefund(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      updated: boolean;
      duplicate: boolean;
      commission: RichAffiliateCommissionDto | null;
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.clawbackForRmaRefund(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/internal/cancel-order')
  @HttpCode(HttpStatus.OK)
  async cancelOrderCommission(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      cancelledCount: number;
      commissionIds: string[];
    }>
  > {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.cancelOrderCommission(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('affiliates/internal/resolve-by-voucher/:code')
  async resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.promotionsService.resolveAffiliateByVoucherCode(code);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('affiliates/seedings')
  async listSeedings(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolSeedingShipmentDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const includeCost =
      query.includeCostDetails === 'true' ||
      readHeader(headers, 'x-include-cost-details') === 'true';
    const data = await this.kolEcosystemService.listSeedingShipments(
      query,
      readRoleHeader(headers),
      includeCost,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/seedings')
  @HttpCode(HttpStatus.CREATED)
  async createSeeding(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const includeCost =
      query.includeCostDetails === 'true' ||
      readHeader(headers, 'x-include-cost-details') === 'true';
    const data = await this.kolEcosystemService.createSeedingShipment(
      body,
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id'),
      readRoleHeader(headers),
      includeCost,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('affiliates/seedings/:id')
  async updateSeeding(
    @Param('id') id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolSeedingShipmentDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const includeCost =
      query.includeCostDetails === 'true' ||
      readHeader(headers, 'x-include-cost-details') === 'true';
    const data = await this.kolEcosystemService.updateSeedingDeliverable(
      id,
      body,
      readRoleHeader(headers),
      includeCost,
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('affiliates/settlements')
  async listSettlements(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: KolPayoutSettlementDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.listSettlements(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/settlements')
  @HttpCode(HttpStatus.CREATED)
  async createSettlement(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.createSettlement(
      body,
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id'),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/settlements/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveSettlement(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.approveSettlement(
      id,
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id'),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/settlements/:id/mark-paid')
  @HttpCode(HttpStatus.OK)
  async markSettlementPaid(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<KolPayoutSettlementDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.markSettlementPaid(
      id,
      body,
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id'),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/:id/assign-campaign')
  @HttpCode(HttpStatus.OK)
  async assignCampaign(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.assignKolToCampaign(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates/:id/vip-perk')
  @HttpCode(HttpStatus.OK)
  async grantVipPerk(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.kolEcosystemService.grantKolVipDiamondPerk(
      id,
      readHeader(headers, 'x-user-email') ?? readHeader(headers, 'x-user-id'),
    );
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  // ==================== Affiliate Directory CRUD ====================

  @Get('affiliates')
  async listAffiliates(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: RichKolAffiliateDto[]; total: number }>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.listAffiliates(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('affiliates')
  @HttpCode(HttpStatus.CREATED)
  async createAffiliate(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.createAffiliate(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('affiliates/:id')
  async getAffiliateById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.getAffiliateById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch('affiliates/:id')
  async updateAffiliate(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.service.updateAffiliate(id, body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }
}
