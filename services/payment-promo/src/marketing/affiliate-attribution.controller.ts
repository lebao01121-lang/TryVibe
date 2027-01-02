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
  readSingleHeader,
  type ApiResponse,
  type AttributionAnalyticsDTO,
  type PagePagination,
} from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import { runInternalApi } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import {
  PromotionsService,
  type ResolveAffiliateByVoucherResult,
} from '../promotions/promotions.service';
import {
  AffiliateAttributionService,
  type RichAffiliateCommissionDto,
  type RichKolAffiliateDto,
} from './affiliate-attribution.service';

@Controller('v1')
export class AffiliateAttributionController {
  constructor(
    private readonly service: AffiliateAttributionService,
    private readonly promotionsService: PromotionsService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Post('attribution/track')
  @HttpCode(HttpStatus.OK)
  trackAttribution(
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
    return runInternalApi(headers, this.config, () =>
      this.service.trackAttribution(
        body,
        readSingleHeader(headers, 'user-agent'),
        readSingleHeader(headers, 'x-user-id'),
      ),
    );
  }

  @Get('analytics/attribution')
  getAttributionAnalytics(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AttributionAnalyticsDTO>> {
    return runInternalApi(headers, this.config, () => this.service.getAttributionAnalytics(query));
  }

  @Get('affiliates/commissions')
  listCommissions(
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
    return runInternalApi(headers, this.config, () => this.service.listCommissions(query));
  }

  @Post('affiliates/payouts')
  @HttpCode(HttpStatus.OK)
  createPayout(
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
    return runInternalApi(headers, this.config, () => this.service.createPayout(body));
  }

  @Post('affiliates/internal/record-order')
  @HttpCode(HttpStatus.OK)
  recordOrderCommission(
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
    return runInternalApi(headers, this.config, () => this.service.recordOrderCommission(body));
  }

  @Post('affiliates/internal/order-delivered')
  @HttpCode(HttpStatus.OK)
  markOrderDelivered(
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
    return runInternalApi(headers, this.config, () => this.service.markOrderDelivered(body));
  }

  @Post('affiliates/internal/unlock-matured')
  @HttpCode(HttpStatus.OK)
  unlockMaturedCommissions(
    @Body() body: { nowIso?: string } | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{ unlockedCount: number; commissionIds: string[]; evaluatedAt: string }>
  > {
    return runInternalApi(headers, this.config, () =>
      this.service.unlockMaturedCommissions(body?.nowIso),
    );
  }

  @Post('affiliates/internal/clawback-rma')
  @HttpCode(HttpStatus.OK)
  clawbackForRmaRefund(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      updated: boolean;
      duplicate: boolean;
      commission: RichAffiliateCommissionDto | null;
    }>
  > {
    return runInternalApi(headers, this.config, () => this.service.clawbackForRmaRefund(body));
  }

  @Post('affiliates/internal/cancel-order')
  @HttpCode(HttpStatus.OK)
  cancelOrderCommission(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ cancelledCount: number; commissionIds: string[] }>> {
    return runInternalApi(headers, this.config, () => this.service.cancelOrderCommission(body));
  }

  @Get('affiliates/internal/resolve-by-voucher/:code')
  resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.resolveAffiliateByVoucherCode(code),
    );
  }

  @Get('affiliates')
  listAffiliates(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ items: RichKolAffiliateDto[]; total: number }>> {
    return runInternalApi(headers, this.config, () => this.service.listAffiliates(query));
  }

  @Post('affiliates')
  @HttpCode(HttpStatus.CREATED)
  createAffiliate(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    return runInternalApi(headers, this.config, () => this.service.createAffiliate(body));
  }

  @Get('affiliates/:id')
  getAffiliateById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    return runInternalApi(headers, this.config, () => this.service.getAffiliateById(id));
  }

  @Patch('affiliates/:id')
  updateAffiliate(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichKolAffiliateDto>> {
    return runInternalApi(headers, this.config, () => this.service.updateAffiliate(id, body));
  }
}
