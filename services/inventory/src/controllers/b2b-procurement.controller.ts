import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  createApiResponse,
  ErrorCode,
  GenerateInternalStatementDtoSchema,
  parseSupplierEinvoiceXml,
  readSingleHeader,
  RecordPayableInstallmentSchema,
  SupplierInvoiceDocTypeSchema,
  SupplierKycStatusSchema,
  SupplierSlaTierSchema,
  SupplierTaxTypeSchema,
  ZaloDocumentFormatQuerySchema,
  type ApiResponse,
  type PayableVietQrDto,
  type ReturnToVendorDto,
  type SupplierDebitNoteDto,
  type SupplierInvoiceDto,
  type SupplierPaymentInstallmentDto,
  type ThreeWayMatchResult,
} from '@atelier/contracts';
import {
  ApiDomainException,
  getCorrelationIdFromRequest,
  parseWithZod,
} from '../common/api-exception';
import {
  assertInternalSecret,
  resolveExpectedInternalSecret,
} from '../common/internal-secret';
import {
  INVENTORY_CONFIG_TOKEN,
  SERVICE_NAME,
  type InventoryConfig,
} from '../config/env';
import {
  B2bFinanceService,
  type PayableSummaryDto,
  type SupplierSlaScorecardResponseDto,
} from '../services/b2b-finance.service';
import {
  B2bSourcingService,
  type PoRevisionDto,
  type SupplierKycProfileDto,
  type SupplierSkuCatalogItemDto,
} from '../services/b2b-sourcing.service';

const FlexibleUpdateKycProfileSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  supplierTaxType: SupplierTaxTypeSchema.optional(),
  legalName: z.string().trim().max(240).nullable().optional(),
  taxCode: z.string().trim().max(32).nullable().optional(),
  zaloPhone: z.string().trim().max(32).nullable().optional(),
  kycStatus: SupplierKycStatusSchema.optional(),
  kycDocs: z.array(z.record(z.unknown())).max(20).optional(),
  contactName: z.string().trim().max(160).nullable().optional(),
  contactEmail: z.string().trim().email().optional(),
  contactPhone: z.string().trim().max(32).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  bankBin: z.string().trim().max(16).nullable().optional(),
  bankName: z.string().trim().max(160).nullable().optional(),
  bankBranch: z.string().trim().max(160).nullable().optional(),
  bankAccountNo: z.string().trim().max(64).nullable().optional(),
  bankAccountHolder: z.string().trim().max(160).nullable().optional(),
  contractNo: z.string().trim().max(80).nullable().optional(),
  contractValidFrom: z.string().trim().max(32).nullable().optional(),
  contractValidUntil: z.string().trim().max(32).nullable().optional(),
  paymentTermCode: z.string().trim().max(32).optional(),
  paymentTermsDays: z.coerce.number().int().nonnegative().max(180).optional(),
  leadTimeDays: z.coerce.number().int().positive().max(180).optional(),
  otifTargetPct: z.coerce.number().min(0).max(100).optional(),
  slaTier: SupplierSlaTierSchema.optional(),
});

const FlexibleUpsertCatalogSchema = z
  .object({
    skuId: z.string().trim().min(1).optional(),
    sku: z.string().trim().min(1).optional(),
    skuCode: z.string().trim().min(1).optional(),
    productId: z.string().trim().uuid().nullable().optional(),
    supplierSkuCode: z.string().trim().max(80).nullable().optional(),
    moq: z.coerce.number().int().positive().default(1),
    baseUnitCostVnd: z.coerce.number().int().nonnegative(),
    leadTimeDays: z.coerce.number().int().positive().max(180).optional(),
    isPreferred: z.boolean().optional(),
    isActive: z.boolean().optional(),
    notes: z.string().max(500).nullable().optional(),
    priceTiers: z
      .array(
        z.object({
          minQty: z.coerce.number().int().positive(),
          maxQty: z.coerce.number().int().positive().nullable().optional(),
          unitCostVnd: z.coerce.number().int().nonnegative(),
          validFrom: z.string().max(32).nullable().optional(),
          validUntil: z.string().max(32).nullable().optional(),
        }),
      )
      .max(20)
      .optional(),
  })
  .refine((v) => Boolean(v.skuId || v.sku || v.skuCode), {
    message: 'Cần cung cấp skuId hoặc skuCode.',
  });

const FlexiblePoRevisionLineSchema = z.object({
  poItemId: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  skuCode: z.string().trim().min(1).optional(),
  orderedQty: z.coerce.number().int().positive().max(100_000).optional(),
  proposedQty: z.coerce.number().int().positive().max(100_000).optional(),
  unitCostVnd: z.coerce.number().int().nonnegative().optional(),
  proposedUnitCostVnd: z.coerce.number().int().nonnegative().optional(),
});

const FlexiblePoCounterOfferSchema = z.object({
  proposedDeliveryDate: z.string().trim().max(32).nullable().optional(),
  paymentTermCode: z.string().trim().max(32).nullable().optional(),
  proposedPaymentTermCode: z.string().trim().max(32).nullable().optional(),
  reason: z.string().trim().min(2).max(1000),
  items: z.array(FlexiblePoRevisionLineSchema).min(1).max(100),
});

const FlexiblePoRevisionDecisionSchema = z.object({
  decision: z.enum(['ACCEPT', 'COUNTER', 'REJECT']),
  note: z.string().max(1000).nullable().optional(),
  decisionNote: z.string().max(1000).nullable().optional(),
  counterDeliveryDate: z.string().trim().max(32).nullable().optional(),
  counterPaymentTermCode: z.string().trim().max(32).nullable().optional(),
  counterItems: z.array(FlexiblePoRevisionLineSchema).min(1).max(100).optional(),
  rejectPo: z.boolean().optional(),
});

const FlexibleSubmitInvoiceSchema = z
  .object({
    supplierId: z.string().trim().min(1).optional(),
    poId: z.string().trim().min(1),
    grnId: z.string().trim().min(1).nullable().optional(),
    docType: SupplierInvoiceDocTypeSchema.optional(),
    invoiceNumber: z.string().trim().min(1).max(80).optional(),
    invoiceSymbol: z.string().trim().max(32).nullable().optional(),
    invoiceDate: z.string().trim().min(1).optional(),
    dueDate: z.string().trim().max(32).nullable().optional(),
    taxCode: z.string().trim().max(32).nullable().optional(),
    subtotalVnd: z.coerce.number().int().nonnegative().optional(),
    vatRatePct: z.coerce.number().min(0).max(20).optional(),
    vatAmountVnd: z.coerce.number().int().nonnegative().optional(),
    totalAmountVnd: z.coerce.number().int().nonnegative().optional(),
    xmlFileUrl: z.string().max(500).nullable().optional(),
    xmlUrl: z.string().max(500).nullable().optional(),
    pdfFileUrl: z.string().max(500).nullable().optional(),
    pdfUrl: z.string().max(500).nullable().optional(),
    xmlContent: z.string().max(500_000).nullable().optional(),
    note: z.string().max(600).nullable().optional(),
    notes: z.string().max(600).nullable().optional(),
    lines: z
      .array(
        z.object({
          poItemId: z.string().trim().min(1).optional(),
          grnItemId: z.string().trim().min(1).optional(),
          skuId: z.string().trim().min(1),
          skuCode: z.string().trim().min(1).optional(),
          invoicedQty: z.coerce.number().int().positive().optional(),
          qty: z.coerce.number().int().positive().optional(),
          unitPriceVnd: z.coerce.number().int().nonnegative().optional(),
          unitCostVnd: z.coerce.number().int().nonnegative().optional(),
          lineSubtotalVnd: z.coerce.number().int().nonnegative().optional(),
        }),
      )
      .optional(),
  })
  .refine(
    (v) =>
      Boolean(v.xmlContent?.trim()) ||
      (Boolean(v.invoiceNumber?.trim()) &&
        Boolean(v.invoiceDate?.trim()) &&
        v.subtotalVnd !== undefined),
    {
      message:
        'Cần nhập số hóa đơn, ngày hóa đơn, tiền hàng chưa VAT hoặc tải lên nội dung XML chuẩn TT 78 (xmlContent).',
    },
  );

function resolveSupplierInvoiceSubmission(
  input: z.infer<typeof FlexibleSubmitInvoiceSchema>,
) {
  let parsedXml: ReturnType<typeof parseSupplierEinvoiceXml> | null = null;
  if (input.xmlContent?.trim()) {
    parsedXml = parseSupplierEinvoiceXml(input.xmlContent);
    if (!parsedXml.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Tệp XML HĐĐT đầu vào không hợp lệ theo chuẩn TT 78: ${parsedXml.errors.join(' | ')}`,
        { xmlErrors: parsedXml.errors },
      );
    }
  }

  const invoiceNumber =
    input.invoiceNumber?.trim() || parsedXml?.invoiceNumber?.trim() || '';
  const invoiceDate =
    input.invoiceDate?.trim() ||
    parsedXml?.invoiceDate?.trim() ||
    new Date().toISOString().slice(0, 10);
  const subtotalVnd =
    input.subtotalVnd !== undefined && input.subtotalVnd > 0
      ? input.subtotalVnd
      : (parsedXml?.subtotalVnd ?? input.subtotalVnd ?? 0);
  const vatAmountVnd =
    input.vatAmountVnd !== undefined
      ? input.vatAmountVnd
      : (parsedXml?.vatAmountVnd ?? undefined);
  const totalAmountVnd =
    input.totalAmountVnd !== undefined
      ? input.totalAmountVnd
      : (parsedXml?.totalAmountVnd ?? undefined);
  const vatRatePct =
    input.vatRatePct !== undefined
      ? input.vatRatePct
      : (parsedXml?.vatRatePct ??
        (subtotalVnd > 0 && vatAmountVnd !== undefined
          ? Math.round((vatAmountVnd / subtotalVnd) * 100)
          : 8));

  if (!invoiceNumber) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không xác định được số hóa đơn (<SHDon>) từ form hoặc tệp XML TT 78.',
    );
  }

  return {
    poId: input.poId,
    grnId: input.grnId ?? null,
    docType: input.docType,
    invoiceNumber,
    invoiceSymbol: input.invoiceSymbol?.trim() || parsedXml?.invoiceSymbol || null,
    invoiceDate,
    dueDate: input.dueDate ?? null,
    taxCode: input.taxCode?.trim() || parsedXml?.sellerTaxCode || null,
    subtotalVnd,
    vatRatePct,
    vatAmountVnd,
    totalAmountVnd,
    xmlFileUrl: input.xmlFileUrl ?? input.xmlUrl ?? null,
    pdfFileUrl: input.pdfFileUrl ?? input.pdfUrl ?? null,
    xmlContent: input.xmlContent ?? null,
    note: input.note ?? input.notes ?? null,
    lines: input.lines?.map((l) => ({
      poItemId: l.poItemId,
      grnItemId: l.grnItemId,
      skuId: l.skuId,
      skuCode: l.skuCode,
      invoicedQty: l.invoicedQty ?? l.qty ?? 1,
      unitPriceVnd: l.unitPriceVnd ?? l.unitCostVnd ?? 0,
      lineSubtotalVnd: l.lineSubtotalVnd,
    })),
  };
}

const FlexibleMatchInvoiceSchema = z
  .object({
    overrideApprove: z.boolean().optional(),
    overrideReason: z.string().max(600).optional(),
    toleranceVnd: z.coerce.number().int().nonnegative().optional(),
  })
  .optional();

const FlexibleCreateRtvSchema = z.object({
  supplierId: z.string().trim().min(1),
  poId: z.string().trim().min(1).nullable().optional(),
  grnId: z.string().trim().min(1).nullable().optional(),
  warehouseCode: z.string().trim().min(1).max(64).default('CENTRAL_WH'),
  reason: z.string().trim().min(2).max(500).optional(),
  reasonCode: z.string().trim().max(64).optional(),
  sourceRmaId: z.string().trim().min(1).nullable().optional(),
  items: z
    .array(
      z.object({
        skuId: z.string().trim().min(1),
        skuCode: z.string().trim().min(1).optional(),
        grnItemId: z.string().trim().min(1).nullable().optional(),
        batchCode: z.string().trim().max(64).nullable().optional(),
        qty: z.coerce.number().int().positive().optional(),
        returnQty: z.coerce.number().int().positive().optional(),
        unitCostVnd: z.coerce.number().int().nonnegative().optional(),
        defectReasonCode: z.string().trim().max(80).optional(),
        note: z.string().max(300).nullable().optional(),
        evidencePhotoUrls: z.array(z.string().min(1)).max(6).optional(),
      }),
    )
    .min(1)
    .max(100),
});

const FlexibleShipRtvSchema = z
  .object({
    carrierName: z.string().trim().max(120).optional(),
    trackingCode: z.string().trim().max(120).optional(),
    payableId: z.string().trim().min(1).optional(),
    note: z.string().max(500).optional(),
  })
  .optional();

// ============================================================================
// Admin B2B Procure-to-Pay Controller (`/v1/procurement`)
// ============================================================================

@Controller('v1/procurement')
export class AdminB2bProcurementController {
  constructor(
    private readonly sourcing: B2bSourcingService,
    private readonly finance: B2bFinanceService,
    @Optional() @Inject(INVENTORY_CONFIG_TOKEN) private readonly config?: InventoryConfig,
  ) {}

  private assertInternalAuth(req: Request): void {
    assertInternalSecret(req, resolveExpectedInternalSecret(this.config?.internalServiceSecret));
  }

  // --- Supplier KYC Profile, Catalog & SLA ---

  @Get('suppliers/:id/profile')
  async getSupplierProfile(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierKycProfileDto>> {
    this.assertInternalAuth(req);
    const data = await this.sourcing.getSupplierProfile(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('suppliers/:id/profile')
  @HttpCode(HttpStatus.OK)
  async updateSupplierProfile(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierKycProfileDto>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexibleUpdateKycProfileSchema, body);
    const data = await this.sourcing.updateSupplierProfile(id, input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('suppliers/:id/catalog')
  async listSupplierCatalog(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSkuCatalogItemDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.sourcing.listSupplierCatalog(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('suppliers/:id/catalog')
  @HttpCode(HttpStatus.OK)
  async upsertSupplierCatalog(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSkuCatalogItemDto>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexibleUpsertCatalogSchema, body);
    const data = await this.sourcing.upsertSupplierCatalogItem(id, input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('suppliers/:id/sla-scorecard')
  async getSupplierSlaScorecard(
    @Param('id') id: string,
    @Query('periodMonth') periodMonth: string | undefined,
    @Query('periodYm') periodYm: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSlaScorecardResponseDto>> {
    this.assertInternalAuth(req);
    const data = await this.finance.getSupplierSlaScorecard(id, {
      periodMonth: periodMonth ?? periodYm,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('suppliers/:id/sla-scorecard/recompute')
  @HttpCode(HttpStatus.OK)
  async recomputeSupplierSlaScorecard(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSlaScorecardResponseDto>> {
    this.assertInternalAuth(req);
    const periodMonth =
      body && typeof body === 'object' && 'periodMonth' in body && typeof (body as { periodMonth?: unknown }).periodMonth === 'string'
        ? (body as { periodMonth: string }).periodMonth
        : undefined;
    const data = await this.finance.getSupplierSlaScorecard(id, { periodMonth });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- PO Revisions & Negotiation ---

  @Get('purchase-orders/:id/revisions')
  async listPoRevisions(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PoRevisionDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.sourcing.listPoRevisions(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('purchase-orders/:id/revise')
  @HttpCode(HttpStatus.OK)
  async revisePurchaseOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ revision: PoRevisionDto; poStatus: string; revisionNo: number }>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexiblePoCounterOfferSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.sourcing.adminRevisePurchaseOrder(id, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('purchase-orders/:id/revisions/:rid/decide')
  @HttpCode(HttpStatus.OK)
  async decidePoRevision(
    @Param('id') id: string,
    @Param('rid') rid: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<Awaited<ReturnType<B2bSourcingService['decidePoRevision']>>>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexiblePoRevisionDecisionSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.sourcing.decidePoRevision(id, rid, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Supplier Invoices & 3-Way Match ---

  @Get('invoices')
  async listInvoices(
    @Query('supplierId') supplierId: string | undefined,
    @Query('poId') poId: string | undefined,
    @Query('matchStatus') matchStatus: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierInvoiceDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.finance.listInvoices({ supplierId, poId, matchStatus });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('invoices/:id')
  async getInvoiceById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierInvoiceDto>> {
    this.assertInternalAuth(req);
    const data = await this.finance.getInvoiceById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('invoices/:id/match')
  @HttpCode(HttpStatus.OK)
  async matchInvoice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }>> {
    this.assertInternalAuth(req);
    const input =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleMatchInvoiceSchema, body)
        : undefined;
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.finance.runThreeWayMatch(id, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- RTV & Debit Notes ---

  @Get('rtvs')
  async listRtvs(
    @Query('supplierId') supplierId: string | undefined,
    @Query('grnId') grnId: string | undefined,
    @Query('status') status: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.finance.listRtvs({ supplierId, grnId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rtvs/:id/slip-pdf')
  async getRtvSlipPdf(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.assertInternalAuth(req);
    const { filename, pdfBuffer } = await this.finance.buildRtvSlipPdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  @Post('invoices')
  @HttpCode(HttpStatus.CREATED)
  async submitAdminInvoice(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexibleSubmitInvoiceSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const payload = resolveSupplierInvoiceSubmission(input);
    const resolvedSupplierId = input.supplierId?.trim();
    const targetSupplierId =
      resolvedSupplierId ||
      (await this.finance.resolvePoSupplierId(input.poId));
    const data = await this.finance.submitSupplierInvoice(
      targetSupplierId,
      payload,
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('invoices/internal-statement')
  @HttpCode(HttpStatus.CREATED)
  async generateInternalStatement(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(GenerateInternalStatementDtoSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.finance.generateInternalStatement(input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get(['invoices/:id/statement-pdf', 'invoices/:id/internal-statement'])
  async getInternalStatementPdf(
    @Param('id') id: string,
    @Query('format') rawFormat: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.assertInternalAuth(req);
    const normalizedFormat = rawFormat?.trim() ? rawFormat.trim().toLowerCase() : undefined;
    const { format } = parseWithZod(ZaloDocumentFormatQuerySchema, {
      ...(normalizedFormat ? { format: normalizedFormat } : {}),
    });
    const { filename, contentType, buffer } =
      await this.finance.buildInternalStatementDocument(id, format);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(buffer);
  }

  @Get('payables/:id/vietqr')
  async getPayableVietQr(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PayableVietQrDto>> {
    this.assertInternalAuth(req);
    const data = await this.finance.getPayableVietQr(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('payables/:id/pay')
  @HttpCode(HttpStatus.OK)
  async payPayableWithAdvice(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ installment: SupplierPaymentInstallmentDto; payable: PayableSummaryDto }>> {
    return this.recordPayableInstallment(id, body, req);
  }

  @Get('rtvs/:id')
  async getRtvById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
    this.assertInternalAuth(req);
    const data = await this.finance.getRtvById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rtvs')
  @HttpCode(HttpStatus.CREATED)
  async createRtv(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(FlexibleCreateRtvSchema, body);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.finance.createRtv(
      {
        supplierId: input.supplierId,
        poId: input.poId ?? null,
        grnId: input.grnId ?? null,
        warehouseCode: input.warehouseCode,
        reason: input.reason ?? input.reasonCode ?? 'Hàng lỗi QC nhập kho',
        reasonCode: input.reasonCode,
        sourceRmaId: input.sourceRmaId ?? null,
        items: input.items.map((it) => ({
          skuId: it.skuId,
          skuCode: it.skuCode,
          grnItemId: it.grnItemId ?? null,
          batchCode: it.batchCode ?? null,
          qty: (it.qty ?? it.returnQty ?? 1),
          unitCostVnd: it.unitCostVnd,
          defectReasonCode: it.defectReasonCode,
          note: it.note ?? null,
          evidencePhotoUrls: it.evidencePhotoUrls,
        })),
      },
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rtvs/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approveRtv(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
    this.assertInternalAuth(req);
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.finance.approveRtv(id, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rtvs/:id/ship')
  @HttpCode(HttpStatus.OK)
  async shipRtv(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      rtv: ReturnToVendorDto;
      debitNote: SupplierDebitNoteDto;
      updatedPayable: PayableSummaryDto | null;
    }>
  > {
    this.assertInternalAuth(req);
    const input =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleShipRtvSchema, body)
        : undefined;
    const actorId = readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const actorEmail = readSingleHeader(req.headers, 'x-user-email');
    const data = await this.finance.shipRtv(id, input, { actorId, actorEmail });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('debit-notes')
  async listDebitNotes(
    @Query('supplierId') supplierId: string | undefined,
    @Query('status') status: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierDebitNoteDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.finance.listDebitNotes({ supplierId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- AP Installments & Monthly Statements ---

  @Get('payables/:id/installments')
  async listPayableInstallments(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierPaymentInstallmentDto[]>> {
    this.assertInternalAuth(req);
    const data = await this.finance.listPayableInstallments(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('payables/:id/installments')
  @HttpCode(HttpStatus.CREATED)
  async recordPayableInstallment(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ installment: SupplierPaymentInstallmentDto; payable: PayableSummaryDto }>> {
    this.assertInternalAuth(req);
    const input = parseWithZod(RecordPayableInstallmentSchema, body);
    const actorId = input.actorId ?? readSingleHeader(req.headers, 'x-user-id') ?? readSingleHeader(req.headers, 'x-actor-id');
    const data = await this.finance.recordPayableInstallment(id, {
      amountVnd: input.amountVnd,
      paymentType: input.paymentType,
      bankReference: input.bankReference,
      bankRef: input.bankRef,
      paymentMethod: input.paymentMethod,
      paidAt: input.paidAt,
      paymentAdviceUrl: input.paymentAdviceUrl ?? null,
      paymentProofUrl: input.paymentProofUrl ?? null,
      paymentProofImageUrl: input.paymentProofImageUrl ?? null,
      paymentProofObjectKey: input.paymentProofObjectKey ?? null,
      note: input.note,
      actorId,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
