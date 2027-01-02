import { HttpStatus } from '@nestjs/common';
import { ErrorCode, OrderStatus, RmaStatus, ShipmentStatus, ShippingMethod } from '@atelier/contracts';
import { createLogger, type HeaderBag } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import type {
  CancelShipmentRequest,
  CancelShipmentResult,
  CreateShipmentRequest,
  CreateShipmentResult,
  IShippingProviderAdapter,
  ParsedShippingWebhook,
  ShippingQuoteRequest,
  ShippingQuoteResult,
} from './shipping-provider.interface';
import {
  buildDeterministicEventId,
  computeZoneBasedLocalQuote,
  fetchCarrierJsonWithRetry,
  generateLocalCarrierTrackingCode,
  resolveVnLocation,
  toShippingQuoteRequest,
  verifyCarrierWebhookSignature,
} from './vn-location.helper';

export class GhtkAdapter implements IShippingProviderAdapter {
  readonly slug = 'ghtk' as const;
  readonly shippingMethod = ShippingMethod.GHTK;
  private readonly logger = createLogger(`${SERVICE_NAME}:shipping:ghtk`);

  constructor(private readonly config: OrderRmaConfig) {}

  isLiveConfigured(): boolean {
    return Boolean(this.config.shipping.ghtk.token);
  }

  private computeLocalQuote(request: ShippingQuoteRequest): ShippingQuoteResult {
    return computeZoneBasedLocalQuote(request, {
      provider: this.slug,
      shippingMethod: this.shippingMethod,
      serviceName: 'Giao Hàng Tiết Kiệm (GHTK Tiêu Chuẩn)',
      intraCityInnerFee: 20_000,
      intraCityOuterFee: 23_000,
      intraCityHours: 24,
      intraRegionFee: 25_000,
      intraRegionHours: 36,
      centralInterFee: 30_000,
      centralInterHours: 54,
      otherInterFee: 33_000,
      otherInterHours: 78,
      weightStepFeeVnd: 4_000,
      insuranceMaxVnd: 40_000,
      codThresholdVnd: 3_000_000,
      codFeeVnd: 4_000,
      remoteAreaFeeVnd: 3_000,
    });
  }

  async quote(request: ShippingQuoteRequest): Promise<ShippingQuoteResult> {
    const fallback = this.computeLocalQuote(request);
    if (!this.isLiveConfigured()) {
      return fallback;
    }

    const location = resolveVnLocation(request);
    const ghtk = this.config.shipping.ghtk;
    const weightGrams = Math.max(100, Math.round(request.weightGrams ?? 500));
    const orderValueVnd = Math.max(0, Math.round(request.orderValueVnd ?? 0));

    const qs = new URLSearchParams({
      pick_province: request.origin?.provinceName || this.config.shipping.originProvinceName,
      pick_district: request.origin?.districtName || this.config.shipping.originDistrictName,
      province: location.provinceName,
      district: location.districtName,
      weight: String(weightGrams),
      value: String(orderValueVnd),
      transport: 'road',
    });
    if (request.streetLine?.trim()) {
      qs.set('address', request.streetLine.trim());
    }

    try {
      const res = await fetchCarrierJsonWithRetry(
        `${ghtk.apiUrl}/services/shipment/fee?${qs.toString()}`,
        {
          method: 'GET',
          headers: {
            Token: ghtk.token!,
            Accept: 'application/json',
          },
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );

      const feeObj = res.json?.fee as Record<string, unknown> | undefined;
      if (!res.ok || res.json?.success === false || !feeObj) {
        this.logger.warn(
          { status: res.status, body: res.rawText.slice(0, 300) },
          'GHTK live fee API returned non-success; falling back to local zone estimate',
        );
        return fallback;
      }

      const mainFee = Math.max(0, Math.round(Number(feeObj.fee ?? fallback.feeVnd)));
      const insuranceFee = Math.max(0, Math.round(Number(feeObj.insurance_fee ?? 0)));
      const totalFee = mainFee + insuranceFee;

      return {
        ...fallback,
        feeVnd: totalFee,
        mode: 'LIVE',
        breakdown: {
          ...fallback.breakdown,
          baseFeeVnd: mainFee,
          weightSurchargeVnd: 0,
          insuranceFeeVnd: insuranceFee,
          codFeeVnd: 0,
          remoteAreaFeeVnd: 0,
        },
      };
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'GHTK live quote failed after retry; falling back to local zone quote',
      );
      return fallback;
    }
  }

  async createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult> {
    const quoteRes = await this.quote(toShippingQuoteRequest(request, this.shippingMethod));

    if (!this.isLiveConfigured()) {
      const trackingCode = generateLocalCarrierTrackingCode(request.orderCode, 'S1.GHTK', {
        separator: '.',
      });
      return {
        provider: this.slug,
        trackingCode,
        actualFeeVnd: quoteRes.feeVnd,
        expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
        mode: 'SANDBOX_LOCAL',
        rawProviderResponse: {
          sandbox: true,
          carrier: 'GHTK',
          label: trackingCode,
          fee: quoteRes.feeVnd,
          estimated_deliver_time: quoteRes.estimatedDeliveryDate,
          zone: quoteRes.breakdown.zone,
        },
      };
    }

    const location = resolveVnLocation(request);
    const ghtk = this.config.shipping.ghtk;

    const payload = {
      products: request.items.map((item) => ({
        name: item.name,
        weight: Math.max(0.1, Number(((item.weightGrams ?? 350) / 1000).toFixed(2))),
        quantity: item.qty,
        product_code: item.skuCode,
      })),
      order: {
        id: request.orderCode,
        pick_name: request.origin?.warehouseName || this.config.shipping.originName,
        pick_address: request.origin?.address || this.config.shipping.originAddress,
        pick_province: request.origin?.provinceName || this.config.shipping.originProvinceName,
        pick_district: request.origin?.districtName || this.config.shipping.originDistrictName,
        pick_ward: request.origin?.wardName || this.config.shipping.originWardName,
        pick_tel: request.origin?.phone || this.config.shipping.originPhone,
        tel: request.recipientPhone,
        name: request.recipientName,
        address: request.streetLine,
        province: location.provinceName,
        district: location.districtName,
        ward: location.wardName,
        hamlet: 'Khác',
        is_freeship: request.codAmountVnd > 0 ? '0' : '1',
        pick_money: Math.max(0, Math.round(request.codAmountVnd)),
        note: request.note || `Đơn hàng TryVibe Fashion Store ${request.orderCode}`,
        value: Math.max(0, Math.round(request.orderValueVnd)),
        transport: 'road',
      },
    };

    try {
      const res = await fetchCarrierJsonWithRetry(
        `${ghtk.apiUrl}/services/shipment/order`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Token: ghtk.token!,
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );

      const orderObj = res.json?.order as Record<string, unknown> | undefined;
      if (res.ok && res.json?.success !== false && orderObj && typeof orderObj.label === 'string') {
        const actualFeeVnd = Math.max(0, Math.round(Number(orderObj.fee ?? quoteRes.feeVnd)));
        const rawEta = orderObj.estimated_deliver_time;
        const expectedDeliveryTime =
          typeof rawEta === 'string' && !Number.isNaN(Date.parse(rawEta))
            ? new Date(rawEta).toISOString()
            : quoteRes.estimatedDeliveryDate;

        return {
          provider: this.slug,
          trackingCode: orderObj.label,
          actualFeeVnd,
          expectedDeliveryTime,
          mode: 'LIVE',
          rawProviderResponse: res.json ?? {},
        };
      }

      this.logger.warn(
        { status: res.status, orderCode: request.orderCode, body: res.rawText.slice(0, 300) },
        'GHTK live createShipment returned non-success; falling back to SANDBOX_LOCAL tracking',
      );
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), orderCode: request.orderCode },
        'GHTK live createShipment failed after retry; falling back to SANDBOX_LOCAL tracking',
      );
    }

    const trackingCode = generateLocalCarrierTrackingCode(request.orderCode, 'S1.GHTK', {
      separator: '.',
    });
    return {
      provider: this.slug,
      trackingCode,
      actualFeeVnd: quoteRes.feeVnd,
      expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
      mode: 'SANDBOX_LOCAL',
      rawProviderResponse: {
        sandbox: true,
        fallbackFromLiveError: true,
        carrier: 'GHTK',
        label: trackingCode,
        fee: quoteRes.feeVnd,
        originWarehouseCode: request.origin?.warehouseCode ?? request.warehouseCode ?? null,
      },
    };
  }

  async cancelShipment(request: CancelShipmentRequest): Promise<CancelShipmentResult> {
    if (!this.isLiveConfigured()) {
      return {
        provider: this.slug,
        trackingCode: request.trackingCode,
        cancelled: true,
        mode: 'SANDBOX_LOCAL',
        message: `GHTK sandbox shipment ${request.trackingCode} cancelled cleanly.`,
        rawProviderResponse: {
          sandbox: true,
          label: request.trackingCode,
          reason: request.reason ?? 'ADMIN_CANCELLED',
        },
      };
    }

    const ghtk = this.config.shipping.ghtk;
    const res = await fetchCarrierJsonWithRetry(
      `${ghtk.apiUrl}/services/shipment/cancel/${encodeURIComponent(request.trackingCode)}`,
      {
        method: 'POST',
        headers: { Token: ghtk.token! },
      },
      { timeoutMs: 8_000, maxRetries: 1 },
    );
    if (res.ok && res.json?.success !== false) {
      return {
        provider: this.slug,
        trackingCode: request.trackingCode,
        cancelled: true,
        mode: 'LIVE',
        message: `GHTK shipment ${request.trackingCode} cancelled via live API.`,
        rawProviderResponse: res.json ?? {},
      };
    }
    const ghtkErrMsg =
      typeof res.json?.message === 'string' && res.json.message.trim()
        ? res.json.message.trim()
        : `HTTP ${res.status}`;
    this.logger.warn(
      { status: res.status, trackingCode: request.trackingCode, message: ghtkErrMsg },
      'GHTK live cancelShipment rejected by carrier',
    );
    throw new ApiDomainException(
      HttpStatus.BAD_GATEWAY,
      ErrorCode.DEPENDENCY_UNAVAILABLE,
      `Hãng vận chuyển GHTK từ chối hủy vận đơn "${request.trackingCode}": ${ghtkErrMsg}`,
      { provider: this.slug, trackingCode: request.trackingCode, status: res.status },
    );
  }

  verifyWebhook(headers: HeaderBag, rawBody: string | Buffer): boolean {
    return verifyCarrierWebhookSignature(
      headers,
      rawBody,
      ['x-ghtk-signature', 'x-signature'],
      this.config.shipping.ghtk.webhookSecret,
      { nodeEnv: this.config.nodeEnv },
    );
  }

  parseWebhook(payload: Record<string, unknown>, _headers: HeaderBag): ParsedShippingWebhook {
    const trackingCode = String(
      payload.label_id ?? payload.trackingCode ?? payload.tracking_code ?? payload.label ?? '',
    ).trim() || null;
    const orderCode = String(
      payload.partner_id ?? payload.orderCode ?? payload.order_code ?? '',
    ).trim() || null;

    const statusId = payload.status_id !== undefined ? String(payload.status_id).trim() : '';
    const statusText = String(payload.status ?? payload.providerStatus ?? statusId ?? 'unknown').trim();
    const statusLower = statusText.toLowerCase();

    const occurredAt =
      typeof payload.action_time === 'string' && !Number.isNaN(Date.parse(payload.action_time))
        ? new Date(payload.action_time).toISOString()
        : typeof payload.occurredAt === 'string' && !Number.isNaN(Date.parse(payload.occurredAt))
          ? new Date(payload.occurredAt).toISOString()
          : new Date().toISOString();

    const explicitEventId = String(payload.eventId ?? payload.event_id ?? payload.hash ?? '').trim();
    const eventId =
      explicitEventId ||
      buildDeterministicEventId('ghtk', [trackingCode ?? orderCode, statusId || statusLower, occurredAt]);

    let mappedOrderStatus: ParsedShippingWebhook['mappedOrderStatus'] = null;
    let mappedShipmentStatus: ShipmentStatus | null = null;
    let mappedRmaStatus: RmaStatus | null = null;

    if (
      ['2', '3', '4', '12', '123', '127'].includes(statusId) ||
      ['picking', 'picked', 'delivering', 'in_transit', 'shipped'].includes(statusLower)
    ) {
      mappedOrderStatus = OrderStatus.SHIPPED;
      mappedShipmentStatus =
        statusId === '3' || statusLower === 'picked'
          ? ShipmentStatus.PICKED
          : ShipmentStatus.IN_TRANSIT;
      mappedRmaStatus = RmaStatus.RETURN_IN_TRANSIT;
    } else if (
      ['5', '6', '45'].includes(statusId) ||
      ['delivered', 'reconciled', 'completed'].includes(statusLower)
    ) {
      mappedOrderStatus = OrderStatus.DELIVERED;
      mappedShipmentStatus = ShipmentStatus.DELIVERED;
      mappedRmaStatus = RmaStatus.QC_INSPECTING;
    } else if (
      ['-1', '7', '8', '9', '10', '11', '13', '20', '21', '49', '410'].includes(statusId) ||
      ['delivery_fail', 'returned', 'returning', 'failed', 'cancelled', 'cancel'].includes(
        statusLower,
      )
    ) {
      mappedOrderStatus = 'DELIVERY_FAILED';
      mappedShipmentStatus = ShipmentStatus.DELIVERY_FAILED;
      mappedRmaStatus = null;
    }

    const note = String(
      payload.reason ?? payload.note ?? `GHTK status update: ${statusText}`,
    ).trim();

    return {
      eventId,
      provider: this.slug,
      trackingCode,
      orderCode,
      providerStatus: statusText || statusId,
      mappedOrderStatus,
      mappedShipmentStatus,
      mappedRmaStatus,
      note,
      occurredAt,
    };
  }
}
