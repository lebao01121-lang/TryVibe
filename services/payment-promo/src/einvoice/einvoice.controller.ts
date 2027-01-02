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
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ErrorCode,
  readSingleHeader,
  type ApiResponse,
  type EInvoiceAuditLogDTO,
  type EInvoiceDTO,
  type EInvoiceSeriesDTO,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret, runInternalApi } from '../common/internal-auth.util';
import { PaymentApiException } from '../common/payment-api.exception';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import {
  EInvoiceService,
  type AdminEInvoicesListResult,
  type AutoRmaAdjustmentInput,
  type EInvoiceActorContext,
  type IssueForOrderInput,
} from './einvoice.service';

function buildActorCtx(headers: HeaderBag, correlationId?: string): EInvoiceActorContext {
  return {
    actorId:
      readSingleHeader(headers, 'x-admin-user-id') ??
      readSingleHeader(headers, 'x-actor-id') ??
      readSingleHeader(headers, 'x-user-id') ??
      'SYSTEM',
    actorRole:
      readSingleHeader(headers, 'x-admin-role') ??
      readSingleHeader(headers, 'x-actor-role') ??
      readSingleHeader(headers, 'x-user-role') ??
      undefined,
    correlationId: correlationId ?? getOrCreateCorrelationId(headers),
  };
}

@Controller('v1/einvoices')
export class EInvoiceController {
  constructor(
    private readonly einvoiceService: EInvoiceService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  private async resolveByOrderInvoiceOrThrow(
    orderCode: string,
    einvoiceId?: string,
  ): Promise<EInvoiceDTO> {
    const list = await this.einvoiceService.getByOrderCode(orderCode);
    const trimmed = einvoiceId?.trim();
    const target = trimmed
      ? list.find((i) => i.id === trimmed)
      : (list.find((i) => i.invoiceKind === 'ORIGINAL') ?? list[0]);
    if (!target) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        trimmed
          ? `Không tìm thấy hóa đơn điện tử "${trimmed}" thuộc đơn hàng "${orderCode}".`
          : `Chưa có hóa đơn điện tử cho đơn hàng "${orderCode}".`,
      );
    }
    return target;
  }

  private sendPdf(res: Response, filename: string, buffer: Buffer): void {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  private sendXml(res: Response, filename: string, xml: string, sha256?: string | null): void {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (sha256) res.setHeader('X-Xml-Sha256', sha256);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(xml);
  }

  @Get('series')
  listSeries(@Headers() headers: HeaderBag): Promise<ApiResponse<EInvoiceSeriesDTO[]>> {
    return runInternalApi(headers, this.config, () => this.einvoiceService.listSeries());
  }

  @Post('series')
  createSeries(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceSeriesDTO>> {
    return runInternalApi(headers, this.config, () => this.einvoiceService.createSeries(body));
  }

  @Get('export')
  async exportTaxBundle(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
    @Res({ passthrough: true }) res: Response,
  ): Promise<
    | string
    | ApiResponse<{
        generatedAt: string;
        totalInvoices: number;
        totalSubtotalBeforeVatVnd: number;
        totalVatAmountVnd: number;
        totalGrandTotalVnd: number;
        invoices: Array<EInvoiceDTO & { xmlContent: string | null }>;
      }>
  > {
    assertInternalSecret(headers, this.config);
    const bundle = await this.einvoiceService.exportTaxDeclarationBundle(query);
    if (String(query.format ?? 'json').trim().toLowerCase() === 'xml') {
      const xmlDocs = bundle.invoices
        .map((inv) => (inv.xmlContent ?? '').replace(/^<\?xml[^?]*\?>\s*/i, '').trim())
        .filter(Boolean)
        .join('\n');
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="tryvibe-einvoices-export-${bundle.generatedAt.slice(0, 10)}.xml"`,
      );
      return `<?xml version="1.0" encoding="UTF-8"?>\n<GoiKeKhaiHDDT generatedAt="${bundle.generatedAt}" count="${bundle.totalInvoices}">\n${xmlDocs}\n</GoiKeKhaiHDDT>`;
    }
    return runInternalApi(headers, this.config, () => bundle);
  }

  @Get('by-order/:orderCode')
  getByOrderCode(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO[]>> {
    return runInternalApi(headers, this.config, () =>
      this.einvoiceService.getByOrderCode(orderCode),
    );
  }

  @Get('by-order/:orderCode/pdf')
  async downloadByOrderPdf(
    @Param('orderCode') orderCode: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const target = await this.resolveByOrderInvoiceOrThrow(orderCode, einvoiceId);
    const { buffer, filename } = await this.einvoiceService.getEInvoicePdf(target.id);
    this.sendPdf(res, filename, buffer);
  }

  @Get('by-order/:orderCode/xml')
  async downloadByOrderXml(
    @Param('orderCode') orderCode: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const target = await this.resolveByOrderInvoiceOrThrow(orderCode, einvoiceId);
    const { xml, filename, sha256 } = await this.einvoiceService.getEInvoiceXml(target.id);
    this.sendXml(res, filename, xml, sha256);
  }

  @Post('issue-for-order')
  @HttpCode(HttpStatus.OK)
  issueForOrder(
    @Body() body: IssueForOrderInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.issueForOrder(body, buildActorCtx(headers, correlationId)),
    );
  }

  @Post('internal/rma-refund')
  @HttpCode(HttpStatus.OK)
  handleInternalRmaRefund(
    @Body() body: AutoRmaAdjustmentInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ adjusted: boolean; reason?: string; einvoice: EInvoiceDTO | null }>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.autoAdjustForRmaRefund(body, buildActorCtx(headers, correlationId)),
    );
  }

  @Get()
  listEInvoices(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminEInvoicesListResult>> {
    return runInternalApi(headers, this.config, () =>
      this.einvoiceService.listAdminEInvoices(query),
    );
  }

  @Post(':id/issue')
  @HttpCode(HttpStatus.OK)
  issueDraft(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.issueDraftById(id, body, buildActorCtx(headers, correlationId)),
    );
  }

  @Post(':id/adjust')
  @HttpCode(HttpStatus.OK)
  adjustEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.adjustEInvoice(id, body, buildActorCtx(headers, correlationId)),
    );
  }

  @Post(':id/replace')
  @HttpCode(HttpStatus.OK)
  replaceEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.replaceEInvoice(id, body, buildActorCtx(headers, correlationId)),
    );
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.cancelEInvoice(id, body, buildActorCtx(headers, correlationId)),
    );
  }

  @Post(':id/resend')
  @HttpCode(HttpStatus.OK)
  resendEInvoice(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ resent: true; einvoice: EInvoiceDTO }>> {
    return runInternalApi(headers, this.config, ({ correlationId }) =>
      this.einvoiceService.resendEInvoiceEmail(id, buildActorCtx(headers, correlationId)),
    );
  }

  @Get(':id/pdf')
  async downloadPdf(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const { buffer, filename } = await this.einvoiceService.getEInvoicePdf(id);
    this.sendPdf(res, filename, buffer);
  }

  @Get(':id/xml')
  async downloadXml(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    assertInternalSecret(headers, this.config);
    const { xml, filename, sha256 } = await this.einvoiceService.getEInvoiceXml(id);
    this.sendXml(res, filename, xml, sha256);
  }

  @Get(':id/audit-logs')
  getAuditLogs(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceAuditLogDTO[]>> {
    return runInternalApi(headers, this.config, () => this.einvoiceService.getAuditLogs(id));
  }

  @Get(':id')
  getById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    return runInternalApi(headers, this.config, () => this.einvoiceService.getById(id));
  }

  @Patch(':id')
  rejectPatch(@Param('id') id: string, @Headers() headers: HeaderBag): Promise<never> {
    assertInternalSecret(headers, this.config);
    return this.einvoiceService.rejectDirectMutation(id, 'UPDATE');
  }

  @Put(':id')
  rejectPut(@Param('id') id: string, @Headers() headers: HeaderBag): Promise<never> {
    assertInternalSecret(headers, this.config);
    return this.einvoiceService.rejectDirectMutation(id, 'UPDATE');
  }

  @Delete(':id')
  rejectDelete(@Param('id') id: string, @Headers() headers: HeaderBag): Promise<never> {
    assertInternalSecret(headers, this.config);
    return this.einvoiceService.rejectDirectMutation(id, 'DELETE');
  }
}
