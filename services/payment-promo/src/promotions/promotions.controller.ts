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
import type {
  ApiResponse,
  MarginGuardResult,
  VoucherCodePoolDTO,
} from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import {
  readActorHeader,
  readRoleHeader,
  runInternalApi,
} from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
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

@Controller('v1/promotions')
export class PromotionsController {
  constructor(
    private readonly promotionsService: PromotionsService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Get()
  listPromotions(
    @Query('status') status: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto[]>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.listPromotions(status));
  }

  @Get('active')
  listActivePromotions(@Headers() headers: HeaderBag): Promise<ApiResponse<RichPromotionDto[]>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.listActivePromotions());
  }

  @Get('admin')
  listAdminPromotions(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminPromotionsListResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.listAdminPromotions(query),
    );
  }

  @Get('admin/:id')
  getAdminPromotionById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.getPromotionById(id));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  createPromotion(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.createPromotion(body));
  }

  @Post('evaluate')
  @HttpCode(HttpStatus.OK)
  evaluate(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichEvaluatePromotionResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.evaluatePromotion(body),
    );
  }

  @Post('evaluate-stack')
  @HttpCode(HttpStatus.OK)
  evaluateStack(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichEvaluatePromotionResult>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.evaluateStack(body));
  }

  @Post('margin-guard-check')
  @HttpCode(HttpStatus.OK)
  checkMarginGuard(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MarginGuardResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.checkMarginGuard(body),
    );
  }

  @Post('lock')
  @HttpCode(HttpStatus.OK)
  lock(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<LockPromotionResult>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.lockPromotion(body));
  }

  @Post('release')
  @HttpCode(HttpStatus.OK)
  release(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ReleasePromotionResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.releasePromotion(body),
    );
  }

  @Post('ai-clearance-draft')
  createAiClearanceDraft(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.createAiClearanceDraft(body),
    );
  }

  @Get('resolve-affiliate/:code')
  resolveAffiliateByVoucher(
    @Param('code') code: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResolveAffiliateByVoucherResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.resolveAffiliateByVoucherCode(code),
    );
  }

  @Get('internal/offer-wallet/:userId')
  listInternalOfferWallet(
    @Param('userId') userId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<VoucherCodePoolDTO[]>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.listUserOfferWallet(userId),
    );
  }

  @Post('internal/offer-wallet/mint')
  @HttpCode(HttpStatus.OK)
  mintInternalOfferWallet(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ idempotentReplay: boolean; voucher: VoucherCodePoolDTO }>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.mintOfferWalletVoucher(body),
    );
  }

  @Post('internal/offer-wallet/revoke-order')
  @HttpCode(HttpStatus.OK)
  revokeInternalOrderCashback(
    @Body() body: { orderId?: string },
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ revokedCount: number }>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.revokeOrderCashbackVouchers(body?.orderId ?? ''),
    );
  }

  @Get(':id')
  getPromotionById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RichPromotionDto>> {
    return runInternalApi(headers, this.config, () => this.promotionsService.getPromotionById(id));
  }

  @Patch(':id')
  updatePromotion(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.updatePromotion(id, body),
    );
  }

  @Delete(':id')
  archivePromotion(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.archivePromotion(id),
    );
  }

  @Post(':id/generate-codes')
  @HttpCode(HttpStatus.CREATED)
  generateCodes(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GenerateVoucherCodesResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.generateVoucherCodes(id, body),
    );
  }

  @Get(':id/codes')
  listCodes(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListVoucherCodesResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.listVoucherCodes(id, query),
    );
  }

  @Post(':id/approve-draft')
  @HttpCode(HttpStatus.OK)
  approveDraft(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PromotionMutationResult>> {
    return runInternalApi(headers, this.config, () =>
      this.promotionsService.approveDraftPromotion(id, body, readActorHeader(headers)),
    );
  }

  @Post(':id/approve-hitl')
  @HttpCode(HttpStatus.OK)
  approveHitl(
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
}
