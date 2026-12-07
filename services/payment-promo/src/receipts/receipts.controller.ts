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
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  createApiResponse,
  type ApiResponse,
  type PaymentReceiptDTO,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { SERVICE_NAME } from '../config/env';
import {
  ReceiptsService,
  type AdminReceiptsListResult,
  type IssueReceiptInput,
} from './receipts.service';

@Controller('v1/receipts')
export class ReceiptsController {
  constructor(private readonly receiptsService: ReceiptsService) {}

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
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get()
  async listReceipts(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminReceiptsListResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.receiptsService.listAdminReceipts(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('issue')
  @HttpCode(HttpStatus.OK)
  async issueReceipt(
    @Body() body: IssueReceiptInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.receiptsService.issueReceipt(body, correlationId);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('by-order/:orderCode')
  async getReceiptsByOrder(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.receiptsService.getReceiptsByOrderCode(orderCode);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('by-order/:orderCode/pdf')
  async downloadOrderReceiptPdf(
    @Param('orderCode') orderCode: string,
    @Query('receiptType') receiptType: string | undefined,
    @Query('receiptId') receiptId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.receiptsService.getReceiptPdfByOrderCode(
      orderCode,
      receiptType,
      receiptId,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get(':id/pdf')
  async downloadReceiptPdfById(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.receiptsService.getReceiptPdfById(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get(':id')
  async getReceiptById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PaymentReceiptDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.receiptsService.getReceiptById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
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
