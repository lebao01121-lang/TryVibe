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
  createApiResponse,
  type ApiResponse,
  type EInvoiceAuditLogDTO,
  type EInvoiceDTO,
  type EInvoiceSeriesDTO,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PAYMENT_CONFIG_TOKEN, SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import {
  EInvoiceService,
  type AdminEInvoicesListResult,
  type AutoRmaAdjustmentInput,
  type EInvoiceActorContext,
  type IssueForOrderInput,
} from './einvoice.service';

function readHeader(headers: HeaderBag, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function buildActorCtx(headers: HeaderBag): EInvoiceActorContext {
  return {
    actorId:
      readHeader(headers, 'x-admin-user-id') ??
      readHeader(headers, 'x-actor-id') ??
      readHeader(headers, 'x-user-id') ??
      'SYSTEM',
    actorRole:
      readHeader(headers, 'x-admin-role') ??
      readHeader(headers, 'x-actor-role') ??
      readHeader(headers, 'x-user-role'),
    correlationId: getOrCreateCorrelationId(headers),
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

  @Get('series')
  async listSeries(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceSeriesDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.listSeries();
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post('series')
  async createSeries(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceSeriesDTO>> {
    assertInternalSecret(headers, this.config);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.createSeries(body);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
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
    const correlationId = getOrCreateCorrelationId(headers);
    const bundle = await this.einvoiceService.exportTaxDeclarationBundle(query);
    const format = String(query.format ?? 'json').trim().toLowerCase();

    if (format === 'xml') {
      const xmlDocs = bundle.invoices
        .map((inv) =>
          (inv.xmlContent ?? '').replace(/^<\?xml[^?]*\?>\s*/i, '').trim(),
        )
        .filter(Boolean)
        .join('\n');
      const wrappedXml = `<?xml version="1.0" encoding="UTF-8"?>\n<GoiKeKhaiHDDT generatedAt="${bundle.generatedAt}" count="${bundle.totalInvoices}">\n${xmlDocs}\n</GoiKeKhaiHDDT>`;
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="tryvibe-einvoices-export-${bundle.generatedAt.slice(0, 10)}.xml"`,
      );
      return wrappedXml;
    }

    return createApiResponse(bundle, { correlationId, service: SERVICE_NAME });
  }

  @Get('by-order/:orderCode')
  async getByOrderCode(
    @Param('orderCode') orderCode: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.getByOrderCode(orderCode);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get('by-order/:orderCode/pdf')
  async downloadByOrderPdf(
    @Param('orderCode') orderCode: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    let targetId = einvoiceId?.trim();
    if (!targetId) {
      const list = await this.einvoiceService.getByOrderCode(orderCode);
      targetId = (list.find((i) => i.invoiceKind === 'ORIGINAL') ?? list[0])?.id;
    }
    const { buffer, filename } = await this.einvoiceService.getEInvoicePdf(targetId ?? '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get('by-order/:orderCode/xml')
  async downloadByOrderXml(
    @Param('orderCode') orderCode: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    let targetId = einvoiceId?.trim();
    if (!targetId) {
      const list = await this.einvoiceService.getByOrderCode(orderCode);
      targetId = (list.find((i) => i.invoiceKind === 'ORIGINAL') ?? list[0])?.id;
    }
    const { xml, filename, sha256 } = await this.einvoiceService.getEInvoiceXml(targetId ?? '');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (sha256) {
      res.setHeader('X-Xml-Sha256', sha256);
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(xml);
  }

  @Post('issue-for-order')
  @HttpCode(HttpStatus.OK)
  async issueForOrder(
    @Body() body: IssueForOrderInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.issueForOrder(body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Post('internal/rma-refund')
  @HttpCode(HttpStatus.OK)
  async handleInternalRmaRefund(
    @Body() body: AutoRmaAdjustmentInput,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ adjusted: boolean; reason?: string; einvoice: EInvoiceDTO | null }>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.autoAdjustForRmaRefund(body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Get()
  async listEInvoices(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<AdminEInvoicesListResult>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.listAdminEInvoices(query);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Post(':id/issue')
  @HttpCode(HttpStatus.OK)
  async issueDraft(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.issueDraftById(id, body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Post(':id/adjust')
  @HttpCode(HttpStatus.OK)
  async adjustEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.adjustEInvoice(id, body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Post(':id/replace')
  @HttpCode(HttpStatus.OK)
  async replaceEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.replaceEInvoice(id, body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelEInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.cancelEInvoice(id, body, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Post(':id/resend')
  @HttpCode(HttpStatus.OK)
  async resendEInvoice(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<{ resent: true; einvoice: EInvoiceDTO }>> {
    assertInternalSecret(headers, this.config);
    const ctx = buildActorCtx(headers);
    const data = await this.einvoiceService.resendEInvoiceEmail(id, ctx);
    return createApiResponse(data, {
      correlationId: ctx.correlationId!,
      service: SERVICE_NAME,
    });
  }

  @Get(':id/pdf')
  async downloadPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.einvoiceService.getEInvoicePdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get(':id/xml')
  async downloadXml(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { xml, filename, sha256 } = await this.einvoiceService.getEInvoiceXml(id);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (sha256) {
      res.setHeader('X-Xml-Sha256', sha256);
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(HttpStatus.OK).send(xml);
  }

  @Get(':id/audit-logs')
  async getAuditLogs(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceAuditLogDTO[]>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.getAuditLogs(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Get(':id')
  async getById(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<EInvoiceDTO>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.einvoiceService.getById(id);
    return createApiResponse(data, { correlationId, service: SERVICE_NAME });
  }

  @Patch(':id')
  async rejectPatch(@Param('id') id: string): Promise<never> {
    return this.einvoiceService.rejectDirectMutation(id, 'UPDATE');
  }

  @Put(':id')
  async rejectPut(@Param('id') id: string): Promise<never> {
    return this.einvoiceService.rejectDirectMutation(id, 'UPDATE');
  }

  @Delete(':id')
  async rejectDelete(@Param('id') id: string): Promise<never> {
    return this.einvoiceService.rejectDirectMutation(id, 'DELETE');
  }
}
