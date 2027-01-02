import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import {
  createApiResponse,
  ErrorCode,
  type ApiResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-secret';
import { sanitizePackPhotoUrl } from '../common/html-sanitize';
import { NOTIFY_CONFIG_TOKEN, type NotifyReviewConfig } from '../config/env';
import { RemarketingAutomationService } from '../marketing/remarketing-automation.service';
import {
  NotificationService,
  type NotificationDispatchResult,
} from './notification.service';

const OrderConfirmedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  grandTotalVnd: z.coerce.number().nonnegative().optional(),
  trackingCode: z.string().trim().max(80).optional().nullable(),
  shippingMethod: z.string().trim().max(40).optional().nullable(),
  paymentMethod: z.string().trim().max(40).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
  items: z
    .array(
      z.object({
        productName: z.string().optional(),
        skuCode: z.string().optional(),
        sizeCode: z.string().optional(),
        colorName: z.string().optional(),
        qty: z.coerce.number().int().positive().optional(),
        unitPriceVnd: z.coerce.number().nonnegative().optional(),
      }),
    )
    .optional(),
});

const OrderPackedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  packPhotoUrl: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
      (v) => sanitizePackPhotoUrl(v) !== null,
      'packPhotoUrl must be a valid /storage/, /media/, or https:// URL.',
    ),
  trackingCode: z.string().trim().max(80).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const PoSubmittedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  poNumber: z.string().trim().min(1).max(64),
  supplierEmail: z.string().trim().email(),
  supplierName: z.string().trim().max(160).optional().nullable(),
  supplierPhone: z.string().trim().max(40).optional().nullable(),
  expectedDeliveryDate: z.string().trim().max(40).optional().nullable(),
  totalAmountVnd: z.coerce.number().nonnegative().optional(),
  notes: z.string().trim().max(500).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
  items: z
    .array(
      z.object({
        skuCode: z.string().optional(),
        skuId: z.string().optional(),
        orderedQty: z.coerce.number().int().nonnegative().optional(),
        unitCostVnd: z.coerce.number().nonnegative().optional(),
      }),
    )
    .optional(),
});

const RmaRejectedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  rmaId: z.string().trim().min(1).max(64),
  rmaCode: z.string().trim().min(1).max(64),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  reason: z.string().trim().min(1).max(500),
  rejectedBy: z.string().trim().max(140).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const OrderLineItemSchema = z
  .object({
    productName: z.string().optional(),
    skuCode: z.string().optional(),
    sizeCode: z.string().optional(),
    colorName: z.string().optional(),
    qty: z.coerce.number().int().positive().optional(),
    quantity: z.coerce.number().int().positive().optional(),
    unitPriceVnd: z.coerce.number().nonnegative().optional(),
    reason: z.string().optional(),
  })
  .passthrough();

const OrderPaymentPendingPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  grandTotalVnd: z.coerce.number().nonnegative(),
  paymentMethod: z.string().trim().max(80).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
  items: z.array(OrderLineItemSchema).optional(),
});

const OrderShippedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  carrier: z.string().trim().max(120).optional().nullable(),
  trackingCode: z.string().trim().max(120).optional().nullable(),
  expectedDeliveryTime: z.string().trim().max(120).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
  items: z.array(OrderLineItemSchema).optional(),
});

const RmaRequestedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  rmaId: z.string().trim().min(1).max(64),
  rmaCode: z.string().trim().min(1).max(64),
  orderCode: z.string().trim().min(1).max(64),
  rmaType: z.string().trim().max(40).optional().nullable(),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  reason: z.string().trim().max(500).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
  items: z.array(OrderLineItemSchema).optional(),
});

const RmaApprovedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  rmaId: z.string().trim().min(1).max(64),
  rmaCode: z.string().trim().min(1).max(64),
  orderCode: z.string().trim().min(1).max(64),
  rmaType: z.string().trim().max(40).optional().nullable(),
  exchangeMode: z.string().trim().max(40).optional().nullable(),
  returnTrackingCode: z.string().trim().max(120).optional().nullable(),
  exchangeTrackingCode: z.string().trim().max(120).optional().nullable(),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const OrderRefundPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  orderCode: z.string().trim().min(1).max(64),
  orderId: z.string().trim().max(64).optional().nullable(),
  rmaId: z.string().trim().max(64).optional().nullable(),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(140).optional().nullable(),
  refundAmountVnd: z.coerce.number().nonnegative(),
  reason: z.string().trim().max(500).optional().nullable(),
  sourceEvent: z.string().trim().max(64).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const CskhSupportPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  sessionId: z.string().trim().min(1).max(128),
  eventType: z.enum([
    'HANDOVER_REQUESTED',
    'AGENT_REPLIED',
    'COMPENSATION_GRANTED',
    'SESSION_RESOLVED',
  ]),
  customerEmail: z.string().trim().email(),
  customerName: z.string().trim().max(140).optional().nullable(),
  orderCode: z.string().trim().max(64).optional().nullable(),
  agentName: z.string().trim().max(140).optional().nullable(),
  messagePreview: z.string().trim().max(2000).optional().nullable(),
  voucherCode: z.string().trim().max(64).optional().nullable(),
  discountLabel: z.string().trim().max(200).optional().nullable(),
  loyaltyPoints: z.coerce.number().int().nonnegative().optional().nullable(),
});

const FlashSaleBroadcastPayloadSchema = z.object({
  flashSaleId: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional().nullable(),
  startsAt: z.string().trim().min(1).max(80),
  endsAt: z.string().trim().min(1).max(80),
  bypassQuietHours: z.boolean().optional(),
  dryRunCountOnly: z.boolean().optional(),
  items: z
    .array(
      z.object({
        productName: z.string().trim().min(1).max(240),
        skuCode: z.string().trim().max(80).optional().nullable(),
        imageUrl: z.string().trim().max(2048).optional().nullable(),
        regularPriceVnd: z.coerce.number().nonnegative(),
        flashPriceVnd: z.coerce.number().nonnegative(),
      }),
    )
    .default([]),
});

const PromotionBroadcastPayloadSchema = z.object({
  promotionId: z.string().trim().min(1).max(128),
  code: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional().nullable(),
  discountLabelVi: z.string().trim().min(1).max(200),
  minOrderVnd: z.coerce.number().nonnegative().optional().nullable(),
  minLoyaltyTier: z.string().trim().max(32).optional().nullable(),
  startsAt: z.string().trim().max(80).optional().nullable(),
  endsAt: z.string().trim().max(80).optional().nullable(),
  bypassQuietHours: z.boolean().optional(),
  dryRunCountOnly: z.boolean().optional(),
});

const DirectZnsPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  phone: z.string().trim().min(8).max(40),
  templateCode: z.string().trim().min(1).max(64).default('ORDER_CONFIRMED_VI'),
  subject: z.string().trim().max(200).optional(),
  templateData: z
    .record(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .default({}),
  simulateZnsFailure: z.boolean().optional(),
});

const ReceiptIssuedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  receiptId: z.string().trim().max(64).optional().nullable(),
  receiptNumber: z.string().trim().min(1).max(64),
  receiptType: z.string().trim().max(32).optional().nullable(),
  parentReceiptNumber: z.string().trim().max(64).optional().nullable(),
  verificationShortCode: z.string().trim().max(64).optional().nullable(),
  orderCode: z.string().trim().min(1).max(64),
  customerEmail: z.string().trim().email(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(160).optional().nullable(),
  amountVnd: z.coerce.number(),
  amountInWordsVi: z.string().trim().max(300).optional().nullable(),
  paymentMethod: z.string().trim().max(40).optional().nullable(),
  paidAt: z.string().trim().max(64).optional().nullable(),
  publicVerifyToken: z.string().trim().max(256).optional().nullable(),
  verifyUrl: z.string().trim().max(512).optional().nullable(),
  pdfUrl: z.string().trim().max(512).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const EInvoiceIssuedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  einvoiceId: z.string().trim().max(64).optional().nullable(),
  orderCode: z.string().trim().min(1).max(64),
  formCode: z.string().trim().max(16).optional().nullable(),
  symbol: z.string().trim().min(1).max(32),
  invoiceNumber: z.string().trim().min(1).max(32),
  cqtCode: z.string().trim().min(1).max(64),
  lookupCode: z.string().trim().min(1).max(64),
  buyerCompanyName: z.string().trim().max(240).optional().nullable(),
  buyerFullName: z.string().trim().max(160).optional().nullable(),
  buyerTaxCode: z.string().trim().max(32).optional().nullable(),
  buyerEmail: z.string().trim().email().optional(),
  customerEmail: z.string().trim().email().optional(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  subtotalBeforeVatVnd: z.coerce.number().optional(),
  vatAmountVnd: z.coerce.number().optional(),
  grandTotalVnd: z.coerce.number(),
  issuedAt: z.string().trim().max(64).optional().nullable(),
  xmlUrl: z.string().trim().max(512).optional().nullable(),
  pdfUrl: z.string().trim().max(512).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

const EInvoiceAdjustedPayloadSchema = z.object({
  eventId: z.string().trim().min(1).max(128).optional(),
  einvoiceId: z.string().trim().max(64).optional().nullable(),
  orderCode: z.string().trim().min(1).max(64),
  invoiceKind: z.string().trim().max(40).optional().nullable(),
  symbol: z.string().trim().min(1).max(32),
  invoiceNumber: z.string().trim().min(1).max(32),
  cqtCode: z.string().trim().max(64).optional().nullable(),
  lookupCode: z.string().trim().max(64).optional().nullable(),
  parentSymbol: z.string().trim().min(1).max(32),
  parentInvoiceNumber: z.string().trim().min(1).max(32),
  parentIssuedDate: z.string().trim().min(1).max(64),
  adjustmentReason: z.string().trim().min(1).max(500),
  adjustmentAmountVnd: z.coerce.number(),
  buyerCompanyName: z.string().trim().max(240).optional().nullable(),
  buyerFullName: z.string().trim().max(160).optional().nullable(),
  buyerTaxCode: z.string().trim().max(32).optional().nullable(),
  buyerEmail: z.string().trim().email().optional(),
  customerEmail: z.string().trim().email().optional(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  xmlUrl: z.string().trim().max(512).optional().nullable(),
  pdfUrl: z.string().trim().max(512).optional().nullable(),
  simulateZnsFailure: z.boolean().optional(),
});

@Controller('internal/notify')
export class InternalNotifyController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    @Inject(NotificationService) private readonly notifications: NotificationService,
    @Optional()
    @Inject(RemarketingAutomationService)
    private readonly remarketing?: RemarketingAutomationService,
  ) {}

  @Post('order-confirmed')
  @HttpCode(HttpStatus.OK)
  async notifyOrderConfirmed(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = OrderConfirmedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-confirmed notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    if (this.remarketing) {
      await this.remarketing
        .handleOrderConversion({
          orderCode: d.orderCode,
          customerEmail: d.customerEmail,
        })
        .catch(() => undefined);
    }
    const result = await this.notifications.sendOrderConfirmed(
      {
        eventId: d.eventId,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        grandTotalVnd: d.grandTotalVnd,
        trackingCode: d.trackingCode ?? undefined,
        shippingMethod: d.shippingMethod ?? undefined,
        paymentMethod: d.paymentMethod ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
        items: d.items,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('order-packed')
  @HttpCode(HttpStatus.OK)
  async notifyOrderPacked(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = OrderPackedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-packed notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendOrderPacked(
      {
        eventId: d.eventId,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        packPhotoUrl: d.packPhotoUrl,
        trackingCode: d.trackingCode ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('po-submitted')
  @HttpCode(HttpStatus.OK)
  async notifyPoSubmitted(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = PoSubmittedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid po-submitted notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendPoSubmitted(
      {
        eventId: d.eventId,
        poNumber: d.poNumber,
        supplierEmail: d.supplierEmail,
        supplierName: d.supplierName ?? undefined,
        supplierPhone: d.supplierPhone ?? undefined,
        expectedDeliveryDate: d.expectedDeliveryDate ?? undefined,
        totalAmountVnd: d.totalAmountVnd,
        notes: d.notes ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
        items: d.items,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('rma-rejected')
  @HttpCode(HttpStatus.OK)
  async notifyRmaRejected(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = RmaRejectedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid rma-rejected notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendRmaRejected(
      {
        eventId: d.eventId,
        rmaId: d.rmaId,
        rmaCode: d.rmaCode,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        reason: d.reason,
        rejectedBy: d.rejectedBy ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('zns')
  @HttpCode(HttpStatus.OK)
  async notifyDirectZns(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = DirectZnsPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid ZNS notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendDirectZns(
      {
        eventId: d.eventId,
        phone: d.phone,
        templateCode: d.templateCode,
        subject: d.subject,
        templateData: d.templateData,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('receipt-issued')
  @HttpCode(HttpStatus.OK)
  async notifyReceiptIssued(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = ReceiptIssuedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid receipt-issued notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendReceiptIssued(
      {
        eventId: d.eventId,
        receiptId: d.receiptId ?? undefined,
        receiptNumber: d.receiptNumber,
        receiptType: d.receiptType ?? undefined,
        parentReceiptNumber: d.parentReceiptNumber ?? undefined,
        verificationShortCode: d.verificationShortCode ?? undefined,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        amountVnd: d.amountVnd,
        amountInWordsVi: d.amountInWordsVi ?? undefined,
        paymentMethod: d.paymentMethod ?? undefined,
        paidAt: d.paidAt ?? undefined,
        publicVerifyToken: d.publicVerifyToken ?? undefined,
        verifyUrl: d.verifyUrl ?? undefined,
        pdfUrl: d.pdfUrl ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('einvoice-issued')
  @HttpCode(HttpStatus.OK)
  async notifyEInvoiceIssued(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = EInvoiceIssuedPayloadSchema.safeParse(rawBody);
    if (!parsed.success || (!parsed.data.buyerEmail && !parsed.data.customerEmail)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid einvoice-issued notification payload.',
        details: { issues: parsed.success ? { buyerEmail: ['Email is required'] } : parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendEInvoiceIssued(
      {
        eventId: d.eventId,
        einvoiceId: d.einvoiceId ?? undefined,
        orderCode: d.orderCode,
        formCode: d.formCode ?? undefined,
        symbol: d.symbol,
        invoiceNumber: d.invoiceNumber,
        cqtCode: d.cqtCode,
        lookupCode: d.lookupCode,
        buyerCompanyName: d.buyerCompanyName ?? undefined,
        buyerFullName: d.buyerFullName ?? undefined,
        buyerTaxCode: d.buyerTaxCode ?? undefined,
        buyerEmail: (d.buyerEmail ?? d.customerEmail)!,
        customerPhone: d.customerPhone ?? undefined,
        subtotalBeforeVatVnd: d.subtotalBeforeVatVnd,
        vatAmountVnd: d.vatAmountVnd,
        grandTotalVnd: d.grandTotalVnd,
        issuedAt: d.issuedAt ?? undefined,
        xmlUrl: d.xmlUrl ?? undefined,
        pdfUrl: d.pdfUrl ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('einvoice-adjusted')
  @HttpCode(HttpStatus.OK)
  async notifyEInvoiceAdjusted(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = EInvoiceAdjustedPayloadSchema.safeParse(rawBody);
    if (!parsed.success || (!parsed.data.buyerEmail && !parsed.data.customerEmail)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid einvoice-adjusted notification payload.',
        details: { issues: parsed.success ? { buyerEmail: ['Email is required'] } : parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendEInvoiceAdjusted(
      {
        eventId: d.eventId,
        einvoiceId: d.einvoiceId ?? undefined,
        orderCode: d.orderCode,
        invoiceKind: d.invoiceKind ?? undefined,
        symbol: d.symbol,
        invoiceNumber: d.invoiceNumber,
        cqtCode: d.cqtCode ?? undefined,
        lookupCode: d.lookupCode ?? undefined,
        parentSymbol: d.parentSymbol,
        parentInvoiceNumber: d.parentInvoiceNumber,
        parentIssuedDate: d.parentIssuedDate,
        adjustmentReason: d.adjustmentReason,
        adjustmentAmountVnd: d.adjustmentAmountVnd,
        buyerCompanyName: d.buyerCompanyName ?? undefined,
        buyerFullName: d.buyerFullName ?? undefined,
        buyerTaxCode: d.buyerTaxCode ?? undefined,
        buyerEmail: (d.buyerEmail ?? d.customerEmail)!,
        customerPhone: d.customerPhone ?? undefined,
        xmlUrl: d.xmlUrl ?? undefined,
        pdfUrl: d.pdfUrl ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('stock-replenished')
  @HttpCode(HttpStatus.OK)
  async notifyStockReplenished(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    if (!this.remarketing) {
      return createApiResponse(
        { enrolled: 0, dispatched: 0 },
        { correlationId, service: this.config.serviceName },
      );
    }
    const body =
      rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
    const outcome = await this.remarketing.handleStockReplenished(
      body as Parameters<RemarketingAutomationService['handleStockReplenished']>[0],
      correlationId,
      traceparent,
    );
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }

  @Post('price-dropped')
  @HttpCode(HttpStatus.OK)
  async notifyPriceDropped(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    if (!this.remarketing) {
      return createApiResponse(
        { enrolled: 0, dispatched: 0 },
        { correlationId, service: this.config.serviceName },
      );
    }
    const body =
      rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
    const outcome = await this.remarketing.handlePriceDropOrFlashSale(
      {
        ...(body as Parameters<RemarketingAutomationService['handlePriceDropOrFlashSale']>[0]),
        source: 'PRICE_DROP',
      },
      correlationId,
      traceparent,
    );
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }

  @Post('flash-sale-activated')
  @HttpCode(HttpStatus.OK)
  async notifyFlashSaleActivated(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);
    if (!this.remarketing) {
      return createApiResponse(
        { enrolled: 0, dispatched: 0 },
        { correlationId, service: this.config.serviceName },
      );
    }
    const body =
      rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
    const outcome = await this.remarketing.handlePriceDropOrFlashSale(
      {
        ...(body as Parameters<RemarketingAutomationService['handlePriceDropOrFlashSale']>[0]),
        source: 'FLASH_SALE',
      },
      correlationId,
      traceparent,
    );
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }

  @Post('order-payment-pending')
  @HttpCode(HttpStatus.OK)
  async notifyOrderPaymentPending(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = OrderPaymentPendingPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-payment-pending notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendOrderPaymentPending(
      {
        eventId: d.eventId,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        grandTotalVnd: d.grandTotalVnd,
        paymentMethod: d.paymentMethod ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
        items: d.items,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('order-shipped')
  @HttpCode(HttpStatus.OK)
  async notifyOrderShipped(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = OrderShippedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-shipped notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendOrderShipped(
      {
        eventId: d.eventId,
        orderCode: d.orderCode,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        carrier: d.carrier ?? undefined,
        trackingCode: d.trackingCode ?? undefined,
        expectedDeliveryTime: d.expectedDeliveryTime ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
        items: d.items,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('rma-requested')
  @HttpCode(HttpStatus.OK)
  async notifyRmaRequested(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = RmaRequestedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid rma-requested notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendRmaRequested(
      {
        eventId: d.eventId,
        rmaId: d.rmaId,
        rmaCode: d.rmaCode,
        orderCode: d.orderCode,
        rmaType: d.rmaType ?? undefined,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        reason: d.reason ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
        items: d.items,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('rma-approved')
  @HttpCode(HttpStatus.OK)
  async notifyRmaApproved(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = RmaApprovedPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid rma-approved notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendRmaApproved(
      {
        eventId: d.eventId,
        rmaId: d.rmaId,
        rmaCode: d.rmaCode,
        orderCode: d.orderCode,
        rmaType: d.rmaType ?? undefined,
        exchangeMode: d.exchangeMode ?? undefined,
        returnTrackingCode: d.returnTrackingCode ?? undefined,
        exchangeTrackingCode: d.exchangeTrackingCode ?? undefined,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('order-refund')
  @HttpCode(HttpStatus.OK)
  async notifyOrderRefund(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = OrderRefundPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-refund notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendOrderRefunded(
      {
        eventId: d.eventId,
        orderCode: d.orderCode,
        orderId: d.orderId ?? undefined,
        rmaId: d.rmaId ?? undefined,
        customerEmail: d.customerEmail,
        customerPhone: d.customerPhone ?? undefined,
        customerName: d.customerName ?? undefined,
        refundAmountVnd: d.refundAmountVnd,
        reason: d.reason ?? undefined,
        sourceEvent: d.sourceEvent ?? undefined,
        simulateZnsFailure: d.simulateZnsFailure,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('cskh-support')
  @HttpCode(HttpStatus.OK)
  async notifyCskhSupport(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<NotificationDispatchResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = CskhSupportPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid cskh-support notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const result = await this.notifications.sendCskhSupport(
      {
        eventId: d.eventId,
        sessionId: d.sessionId,
        eventType: d.eventType,
        customerEmail: d.customerEmail,
        customerName: d.customerName ?? undefined,
        orderCode: d.orderCode ?? undefined,
        agentName: d.agentName ?? undefined,
        messagePreview: d.messagePreview ?? undefined,
        voucherCode: d.voucherCode ?? undefined,
        discountLabel: d.discountLabel ?? undefined,
        loyaltyPoints: d.loyaltyPoints ?? undefined,
      },
      correlationId,
      traceparent,
    );

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Post('flash-sale-broadcast')
  @HttpCode(HttpStatus.OK)
  async notifyFlashSaleBroadcast(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      flashSaleId: string;
      totalTargeted: number;
      sentCount: number;
      suppressedCount: number;
      scheduledQuietCount: number;
    }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = FlashSaleBroadcastPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid flash-sale-broadcast notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    if (!this.remarketing) {
      return createApiResponse(
        {
          flashSaleId: parsed.data.flashSaleId,
          totalTargeted: 0,
          sentCount: 0,
          suppressedCount: 0,
          scheduledQuietCount: 0,
        },
        { correlationId, service: this.config.serviceName },
      );
    }

    const outcome = await this.remarketing.dispatchFlashSaleBroadcast(
      parsed.data,
      correlationId,
      traceparent,
    );
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }

  @Post('promotion-broadcast')
  @HttpCode(HttpStatus.OK)
  async notifyPromotionBroadcast(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      promotionId: string;
      totalTargeted: number;
      sentCount: number;
      suppressedCount: number;
      scheduledQuietCount: number;
    }>
  > {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const parsed = PromotionBroadcastPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid promotion-broadcast notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    if (!this.remarketing) {
      return createApiResponse(
        {
          promotionId: parsed.data.promotionId,
          totalTargeted: 0,
          sentCount: 0,
          suppressedCount: 0,
          scheduledQuietCount: 0,
        },
        { correlationId, service: this.config.serviceName },
      );
    }

    const outcome = await this.remarketing.dispatchPromotionBroadcast(
      parsed.data,
      correlationId,
      traceparent,
    );
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }

  @Post('order-delivered')
  @HttpCode(HttpStatus.OK)
  async notifyOrderDelivered(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const schema = z.object({
      eventId: z.string().trim().min(1).max(128).optional(),
      orderId: z.string().optional(),
      orderCode: z.string().trim().min(1),
      userId: z.string().nullable().optional(),
      customerEmail: z.string().email().nullable().optional(),
      customerPhone: z.string().nullable().optional(),
      customerName: z.string().nullable().optional(),
      deliveredAt: z.string().optional(),
      productName: z.string().nullable().optional(),
      productSlug: z.string().nullable().optional(),
      imageUrl: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid order-delivered notification payload.',
        details: { issues: parsed.error.flatten() },
      });
    }

    const d = parsed.data;
    const remarketingOutcome = this.remarketing
      ? await this.remarketing.handleOrderDelivered(d)
      : { enrolled: false };

    let deliveryNotify: NotificationDispatchResult | null = null;
    if (d.customerEmail && d.customerEmail.trim()) {
      deliveryNotify = await this.notifications.sendOrderDelivered(
        {
          eventId: d.eventId,
          orderId: d.orderId,
          orderCode: d.orderCode,
          customerEmail: d.customerEmail.trim(),
          customerPhone: d.customerPhone ?? undefined,
          customerName: d.customerName ?? undefined,
          deliveredAt: d.deliveredAt,
          productName: d.productName ?? undefined,
        },
        correlationId,
        traceparent,
      );
    }

    return createApiResponse(
      {
        ...remarketingOutcome,
        deliveryEmailStatus: deliveryNotify?.emailStatus ?? 'SKIPPED',
        notification: deliveryNotify,
      },
      { correlationId, service: this.config.serviceName },
    );
  }

  @Post('tryon-demand-signal')
  @HttpCode(HttpStatus.CREATED)
  async ingestTryonDemandSignal(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    if (!this.remarketing) {
      return createApiResponse(
        { recorded: false },
        { correlationId, service: this.config.serviceName },
      );
    }
    const schema = z.object({
      id: z.string().optional(),
      userId: z.string().uuid(),
      productId: z.string().uuid(),
      skuId: z.string().uuid(),
      skuCode: z.string().nullable().optional(),
      productName: z.string().nullable().optional(),
      sizeCode: z.string().nullable().optional(),
      recipientEmail: z.string().email().nullable().optional(),
      recipientPhone: z.string().nullable().optional(),
      recipientName: z.string().nullable().optional(),
      triedAt: z.string().optional(),
    });
    const parsed = schema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Invalid zero-PII try-on demand signal payload.',
        details: { issues: parsed.error.flatten() },
      });
    }
    const outcome = await this.remarketing.recordTryonDemandSignal({
      ...parsed.data,
      triedAt: parsed.data.triedAt ?? new Date().toISOString(),
    });
    return createApiResponse(outcome, { correlationId, service: this.config.serviceName });
  }
}
