import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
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
  AwardRfqSchema,
  ConfirmPurchaseOrderBySupplierDtoSchema,
  createApiResponse,
  ErrorCode,
  GenerateInternalStatementDtoSchema,
  parseSupplierEinvoiceXml,
  RecordPayableInstallmentSchema,
  RejectPurchaseOrderBySupplierDtoSchema,
  SupplierInvoiceDocTypeSchema,
  SupplierKycStatusSchema,
  SupplierSlaTierSchema,
  SupplierTaxTypeSchema,
  type ApiResponse,
  type GoodsReceiptDTO,
  type PayableVietQrDto,
  type ReturnToVendorDto,
  type SupplierDebitNoteDto,
  type SupplierInvoiceDto,
  type SupplierPaymentInstallmentDto,
  type SupplierStatementDto,
  type ThreeWayMatchResult,
} from '@atelier/contracts';
import {
  ApiDomainException,
  getCorrelationIdFromRequest,
  getTraceparentFromRequest,
  parseWithZod,
} from '../common/api-exception';
import { SERVICE_NAME } from '../config/env';
import {
  B2bFinanceService,
  type PayableSummaryDto,
  type SupplierSlaScorecardResponseDto,
} from '../services/b2b-finance.service';
import {
  B2bSourcingService,
  type PoRevisionDto,
  type RfqQuoteDto,
  type RfqRequestDto,
  type SupplierKycProfileDto,
  type SupplierShipmentAsnDto,
  type SupplierSkuCatalogItemDto,
} from '../services/b2b-sourcing.service';
import {
  ProcurementService,
  type PurchaseOrderExtendedDto,
  type SupplierPayableExtendedDto,
} from '../services/procurement.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readHeader(req: Request, key: string): string | null {
  const raw = req.headers[key.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * STRICT Tenant Isolation helper:
 * Always binds `supplierId` from trusted caller identity header (`x-supplier-id`),
 * and rejects any forged/mismatched `supplierId` override in query or body with `403 Forbidden`.
 */
function requireStrictPartnerSupplierId(
  req: Request,
  body?: unknown,
  querySupplierId?: string,
): string {
  const supplierId = readHeader(req, 'x-supplier-id');
  if (!supplierId || !UUID_REGEX.test(supplierId)) {
    throw new ApiDomainException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Thiếu thông tin định danh nhà cung cấp hợp lệ (x-supplier-id).',
    );
  }
  if (querySupplierId && querySupplierId.trim() && querySupplierId.trim() !== supplierId) {
    throw new ApiDomainException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Không được phép truy vấn chéo dữ liệu của nhà cung cấp khác.',
    );
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const bodySup = (body as Record<string, unknown>).supplierId;
    if (typeof bodySup === 'string' && bodySup.trim() && bodySup.trim() !== supplierId) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Không được phép giả mạo supplierId thuộc nhà cung cấp khác.',
      );
    }
  }
  return supplierId;
}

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

const FlexibleCreateRfqSchema = z
  .object({
    title: z.string().trim().min(2).max(240),
    warehouseCode: z.string().trim().min(1).max(64).default('CENTRAL_WH'),
    invitedSupplierIds: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
    targetSupplierIds: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
    quoteDeadlineAt: z.string().trim().min(1).nullable().optional(),
    responseDeadline: z.string().trim().min(1).nullable().optional(),
    targetDeliveryDate: z.string().trim().min(1).nullable().optional(),
    expectedDeliveryDate: z.string().trim().min(1).nullable().optional(),
    paymentTermCode: z.string().trim().max(32).optional(),
    note: z.string().max(1000).nullable().optional(),
    notes: z.string().max(1000).nullable().optional(),
    publishImmediately: z.boolean().optional(),
    publishNow: z.boolean().optional(),
    status: z.enum(['DRAFT', 'RFQ_OPEN']).optional(),
    items: z
      .array(
        z
          .object({
            skuId: z.string().trim().min(1).optional(),
            sku: z.string().trim().min(1).optional(),
            skuCode: z.string().trim().min(1).optional(),
            productName: z.string().max(255).nullable().optional(),
            requestedQty: z.coerce.number().int().positive().max(100_000),
            targetUnitCostVnd: z.coerce.number().int().nonnegative().nullable().optional(),
            note: z.string().max(400).nullable().optional(),
            specsNote: z.string().max(400).nullable().optional(),
          })
          .refine((it) => Boolean(it.skuId || it.sku || it.skuCode), {
            message: 'Mỗi dòng RFQ cần có skuId hoặc skuCode.',
          }),
      )
      .min(1)
      .max(100),
  })
  .refine((v) => (v.invitedSupplierIds?.length ?? 0) > 0 || (v.targetSupplierIds?.length ?? 0) > 0, {
    message: 'Cần chọn ít nhất 1 nhà cung cấp mời báo giá (invitedSupplierIds / targetSupplierIds).',
  });

const FlexibleSubmitRfqQuoteSchema = z.object({
  leadTimeDays: z.coerce.number().int().positive().max(180).default(7),
  proposedDeliveryDate: z.string().trim().max(32).nullable().optional(),
  validUntil: z.string().trim().max(32).nullable().optional(),
  paymentTermCode: z.string().trim().max(32).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
  supplierNote: z.string().max(1000).nullable().optional(),
  items: z
    .array(
      z.object({
        rfqItemId: z.string().trim().min(1).optional(),
        skuId: z.string().trim().min(1).optional(),
        skuCode: z.string().trim().min(1).optional(),
        quotedQty: z.coerce.number().int().positive().max(100_000),
        moq: z.coerce.number().int().positive().optional(),
        unitCostVnd: z.coerce.number().int().nonnegative(),
        leadTimeDays: z.coerce.number().int().positive().max(180).optional(),
        note: z.string().max(400).nullable().optional(),
      }),
    )
    .min(1)
    .max(100),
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

const FlexibleCreateAsnSchema = z.object({
  poId: z.string().trim().min(1),
  carrierName: z.string().trim().max(120).nullable().optional(),
  vehicleOrTracking: z.string().trim().max(120).nullable().optional(),
  driverPhone: z.string().trim().max(32).nullable().optional(),
  cartonCount: z.coerce.number().int().positive().max(10_000).default(1),
  etaDate: z.string().trim().max(32).nullable().optional(),
  note: z.string().max(600).nullable().optional(),
  notes: z.string().max(600).nullable().optional(),
  dispatchImmediately: z.boolean().optional(),
  dispatchNow: z.boolean().optional(),
  items: z
    .array(
      z.object({
        poItemId: z.string().trim().min(1).optional(),
        skuId: z.string().trim().min(1).optional(),
        skuCode: z.string().trim().min(1).optional(),
        shippedQty: z.coerce.number().int().positive().max(100_000),
        batchCode: z.string().trim().min(1).max(64),
        cartonLabelCode: z.string().trim().max(80).nullable().optional(),
        manufactureDate: z.string().trim().max(32).nullable().optional(),
      }),
    )
    .min(1)
    .max(200),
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

const FlexibleGenerateStatementSchema = z
  .object({
    supplierId: z.string().trim().min(1),
    periodMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    periodYm: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    note: z.string().max(500).optional(),
  })
  .refine((v) => Boolean(v.periodMonth || v.periodYm), {
    message: 'Cần cung cấp kỳ đối chiếu periodMonth (YYYY-MM).',
  });

const FlexibleStatementConfirmSchema = z
  .object({
    note: z.string().max(1000).optional(),
  })
  .optional();

const FlexibleStatementDisputeSchema = z
  .object({
    reason: z.string().trim().min(2).max(1000).optional(),
    disputeReason: z.string().trim().min(2).max(1000).optional(),
    note: z.string().max(1000).optional(),
  })
  .refine((v) => Boolean(v.reason || v.disputeReason), {
    message: 'Cần nhập lý do khiếu nại biên bản công nợ (reason / disputeReason).',
  });

// ============================================================================
// Admin B2B Procure-to-Pay Controller (`/v1/procurement`)
// ============================================================================

@Controller('v1/procurement')
export class AdminB2bProcurementController {
  constructor(
    private readonly sourcing: B2bSourcingService,
    private readonly finance: B2bFinanceService,
  ) {}

  // --- Supplier KYC Profile, Catalog & SLA ---

  @Get('suppliers/:id/profile')
  async getSupplierProfile(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierKycProfileDto>> {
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
    const input = parseWithZod(FlexibleUpdateKycProfileSchema, body);
    const data = await this.sourcing.updateSupplierProfile(id, input, {
      isPartnerSelfService: false,
    });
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

  // --- RFQs & Award ---

  @Get('rfqs')
  async listRfqs(
    @Query('status') status: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto[]>> {
    const data = await this.sourcing.listRfqs({ status, supplierId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rfqs/:id')
  async getRfqById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto>> {
    const data = await this.sourcing.getRfqById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rfqs')
  @HttpCode(HttpStatus.CREATED)
  async createRfq(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto>> {
    const input = parseWithZod(FlexibleCreateRfqSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.sourcing.createRfq(input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rfqs/:id/publish')
  @HttpCode(HttpStatus.OK)
  async publishRfq(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto>> {
    const data = await this.sourcing.publishRfq(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rfqs/:id/award')
  @HttpCode(HttpStatus.OK)
  async awardRfq(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<Awaited<ReturnType<B2bSourcingService['awardRfq']>>>> {
    const input = parseWithZod(AwardRfqSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.sourcing.awardRfq(id, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rfqs/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelRfq(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto>> {
    const data = await this.sourcing.cancelRfq(id);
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
    const input = parseWithZod(FlexiblePoCounterOfferSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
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
    const input = parseWithZod(FlexiblePoRevisionDecisionSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.sourcing.decidePoRevision(id, rid, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- ASNs & Packing List PDF ---

  @Get('asns')
  async listAsns(
    @Query('poId') poId: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Query('status') status: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto[]>> {
    const data = await this.sourcing.listAsns({ poId, supplierId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('asns/:id')
  async getAsnById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto>> {
    const data = await this.sourcing.getAsnById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('asns/:id/packing-list-pdf')
  async getAsnPackingListPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { asnNumber, pdfBuffer } = await this.sourcing.generateAsnPackingListPdfBuffer(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="packing-list-${asnNumber}.pdf"`);
    res.setHeader('Content-Length', String(pdfBuffer.length));
    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  // --- Supplier Invoices & 3-Way Match ---

  @Get('invoices')
  async listInvoices(
    @Query('supplierId') supplierId: string | undefined,
    @Query('poId') poId: string | undefined,
    @Query('matchStatus') matchStatus: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierInvoiceDto[]>> {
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
    const input =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleMatchInvoiceSchema, body)
        : undefined;
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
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
    const data = await this.finance.listRtvs({ supplierId, grnId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rtvs/:id/slip-pdf')
  async getRtvSlipPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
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
    const input = parseWithZod(FlexibleSubmitInvoiceSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const payload = resolveSupplierInvoiceSubmission(input);
    const resolvedSupplierId = input.supplierId?.trim();
    const targetSupplierId =
      resolvedSupplierId ||
      (await this.finance.resolvePoSupplierId(input.poId));
    const data = await this.finance.submitPartnerInvoice(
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
    const input = parseWithZod(GenerateInternalStatementDtoSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.generateInternalStatement(input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('invoices/:id/statement-pdf')
  async getInternalStatementPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { filename, pdfBuffer } = await this.finance.buildInternalStatementPdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  @Get('payables/:id/vietqr')
  async getPayableVietQr(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PayableVietQrDto>> {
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
    const input = parseWithZod(RecordPayableInstallmentSchema, body);
    const actorId = input.actorId ?? readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.recordPayableInstallment(id, {
      amountVnd: input.amountVnd,
      paymentType: input.paymentType,
      bankReference: input.bankReference,
      paymentMethod: input.paymentMethod,
      paidAt: input.paidAt,
      paymentAdviceUrl: input.paymentAdviceUrl ?? null,
      note: input.note,
      actorId,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rtvs/:id')
  async getRtvById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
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
    const input = parseWithZod(FlexibleCreateRtvSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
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
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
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
    const input =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleShipRtvSchema, body)
        : undefined;
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const actorEmail = readHeader(req, 'x-user-email');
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
    const input = parseWithZod(RecordPayableInstallmentSchema, body);
    const actorId = input.actorId ?? readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.recordPayableInstallment(id, {
      amountVnd: input.amountVnd,
      paymentType: input.paymentType,
      bankReference: input.bankReference,
      paymentMethod: input.paymentMethod,
      paidAt: input.paidAt,
      paymentAdviceUrl: input.paymentAdviceUrl ?? null,
      note: input.note,
      actorId,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('statements')
  async listStatements(
    @Query('supplierId') supplierId: string | undefined,
    @Query('periodMonth') periodMonth: string | undefined,
    @Query('periodYm') periodYm: string | undefined,
    @Query('status') status: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto[]>> {
    const data = await this.finance.listStatements({
      supplierId,
      periodMonth: periodMonth ?? periodYm,
      status,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('statements/:id')
  async getStatementById(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto>> {
    const data = await this.finance.getStatementById(id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('statements/generate')
  @HttpCode(HttpStatus.CREATED)
  async generateStatement(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto>> {
    const input = parseWithZod(FlexibleGenerateStatementSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.generateMonthlyStatement(
      {
        supplierId: input.supplierId,
        periodMonth: (input.periodMonth ?? input.periodYm)!,
        note: input.note,
      },
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}

// ============================================================================
// Partner B2B Controller (STRICT x-supplier-id Isolation -> 403 on Cross-Tenant)
// Mounted at BOTH `/v1/partner` AND `/v1/procurement/partner`
// ============================================================================

@Controller(['v1/partner', 'v1/procurement/partner'])
export class PartnerB2bProcurementController {
  constructor(
    private readonly sourcing: B2bSourcingService,
    private readonly finance: B2bFinanceService,
  ) {}

  @Get('profile')
  async getPartnerProfile(
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierKycProfileDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.sourcing.getSupplierProfile(supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Patch('profile')
  @HttpCode(HttpStatus.OK)
  async updatePartnerProfile(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierKycProfileDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleUpdateKycProfileSchema, body);
    const data = await this.sourcing.updateSupplierProfile(supplierId, input, {
      isPartnerSelfService: true,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('catalog-prices')
  async listPartnerCatalog(
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSkuCatalogItemDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.sourcing.listSupplierCatalog(supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('catalog-prices')
  @HttpCode(HttpStatus.OK)
  async upsertPartnerCatalog(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSkuCatalogItemDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleUpsertCatalogSchema, body);
    const data = await this.sourcing.upsertSupplierCatalogItem(supplierId, input);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Partner RFQs & Quotes ---

  @Get('rfqs')
  async listPartnerRfqs(
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.sourcing.listPartnerRfqs(supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rfqs/:id')
  async getPartnerRfq(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqRequestDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.sourcing.getPartnerRfq(supplierId, id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rfqs/:id/quotes')
  @HttpCode(HttpStatus.CREATED)
  async submitPartnerRfqQuote(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<RfqQuoteDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleSubmitRfqQuoteSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.sourcing.submitPartnerRfqQuote(supplierId, id, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Partner PO Counter-Offer & Revisions ---

  @Get('purchase-orders/:id/revisions')
  async listPartnerPoRevisions(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PoRevisionDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.sourcing.listPoRevisions(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('purchase-orders/:id/counter-offer')
  @HttpCode(HttpStatus.OK)
  async submitPartnerCounterOffer(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ revision: PoRevisionDto; poStatus: string; revisionNo: number }>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexiblePoCounterOfferSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.sourcing.submitPartnerPoCounterOffer(supplierId, id, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Partner ASNs & Packing List PDF ---

  @Get('asns')
  async listPartnerAsns(
    @Query('poId') poId: string | undefined,
    @Query('status') status: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.sourcing.listAsns({ supplierId, poId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('asns/:id')
  async getPartnerAsn(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.sourcing.getAsnById(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('asns')
  @HttpCode(HttpStatus.CREATED)
  async createPartnerAsn(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleCreateAsnSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.sourcing.createPartnerAsn(supplierId, input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('asns/:id/dispatch')
  @HttpCode(HttpStatus.OK)
  async dispatchPartnerAsn(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierShipmentAsnDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.sourcing.dispatchPartnerAsn(supplierId, id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('asns/:id/packing-list-pdf')
  async getPartnerAsnPackingListPdf(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const { asnNumber, pdfBuffer } = await this.sourcing.generateAsnPackingListPdfBuffer(
      id,
      supplierId,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="packing-list-${asnNumber}.pdf"`);
    res.setHeader('Content-Length', String(pdfBuffer.length));
    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  // --- Partner Supplier VAT Invoices ---

  @Get('invoices')
  async listPartnerInvoices(
    @Query('poId') poId: string | undefined,
    @Query('matchStatus') matchStatus: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierInvoiceDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.finance.listInvoices({ supplierId, poId, matchStatus });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('invoices/:id')
  async getPartnerInvoice(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierInvoiceDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.finance.getInvoiceById(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('invoices')
  @HttpCode(HttpStatus.CREATED)
  async submitPartnerInvoice(
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ invoice: SupplierInvoiceDto; matchResult: ThreeWayMatchResult }>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleSubmitInvoiceSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const payload = resolveSupplierInvoiceSubmission(input);
    const data = await this.finance.submitPartnerInvoice(
      supplierId,
      payload,
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Partner RTVs & Debit Notes ---

  @Get('rtvs')
  async listPartnerRtvs(
    @Query('status') status: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.finance.listRtvs({ supplierId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rtvs/:id/slip-pdf')
  async getRtvSlipPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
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
    const input = parseWithZod(FlexibleSubmitInvoiceSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const payload = resolveSupplierInvoiceSubmission(input);
    const resolvedSupplierId = input.supplierId?.trim();
    const targetSupplierId =
      resolvedSupplierId ||
      (await this.finance.resolvePoSupplierId(input.poId));
    const data = await this.finance.submitPartnerInvoice(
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
    const input = parseWithZod(GenerateInternalStatementDtoSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.generateInternalStatement(input, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('invoices/:id/statement-pdf')
  async getInternalStatementPdf(
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { filename, pdfBuffer } = await this.finance.buildInternalStatementPdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(pdfBuffer);
  }

  @Get('payables/:id/vietqr')
  async getPayableVietQr(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PayableVietQrDto>> {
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
    const input = parseWithZod(RecordPayableInstallmentSchema, body);
    const actorId = input.actorId ?? readHeader(req, 'x-user-id') ?? readHeader(req, 'x-actor-id');
    const data = await this.finance.recordPayableInstallment(id, {
      amountVnd: input.amountVnd,
      paymentType: input.paymentType,
      bankReference: input.bankReference,
      paymentMethod: input.paymentMethod,
      paidAt: input.paidAt,
      paymentAdviceUrl: input.paymentAdviceUrl ?? null,
      note: input.note,
      actorId,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('rtvs/:id')
  async getPartnerRtv(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.finance.getRtvById(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('rtvs/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  async acknowledgePartnerRtv(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<ReturnToVendorDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const parsed =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleStatementConfirmSchema, body)
        : undefined;
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.finance.acknowledgePartnerRtv(supplierId, id, parsed, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('debit-notes')
  async listPartnerDebitNotes(
    @Query('status') status: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierDebitNoteDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.finance.listDebitNotes({ supplierId, status });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  // --- Partner Payables Installments, Monthly Statements & SLA Scorecard ---

  @Get('payables/:id/installments')
  async listPartnerPayableInstallments(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierPaymentInstallmentDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.finance.listPayableInstallments(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('statements')
  async listPartnerStatements(
    @Query('periodMonth') periodMonth: string | undefined,
    @Query('periodYm') periodYm: string | undefined,
    @Query('status') status: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.finance.listStatements({
      supplierId,
      periodMonth: periodMonth ?? periodYm,
      status,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('statements/:id')
  async getPartnerStatement(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.finance.getStatementById(id, supplierId);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('statements/:id/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmPartnerStatement(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const parsed =
      body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0
        ? parseWithZod(FlexibleStatementConfirmSchema, body)
        : undefined;
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.finance.confirmPartnerStatement(supplierId, id, parsed, { actorId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('statements/:id/dispute')
  @HttpCode(HttpStatus.OK)
  async disputePartnerStatement(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierStatementDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(FlexibleStatementDisputeSchema, body);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.finance.disputePartnerStatement(
      supplierId,
      id,
      {
        reason: (input.reason ?? input.disputeReason)!,
        note: input.note,
      },
      { actorId },
    );
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('sla-scorecard')
  async getPartnerSlaScorecard(
    @Query('periodMonth') periodMonth: string | undefined,
    @Query('periodYm') periodYm: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierSlaScorecardResponseDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.finance.getSupplierSlaScorecard(supplierId, {
      periodMonth: periodMonth ?? periodYm,
    });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}

// ============================================================================
// Partner Core Procurement Alias Controller (`/v1/partner/*` for existing
// `/v1/procurement/partner/*` PO, GRN & Payables routes — zero collisions!)
// ============================================================================

@Controller('v1/partner')
export class PartnerCoreProcurementAliasController {
  constructor(private readonly procurementService: ProcurementService) {}

  @Get('purchase-orders')
  async listPartnerPurchaseOrders(
    @Query('status') status: string | undefined,
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<PurchaseOrderExtendedDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.procurementService.listPartnerPurchaseOrders(supplierId, status);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('purchase-orders/:id')
  async getPartnerPurchaseOrder(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<ApiResponse<PurchaseOrderExtendedDto>> {
    const supplierId = requireStrictPartnerSupplierId(req);
    const data = await this.procurementService.getPartnerPurchaseOrder(supplierId, id);
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Post('purchase-orders/:id/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmPartnerPurchaseOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<PurchaseOrderExtendedDto>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(ConfirmPurchaseOrderBySupplierDtoSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.procurementService.confirmPartnerPurchaseOrder(supplierId, id, input, {
      actorId,
      correlationId,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('purchase-orders/:id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectPartnerPurchaseOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<ApiResponse<{ before: PurchaseOrderExtendedDto; after: PurchaseOrderExtendedDto }>> {
    const supplierId = requireStrictPartnerSupplierId(req, body);
    const input = parseWithZod(RejectPurchaseOrderBySupplierDtoSchema, body);
    const correlationId = getCorrelationIdFromRequest(req);
    const actorId = readHeader(req, 'x-user-id') ?? supplierId;
    const data = await this.procurementService.rejectPartnerPurchaseOrder(
      supplierId,
      id,
      {
        reason: input.reason,
        proposedDeliveryDate: input.proposedDeliveryDate ?? null,
      },
      {
        actorId,
        correlationId,
        traceparent: getTraceparentFromRequest(req),
      },
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('goods-receipts')
  async listPartnerGoodsReceipts(
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<GoodsReceiptDTO[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.procurementService.listGoodsReceipts({ supplierId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }

  @Get('payables')
  async listPartnerPayables(
    @Query('supplierId') querySupplierId: string | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<SupplierPayableExtendedDto[]>> {
    const supplierId = requireStrictPartnerSupplierId(req, undefined, querySupplierId);
    const data = await this.procurementService.listPayables({ supplierId });
    return createApiResponse(data, {
      correlationId: getCorrelationIdFromRequest(req),
      service: SERVICE_NAME,
    });
  }
}
