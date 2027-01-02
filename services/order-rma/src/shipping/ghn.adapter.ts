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
  resolveGhnDistrictId,
  resolveVnLocation,
  toShippingQuoteRequest,
  verifyCarrierWebhookSignature,
} from './vn-location.helper';

export class GhnAdapter implements IShippingProviderAdapter {
  readonly slug = 'ghn' as const;
  readonly shippingMethod = ShippingMethod.GHN;
  private readonly logger = createLogger(`${SERVICE_NAME}:shipping:ghn`);

  constructor(private readonly config: OrderRmaConfig) {}

  isLiveConfigured(): boolean {
    return Boolean(this.config.shipping.ghn.token && this.config.shipping.ghn.shopId);
  }

  private computeLocalQuote(request: ShippingQuoteRequest): ShippingQuoteResult {
    return computeZoneBasedLocalQuote(request, {
      provider: this.slug,
      shippingMethod: this.shippingMethod,
      serviceName: 'Giao Hàng Nhanh (GHN Chuẩn Thương mại Điện tử)',
      intraCityInnerFee: 22_000,
      intraCityOuterFee: 25_000,
      intraCityHours: 24,
      intraRegionFee: 28_000,
      intraRegionHours: 36,
      centralInterFee: 34_000,
      centralInterHours: 48,
      otherInterFee: 38_000,
      otherInterHours: 72,
      weightStepFeeVnd: 5_000,
      insuranceMaxVnd: 45_000,
      codThresholdVnd: 2_000_000,
      codFeeVnd: 5_000,
      remoteAreaFeeVnd: 4_000,
    });
  }

  async quote(request: ShippingQuoteRequest): Promise<ShippingQuoteResult> {
    const fallback = this.computeLocalQuote(request);
    if (!this.isLiveConfigured()) {
      return fallback;
    }

    const location = resolveVnLocation(request);
    const ghn = this.config.shipping.ghn;
    const toDistrictId = resolveGhnDistrictId(location);
    const toWardCode = location.wardCode || '20308';
    const fromOriginLoc = request.origin
      ? resolveVnLocation({
          provinceCode: request.origin.provinceCode,
          provinceName: request.origin.provinceName,
          districtCode: request.origin.districtCode,
          districtName: request.origin.districtName,
          wardCode: request.origin.wardCode,
          wardName: request.origin.wardName,
        })
      : null;
    const fromDistrictId = fromOriginLoc ? resolveGhnDistrictId(fromOriginLoc) : ghn.fromDistrictId;
    const fromWardCode = request.origin?.wardCode || ghn.fromWardCode;
    const weightGrams = Math.max(100, Math.round(request.weightGrams ?? 500));
    const orderValueVnd = Math.max(0, Math.round(request.orderValueVnd ?? 0));

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Token: ghn.token!,
      ShopId: ghn.shopId!,
    };

    try {
      const [feeRes, leadRes] = await Promise.all([
        fetchCarrierJsonWithRetry(
          `${ghn.apiUrl}/v2/shipping-order/fee`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              service_type_id: 2,
              from_district_id: fromDistrictId,
              from_ward_code: fromWardCode,
              to_district_id: toDistrictId,
              to_ward_code: toWardCode,
              weight: weightGrams,
              insurance_value: Math.min(5_000_000, orderValueVnd),
              cod_failed_amount: 0,
            }),
          },
          { timeoutMs: 8_000, maxRetries: 1 },
        ),
        fetchCarrierJsonWithRetry(
          `${ghn.apiUrl}/v2/shipping-order/leadtime`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              from_district_id: fromDistrictId,
              from_ward_code: fromWardCode,
              to_district_id: toDistrictId,
              to_ward_code: toWardCode,
              service_id: 53320,
            }),
          },
          { timeoutMs: 8_000, maxRetries: 1 },
        ).catch(() => null),
      ]);

      const feeData = feeRes.json?.data as Record<string, unknown> | undefined;
      if (!feeRes.ok || Number(feeRes.json?.code ?? 200) !== 200 || !feeData) {
        this.logger.warn(
          { status: feeRes.status, body: feeRes.rawText.slice(0, 300) },
          'GHN live fee API returned non-success; falling back to local zone estimate',
        );
        return fallback;
      }

      const totalFee = Math.max(0, Math.round(Number(feeData.total ?? feeData.service_fee ?? fallback.feeVnd)));
      const serviceFee = Math.max(0, Math.round(Number(feeData.service_fee ?? totalFee)));
      const insuranceFee = Math.max(0, Math.round(Number(feeData.insurance_fee ?? 0)));
      const codFee = Math.max(0, Math.round(Number(feeData.cod_fee ?? 0)));

      let estimatedDeliveryDate = fallback.estimatedDeliveryDate;
      let estimatedDeliveryHours = fallback.estimatedDeliveryHours;
      const leadData = leadRes?.json?.data as Record<string, unknown> | undefined;
      const leadEpochSec = Number(leadData?.leadtime ?? 0);
      if (Number.isFinite(leadEpochSec) && leadEpochSec > 0) {
        const etaMs = leadEpochSec > 1e12 ? leadEpochSec : leadEpochSec * 1000;
        estimatedDeliveryDate = new Date(etaMs).toISOString();
        estimatedDeliveryHours = Math.max(1, Math.round((etaMs - Date.now()) / 3_600_000));
      }

      return {
        ...fallback,
        feeVnd: totalFee,
        estimatedDeliveryHours,
        estimatedDeliveryDate,
        mode: 'LIVE',
        breakdown: {
          ...fallback.breakdown,
          baseFeeVnd: serviceFee,
          weightSurchargeVnd: 0,
          insuranceFeeVnd: insuranceFee,
          codFeeVnd: codFee,
          remoteAreaFeeVnd: Math.max(0, totalFee - serviceFee - insuranceFee - codFee),
        },
      };
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'GHN live quote failed after retry; falling back to local zone quote',
      );
      return fallback;
    }
  }

  async createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult> {
    const quoteRes = await this.quote(toShippingQuoteRequest(request, this.shippingMethod));

    if (!this.isLiveConfigured()) {
      const trackingCode = generateLocalCarrierTrackingCode(request.orderCode, 'GHN');
      return {
        provider: this.slug,
        trackingCode,
        actualFeeVnd: quoteRes.feeVnd,
        expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
        mode: 'SANDBOX_LOCAL',
        rawProviderResponse: {
          sandbox: true,
          carrier: 'GHN',
          order_code: trackingCode,
          total_fee: quoteRes.feeVnd,
          expected_delivery_time: quoteRes.estimatedDeliveryDate,
          zone: quoteRes.breakdown.zone,
        },
      };
    }

    const location = resolveVnLocation(request);
    const ghn = this.config.shipping.ghn;
    const toDistrictId = resolveGhnDistrictId(location);
    const toWardCode = location.wardCode || '20308';
    const fromOriginLoc = request.origin
      ? resolveVnLocation({
          provinceCode: request.origin.provinceCode,
          provinceName: request.origin.provinceName,
          districtCode: request.origin.districtCode,
          districtName: request.origin.districtName,
          wardCode: request.origin.wardCode,
          wardName: request.origin.wardName,
        })
      : null;
    const fromDistrictId = fromOriginLoc ? resolveGhnDistrictId(fromOriginLoc) : ghn.fromDistrictId;
    const fromWardCode = request.origin?.wardCode || ghn.fromWardCode;

    const payload = {
      payment_type_id: request.codAmountVnd > 0 ? 2 : 1,
      note: request.note || `Đơn hàng TryVibe Fashion Store ${request.orderCode}`,
      required_note: 'CHOXEMHANGKHONGTHU',
      from_name: request.origin?.warehouseName || this.config.shipping.originName,
      from_phone: request.origin?.phone || this.config.shipping.originPhone,
      from_address: request.origin?.address || this.config.shipping.originAddress,
      from_ward_name: request.origin?.wardName || this.config.shipping.originWardName,
      from_district_name: request.origin?.districtName || this.config.shipping.originDistrictName,
      from_province_name: request.origin?.provinceName || this.config.shipping.originProvinceName,
      from_district_id: fromDistrictId,
      from_ward_code: fromWardCode,
      client_order_code: request.orderCode,
      to_name: request.recipientName,
      to_phone: request.recipientPhone,
      to_address: request.streetLine,
      to_ward_code: toWardCode,
      to_ward_name: location.wardName,
      to_district_id: toDistrictId,
      to_district_name: location.districtName,
      to_province_name: location.provinceName,
      cod_amount: Math.max(0, Math.round(request.codAmountVnd)),
      content: `Trang phục TryVibe Fashion Store (${request.orderCode})`,
      weight: Math.max(100, Math.round(request.weightGrams)),
      length: 35,
      width: 25,
      height: 12,
      insurance_value: Math.min(5_000_000, Math.max(0, Math.round(request.orderValueVnd))),
      service_type_id: 2,
      items: request.items.map((item) => ({
        name: item.name,
        code: item.skuCode,
        quantity: item.qty,
        price: item.priceVnd,
        weight: item.weightGrams ?? 350,
      })),
    };

    try {
      const res = await fetchCarrierJsonWithRetry(
        `${ghn.apiUrl}/v2/shipping-order/create`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Token: ghn.token!,
            ShopId: ghn.shopId!,
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );

      const data = res.json?.data as Record<string, unknown> | undefined;
      if (res.ok && Number(res.json?.code ?? 200) === 200 && data && typeof data.order_code === 'string') {
        const actualFeeVnd = Math.max(
          0,
          Math.round(Number(data.total_fee ?? quoteRes.feeVnd)),
        );
        const expectedDeliveryTime =
          typeof data.expected_delivery_time === 'string' && data.expected_delivery_time.trim()
            ? new Date(data.expected_delivery_time).toISOString()
            : quoteRes.estimatedDeliveryDate;

        return {
          provider: this.slug,
          trackingCode: data.order_code,
          actualFeeVnd,
          expectedDeliveryTime,
          mode: 'LIVE',
          rawProviderResponse: res.json ?? {},
        };
      }

      this.logger.warn(
        { status: res.status, orderCode: request.orderCode, body: res.rawText.slice(0, 300) },
        'GHN live createShipment returned non-success; falling back to SANDBOX_LOCAL tracking',
      );
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), orderCode: request.orderCode },
        'GHN live createShipment failed after retry; falling back to SANDBOX_LOCAL tracking',
      );
    }

    const trackingCode = generateLocalCarrierTrackingCode(request.orderCode, 'GHN');
    return {
      provider: this.slug,
      trackingCode,
      actualFeeVnd: quoteRes.feeVnd,
      expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
      mode: 'SANDBOX_LOCAL',
      rawProviderResponse: {
        sandbox: true,
        fallbackFromLiveError: true,
        carrier: 'GHN',
        order_code: trackingCode,
        total_fee: quoteRes.feeVnd,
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
        message: `GHN sandbox shipment ${request.trackingCode} cancelled cleanly.`,
        rawProviderResponse: {
          sandbox: true,
          order_codes: [request.trackingCode],
          reason: request.reason ?? 'ADMIN_CANCELLED',
        },
      };
    }

    const ghn = this.config.shipping.ghn;
    const res = await fetchCarrierJsonWithRetry(
      `${ghn.apiUrl}/v2/switch-status/cancel`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Token: ghn.token!,
          ShopId: ghn.shopId!,
        },
        body: JSON.stringify({ order_codes: [request.trackingCode] }),
      },
      { timeoutMs: 8_000, maxRetries: 1 },
    );
    if (res.ok && Number(res.json?.code ?? 200) === 200) {
      return {
        provider: this.slug,
        trackingCode: request.trackingCode,
        cancelled: true,
        mode: 'LIVE',
        message: `GHN shipment ${request.trackingCode} cancelled via live API.`,
        rawProviderResponse: res.json ?? {},
      };
    }
    const ghnErrMsg =
      typeof res.json?.message === 'string' && res.json.message.trim()
        ? res.json.message.trim()
        : `HTTP ${res.status}`;
    this.logger.warn(
      { status: res.status, trackingCode: request.trackingCode, message: ghnErrMsg },
      'GHN live cancelShipment rejected by carrier',
    );
    throw new ApiDomainException(
      HttpStatus.BAD_GATEWAY,
      ErrorCode.DEPENDENCY_UNAVAILABLE,
      `Hãng vận chuyển GHN từ chối hủy vận đơn "${request.trackingCode}": ${ghnErrMsg}`,
      { provider: this.slug, trackingCode: request.trackingCode, status: res.status },
    );
  }

  verifyWebhook(headers: HeaderBag, rawBody: string | Buffer): boolean {
    return verifyCarrierWebhookSignature(
      headers,
      rawBody,
      ['x-ghn-signature', 'x-signature'],
      this.config.shipping.ghn.webhookSecret,
      { nodeEnv: this.config.nodeEnv },
    );
  }

  parseWebhook(payload: Record<string, unknown>, _headers: HeaderBag): ParsedShippingWebhook {
    const trackingCode = String(
      payload.OrderCode ?? payload.order_code ?? payload.trackingCode ?? payload.tracking_code ?? '',
    ).trim() || null;
    const orderCode = String(
      payload.ClientOrderCode ?? payload.client_order_code ?? payload.orderCode ?? '',
    ).trim() || null;
    const rawStatus = String(
      payload.Status ?? payload.status ?? payload.Type ?? payload.type ?? 'unknown',
    ).trim();
    const statusLower = rawStatus.toLowerCase();
    const occurredAt =
      typeof payload.Time === 'string' && !Number.isNaN(Date.parse(payload.Time))
        ? new Date(payload.Time).toISOString()
        : typeof payload.occurredAt === 'string' && !Number.isNaN(Date.parse(payload.occurredAt))
          ? new Date(payload.occurredAt).toISOString()
          : new Date().toISOString();

    const explicitEventId = String(payload.eventId ?? payload.event_id ?? payload.ID ?? '').trim();
    const eventId =
      explicitEventId ||
      buildDeterministicEventId('ghn', [trackingCode ?? orderCode, statusLower, occurredAt]);

    let mappedOrderStatus: ParsedShippingWebhook['mappedOrderStatus'] = null;
    let mappedShipmentStatus: ShipmentStatus | null = null;
    let mappedRmaStatus: RmaStatus | null = null;

    if (
      [
        'ready_to_pick',
        'picking',
        'picked',
        'storing',
        'transporting',
        'sorting',
        'delivering',
        'money_collect_picking',
        'money_collect_delivering',
        'in_transit',
      ].includes(statusLower)
    ) {
      mappedOrderStatus = OrderStatus.SHIPPED;
      mappedShipmentStatus =
        statusLower === 'picked' ? ShipmentStatus.PICKED : ShipmentStatus.IN_TRANSIT;
      mappedRmaStatus = RmaStatus.RETURN_IN_TRANSIT;
    } else if (statusLower === 'delivered') {
      mappedOrderStatus = OrderStatus.DELIVERED;
      mappedShipmentStatus = ShipmentStatus.DELIVERED;
      mappedRmaStatus = RmaStatus.QC_INSPECTING;
    } else if (
      [
        'delivery_fail',
        'waiting_to_return',
        'return',
        'return_transporting',
        'return_sorting',
        'returning',
        'return_fail',
        'returned',
        'exception',
        'damage',
        'lost',
        'cancel',
      ].includes(statusLower)
    ) {
      mappedOrderStatus = 'DELIVERY_FAILED';
      mappedShipmentStatus = ShipmentStatus.DELIVERY_FAILED;
      mappedRmaStatus = null;
    }

    const note = String(
      payload.Description ?? payload.Reason ?? payload.note ?? `GHN status update: ${rawStatus}`,
    ).trim();

    return {
      eventId,
      provider: this.slug,
      trackingCode,
      orderCode,
      providerStatus: rawStatus,
      mappedOrderStatus,
      mappedShipmentStatus,
      mappedRmaStatus,
      note,
      occurredAt,
    };
  }
}
