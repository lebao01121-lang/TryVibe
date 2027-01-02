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
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  createApiResponse,
  type ApiResponse,
  type OrderTransferReferenceResolveResponse,
  type PaymentReceiptDTO,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret, runInternalApi } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  ReceiptsService,
  type AdminReceiptsListResult,
  type IssueReceiptInput,
  type ResendReceiptEmailInput,
  type ResendReceiptEmailResult,
} from './receipts.service';

@Controller('v1/receipts')
export class ReceiptsController {
  constructor(
    private readonly receiptsService: ReceiptsService,
    @Optional() @Inject(PAYMENT_CONFIG_TOKEN) private readonly config?: PaymentPromoConfig,
  ) {}

  private sendPdf(res: Response, filename: string, buffer: Buffer, cacheControl = 'private, no-store'): void {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', cacheControl);
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get('internal/resolve-reference')
  resolveReceiptTransferReferenceInternal(
    @Query('query') query: string | undefined,
    @Query('q') q: string | undefined,
    @Query('reference') reference: string | undefined,
    @Query('receiptNumber') receiptNumber: string | undefined,
    @Query('orderCode') orderCode: string | undefined,
    @Query('transferContent') transferContent: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderTransferReferenceResolveResponse>> {
    return runInternalApi(headers, this.config, () =>
      this.receiptsService.resolveReceiptTransferReference({
        query,
        q,
        reference,
        receiptNumber,
        orderCode,
        transferContent,
      }),
    );
  }

  @Get('verify/:token')
  async verifyPublicReceipt(
    @Param('token') token: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PublicReceiptVerifyResponse>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const { verification } = await this.receiptsService.verifyReceiptToken(token);
    return createApiResponse(verification, { correlationId, service: SERVICE_NAME });
  }

  @Get('verify/:token/pdf')
  async downloadVerifiedReceiptPdf(
    @Param('token') token: string,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.receiptsService.getReceiptPdfByToken(token);
    this.sendPdf(res, filename, buffer, 'private, max-age=300');
  }

  @Get()
  listReceipts(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminReceiptsListResult>> {
    return runInternalApi(headers, this.config, () =>
      this.receiptsService.listAdminReceipts(query),
    );
  }

  @Post('issue')
  @HttpCode(HttpStatus.OK)
  issueReceipt(
    @Body() body: IssueReceiptInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.receiptsService.issueReceipt(body, correlationId),
    );
  }

  @Get('by-order/:orderCode')
  getReceiptsByOrder(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO[]>> {
    return runInternalApi(headers, this.config, () =>
      this.receiptsService.getReceiptsByOrderCode(orderCode),
    );
  }

  @Get('by-order/:orderCode/pdf')
  async downloadOrderReceiptPdf(
    @Param('orderCode') orderCode: string,
    @Query('receiptType') receiptType: string | undefined,
    @Query('receiptId') receiptId: string | undefined,
    @Query('receiptNumber') receiptNumber: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const { buffer, filename } = await this.receiptsService.getReceiptPdfByOrderCode(
      orderCode,
      receiptType,
      receiptId,
      receiptNumber,
    );
    this.sendPdf(res, filename, buffer);
  }

  @Post([':id/resend-email', ':id/resend'])
  @HttpCode(HttpStatus.OK)
  resendReceiptEmail(
    @Param('id') id: string,
    @Body() body: ResendReceiptEmailInput | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ResendReceiptEmailResult>> {
    return runInternalApi(headers, this.config, ({ correlationId, traceparent }) =>
      this.receiptsService.resendReceiptEmail(id, body ?? {}, correlationId, traceparent),
    );
  }

  @Get(':id/pdf')
  async downloadReceiptPdfById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const { buffer, filename } = await this.receiptsService.getReceiptPdfById(id);
    this.sendPdf(res, filename, buffer);
  }

  @Get(':id')
  getReceiptById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO>> {
    return runInternalApi(headers, this.config, () => this.receiptsService.getReceiptById(id));
  }

  @Patch(':id')
  rejectUpdate(): never {
    return this.receiptsService.rejectReceiptMutation('UPDATE');
  }

  @Delete(':id')
  rejectDelete(): never {
    return this.receiptsService.rejectReceiptMutation('DELETE');
  }
}
