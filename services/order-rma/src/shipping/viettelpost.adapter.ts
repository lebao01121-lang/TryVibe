import * as crypto from 'node:crypto';
import { OrderStatus, RmaStatus, ShipmentStatus, ShippingMethod } from '@atelier/contracts';
import { createLogger, type HeaderBag } from '@atelier/observability';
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
  addHoursIso,
  buildDeterministicEventId,
  fetchCarrierJsonWithRetry,
  resolveVnLocation,
  verifyCarrierWebhookSignature,
} from './vn-location.helper';

/**
 * ViettelPost (VTP) Dual-Mode Shipping Adapter (Sandbox Local + Live Partner API v2).
 */
export class ViettelPostShippingAdapter implements IShippingProviderAdapter {
  readonly slug = 'viettelpost' as const;
  readonly shippingMethod = ShippingMethod.VIETTEL_POST;
  private readonly logger = createLogger(`${SERVICE_NAME}:shipping:viettelpost`);

  constructor(private readonly config: OrderRmaConfig) {}

  private get vtpConfig() {
    return (
      this.config.shipping.viettelpost ?? {
        token: null,
        apiUrl: 'https://partner.viettelpost.vn/v2',
        webhookSecret: 'Atelier_ViettelPost_Webhook_2026!',
        groupAddressId: 10001,
      }
    );
  }

  isLiveConfigured(): boolean {
    return Boolean(this.vtpConfig.token);
  }

  private computeLocalQuote(request: ShippingQuoteRequest): ShippingQuoteResult {
    const location = resolveVnLocation(request);
    const weightGrams = Math.max(100, Math.round(request.weightGrams ?? 500));
    const orderValueVnd = Math.max(0, Math.round(request.orderValueVnd ?? 0));
    const codAmountVnd = Math.max(0, Math.round(request.codAmountVnd ?? 0));

    // Check origin province vs destination province dynamically
    const originLoc = request.origin
      ? resolveVnLocation({
          provinceCode: request.origin.provinceCode,
          provinceName: request.origin.provinceName,
          districtCode: request.origin.districtCode,
          districtName: request.origin.districtName,
        })
      : null;
    const sameProvince = Boolean(
      originLoc?.provinceCode &&
        location.provinceCode &&
        originLoc.provinceCode === location.provinceCode,
    );
    const sameRegion = Boolean(originLoc && originLoc.region === location.region);

    let effectiveZone = location.zone;
    if (originLoc) {
      effectiveZone = sameProvince ? 'INTRA_CITY' : sameRegion ? 'INTRA_REGION' : 'INTER_REGION';
    }

    let baseFeeVnd = 21_000;
    let estimatedDeliveryHours = 24;
    if (effectiveZone === 'INTRA_CITY') {
      baseFeeVnd = location.isInnerDistrict ? 21_000 : 24_000;
      estimatedDeliveryHours = 24;
    } else if (effectiveZone === 'INTRA_REGION') {
      baseFeeVnd = 27_000;
      estimatedDeliveryHours = 36;
    } else if (location.region === 'CENTRAL') {
      baseFeeVnd = 32_000;
      estimatedDeliveryHours = 48;
    } else {
      baseFeeVnd = 36_000;
      estimatedDeliveryHours = 66;
    }

    const extraWeightUnits = Math.max(0, Math.ceil((weightGrams - 500) / 500));
    const weightSurchargeVnd = extraWeightUnits * 4_500;
    const insuranceFeeVnd =
      orderValueVnd > 3_000_000 ? Math.min(42_000, Math.round(orderValueVnd * 0.005)) : 0;
    const codFeeVnd = codAmountVnd > 2_500_000 ? 4_500 : 0;
    const remoteAreaFeeVnd =
      effectiveZone === 'INTER_REGION' && !location.isInnerDistrict ? 3_500 : 0;

    const feeVnd =
      baseFeeVnd + weightSurchargeVnd + insuranceFeeVnd + codFeeVnd + remoteAreaFeeVnd;

    return {
      provider: this.slug,
      shippingMethod: this.shippingMethod,
      feeVnd,
      estimatedDeliveryHours,
      estimatedDeliveryDate: addHoursIso(estimatedDeliveryHours),
      serviceName: 'Viettel Post (VCN Chuyển phát Nhanh Toàn quốc)',
      mode: 'SANDBOX_LOCAL',
      available: true,
      breakdown: {
        baseFeeVnd,
        weightSurchargeVnd,
        insuranceFeeVnd,
        codFeeVnd,
        remoteAreaFeeVnd,
        zone: effectiveZone,
        weightGrams,
        provinceCode: location.provinceCode,
        districtCode: location.districtCode,
        wardCode: location.wardCode,
      },
    };
  }

  async quote(request: ShippingQuoteRequest): Promise<ShippingQuoteResult> {
    const fallback = this.computeLocalQuote(request);
    if (!this.isLiveConfigured()) {
      return fallback;
    }

    const location = resolveVnLocation(request);
    const vtp = this.vtpConfig;
    const weightGrams = Math.max(100, Math.round(request.weightGrams ?? 500));
    const orderValueVnd = Math.max(0, Math.round(request.orderValueVnd ?? 0));
    const codAmountVnd = Math.max(0, Math.round(request.codAmountVnd ?? 0));

    try {
      const res = await fetchCarrierJsonWithRetry(
        `${vtp.apiUrl}/order/getPrice`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Token: vtp.token!,
          },
          body: JSON.stringify({
            PRODUCT_WEIGHT: weightGrams,
            PRODUCT_PRICE: orderValueVnd,
            MONEY_COLLECTION: codAmountVnd,
            ORDER_SERVICE: 'VCN',
            ORDER_SERVICE_ADD: '',
            SENDER_PROVINCE: Number(request.origin?.provinceCode ?? this.config.shipping.originProvinceCode) || 1,
            SENDER_DISTRICT: Number(request.origin?.districtCode ?? this.config.shipping.originDistrictCode) || 1,
            RECEIVER_PROVINCE: Number(location.provinceCode ?? '01') || 1,
            RECEIVER_DISTRICT: Number(location.districtCode ?? '001') || 1,
            PRODUCT_TYPE: 'HH',
            NATIONAL_TYPE: 1,
          }),
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );

      const data = res.json?.data as Record<string, unknown> | undefined;
      if (!res.ok || Number(res.json?.status ?? 200) !== 200 || !data) {
        this.logger.warn(
          { status: res.status, body: res.rawText.slice(0, 300) },
          'ViettelPost live getPrice API returned non-success; falling back to local quote',
        );
        return fallback;
      }

      const totalFee = Math.max(
        0,
        Math.round(Number(data.MONEY_TOTAL ?? data.MONEY_TOTAL_FEE ?? fallback.feeVnd)),
      );
      const baseFee = Math.max(0, Math.round(Number(data.MONEY_FEE ?? totalFee)));
      const codFee = Math.max(0, Math.round(Number(data.MONEY_COLLECTION_FEE ?? 0)));
      const kpiHours = Math.max(
        12,
        Math.round(Number(data.KPI_HT ?? fallback.estimatedDeliveryHours)),
      );

      return {
        ...fallback,
        feeVnd: totalFee,
        estimatedDeliveryHours: kpiHours,
        estimatedDeliveryDate: addHoursIso(kpiHours),
        mode: 'LIVE',
        breakdown: {
          ...fallback.breakdown,
          baseFeeVnd: baseFee,
          weightSurchargeVnd: 0,
          codFeeVnd: codFee,
          remoteAreaFeeVnd: Math.max(0, totalFee - baseFee - codFee),
        },
      };
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'ViettelPost live quote failed after retry; falling back to local quote',
      );
      return fallback;
    }
  }

  private generateLocalTrackingCode(orderCode: string): string {
    const dateTag = new Date().toISOString().slice(2, 10).replace(/-/g, '');
    const cleanOrder = orderCode
      .replace(/^TX-/, '')
      .replace(/[^A-Z0-9]/gi, '')
      .toUpperCase()
      .slice(-6);
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `VTP${dateTag}${cleanOrder}${suffix}`;
  }

  async createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult> {
    const quoteRes = await this.quote({
      provinceCode: request.provinceCode,
      districtCode: request.districtCode,
      wardCode: request.wardCode,
      provinceName: request.provinceName,
      districtName: request.districtName,
      wardName: request.wardName,
      streetLine: request.streetLine,
      shippingMethod: this.shippingMethod,
      weightGrams: request.weightGrams,
      orderValueVnd: request.orderValueVnd,
      codAmountVnd: request.codAmountVnd,
      origin: request.origin,
    });

    if (!this.isLiveConfigured()) {
      const trackingCode = this.generateLocalTrackingCode(request.orderCode);
      return {
        provider: this.slug,
        trackingCode,
        actualFeeVnd: quoteRes.feeVnd,
        expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
        mode: 'SANDBOX_LOCAL',
        rawProviderResponse: {
          sandbox: true,
          carrier: 'VIETTEL_POST',
          ORDER_NUMBER: trackingCode,
          MONEY_TOTAL: quoteRes.feeVnd,
          KPI_HT: quoteRes.estimatedDeliveryHours,
          originWarehouseCode: request.origin?.warehouseCode ?? request.warehouseCode ?? null,
          zone: quoteRes.breakdown.zone,
        },
      };
    }

    const location = resolveVnLocation(request);
    const vtp = this.vtpConfig;
    const payload = {
      ORDER_NUMBER: request.orderCode,
      GROUPADDRESS_ID: vtp.groupAddressId,
      SENDER_FULLNAME: request.origin?.warehouseName || this.config.shipping.originName,
      SENDER_ADDRESS: request.origin?.address || this.config.shipping.originAddress,
      SENDER_PHONE: request.origin?.phone || this.config.shipping.originPhone,
      RECEIVER_FULLNAME: request.recipientName,
      RECEIVER_ADDRESS: `${request.streetLine}, ${location.wardName}, ${location.districtName}, ${location.provinceName}`,
      RECEIVER_PHONE: request.recipientPhone,
      PRODUCT_NAME: `Trang phục TryVibe Atelier (${request.orderCode})`,
      PRODUCT_QUANTITY: request.items.reduce((sum, i) => sum + i.qty, 0) || 1,
      PRODUCT_PRICE: Math.max(0, Math.round(request.orderValueVnd)),
      PRODUCT_WEIGHT: Math.max(100, Math.round(request.weightGrams)),
      PRODUCT_TYPE: 'HH',
      ORDER_PAYMENT: request.codAmountVnd > 0 ? 3 : 1,
      ORDER_SERVICE: 'VCN',
      ORDER_NOTE: request.note || `Đơn hàng TryVibe Atelier ${request.orderCode}`,
      MONEY_COLLECTION: Math.max(0, Math.round(request.codAmountVnd)),
      LIST_ITEM: request.items.map((item) => ({
        PRODUCT_NAME: item.name,
        PRODUCT_PRICE: item.priceVnd,
        PRODUCT_WEIGHT: item.weightGrams ?? 350,
        PRODUCT_QUANTITY: item.qty,
      })),
    };

    try {
      const res = await fetchCarrierJsonWithRetry(
        `${vtp.apiUrl}/order/createOrder`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Token: vtp.token!,
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );

      const data = res.json?.data as Record<string, unknown> | undefined;
      const orderNumber = typeof data?.ORDER_NUMBER === 'string' ? data.ORDER_NUMBER.trim() : '';
      if (res.ok && Number(res.json?.status ?? 200) === 200 && orderNumber) {
        const actualFeeVnd = Math.max(
          0,
          Math.round(Number(data?.MONEY_TOTAL ?? quoteRes.feeVnd)),
        );
        return {
          provider: this.slug,
          trackingCode: orderNumber,
          actualFeeVnd,
          expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
          mode: 'LIVE',
          rawProviderResponse: res.json ?? {},
        };
      }

      this.logger.warn(
        { status: res.status, orderCode: request.orderCode, body: res.rawText.slice(0, 300) },
        'ViettelPost live createOrder returned non-success; falling back to SANDBOX_LOCAL tracking',
      );
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), orderCode: request.orderCode },
        'ViettelPost live createOrder failed after retry; falling back to SANDBOX_LOCAL tracking',
      );
    }

    const trackingCode = this.generateLocalTrackingCode(request.orderCode);
    return {
      provider: this.slug,
      trackingCode,
      actualFeeVnd: quoteRes.feeVnd,
      expectedDeliveryTime: quoteRes.estimatedDeliveryDate,
      mode: 'SANDBOX_LOCAL',
      rawProviderResponse: {
        sandbox: true,
        fallbackFromLiveError: true,
        carrier: 'VIETTEL_POST',
        ORDER_NUMBER: trackingCode,
        MONEY_TOTAL: quoteRes.feeVnd,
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
        message: `ViettelPost sandbox shipment ${request.trackingCode} cancelled cleanly.`,
        rawProviderResponse: {
          sandbox: true,
          ORDER_NUMBER: request.trackingCode,
          TYPE: 4,
          NOTE: request.reason ?? 'ADMIN_CANCELLED',
        },
      };
    }

    const vtp = this.vtpConfig;
    try {
      const res = await fetchCarrierJsonWithRetry(
        `${vtp.apiUrl}/order/UpdateOrder`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Token: vtp.token!,
          },
          body: JSON.stringify({
            TYPE: 4, // 4 = Cancel order in ViettelPost API v2
            ORDER_NUMBER: request.trackingCode,
            NOTE: request.reason ?? 'ADMIN_CANCELLED',
          }),
        },
        { timeoutMs: 8_000, maxRetries: 1 },
      );
      if (res.ok && Number(res.json?.status ?? 200) === 200) {
        return {
          provider: this.slug,
          trackingCode: request.trackingCode,
          cancelled: true,
          mode: 'LIVE',
          message: `ViettelPost shipment ${request.trackingCode} cancelled via live API.`,
          rawProviderResponse: res.json ?? {},
        };
      }
      this.logger.warn(
        { status: res.status, trackingCode: request.trackingCode },
        'ViettelPost live cancelShipment returned non-success; marking locally cancelled',
      );
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), trackingCode: request.trackingCode },
        'ViettelPost live cancelShipment failed; marking locally cancelled',
      );
    }

    return {
      provider: this.slug,
      trackingCode: request.trackingCode,
      cancelled: true,
      mode: 'SANDBOX_LOCAL',
      message: `ViettelPost shipment ${request.trackingCode} marked cancelled locally after fallback.`,
    };
  }

  verifyWebhook(headers: HeaderBag, rawBody: string | Buffer): boolean {
    return verifyCarrierWebhookSignature(
      headers,
      rawBody,
      ['x-viettelpost-signature', 'x-vtp-signature', 'x-signature'],
      this.vtpConfig.webhookSecret,
    );
  }

  parseWebhook(payload: Record<string, unknown>, _headers: HeaderBag): ParsedShippingWebhook {
    const data =
      payload.DATA && typeof payload.DATA === 'object' && !Array.isArray(payload.DATA)
        ? (payload.DATA as Record<string, unknown>)
        : payload;

    const trackingCode =
      String(
        data.ORDER_NUMBER ??
          data.order_number ??
          payload.trackingCode ??
          payload.tracking_code ??
          '',
      ).trim() || null;
    const orderCode =
      String(
        data.ORDER_REFERENCE ??
          data.order_reference ??
          payload.orderCode ??
          payload.order_code ??
          '',
      ).trim() || null;

    const statusCode =
      data.ORDER_STATUS !== undefined ? String(data.ORDER_STATUS).trim() : '';
    const statusText = String(
      data.STATUS_NAME ?? payload.status ?? statusCode ?? 'unknown',
    ).trim();
    const statusLower = statusText.toLowerCase();

    const occurredAt =
      typeof data.ORDER_STATUSDATE === 'string' && !Number.isNaN(Date.parse(data.ORDER_STATUSDATE))
        ? new Date(data.ORDER_STATUSDATE).toISOString()
        : typeof payload.occurredAt === 'string' && !Number.isNaN(Date.parse(payload.occurredAt))
          ? new Date(payload.occurredAt).toISOString()
          : new Date().toISOString();

    const explicitEventId = String(payload.eventId ?? payload.event_id ?? '').trim();
    const eventId =
      explicitEventId ||
      buildDeterministicEventId('viettelpost', [
        trackingCode ?? orderCode,
        statusCode || statusLower,
        occurredAt,
      ]);

    let mappedOrderStatus: ParsedShippingWebhook['mappedOrderStatus'] = null;
    let mappedShipmentStatus: ShipmentStatus | null = null;
    let mappedRmaStatus: RmaStatus | null = null;

    if (
      ['100', '102', '103', '104', '105', '200', '202', '300', '301', '400', '500', '506'].includes(
        statusCode,
      ) ||
      ['picking', 'picked', 'in_transit', 'delivering', 'transporting'].includes(statusLower)
    ) {
      mappedOrderStatus = OrderStatus.SHIPPED;
      mappedShipmentStatus =
        statusCode === '105' || statusLower === 'picked'
          ? ShipmentStatus.PICKED
          : ShipmentStatus.IN_TRANSIT;
      mappedRmaStatus = RmaStatus.RETURN_IN_TRANSIT;
    } else if (
      ['501'].includes(statusCode) ||
      ['delivered', 'completed', 'giao thanh cong'].includes(statusLower)
    ) {
      mappedOrderStatus = OrderStatus.DELIVERED;
      mappedShipmentStatus = ShipmentStatus.DELIVERED;
      mappedRmaStatus = RmaStatus.QC_INSPECTING;
    } else if (
      ['107', '201', '502', '503', '504', '505', '507', '508'].includes(statusCode) ||
      ['delivery_fail', 'delivery_failed', 'returned', 'cancelled', 'cancel'].includes(statusLower)
    ) {
      mappedOrderStatus = 'DELIVERY_FAILED';
      mappedShipmentStatus = ShipmentStatus.DELIVERY_FAILED;
      mappedRmaStatus = null;
    }

    const note = String(
      data.NOTE ?? payload.note ?? `ViettelPost status update: ${statusText}`,
    ).trim();

    return {
      eventId,
      provider: this.slug,
      trackingCode,
      orderCode,
      providerStatus: statusText || statusCode,
      mappedOrderStatus,
      mappedShipmentStatus,
      mappedRmaStatus,
      note,
      occurredAt,
    };
  }
}
