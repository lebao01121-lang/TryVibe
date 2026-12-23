import { Inject, Injectable } from '@nestjs/common';
import type { BuyerVatInfo } from '@atelier/contracts';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';

export interface OrderEInvoiceItemPayload {
  orderItemId?: string | null;
  productId?: string | null;
  variantId?: string | null;
  skuId?: string | null;
  skuCode?: string | null;
  itemName: string;
  productName?: string | null;
  colorName?: string | null;
  sizeCode?: string | null;
  unit?: string | null;
  qty: number;
  cancelledQty?: number;
  activeQty?: number;
  unitPriceVnd: number;
  grossLineTotalVnd?: number;
  allocatedDiscountVnd?: number;
  netLineTotalVnd?: number;
  netRefundableUnitVnd?: number;
}

export interface OrderEInvoicePayload {
  orderId: string;
  orderCode: string;
  status?: string;
  orderChannel?: string;
  paymentMethod?: string;
  shippingMethod?: string;
  customerId?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
  shippingAddress?: string | null;
  subtotalVnd: number;
  comboDiscountVnd?: number;
  voucherDiscountVnd?: number;
  loyaltyPointsUsed?: number;
  loyaltyDiscountVnd?: number;
  shippingDiscountVnd?: number;
  baseShippingFeeVnd?: number;
  totalDiscountVnd: number;
  packagingFeeVnd?: number;
  shippingFeeVnd: number;
  grandTotalVnd: number;
  paidAt?: string | null;
  deliveredAt?: string | null;
  createdAt?: string | null;
  vatInvoiceRequested: boolean;
  vatRequestDeadlineAt?: string | null;
  buyerVatInfo?: BuyerVatInfo | null;
  items: OrderEInvoiceItemPayload[];
}

@Injectable()
export class OrderTaxClientService {
  private readonly logger = createLogger(`${SERVICE_NAME}:order-tax-client`);

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {}

  async fetchOrderEInvoicePayload(
    orderCodeOrId: string,
    correlationId = 'payment-promo-tax',
    traceparent?: string,
  ): Promise<OrderEInvoicePayload | null> {
    const trimmed = orderCodeOrId.trim();
    if (!trimmed) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_500);
    try {
      const url = `${this.config.upstreams.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(trimmed)}/einvoice-payload`;
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          'X-Correlation-Id': correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        return null;
      }

      const json = (await response.json()) as {
        data?: OrderEInvoicePayload;
      } & Partial<OrderEInvoicePayload>;

      const payload = json.data ?? (json.orderId ? (json as OrderEInvoicePayload) : null);
      if (!payload || !payload.orderId || !payload.orderCode) {
        return null;
      }
      return payload;
    } catch (error: unknown) {
      this.logger.warn(
        {
          orderCodeOrId: trimmed,
          err: error instanceof Error ? error.message : String(error),
        },
        'Could not fetch order VAT payload from order-rma (non-fatal fallback)',
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
