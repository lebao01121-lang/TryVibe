import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  ErrorCode,
  EXTERNAL_MARKETPLACE_PLATFORMS,
  extractPurchaseReferences,
  formatCanonicalOrderCodeCandidates,
  getOmnichannelPlatformPolicyMeta,
  MirroredExternalOrderSummarySchema,
  MirrorExternalOrderRequestSchema,
  normalizeCompactReference,
  normalizeOmnichannelPlatform,
  OrderStatus,
  OrderTransferReferenceMatchedBy,
  OrderTransferReferenceResolveResponseSchema,
  PaymentMethod,
  PublicOrderLookupQuerySchema,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformType,
  type MirroredExternalOrderSummary,
  type MirrorExternalOrderRequest,
  type OrderTransferReferenceResolveResponse,
  type PublicOrderLookupResponse,
  type ShippingAddressSnapshot,
} from '@atelier/contracts';
import { verifySignedEmailOrderViewToken } from '@atelier/db-client';
import type {
  CatalogSkuSnapshot,
  TraceContext,
  UpstreamServicesClient,
} from '../clients/upstream-services.client';
import type { OrderRmaConfig } from '../config/env';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import {
  batchAssignOrderItemWarehouses,
  batchFreezeOrderItemCogs,
  batchInsertOrderItems,
  parseJsonValue,
  UUID_REGEX,
  type ExtendedOrderDTO,
  type ExtendedRmaRequestDTO,
  type OrderItemBatchInsertRow,
  type OrderItemRow,
  type OrderRmaEngineContext,
  type OrderRow,
  type RmaRow,
} from './order-rma.types';
import {
  maskEmailAddress,
  maskPhoneNumber,
  maskRecipientName,
  maskStreetLine,
  normalizeEmailForCompare,
  normalizePhoneForCompare,
} from './pii-mask.helper';

function toDeterministicNamespaceUuid(
  candidate: string | null | undefined,
  namespaceSeed: string,
): string {
  if (candidate && UUID_REGEX.test(candidate.trim())) {
    return candidate.trim().toLowerCase();
  }
  const seed = `tryvibe:stage-u1:external-order-mirror:${candidate?.trim() || namespaceSeed}`;
  const digest = Buffer.from(crypto.createHash('sha256').update(seed, 'utf8').digest());
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function buildMirroredOrderCodeCandidate(
  orderChannel: ExternalMarketplacePlatformType,
  externalOrderSn: string,
  explicitOrderCode?: string,
): string {
  if (explicitOrderCode && explicitOrderCode.trim().length >= 3) {
    const cleanedExplicit = explicitOrderCode
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    if (cleanedExplicit.length <= 32 && cleanedExplicit.length >= 3) {
      return cleanedExplicit;
    }
    const hash6 = crypto
      .createHash('sha256')
      .update(`${orderChannel}:${cleanedExplicit}`, 'utf8')
      .digest('hex')
      .slice(0, 6)
      .toUpperCase();
    return `${cleanedExplicit.slice(0, 25)}-${hash6}`;
  }

  const { orderPrefix } = getOmnichannelPlatformPolicyMeta(orderChannel);
  let sanitizedTail = externalOrderSn
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (sanitizedTail.startsWith(orderPrefix) && sanitizedTail.length > orderPrefix.length + 3) {
    const afterPrefix = sanitizedTail.slice(orderPrefix.length);
    if (/\d/.test(afterPrefix)) {
      sanitizedTail = afterPrefix;
    }
  }
  if (!sanitizedTail) {
    sanitizedTail = crypto
      .createHash('sha256')
      .update(`${orderChannel}:${externalOrderSn}`, 'utf8')
      .digest('hex')
      .slice(0, 12)
      .toUpperCase();
  }

  const directCandidate = `${orderPrefix}-${sanitizedTail}`;
  if (directCandidate.length <= 32) {
    return directCandidate;
  }

  const maxTailBeforeHash = Math.max(8, 32 - orderPrefix.length - 1 - 7);
  const hash6 = crypto
    .createHash('sha256')
    .update(`${orderChannel}:${externalOrderSn}`, 'utf8')
    .digest('hex')
    .slice(0, 6)
    .toUpperCase();
  return `${orderPrefix}-${sanitizedTail.slice(0, maxTailBeforeHash)}-${hash6}`;
}

function normalizeOptionalIsoTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const parsed = Date.parse(raw.trim());
  if (Number.isNaN(parsed)) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Định dạng thời gian ISO không hợp lệ: "${raw}".`,
    );
  }
  return new Date(parsed).toISOString();
}

export interface AffiliateOrderItemAttributionPayload {
  orderItemId: string;
  productId: string;
  skuId: string;
  skuCode: string;
  productName: string;
  qty: number;
  unitPriceVnd: number;
}

export interface ExtendedRecordAffiliateOrderPayload {
  orderId: string;
  orderCode: string;
  orderChannel: string;
  affiliateCode?: string;
  externalCreatorHandle?: string | null;
  voucherCode?: string | null;
  campaignId?: string | null;
  attributionSource?: 'REF_LINK' | 'VOUCHER' | 'MARKETPLACE_CREATOR';
  customerId?: string | null;
  buyerFingerprint: string | null;
  netOrderBasisVnd: number;
  items: AffiliateOrderItemAttributionPayload[];
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
}

/**
 * Deterministic SHA-256 hex buyer fingerprint with ZERO raw PII sent to payment_db.
 */
export function computeOrderBuyerFingerprint(params: {
  customerPhone?: string | null;
  shippingPhone?: string | null;
  externalBuyerHash?: string | null;
  shippingAddress?: {
    provinceName?: string | null;
    districtName?: string | null;
    wardName?: string | null;
    streetLine?: string | null;
  } | null;
  customerId?: string | null;
}): string | null {
  const normPhone =
    normalizePhoneForCompare(params.customerPhone) ||
    normalizePhoneForCompare(params.shippingPhone);
  if (normPhone && normPhone.length >= 7 && normPhone !== '0900000000') {
    return crypto.createHash('sha256').update(`phone:${normPhone}`, 'utf8').digest('hex');
  }
  const cleanBuyerHash = params.externalBuyerHash?.trim().toLowerCase();
  if (cleanBuyerHash && cleanBuyerHash.length >= 8) {
    return crypto
      .createHash('sha256')
      .update(`buyer_hash:${cleanBuyerHash}`, 'utf8')
      .digest('hex');
  }
  if (params.shippingAddress) {
    const street = (params.shippingAddress.streetLine ?? '').trim().toLowerCase();
    const ward = (params.shippingAddress.wardName ?? '').trim().toLowerCase();
    const district = (params.shippingAddress.districtName ?? '').trim().toLowerCase();
    const province = (params.shippingAddress.provinceName ?? '').trim().toLowerCase();
    if (
      street &&
      street !== 'địa chỉ sàn tmđt' &&
      !street.startsWith('nhận trực tiếp tại showroom')
    ) {
      const addrCanon = [street, ward, district, province]
        .map((p) => p.replace(/\s+/g, ' '))
        .filter(Boolean)
        .join('|');
      if (addrCanon.length >= 6) {
        return crypto.createHash('sha256').update(`addr:${addrCanon}`, 'utf8').digest('hex');
      }
    }
  }
  const cleanUid = params.customerId?.trim().toLowerCase();
  if (cleanUid) {
    return crypto.createHash('sha256').update(`uid:${cleanUid}`, 'utf8').digest('hex');
  }
  return null;
}

export async function invokeRecordAffiliateOrderNonFatal(
  upstream: UpstreamServicesClient | undefined,
  payload: ExtendedRecordAffiliateOrderPayload,
  trace: string | TraceContext,
): Promise<void> {
  if (!upstream || typeof upstream.recordAffiliateOrderNonFatal !== 'function') {
    return;
  }
  const fn = upstream.recordAffiliateOrderNonFatal.bind(upstream) as unknown as (
    body: ExtendedRecordAffiliateOrderPayload,
    traceCtx: string | TraceContext,
  ) => Promise<void>;
  await fn(payload, trace);
}

export function normalizeAdminOrderChannelFilter(rawChannel?: string | null): string[] {
  if (!rawChannel || !rawChannel.trim()) {
    return [];
  }
  const tokens = rawChannel
    .split(',')
    .map((t) => t.trim().toUpperCase().replace(/[\s-]+/g, '_'))
    .filter((t) => t.length > 0 && t !== 'ALL');
  const resolved = new Set<string>();
  for (const tok of tokens) {
    if (tok === 'STOREFRONT' || tok === 'WEB_STOREFRONT' || tok === 'WEB' || tok === 'WEBSITE') {
      resolved.add('STOREFRONT');
      resolved.add('WEB_STOREFRONT');
    } else if (tok === 'SHOWROOM_POS' || tok === 'POS') {
      resolved.add('SHOWROOM_POS');
      resolved.add('POS');
    } else if (tok === 'FACEBOOK_MESSENGER' || tok === 'MESSENGER' || tok === 'FB_MESSENGER') {
      resolved.add('FACEBOOK_MESSENGER');
    } else if (tok === 'ZALO_OA' || tok === 'ZALO' || tok === 'ZOA') {
      resolved.add('ZALO_OA');
    } else if (tok === 'SHOPEE_SHOP' || tok === 'SHOPEE') {
      resolved.add('SHOPEE_SHOP');
    } else if (tok === 'TIKTOK_SHOP' || tok === 'TIKTOK') {
      resolved.add('TIKTOK_SHOP');
    } else {
      resolved.add(tok);
    }
  }
  return Array.from(resolved);
}

interface ResolvedCatalogChannelSku {
  productId: string;
  productName: string;
  categoryId: string | null;
  variantId: string;
  colorName: string;
  skuId: string;
  skuCode: string;
  sizeCode: string;
  salePriceVnd: number | null;
  unitCostVnd: number | null;
  imageUrl: string | null;
}

type UpstreamWithOptionalLookup = UpstreamServicesClient & {
  lookupChannelListing?: (
    query: {
      shopeeItemId?: string | null;
      shopeeModelId?: string | null;
      tiktokShopProductId?: string | null;
      tiktokShopSkuId?: string | null;
      skuCode?: string | null;
      productUrl?: string | null;
    },
    trace: string | TraceContext,
  ) => Promise<Record<string, unknown> | null>;
};

function parseResolvedCatalogPayload(raw: unknown): ResolvedCatalogChannelSku | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const outer = raw as Record<string, unknown>;
  const data =
    'data' in outer && outer.data && typeof outer.data === 'object'
      ? (outer.data as Record<string, unknown>)
      : outer;
  const candidate =
    data.item && typeof data.item === 'object'
      ? (data.item as Record<string, unknown>)
      : Array.isArray(data.items) && data.items[0] && typeof data.items[0] === 'object'
        ? (data.items[0] as Record<string, unknown>)
        : data;
  if (data.matched === false) {
    return null;
  }
  const skuId = typeof candidate.skuId === 'string' ? candidate.skuId.trim() : '';
  const productId = typeof candidate.productId === 'string' ? candidate.productId.trim() : '';
  if (!UUID_REGEX.test(skuId) || !UUID_REGEX.test(productId)) {
    return null;
  }
  const rawVariantId =
    typeof candidate.variantId === 'string' && UUID_REGEX.test(candidate.variantId.trim())
      ? candidate.variantId.trim()
      : toDeterministicNamespaceUuid(null, `variant:catalog:${skuId}`);
  return {
    productId,
    productName:
      typeof candidate.productName === 'string' && candidate.productName.trim()
        ? candidate.productName.trim()
        : '',
    categoryId:
      typeof candidate.categoryId === 'string' && candidate.categoryId.trim()
        ? candidate.categoryId.trim()
        : null,
    variantId: rawVariantId,
    colorName:
      typeof candidate.colorName === 'string' && candidate.colorName.trim()
        ? candidate.colorName.trim()
        : '',
    skuId,
    skuCode:
      typeof candidate.skuCode === 'string' && candidate.skuCode.trim()
        ? candidate.skuCode.trim()
        : '',
    sizeCode:
      typeof candidate.sizeCode === 'string' && candidate.sizeCode.trim()
        ? candidate.sizeCode.trim()
        : '',
    salePriceVnd: Number.isFinite(Number(candidate.salePriceVnd))
      ? Math.max(0, Math.round(Number(candidate.salePriceVnd)))
      : null,
    unitCostVnd: Number.isFinite(Number(candidate.unitCostVnd))
      ? Math.max(0, Math.round(Number(candidate.unitCostVnd)))
      : null,
    imageUrl:
      typeof candidate.imageUrl === 'string' && candidate.imageUrl.trim()
        ? candidate.imageUrl.trim()
        : null,
  };
}

async function resolveMarketplaceItemFromCatalog(params: {
  query: {
    shopeeItemId?: string | null;
    shopeeModelId?: string | null;
    tiktokShopProductId?: string | null;
    tiktokShopSkuId?: string | null;
    skuCode?: string | null;
    productUrl?: string | null;
  };
  config?: OrderRmaConfig;
  upstream?: UpstreamServicesClient;
  trace: string | TraceContext;
}): Promise<ResolvedCatalogChannelSku | null> {
  const { query, config, upstream, trace } = params;
  const extUpstream = upstream as UpstreamWithOptionalLookup | undefined;

  if (extUpstream && typeof extUpstream.lookupChannelListing === 'function') {
    try {
      const mocked = await extUpstream.lookupChannelListing(query, trace);
      const parsed = parseResolvedCatalogPayload(mocked);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Fallback to HTTP or snapshot lookup
    }
  }

  const catalogBaseUrl = config?.upstreams?.catalogLookbookServiceUrl?.trim().replace(/\/+$/, '');
  if (catalogBaseUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
      const res = await fetch(`${catalogBaseUrl}/internal/channel-listings/lookup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId,
          ...(config?.internalServiceSecret
            ? { 'x-internal-secret': config.internalServiceSecret }
            : {}),
        },
        body: JSON.stringify(query),
        signal: controller.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as unknown;
        const parsed = parseResolvedCatalogPayload(json);
        if (parsed) {
          return parsed;
        }
      }
    } catch {
      // Non-fatal in offline/isolated test mode
    } finally {
      clearTimeout(timer);
    }
  }

  if (upstream && typeof upstream.fetchSkusSnapshot === 'function' && query.skuCode?.trim()) {
    try {
      const snapMap = await upstream.fetchSkusSnapshot(
        { skuCodes: [query.skuCode.trim()] },
        trace,
      );
      const wantedUpper = query.skuCode.trim().toUpperCase();
      let matchedSnap = snapMap.get(query.skuCode.trim()) ?? snapMap.get(wantedUpper) ?? null;
      if (!matchedSnap) {
        for (const [k, v] of snapMap.entries()) {
          if (k.toUpperCase() === wantedUpper || v.skuCode.toUpperCase() === wantedUpper) {
            matchedSnap = v;
            break;
          }
        }
      }
      if (matchedSnap && UUID_REGEX.test(matchedSnap.skuId) && UUID_REGEX.test(matchedSnap.productId)) {
        return {
          productId: matchedSnap.productId,
          productName: matchedSnap.productName,
          categoryId: null,
          variantId: UUID_REGEX.test(matchedSnap.variantId)
            ? matchedSnap.variantId
            : toDeterministicNamespaceUuid(null, `variant:catalog:${matchedSnap.skuId}`),
          colorName: matchedSnap.colorName,
          skuId: matchedSnap.skuId,
          skuCode: matchedSnap.skuCode,
          sizeCode: matchedSnap.sizeCode,
          salePriceVnd: matchedSnap.salePriceVnd,
          unitCostVnd: null,
          imageUrl: matchedSnap.imageUrl,
        };
      }
    } catch {
      // Non-fatal fallback
    }
  }

  return null;
}

const ACTIVE_STOCK_DEDUCTION_STATUSES = new Set<string>([
  OrderStatus.CONFIRMED,
  'PROCESSING',
  OrderStatus.PACKING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
]);

const OUTBOUND_SHIPPED_ORDER_STATUSES = new Set<string>([
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
]);

export interface PublicLookupOrderContactInput {
  orderCode: string;
  contact?: string;
  phone?: string;
  email?: string;
}

export async function verifyPublicLookupOrderContact(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateOrders'>,
  rawInput: Record<string, unknown>,
): Promise<{ row: OrderRow; hydrated: ExtendedOrderDTO }> {
  const query = parseWithZod(PublicOrderLookupQuerySchema, rawInput);
  const cleanedCode = query.orderCode.trim().replace(/^#+/, '');
  const orderRes = await ctx.db.query<OrderRow>(
    `SELECT *
     FROM orders
     WHERE UPPER(order_code) = UPPER($1)
        OR UPPER(external_order_sn) = UPPER($1)
     ORDER BY CASE WHEN UPPER(order_code) = UPPER($1) THEN 0 ELSE 1 END
     LIMIT 1`,
    [cleanedCode],
  );
  const row = orderRes.rows[0];
  if (!row) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy đơn hàng khớp với mã đơn và thông tin liên hệ đã cung cấp.',
    );
  }

  const [hydrated] = await ctx.hydrateOrders([row]);
  const addr = hydrated.shippingAddress;

  const contactInput = query.contact?.trim();
  const phoneCandidate =
    query.phone?.trim() || (contactInput && !contactInput.includes('@') ? contactInput : '');
  const emailCandidate =
    query.email?.trim() || (contactInput && contactInput.includes('@') ? contactInput : '');

  const storedPhones = [
    normalizePhoneForCompare(hydrated.customerPhone),
    normalizePhoneForCompare(addr.phone),
  ].filter(Boolean);
  const storedEmail = normalizeEmailForCompare(hydrated.customerEmail);

  const phoneMatches =
    phoneCandidate.length > 0 &&
    storedPhones.some((p) => p === normalizePhoneForCompare(phoneCandidate));
  const emailMatches =
    emailCandidate.length > 0 &&
    storedEmail.length > 0 &&
    storedEmail === normalizeEmailForCompare(emailCandidate);

  if (!phoneMatches && !emailMatches) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy đơn hàng khớp với mã đơn và thông tin liên hệ đã cung cấp.',
    );
  }

  return { row, hydrated };
}

type MaskedOrderRmaProjectionItem = {
  id: string;
  rmaCode: string;
  orderCode: string;
  type: string;
  rmaType: string;
  exchangeMode: string;
  reasonCode: string;
  status: string;
  qty: number;
  customerNote: string | null;
  returnTrackingNumber: string | null;
  returnCarrierCode: string | null;
  replacementOrderCode: string | null;
  refundAmountVnd: number | null;
  items: Array<{
    orderItemId: string;
    skuId: string;
    skuCode?: string;
    productName?: string;
    qty: number;
    targetSkuId?: string | null;
  }>;
  createdAt: string;
  updatedAt: string;
};

async function buildMaskedPublicOrderBaseProjection(
  ctx: Pick<OrderRmaEngineContext, 'db'> & {
    hydrateRmas?: OrderRmaEngineContext['hydrateRmas'];
  },
  row: OrderRow,
  hydrated: ExtendedOrderDTO,
): Promise<PublicOrderLookupResponse & { rmas: MaskedOrderRmaProjectionItem[] }> {
  const addr = hydrated.shippingAddress;

  let hydratedRmas: ExtendedRmaRequestDTO[] = [];
  if (typeof ctx.hydrateRmas === 'function') {
    const rmaRes = await ctx.db.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE order_id = $1 ORDER BY created_at DESC',
      [row.id],
    );
    if (rmaRes.rows.length > 0) {
      hydratedRmas = await ctx.hydrateRmas(rmaRes.rows);
    }
  }

  const maskedAddress = [
    maskStreetLine(addr.streetLine),
    addr.wardName,
    addr.districtName,
    addr.provinceName,
  ]
    .filter(Boolean)
    .join(', ');

  return {
    orderCode: hydrated.orderCode,
    status: hydrated.status,
    orderChannel: hydrated.orderChannel,
    paymentMethod: hydrated.paymentMethod,
    shippingMethod: hydrated.shippingMethod,
    maskedRecipientName: maskRecipientName(addr.recipientName),
    maskedPhone: maskPhoneNumber(hydrated.customerPhone || addr.phone) ?? '***',
    maskedEmail: maskEmailAddress(hydrated.customerEmail),
    maskedAddress,
    subtotalVnd: hydrated.subtotalVnd,
    shippingFeeVnd: hydrated.shippingFeeVnd,
    discountVnd:
      hydrated.comboDiscountVnd +
      hydrated.voucherDiscountVnd +
      (hydrated.loyaltyDiscountVnd ?? 0),
    totalAmountVnd: hydrated.grandTotalVnd,
    paidAt: hydrated.paidAt,
    deliveredAt: hydrated.deliveredAt,
    parentOrderCode: hydrated.parentOrderCode ?? null,
    replacementOrderCode: hydrated.replacementOrderCode ?? null,
    vatInvoiceRequested: hydrated.vatInvoiceRequested,
    items: hydrated.items.map((item) => ({
      id: item.id,
      orderItemId: item.id,
      skuId: item.skuId,
      productName: item.productName,
      colorName: item.colorName,
      sizeCode: item.sizeCode,
      skuCode: item.skuCode,
      imageUrl: item.imageUrl,
      qty: item.qty,
      cancelledQty: item.cancelledQty ?? 0,
      unitPriceVnd: item.unitPriceVnd,
    })),
    shipments: hydrated.shipments
      .filter((s) => !s.cancelledAt)
      .map((s) => ({
        id: s.id,
        carrier: s.carrier,
        trackingCode: s.trackingCode,
        status: s.status,
        warehouseLabel: s.warehouseCode,
        items: (s.items ?? []).map((si) => ({
          productName: si.productName ?? 'Sản phẩm TryVibe Fashion Store',
          sizeCode: si.sizeCode,
          qty: si.qty,
        })),
        trackingEvents: s.trackingEvents ?? [],
        updatedAt: s.updatedAt,
      })),
    rmas: hydratedRmas.map((rma) => ({
      id: rma.id,
      rmaCode: rma.rmaCode ?? rma.id,
      orderCode: rma.orderCode ?? hydrated.orderCode,
      type: rma.type,
      rmaType: rma.type,
      exchangeMode: rma.exchangeMode,
      reasonCode: rma.reasonCode,
      status: rma.status,
      qty: rma.qty,
      customerNote: rma.customerNote ?? null,
      returnTrackingNumber: rma.returnTrackingNumber ?? null,
      returnCarrierCode: rma.returnCarrierCode ?? null,
      replacementOrderCode: rma.replacementOrderCode ?? null,
      refundAmountVnd: rma.refundAmountVnd ?? null,
      items: (rma.items ?? []).map((ri) => ({
        orderItemId: ri.orderItemId,
        skuId: ri.skuId,
        skuCode: ri.skuCode,
        productName: ri.productName,
        qty: ri.qty,
        targetSkuId: ri.targetSkuId ?? null,
      })),
      createdAt: rma.createdAt,
      updatedAt: rma.updatedAt,
    })),
    createdAt: hydrated.createdAt,
    updatedAt: hydrated.updatedAt,
  };
}

export async function lookupPublicOrderEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateOrders'> & {
    hydrateRmas?: OrderRmaEngineContext['hydrateRmas'];
  },
  rawQuery: Record<string, unknown>,
): Promise<PublicOrderLookupResponse & { rmas: MaskedOrderRmaProjectionItem[] }> {
  const { row, hydrated } = await verifyPublicLookupOrderContact(ctx, rawQuery);
  return buildMaskedPublicOrderBaseProjection(ctx, row, hydrated);
}

export async function getOrderBySignedEmailTokenEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateOrders'> & {
    hydrateRmas?: OrderRmaEngineContext['hydrateRmas'];
    upstream?: Pick<UpstreamServicesClient, 'fetchSkusSnapshot'>;
  },
  params: {
    orderCode: string;
    token: string | undefined;
    secret: string;
    correlationId?: string;
  },
) {
  const invalidEmailTokenException = () =>
    new ApiDomainException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Liên kết xem nhanh đơn hàng từ email đã hết hạn hoặc không hợp lệ. Vui lòng xác nhận Số điện thoại hoặc Email đặt hàng để xem chi tiết.',
      { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
    );

  const cleanedCode = (params.orderCode ?? '').trim().replace(/^#+/, '').trim();
  if (!cleanedCode) {
    throw invalidEmailTokenException();
  }

  const orderRes = await ctx.db.query<OrderRow>(
    `SELECT *
     FROM orders
     WHERE UPPER(order_code) = UPPER($1)
        OR UPPER(external_order_sn) = UPPER($1)
     ORDER BY CASE WHEN UPPER(order_code) = UPPER($1) THEN 0 ELSE 1 END, created_at DESC
     LIMIT 1`,
    [cleanedCode],
  );
  const row = orderRes.rows[0];
  if (!row) {
    verifySignedEmailOrderViewToken({
      token: params.token,
      orderCode: cleanedCode,
      customerEmail: 'unknown@tryvibe.local',
      secret: params.secret,
    });
    throw invalidEmailTokenException();
  }

  const verified = verifySignedEmailOrderViewToken({
    token: params.token,
    orderCode: row.order_code,
    customerEmail: row.customer_email,
    secret: params.secret,
  });
  if (!verified) {
    throw invalidEmailTokenException();
  }

  const [hydrated] = await ctx.hydrateOrders([row]);
  const base = await buildMaskedPublicOrderBaseProjection(ctx, row, hydrated);

  const skuIds = Array.from(new Set(hydrated.items.map((it) => it.skuId).filter(Boolean)));
  const skuMap =
    skuIds.length > 0 && typeof ctx.upstream?.fetchSkusSnapshot === 'function'
      ? await ctx.upstream
          .fetchSkusSnapshot({ skuIds }, params.correlationId ?? 'email-order-access')
          .catch(() => new Map<string, CatalogSkuSnapshot>())
      : new Map<string, CatalogSkuSnapshot>();

  const addr = hydrated.shippingAddress;
  const paymentStatus = hydrated.paidAt
    ? 'PAID'
    : hydrated.latePaymentRefunded
      ? 'REFUNDED'
      : hydrated.status === OrderStatus.AWAITING_PAYMENT ||
          hydrated.status === OrderStatus.PENDING_RESERVATION
        ? 'AWAITING_PAYMENT'
        : 'UNPAID';

  const mappedShipments = hydrated.shipments
    .filter((s) => !s.cancelledAt)
    .map((s) => ({
      id: s.id,
      orderId: s.orderId,
      carrier: s.carrier,
      trackingCode: s.trackingCode,
      status: s.status,
      warehouseCode: s.warehouseCode,
      warehouseLabel: s.warehouseCode,
      packPhotoUrl: s.packPhotoUrl,
      expectedDeliveryTime: s.expectedDeliveryTime ?? null,
      items: (s.items ?? []).map((si) => ({
        id: si.id,
        shipmentId: si.shipmentId,
        orderItemId: si.orderItemId,
        skuId: si.skuId,
        skuCode: si.skuCode,
        productName: si.productName ?? 'Sản phẩm TryVibe Fashion Store',
        colorName: si.colorName,
        sizeCode: si.sizeCode,
        qty: si.qty,
      })),
      trackingEvents: s.trackingEvents ?? [],
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));

  return {
    ...base,
    id: hydrated.id,
    paymentStatus,
    comboDiscountVnd: hydrated.comboDiscountVnd,
    voucherDiscountVnd: hydrated.voucherDiscountVnd,
    loyaltyDiscountVnd: hydrated.loyaltyDiscountVnd ?? 0,
    shippingDiscountVnd: hydrated.shippingDiscountVnd ?? 0,
    vipDiscountPct: hydrated.vipDiscountPct ?? 0,
    vipDiscountVnd: hydrated.vipDiscountVnd ?? 0,
    discountTotalVnd: base.discountVnd,
    packagingPriceVnd: hydrated.packagingPriceVnd,
    packagingFeeVnd: hydrated.packagingFeeVnd,
    grandTotalVnd: hydrated.grandTotalVnd,
    completedAt: hydrated.completedAt,
    cancelledAt: hydrated.cancelledAt,
    cancelReason: hydrated.cancelReason,
    giftNote: hydrated.giftNote,
    hasSoftReceipt: hydrated.hasSoftReceipt,
    receiptNumber: hydrated.receiptNumber,
    paymentIntent:
      hydrated.status === OrderStatus.AWAITING_PAYMENT ? (hydrated.paymentIntent ?? null) : null,
    shippingAddress: {
      recipientName: base.maskedRecipientName,
      phone: base.maskedPhone,
      streetLine: maskStreetLine(addr.streetLine),
      ...(addr.wardCode ? { wardCode: addr.wardCode } : {}),
      wardName: addr.wardName,
      ...(addr.districtCode ? { districtCode: addr.districtCode } : {}),
      districtName: addr.districtName,
      ...(addr.provinceCode ? { provinceCode: addr.provinceCode } : {}),
      provinceName: addr.provinceName,
    },
    items: hydrated.items.map((item) => {
      const snap = skuMap.get(item.skuId);
      return {
        id: item.id,
        orderId: item.orderId,
        orderItemId: item.id,
        productId: item.productId,
        variantId: item.variantId,
        productSlug: snap?.productSlug || null,
        skuId: item.skuId,
        skuCode: item.skuCode,
        sku: item.skuCode,
        productName: item.productName,
        colorName: item.colorName,
        sizeCode: item.sizeCode,
        imageUrl: item.imageUrl ?? snap?.imageUrl ?? null,
        qty: item.qty,
        quantity: item.qty,
        cancelledQty: item.cancelledQty ?? 0,
        unitPriceVnd: item.unitPriceVnd,
        allocatedDiscountVnd: item.allocatedDiscountVnd,
        netRefundableUnitVnd: item.netRefundableUnitVnd,
        bundleGroupId: item.bundleGroupId,
        isReturnable: item.isReturnable,
        ...(item.warrantyDays !== undefined ? { warrantyDays: item.warrantyDays } : {}),
        ...(item.warrantyPolicy !== undefined ? { warrantyPolicy: item.warrantyPolicy } : {}),
        ...(item.exchangePolicy !== undefined ? { exchangePolicy: item.exchangePolicy } : {}),
      };
    }),
    shipment: mappedShipments[0] ?? null,
    shipments: mappedShipments,
  };
}

export async function resolveOrderTransferReferenceEngine(
  db: OrderRmaEngineContext['db'],
  rawInput: {
    query?: string;
    q?: string;
    reference?: string;
    orderCode?: string;
    receiptNumber?: string;
    transferContent?: string;
    customerId?: string;
  },
): Promise<OrderTransferReferenceResolveResponse> {
  const primaryRaw = (
    rawInput.query ??
    rawInput.q ??
    rawInput.reference ??
    rawInput.orderCode ??
    rawInput.transferContent ??
    ''
  ).trim();
  const combinedCorpus = [
    rawInput.query,
    rawInput.q,
    rawInput.reference,
    rawInput.orderCode,
    rawInput.transferContent,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join(' ')
    .trim();

  const normalizedQuery = normalizeCompactReference(primaryRaw || combinedCorpus);
  const buildUnmatched = (): OrderTransferReferenceResolveResponse =>
    OrderTransferReferenceResolveResponseSchema.parse({
      matched: false,
      matchedBy: null,
      normalizedQuery,
      orderCode: null,
      orderId: null,
      customerId: null,
      orderStatus: null,
      paymentStatus: null,
      grandTotalVnd: null,
      paidAt: null,
      deliveredAt: null,
      receiptNumber: null,
      receiptType: null,
      receiptAmountVnd: null,
    });

  if (!combinedCorpus || !normalizedQuery) {
    return buildUnmatched();
  }

  const extracted = extractPurchaseReferences(combinedCorpus);
  const exactCandidates = new Set<string>();
  const compactCandidates = new Set<string>();

  const registerTokenCandidate = (token: string): void => {
    const cleaned = token.trim().toUpperCase();
    if (!cleaned) return;
    exactCandidates.add(cleaned);
    const hyphenless = cleaned.replace(/-/g, '');
    if (hyphenless.length >= 5) {
      compactCandidates.add(hyphenless);
    }
    const compactAlnum = normalizeCompactReference(cleaned);
    if (compactAlnum.length >= 5) {
      compactCandidates.add(compactAlnum);
    }
    for (const candidate of formatCanonicalOrderCodeCandidates(cleaned)) {
      exactCandidates.add(candidate.toUpperCase());
    }
  };

  const isSingleCodeInput =
    !/\s/.test(primaryRaw) && primaryRaw.length > 0 && primaryRaw.length <= 64;
  if (isSingleCodeInput) {
    registerTokenCandidate(primaryRaw);
  }

  for (const code of extracted.orderCodes) {
    registerTokenCandidate(code);
  }
  for (const compact of extracted.compactOrderCodes) {
    if (compact && compact.length >= 5) {
      compactCandidates.add(compact.toUpperCase());
    }
  }
  for (const extSn of extracted.externalOrderSns ?? []) {
    registerTokenCandidate(extSn);
    const extPrefixMatch = /^(?:SHP|TTS|ZLO|ZOA|FBM)-(.+)$/i.exec(extSn.trim());
    if (extPrefixMatch && extPrefixMatch[1]) {
      registerTokenCandidate(extPrefixMatch[1]);
    }
  }

  const tokenPattern =
    /(?<![A-Z0-9])((?:ORD|AT|TX|SHP|TTS|ZLO|ZOA|FBM)[-_A-Z0-9]{3,28})(?![A-Z0-9])/gi;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = tokenPattern.exec(combinedCorpus)) !== null) {
    if (tokenMatch[1] && /\d/.test(tokenMatch[1])) {
      registerTokenCandidate(tokenMatch[1]);
      const extPrefixMatch = /^(?:SHP|TTS|ZLO|ZOA|FBM)[-_](.+)$/i.exec(tokenMatch[1]);
      if (extPrefixMatch && extPrefixMatch[1]) {
        registerTokenCandidate(extPrefixMatch[1]);
      }
    }
  }

  if (exactCandidates.size === 0 && compactCandidates.size === 0) {
    return buildUnmatched();
  }

  const exactArr = Array.from(exactCandidates);
  const compactArr = Array.from(compactCandidates);
  const cleanCustomerId = rawInput.customerId?.trim() || null;

  const params: unknown[] = [exactArr, compactArr];
  let customerClause = '';
  if (cleanCustomerId) {
    params.push(cleanCustomerId);
    customerClause = UUID_REGEX.test(cleanCustomerId)
      ? `AND user_id = $${params.length}::uuid`
      : `AND COALESCE(user_id::text, '') = $${params.length}`;
  }

  const res = await db.query<OrderRow>(
    `SELECT *
     FROM orders
     WHERE (
       UPPER(order_code) = ANY($1::text[])
       OR UPPER(external_order_sn) = ANY($1::text[])
       OR UPPER(REPLACE(order_code, '-', '')) = ANY($2::text[])
       OR REGEXP_REPLACE(UPPER(order_code), '[^A-Z0-9]', '', 'g') = ANY($2::text[])
       OR (external_order_sn IS NOT NULL AND REGEXP_REPLACE(UPPER(external_order_sn), '[^A-Z0-9]', '', 'g') = ANY($2::text[]))
     )
     ${customerClause}
     ORDER BY
       CASE
         WHEN UPPER(order_code) = ANY($1::text[]) THEN 0
         WHEN UPPER(external_order_sn) = ANY($1::text[]) THEN 1
         ELSE 2
       END,
       created_at DESC
     LIMIT 1`,
    params,
  );

  const row = res.rows[0];
  if (!row) {
    return buildUnmatched();
  }

  let matchedBy: OrderTransferReferenceMatchedBy;
  if (
    isSingleCodeInput &&
    (primaryRaw.toUpperCase() === row.order_code.toUpperCase() ||
      (row.external_order_sn && primaryRaw.toUpperCase() === row.external_order_sn.toUpperCase()))
  ) {
    matchedBy = OrderTransferReferenceMatchedBy.ORDER_CODE;
  } else if (
    isSingleCodeInput &&
    (normalizeCompactReference(primaryRaw) === normalizeCompactReference(row.order_code) ||
      (row.external_order_sn &&
        normalizeCompactReference(primaryRaw) ===
          normalizeCompactReference(row.external_order_sn)))
  ) {
    matchedBy = OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE;
  } else {
    matchedBy = OrderTransferReferenceMatchedBy.TRANSFER_CONTENT;
  }

  const rowStatus = String(row.status ?? '');
  let paymentStatus: string;
  if (rowStatus === OrderStatus.LATE_PAYMENT_NEEDS_REFUND) {
    paymentStatus = row.late_payment_refunded ? 'REFUNDED' : 'LATE_SUCCEEDED';
  } else if (row.paid_at) {
    paymentStatus = 'SUCCEEDED';
  } else if (
    rowStatus === OrderStatus.CONFIRMED ||
    rowStatus === OrderStatus.PACKING ||
    rowStatus === OrderStatus.SHIPPED ||
    rowStatus === OrderStatus.DELIVERED ||
    rowStatus === OrderStatus.COMPLETED
  ) {
    paymentStatus =
      row.payment_method === PaymentMethod.COD &&
      rowStatus !== OrderStatus.DELIVERED &&
      rowStatus !== OrderStatus.COMPLETED
        ? 'COD_PENDING'
        : 'SUCCEEDED';
  } else if (rowStatus === OrderStatus.CANCELLED) {
    paymentStatus = 'CANCELLED';
  } else {
    paymentStatus = 'PENDING';
  }

  const toNullableIso = (val: Date | string | null | undefined): string | null => {
    if (!val) return null;
    if (val instanceof Date) return val.toISOString();
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };

  return OrderTransferReferenceResolveResponseSchema.parse({
    matched: true,
    matchedBy,
    normalizedQuery,
    orderCode: row.order_code,
    orderId: row.id,
    customerId: row.user_id ?? null,
    orderStatus: row.status,
    paymentStatus,
    grandTotalVnd: Math.max(0, Number(row.grand_total_vnd ?? 0)),
    paidAt: toNullableIso(row.paid_at),
    deliveredAt: toNullableIso(row.delivered_at),
    receiptNumber: null,
    receiptType: null,
    receiptAmountVnd: null,
  });
}

export type MirrorExternalOrderEngineContext =
  | OrderRmaEngineContext['db']
  | Pick<OrderRmaEngineContext, 'db'> &
      Partial<Pick<OrderRmaEngineContext, 'config' | 'upstream'>>;

type OrderRowWithOmnichannelColumns = OrderRow & {
  platform_fee_vnd?: string | number | null;
  external_creator_handle?: string | null;
};

export async function mirrorExternalOrderEngine(
  dbOrCtx: MirrorExternalOrderEngineContext,
  rawBody: unknown,
): Promise<MirroredExternalOrderSummary> {
  const isCtxObject =
    Boolean(dbOrCtx) &&
    typeof dbOrCtx === 'object' &&
    'db' in dbOrCtx &&
    Boolean((dbOrCtx as { db?: unknown }).db);
  const db = isCtxObject
    ? (dbOrCtx as Pick<OrderRmaEngineContext, 'db'>).db
    : (dbOrCtx as OrderRmaEngineContext['db']);
  const config = isCtxObject
    ? (dbOrCtx as Partial<Pick<OrderRmaEngineContext, 'config'>>).config
    : undefined;
  const upstream = isCtxObject
    ? (dbOrCtx as Partial<Pick<OrderRmaEngineContext, 'upstream'>>).upstream
    : undefined;

  let candidateBody: unknown = rawBody;
  let rawMarketplaceStatusWasProcessing = false;
  let rawTopLevelVoucherCode: string | null = null;
  let explicitPlatformFeeProvided = false;
  const rawItemProductUrls: Array<string | null> = [];

  if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
    const rec = rawBody as Record<string, unknown>;
    const patched: Record<string, unknown> = { ...rec };
    if (typeof rec.orderChannel === 'string' && rec.orderChannel.trim().length > 0) {
      const normalizedPlatform = normalizeOmnichannelPlatform(rec.orderChannel);
      if (
        (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(normalizedPlatform) &&
        rec.orderChannel.trim().toUpperCase() !== 'WEB_STOREFRONT' &&
        rec.orderChannel.trim().toUpperCase() !== 'STOREFRONT' &&
        rec.orderChannel.trim().toUpperCase() !== 'WEB' &&
        rec.orderChannel.trim().toUpperCase() !== 'WEBSITE'
      ) {
        patched.orderChannel = normalizedPlatform;
      }
    }
    if (typeof rec.status === 'string' && rec.status.trim().toUpperCase() === 'PROCESSING') {
      rawMarketplaceStatusWasProcessing = true;
      patched.status = OrderStatus.CONFIRMED;
    }
    if (typeof rec.voucherCode === 'string' && rec.voucherCode.trim().length > 0) {
      rawTopLevelVoucherCode = rec.voucherCode.trim().toUpperCase().slice(0, 64);
    }
    if (rec.platformFeeVnd !== undefined && rec.platformFeeVnd !== null) {
      explicitPlatformFeeProvided = true;
    }
    if (Array.isArray(rec.items)) {
      for (const rawIt of rec.items) {
        const itObj = rawIt && typeof rawIt === 'object' ? (rawIt as Record<string, unknown>) : null;
        rawItemProductUrls.push(
          typeof itObj?.productUrl === 'string' && itObj.productUrl.trim()
            ? itObj.productUrl.trim()
            : null,
        );
      }
    }
    candidateBody = patched;
  }

  const input: MirrorExternalOrderRequest = parseWithZod(
    MirrorExternalOrderRequestSchema,
    candidateBody,
  );

  const normalizedChannel = input.orderChannel;
  const normalizedExternalSn = input.externalOrderSn
    .trim()
    .replace(/^#+/, '')
    .trim()
    .toUpperCase()
    .slice(0, 64);
  if (normalizedExternalSn.length < 3) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Mã đơn sàn TMĐT (externalOrderSn) phải có ít nhất 3 ký tự hợp lệ.',
    );
  }

  const validUserId =
    input.userId && UUID_REGEX.test(input.userId.trim())
      ? input.userId.trim().toLowerCase()
      : null;
  const normalizedBuyerHash = input.externalBuyerHash
    ? input.externalBuyerHash.trim().slice(0, 64)
    : null;
  const paidAtIso = normalizeOptionalIsoTimestamp(input.paidAt);
  const deliveredAtIso = normalizeOptionalIsoTimestamp(input.deliveredAt);
  const customerPhone = input.customerPhone ? input.customerPhone.trim().slice(0, 32) : null;
  const customerEmail = input.customerEmail ? input.customerEmail.trim().slice(0, 255) : null;
  const platformFeeVnd = Math.max(0, Math.round(input.platformFeeVnd ?? 0));
  const externalCreatorHandle =
    input.externalCreatorHandle && input.externalCreatorHandle.trim().length > 0
      ? input.externalCreatorHandle.trim().slice(0, 120)
      : null;
  const explicitAffiliateCode =
    input.affiliateCode && input.affiliateCode.trim().length > 0
      ? input.affiliateCode.trim().toUpperCase().slice(0, 40)
      : null;
  const metaVoucherCode =
    typeof input.externalMetadata?.voucherCode === 'string' &&
    input.externalMetadata.voucherCode.trim().length > 0
      ? input.externalMetadata.voucherCode.trim().toUpperCase().slice(0, 64)
      : null;
  const normalizedVoucherCode = rawTopLevelVoucherCode ?? metaVoucherCode;

  const trace: TraceContext = {
    correlationId: `ext-mirror:${normalizedChannel}:${normalizedExternalSn}`,
  };

  let resolvedAffiliateCode = explicitAffiliateCode;
  let resolvedCampaignId: string | null = null;
  let resolvedFromVoucher = false;
  if (
    !resolvedAffiliateCode &&
    normalizedVoucherCode &&
    upstream &&
    typeof upstream.resolveAffiliateByVoucherCodeNonFatal === 'function'
  ) {
    const voucherAff = await upstream.resolveAffiliateByVoucherCodeNonFatal(
      normalizedVoucherCode,
      trace,
    );
    if (voucherAff) {
      resolvedAffiliateCode = voucherAff.affiliateCode;
      resolvedCampaignId = voucherAff.campaignId;
      resolvedFromVoucher = true;
    }
  }

  // Resolve any marketplace items missing real TryVibe skuId / productId via catalog-lookbook
  const resolvedCatalogByIndex = await Promise.all(
    input.items.map(async (item, idx) => {
      const hasRealSku = Boolean(item.skuId && UUID_REGEX.test(item.skuId.trim()));
      const hasRealProduct = Boolean(item.productId && UUID_REGEX.test(item.productId.trim()));
      if (hasRealSku && hasRealProduct) {
        return null;
      }
      return resolveMarketplaceItemFromCatalog({
        query: {
          shopeeItemId: item.shopeeItemId ?? null,
          shopeeModelId: item.shopeeModelId ?? null,
          tiktokShopProductId: item.tiktokShopProductId ?? null,
          tiktokShopSkuId: item.tiktokShopSkuId ?? null,
          skuCode: item.skuCode,
          productUrl: rawItemProductUrls[idx] ?? null,
        },
        config,
        upstream,
        trace,
      });
    }),
  );

  const externalMetadata: Record<string, unknown> = {
    ...(input.externalMetadata ?? {}),
    ...(input.userId && !validUserId ? { externalPlatformUserRef: input.userId.trim() } : {}),
    ...(rawMarketplaceStatusWasProcessing ? { rawMarketplaceStatus: 'PROCESSING' } : {}),
  };

  const mirroredAt = new Date().toISOString();

  const txOutcome = await db.transaction(async (tx) => {
    const existingRes = await tx.query<OrderRowWithOmnichannelColumns>(
      `SELECT *
       FROM orders
       WHERE order_channel = $1
         AND UPPER(external_order_sn) = UPPER($2)
       FOR UPDATE`,
      [normalizedChannel, normalizedExternalSn],
    );
    const existingOrder = existingRes.rows[0];

    if (existingOrder) {
      const updatedRes = await tx.query<OrderRowWithOmnichannelColumns>(
        `UPDATE orders
         SET status = $2,
             paid_at = COALESCE($3::timestamptz, paid_at),
             delivered_at = COALESCE($4::timestamptz, delivered_at),
             user_id = COALESCE($5::uuid, user_id),
             external_buyer_hash = COALESCE($6, external_buyer_hash),
             customer_phone = COALESCE($7, customer_phone),
             customer_email = COALESCE($8, customer_email),
             subtotal_vnd = $9,
             shipping_fee_vnd = $10,
             voucher_discount_vnd = $11,
             grand_total_vnd = $12,
             platform_fee_vnd = CASE WHEN $13::boolean THEN $14 ELSE COALESCE(platform_fee_vnd, 0) END,
             external_creator_handle = COALESCE($15, external_creator_handle),
             affiliate_code = COALESCE($16, affiliate_code),
             voucher_code = COALESCE($17, voucher_code),
             external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || $18::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          existingOrder.id,
          input.status,
          paidAtIso,
          deliveredAtIso,
          validUserId,
          normalizedBuyerHash,
          customerPhone,
          customerEmail,
          input.subtotalVnd,
          input.shippingFeeVnd,
          input.voucherDiscountVnd,
          input.grandTotalVnd,
          explicitPlatformFeeProvided,
          platformFeeVnd,
          externalCreatorHandle,
          resolvedAffiliateCode,
          normalizedVoucherCode,
          JSON.stringify(externalMetadata),
        ],
      );
      const updatedOrder = updatedRes.rows[0] ?? existingOrder;
      const existingItemsRes = await tx.query<OrderItemRow>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC`,
        [existingOrder.id],
      );

      // Heal previously unmapped synthetic SKU rows if catalog-lookbook now resolved real SKU metadata
      for (let idx = 0; idx < existingItemsRes.rows.length; idx += 1) {
        const oi = existingItemsRes.rows[idx]!;
        const resolvedCat =
          resolvedCatalogByIndex[idx] ??
          resolvedCatalogByIndex.find(
            (r) => r && r.skuCode.toUpperCase() === oi.sku_code.toUpperCase(),
          ) ??
          null;
        const syntheticSkuUuid = toDeterministicNamespaceUuid(
          null,
          `sku:${normalizedChannel}:${oi.sku_code.toUpperCase()}`,
        );
        if (resolvedCat && oi.sku_id === syntheticSkuUuid) {
          const lineQty = Math.max(1, Number(oi.qty));
          const unitCost = resolvedCat.unitCostVnd;
          await tx.query(
            `UPDATE order_items
             SET sku_id = $2::uuid,
                 product_id = $3::uuid,
                 variant_id = $4::uuid,
                 sku_code = $5,
                 image_url = COALESCE(image_url, $6),
                 category_id = COALESCE(category_id, $7),
                 unit_cost_snapshot_vnd = COALESCE(unit_cost_snapshot_vnd, $8),
                 cogs_total_vnd = COALESCE(cogs_total_vnd, $9)
             WHERE id = $1`,
            [
              oi.id,
              resolvedCat.skuId,
              resolvedCat.productId,
              resolvedCat.variantId,
              resolvedCat.skuCode || oi.sku_code,
              resolvedCat.imageUrl,
              resolvedCat.categoryId,
              unitCost,
              unitCost !== null ? unitCost * lineQty : null,
            ],
          );
          oi.sku_id = resolvedCat.skuId;
          oi.product_id = resolvedCat.productId;
          oi.variant_id = resolvedCat.variantId;
          oi.sku_code = resolvedCat.skuCode || oi.sku_code;
        }
      }

      const existingItemCount = existingItemsRes.rows.reduce(
        (sum, r) => sum + Math.max(0, Number(r.qty)),
        0,
      );

      return {
        order: updatedOrder,
        items: existingItemsRes.rows.map((oi) => ({
          orderItemId: oi.id,
          productId: oi.product_id,
          variantId: oi.variant_id,
          skuId: oi.sku_id,
          skuCode: oi.sku_code,
          productName: oi.product_name,
          qty: Math.max(1, Number(oi.qty)),
          unitPriceVnd: Math.max(0, Number(oi.unit_price_vnd)),
          unitCostVnd:
            oi.unit_cost_snapshot_vnd !== null && oi.unit_cost_snapshot_vnd !== undefined
              ? Math.max(0, Number(oi.unit_cost_snapshot_vnd))
              : null,
          hasRealCatalogSku:
            oi.sku_id !==
            toDeterministicNamespaceUuid(
              null,
              `sku:${normalizedChannel}:${oi.sku_code.toUpperCase()}`,
            ),
        })),
        itemCount: existingItemCount,
        wasCreated: false,
      };
    }

    let candidateOrderCode = buildMirroredOrderCodeCandidate(
      normalizedChannel,
      normalizedExternalSn,
      input.orderCode,
    );
    const codeCheck = await tx.query<{ id: string }>(
      'SELECT id FROM orders WHERE UPPER(order_code) = UPPER($1) LIMIT 1',
      [candidateOrderCode],
    );
    if (codeCheck.rows.length > 0) {
      const suffix4 = crypto.randomBytes(2).toString('hex').toUpperCase();
      candidateOrderCode = `${candidateOrderCode.slice(0, 27)}-${suffix4}`;
    }

    const orderId = crypto.randomUUID();
    const rawIdem = `ext-mirror:${normalizedChannel}:${normalizedExternalSn}`;
    const idempotencyKey =
      rawIdem.length <= 128
        ? rawIdem
        : `ext-mirror:${normalizedChannel}:${crypto.createHash('sha256').update(normalizedExternalSn, 'utf8').digest('hex').slice(0, 48)}`;

    const addr = input.shippingAddress;
    const shippingAddressSnapshot: ShippingAddressSnapshot = {
      recipientName: (addr?.recipientName ?? 'Khách hàng sàn TMĐT').trim().slice(0, 120),
      phone: (addr?.phone ?? customerPhone ?? '0900000000').trim().slice(0, 20),
      provinceName: (addr?.provinceName ?? 'Việt Nam').trim().slice(0, 120),
      districtName: (addr?.districtName ?? 'Quận/Huyện').trim().slice(0, 120),
      wardName: (addr?.wardName ?? 'Phường/Xã').trim().slice(0, 120),
      streetLine: (addr?.streetLine ?? 'Địa chỉ sàn TMĐT').trim().slice(0, 255),
      ...(addr?.provinceCode ? { provinceCode: addr.provinceCode.trim().slice(0, 32) } : {}),
      ...(addr?.districtCode ? { districtCode: addr.districtCode.trim().slice(0, 32) } : {}),
      ...(addr?.wardCode ? { wardCode: addr.wardCode.trim().slice(0, 32) } : {}),
    };

    const insertedRes = await tx.query<OrderRowWithOmnichannelColumns>(
      `INSERT INTO orders (
         id, order_code, idempotency_key, user_id, customer_email, customer_phone,
         status, subtotal_vnd, voucher_discount_vnd, voucher_code,
         shipping_fee_vnd, platform_fee_vnd, grand_total_vnd,
         payment_method, shipping_method, shipping_address_jsonb,
         paid_at, delivered_at, order_channel,
         external_order_sn, external_buyer_hash, external_creator_handle, affiliate_code,
         external_metadata_jsonb,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13,
         $14, $15, $16::jsonb,
         $17::timestamptz, $18::timestamptz, $19,
         $20, $21, $22, $23,
         $24::jsonb,
         NOW(), NOW()
       )
       RETURNING *`,
      [
        orderId,
        candidateOrderCode,
        idempotencyKey,
        validUserId,
        customerEmail,
        customerPhone,
        input.status,
        input.subtotalVnd,
        input.voucherDiscountVnd,
        normalizedVoucherCode,
        input.shippingFeeVnd,
        platformFeeVnd,
        input.grandTotalVnd,
        input.paymentMethod,
        input.shippingMethod,
        JSON.stringify(shippingAddressSnapshot),
        paidAtIso,
        deliveredAtIso,
        normalizedChannel,
        normalizedExternalSn,
        normalizedBuyerHash,
        externalCreatorHandle,
        resolvedAffiliateCode,
        JSON.stringify(externalMetadata),
      ],
    );

    let totalItemQty = 0;
    const itemCostAndCategoryUpdates: Array<{
      id: string;
      unitCostVnd: number | null;
      cogsTotalVnd: number | null;
      categoryId: string | null;
    }> = [];
    const preparedItems: Array<{
      row: OrderItemBatchInsertRow;
      unitCostVnd: number | null;
      hasRealCatalogSku: boolean;
    }> = input.items.map((item, idx) => {
      const resolvedCat = resolvedCatalogByIndex[idx] ?? null;
      const explicitRealSkuId =
        item.skuId && UUID_REGEX.test(item.skuId.trim()) ? item.skuId.trim().toLowerCase() : null;
      const explicitRealProductId =
        item.productId && UUID_REGEX.test(item.productId.trim())
          ? item.productId.trim().toLowerCase()
          : null;
      const explicitRealVariantId =
        item.variantId && UUID_REGEX.test(item.variantId.trim())
          ? item.variantId.trim().toLowerCase()
          : null;

      const cleanSkuCode = (resolvedCat?.skuCode || item.skuCode).trim().slice(0, 64);
      const cleanProductName = (item.productName.trim() || resolvedCat?.productName || cleanSkuCode).slice(
        0,
        255,
      );
      const cleanColorName = (item.colorName.trim() || resolvedCat?.colorName || 'Mặc định').slice(
        0,
        100,
      );
      const cleanSizeCode = (item.sizeCode.trim() || resolvedCat?.sizeCode || 'OS').slice(0, 16);

      const skuUuid =
        explicitRealSkuId ??
        resolvedCat?.skuId ??
        toDeterministicNamespaceUuid(
          item.skuId,
          `sku:${normalizedChannel}:${cleanSkuCode.toUpperCase()}`,
        );
      const productUuid =
        explicitRealProductId ??
        resolvedCat?.productId ??
        toDeterministicNamespaceUuid(
          item.productId,
          `product:${normalizedChannel}:${cleanSkuCode.toUpperCase()}`,
        );
      const variantUuid =
        explicitRealVariantId ??
        resolvedCat?.variantId ??
        toDeterministicNamespaceUuid(
          item.variantId,
          `variant:${normalizedChannel}:${cleanSkuCode.toUpperCase()}:${cleanColorName.toUpperCase()}:${cleanSizeCode.toUpperCase()}`,
        );

      const hasRealCatalogSku = Boolean(explicitRealSkuId || resolvedCat?.skuId);
      const allocatedDiscountVnd = Math.max(0, Math.round(item.allocatedDiscountVnd ?? 0));
      const netRefundableUnitVnd =
        item.netRefundableUnitVnd !== undefined
          ? Math.max(0, Math.round(item.netRefundableUnitVnd))
          : Math.max(
              0,
              Math.round(item.unitPriceVnd - Math.floor(allocatedDiscountVnd / item.qty)),
            );
      totalItemQty += item.qty;

      const itemId = crypto.randomUUID();
      const unitCostVnd = resolvedCat?.unitCostVnd ?? null;
      const categoryId = resolvedCat?.categoryId ?? null;
      if (unitCostVnd !== null || categoryId !== null) {
        itemCostAndCategoryUpdates.push({
          id: itemId,
          unitCostVnd,
          cogsTotalVnd: unitCostVnd !== null ? unitCostVnd * item.qty : null,
          categoryId,
        });
      }

      return {
        row: {
          id: itemId,
          productId: productUuid,
          variantId: variantUuid,
          skuId: skuUuid,
          skuCode: cleanSkuCode,
          productName: cleanProductName,
          colorName: cleanColorName,
          sizeCode: cleanSizeCode,
          imageUrl: item.imageUrl?.trim() || resolvedCat?.imageUrl || null,
          unitPriceVnd: item.unitPriceVnd,
          allocatedDiscountVnd,
          netRefundableUnitVnd,
          qty: item.qty,
          bundleGroupId: null,
          isReturnable: true,
        },
        unitCostVnd,
        hasRealCatalogSku,
      };
    });

    await batchInsertOrderItems(
      tx,
      orderId,
      preparedItems.map((p) => p.row),
    );

    if (itemCostAndCategoryUpdates.length > 0) {
      await tx.query(
        `UPDATE order_items oi
         SET unit_cost_snapshot_vnd = COALESCE(v.unit_cost, oi.unit_cost_snapshot_vnd),
             cogs_total_vnd = COALESCE(v.cogs_total, oi.cogs_total_vnd),
             category_id = COALESCE(v.cat_id, oi.category_id)
         FROM unnest($1::uuid[], $2::bigint[], $3::bigint[], $4::text[])
           AS v(id, unit_cost, cogs_total, cat_id)
         WHERE oi.id = v.id`,
        [
          itemCostAndCategoryUpdates.map((u) => u.id),
          itemCostAndCategoryUpdates.map((u) => u.unitCostVnd),
          itemCostAndCategoryUpdates.map((u) => u.cogsTotalVnd),
          itemCostAndCategoryUpdates.map((u) => u.categoryId),
        ],
      );
    }

    return {
      order: insertedRes.rows[0]!,
      items: preparedItems.map((p) => ({
        orderItemId: p.row.id,
        productId: p.row.productId,
        variantId: p.row.variantId,
        skuId: p.row.skuId,
        skuCode: p.row.skuCode,
        productName: p.row.productName,
        qty: p.row.qty,
        unitPriceVnd: p.row.unitPriceVnd,
        unitCostVnd: p.unitCostVnd,
        hasRealCatalogSku: p.hasRealCatalogSku,
      })),
      itemCount: totalItemQty,
      wasCreated: true,
    };
  });

  const savedOrder = txOutcome.order;
  const effectiveStatus = rawMarketplaceStatusWasProcessing
    ? 'PROCESSING'
    : String(savedOrder.status ?? input.status);
  const currentMeta = parseJsonValue<Record<string, unknown>>(
    savedOrder.external_metadata_jsonb,
    {},
  );
  const deductibleItems = txOutcome.items.filter((it) => it.hasRealCatalogSku);

  // ==========================================================================
  // Post-TX 1: Idempotent Real Warehouse Stock Deduction & Restock on Cancel
  // ==========================================================================
  if (
    ACTIVE_STOCK_DEDUCTION_STATUSES.has(effectiveStatus) &&
    currentMeta.stockDeducted !== true &&
    deductibleItems.length > 0 &&
    upstream &&
    typeof upstream.reserveStock === 'function' &&
    typeof upstream.commitReservation === 'function'
  ) {
    const claimRes = await db.query<{ id: string }>(
      `UPDATE orders
       SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || '{"stockDeductInFlight":true}'::jsonb
       WHERE id = $1
         AND COALESCE((external_metadata_jsonb->>'stockDeducted')::boolean, FALSE) = FALSE
         AND COALESCE((external_metadata_jsonb->>'stockDeductInFlight')::boolean, FALSE) = FALSE
       RETURNING id`,
      [savedOrder.id],
    );

    if (claimRes.rows.length > 0) {
      const preferredWh =
        typeof currentMeta.stockWarehouseCode === 'string' && currentMeta.stockWarehouseCode.trim()
          ? currentMeta.stockWarehouseCode.trim().toUpperCase()
          : 'HN_ATELIER';
      try {
        const groupedBySku = new Map<string, number>();
        for (const line of deductibleItems) {
          groupedBySku.set(line.skuId, (groupedBySku.get(line.skuId) ?? 0) + line.qty);
        }
        const reserveItems = Array.from(groupedBySku.entries()).map(([skuId, qty]) => ({
          skuId,
          qty,
        }));

        const reservation = await upstream.reserveStock(
          {
            referenceId: savedOrder.id,
            reservationType: 'CHECKOUT',
            items: reserveItems,
            preferredWarehouseCode: preferredWh,
            ttlSeconds: 3600,
            idempotencyKey: `ext-stock-reserve:${savedOrder.id}`,
          },
          trace,
        );
        await upstream.commitReservation(savedOrder.id, reservation.reservationId, trace);

        const resItems = (
          reservation as unknown as {
            items?: Array<{ skuId?: string; warehouseCode?: string }>;
          }
        ).items;
        const resolvedWarehouseCode =
          resItems?.find((ri) => typeof ri.warehouseCode === 'string' && ri.warehouseCode.trim())
            ?.warehouseCode?.trim()
            .toUpperCase() || preferredWh;

        let stockOutboundShipped = false;
        if (
          OUTBOUND_SHIPPED_ORDER_STATUSES.has(String(savedOrder.status)) &&
          typeof upstream.outboundShip === 'function'
        ) {
          const outboundRes = await upstream.outboundShip(
            {
              orderId: savedOrder.id,
              orderCode: savedOrder.order_code,
              warehouseCode: resolvedWarehouseCode,
              idempotencyKey: `ext-outbound-ship:${savedOrder.id}`,
              items: deductibleItems.map((line) => ({
                skuId: line.skuId,
                qty: line.qty,
                orderItemId: line.orderItemId,
                warehouseCode: resolvedWarehouseCode,
              })),
            },
            trace,
          );
          stockOutboundShipped = true;
          if (outboundRes?.items && outboundRes.items.length > 0) {
            await batchFreezeOrderItemCogs(
              db,
              outboundRes.items
                .filter((si) => Boolean(si.orderItemId))
                .map((si) => ({
                  id: si.orderItemId!,
                  unitCost: si.unitCostSnapshotVnd ?? null,
                  cogsTotal: si.cogsTotalVnd ?? null,
                  batchCode: si.consumedLots?.[0]?.batchCode ?? null,
                  warehouseCode: si.warehouseCode ?? resolvedWarehouseCode,
                })),
            );
          }
        }

        await batchAssignOrderItemWarehouses(
          db,
          deductibleItems.map((line) => ({
            id: line.orderItemId,
            warehouseCode: resolvedWarehouseCode,
          })),
        );

        const deductedPatch = {
          stockDeducted: true,
          stockDeductInFlight: false,
          stockDeductedAt: new Date().toISOString(),
          stockWarehouseCode: resolvedWarehouseCode,
          stockReservationId: reservation.reservationId,
          stockOutboundShipped,
        };
        await db.query(
          `UPDATE orders
           SET reservation_id = COALESCE(reservation_id, $2),
               external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || $3::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [savedOrder.id, reservation.reservationId, JSON.stringify(deductedPatch)],
        );
      } catch (err: unknown) {
        const errPatch = {
          stockDeductInFlight: false,
          stockDeductionError: err instanceof Error ? err.message.slice(0, 240) : 'STOCK_DEDUCT_FAILED',
        };
        await db.query(
          `UPDATE orders
           SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || $2::jsonb
           WHERE id = $1`,
          [savedOrder.id, JSON.stringify(errPatch)],
        );
      }
    }
  } else if (
    currentMeta.stockDeducted === true &&
    currentMeta.stockOutboundShipped !== true &&
    OUTBOUND_SHIPPED_ORDER_STATUSES.has(String(savedOrder.status)) &&
    deductibleItems.length > 0 &&
    upstream &&
    typeof upstream.outboundShip === 'function'
  ) {
    const stockWarehouseCode =
      typeof currentMeta.stockWarehouseCode === 'string' && currentMeta.stockWarehouseCode.trim()
        ? currentMeta.stockWarehouseCode.trim().toUpperCase()
        : 'HN_ATELIER';
    try {
      const outboundRes = await upstream.outboundShip(
        {
          orderId: savedOrder.id,
          orderCode: savedOrder.order_code,
          warehouseCode: stockWarehouseCode,
          idempotencyKey: `ext-outbound-ship:${savedOrder.id}`,
          items: deductibleItems.map((line) => ({
            skuId: line.skuId,
            qty: line.qty,
            orderItemId: line.orderItemId,
            warehouseCode: stockWarehouseCode,
          })),
        },
        trace,
      );
      if (outboundRes?.items && outboundRes.items.length > 0) {
        await batchFreezeOrderItemCogs(
          db,
          outboundRes.items
            .filter((si) => Boolean(si.orderItemId))
            .map((si) => ({
              id: si.orderItemId!,
              unitCost: si.unitCostSnapshotVnd ?? null,
              cogsTotal: si.cogsTotalVnd ?? null,
              batchCode: si.consumedLots?.[0]?.batchCode ?? null,
              warehouseCode: si.warehouseCode ?? stockWarehouseCode,
            })),
        );
      }
      await db.query(
        `UPDATE orders
         SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || '{"stockOutboundShipped":true}'::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [savedOrder.id],
      );
    } catch {
      // Outbound-ship reconciliation remains safe for subsequent webhook replay
    }
  } else if (
    String(savedOrder.status) === OrderStatus.CANCELLED &&
    currentMeta.stockDeducted === true &&
    currentMeta.stockRestored !== true &&
    deductibleItems.length > 0 &&
    upstream
  ) {
    const restoreClaimRes = await db.query<{ id: string }>(
      `UPDATE orders
       SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || '{"stockRestoreInFlight":true}'::jsonb
       WHERE id = $1
         AND COALESCE((external_metadata_jsonb->>'stockDeducted')::boolean, FALSE) = TRUE
         AND COALESCE((external_metadata_jsonb->>'stockRestored')::boolean, FALSE) = FALSE
         AND COALESCE((external_metadata_jsonb->>'stockRestoreInFlight')::boolean, FALSE) = FALSE
       RETURNING id`,
      [savedOrder.id],
    );

    if (restoreClaimRes.rows.length > 0) {
      const stockWarehouseCode =
        typeof currentMeta.stockWarehouseCode === 'string' && currentMeta.stockWarehouseCode.trim()
          ? currentMeta.stockWarehouseCode.trim().toUpperCase()
          : 'HN_ATELIER';
      const stockReservationId =
        typeof currentMeta.stockReservationId === 'string' && currentMeta.stockReservationId.trim()
          ? currentMeta.stockReservationId.trim()
          : savedOrder.reservation_id;
      try {
        if (currentMeta.stockOutboundShipped !== true) {
          const released = await upstream.releaseReservationNonFatal(
            savedOrder.id,
            'CANCEL_RELEASE',
            stockReservationId,
            trace,
          );
          // No clear answer: the release may have happened, so wait for the platform's next message instead of restocking.
          if (!released) throw new Error('STOCK_RELEASE_UNCONFIRMED');
        } else if (typeof upstream.rmaRestock === 'function') {
          for (const line of deductibleItems) {
            await upstream.rmaRestock(
              {
                rmaId: `ext-cancel:${savedOrder.id}`,
                orderId: savedOrder.id,
                skuId: line.skuId,
                qty: line.qty,
                restockable: true,
                warehouseCode: stockWarehouseCode,
                ...(line.unitCostVnd !== null ? { unitCostSnapshotVnd: line.unitCostVnd } : {}),
                referenceId: `ext-cancel:${savedOrder.order_code}:${line.orderItemId}`,
                note: `Hoàn nhập tồn kho tự động khi đơn sàn ${savedOrder.order_code} (${normalizedChannel}) hủy`,
              },
              trace,
            );
          }
        }

        const restoredPatch = {
          stockRestored: true,
          stockRestoreInFlight: false,
          stockRestoredAt: new Date().toISOString(),
        };
        await db.query(
          `UPDATE orders
           SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [savedOrder.id, JSON.stringify(restoredPatch)],
        );
      } catch (err: unknown) {
        const errPatch = {
          stockRestoreInFlight: false,
          stockRestoreError: err instanceof Error ? err.message.slice(0, 240) : 'STOCK_RESTORE_FAILED',
        };
        await db.query(
          `UPDATE orders
           SET external_metadata_jsonb = COALESCE(external_metadata_jsonb, '{}'::jsonb) || $2::jsonb
           WHERE id = $1`,
          [savedOrder.id, JSON.stringify(errPatch)],
        );
      }
    }
  }

  // ==========================================================================
  // Post-TX 2: Per-Item KOL Attribution Forwarding (record / delivered / cancel)
  // ==========================================================================
  const effectiveAffiliateCode =
    resolvedAffiliateCode ??
    (typeof savedOrder.affiliate_code === 'string' && savedOrder.affiliate_code.trim()
      ? savedOrder.affiliate_code.trim().toUpperCase()
      : null);
  const effectiveCreatorHandle =
    externalCreatorHandle ??
    (typeof savedOrder.external_creator_handle === 'string' &&
    savedOrder.external_creator_handle.trim()
      ? savedOrder.external_creator_handle.trim()
      : null);
  const effectiveVoucherCode =
    normalizedVoucherCode ??
    (typeof savedOrder.voucher_code === 'string' && savedOrder.voucher_code.trim()
      ? savedOrder.voucher_code.trim().toUpperCase()
      : null);

  const hasKolAttributionSignal = Boolean(
    effectiveAffiliateCode || effectiveCreatorHandle || effectiveVoucherCode,
  );

  if (hasKolAttributionSignal && upstream) {
    const savedShippingAddr = parseJsonValue<ShippingAddressSnapshot | null>(
      savedOrder.shipping_address_jsonb,
      null,
    );
    const buyerFingerprint = computeOrderBuyerFingerprint({
      customerPhone: savedOrder.customer_phone ?? customerPhone,
      shippingPhone: savedShippingAddr?.phone ?? input.shippingAddress?.phone ?? null,
      externalBuyerHash: savedOrder.external_buyer_hash ?? normalizedBuyerHash,
      shippingAddress: savedShippingAddr ?? input.shippingAddress ?? null,
      customerId: savedOrder.user_id ?? validUserId,
    });

    if (String(savedOrder.status) === OrderStatus.CANCELLED) {
      if (typeof upstream.cancelAffiliateOrderNonFatal === 'function') {
        await upstream.cancelAffiliateOrderNonFatal(
          {
            orderId: savedOrder.id,
            orderCode: savedOrder.order_code,
            reason: `EXTERNAL_ORDER_CANCELLED:${normalizedChannel}`,
          },
          trace,
        );
      }
    } else {
      const attributionSource: 'REF_LINK' | 'VOUCHER' | 'MARKETPLACE_CREATOR' =
        resolvedFromVoucher || (!effectiveAffiliateCode && effectiveVoucherCode)
          ? 'VOUCHER'
          : !effectiveAffiliateCode && effectiveCreatorHandle
            ? 'MARKETPLACE_CREATOR'
            : 'REF_LINK';

      await invokeRecordAffiliateOrderNonFatal(
        upstream,
        {
          orderId: savedOrder.id,
          orderCode: savedOrder.order_code,
          orderChannel: normalizedChannel,
          ...(effectiveAffiliateCode ? { affiliateCode: effectiveAffiliateCode } : {}),
          externalCreatorHandle: effectiveCreatorHandle,
          voucherCode: effectiveVoucherCode,
          ...(resolvedCampaignId ? { campaignId: resolvedCampaignId } : {}),
          attributionSource,
          customerId: savedOrder.user_id ?? validUserId,
          buyerFingerprint,
          netOrderBasisVnd: Math.max(
            0,
            Math.round(
              Number(savedOrder.subtotal_vnd ?? input.subtotalVnd) -
                Number(savedOrder.voucher_discount_vnd ?? input.voucherDiscountVnd),
            ),
          ),
          items: txOutcome.items.map((it) => ({
            orderItemId: it.orderItemId,
            productId: it.productId,
            skuId: it.skuId,
            skuCode: it.skuCode,
            productName: it.productName,
            qty: it.qty,
            unitPriceVnd: it.unitPriceVnd,
          })),
        },
        trace,
      );

      if (
        (String(savedOrder.status) === OrderStatus.DELIVERED ||
          String(savedOrder.status) === OrderStatus.COMPLETED) &&
        typeof upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
      ) {
        const effectiveDeliveredIso =
          deliveredAtIso ??
          (savedOrder.delivered_at
            ? new Date(savedOrder.delivered_at).toISOString()
            : mirroredAt);
        await upstream.notifyAffiliateOrderDeliveredNonFatal(
          {
            orderId: savedOrder.id,
            orderCode: savedOrder.order_code,
            deliveredAt: effectiveDeliveredIso,
          },
          trace,
        );
      }
    }
  }

  const toIsoOrNull = (v: string | Date | null | undefined): string | null => {
    if (!v) return null;
    if (v instanceof Date) return v.toISOString();
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };

  const finalPlatformFeeVnd = Math.max(
    0,
    Math.round(Number(savedOrder.platform_fee_vnd ?? platformFeeVnd)),
  );

  return MirroredExternalOrderSummarySchema.parse({
    orderId: savedOrder.id,
    orderCode: savedOrder.order_code,
    orderChannel: normalizedChannel,
    externalOrderSn: savedOrder.external_order_sn ?? normalizedExternalSn,
    status: savedOrder.status as OrderStatus,
    grandTotalVnd: Math.max(0, Number(savedOrder.grand_total_vnd ?? input.grandTotalVnd)),
    platformFeeVnd: finalPlatformFeeVnd,
    externalCreatorHandle: effectiveCreatorHandle,
    affiliateCode: effectiveAffiliateCode,
    paidAt: toIsoOrNull(savedOrder.paid_at),
    deliveredAt: toIsoOrNull(savedOrder.delivered_at),
    itemCount: txOutcome.itemCount,
    mirroredAt,
    wasCreated: txOutcome.wasCreated,
  });
}

export const syncExternalMarketplaceOrder = mirrorExternalOrderEngine;

export async function lookupInternalOrdersByExternalSnEngine(
  ctx: Pick<OrderRmaEngineContext, 'db' | 'hydrateOrders'>,
  rawQuery: {
    externalOrderSn?: string;
    orderChannel?: string;
    externalBuyerHash?: string;
    userId?: string;
    limit?: number;
  },
): Promise<{
  matched: boolean;
  order: ExtendedOrderDTO | null;
  orders: ExtendedOrderDTO[];
}> {
  const cleanedSn = (rawQuery.externalOrderSn ?? '').trim().replace(/^#+/, '').trim();
  const cleanedBuyerHash = (rawQuery.externalBuyerHash ?? '').trim();
  const cleanedUserId = (rawQuery.userId ?? '').trim();
  const rawChannel = (rawQuery.orderChannel ?? '').trim();

  if (!cleanedSn && !cleanedBuyerHash && !cleanedUserId) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Cần cung cấp ít nhất một tiêu chí tra cứu: externalOrderSn, externalBuyerHash hoặc userId.',
    );
  }

  if (cleanedUserId && !cleanedSn && !cleanedBuyerHash && !UUID_REGEX.test(cleanedUserId)) {
    return { matched: false, order: null, orders: [] };
  }

  const clauses: string[] = [];
  const params: unknown[] = [];

  let normalizedChannelFilter: string | null = null;
  if (rawChannel && rawChannel.toUpperCase() !== 'ALL') {
    const normOmni = normalizeOmnichannelPlatform(rawChannel);
    normalizedChannelFilter =
      (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(normOmni) &&
      rawChannel.toUpperCase() !== 'STOREFRONT' &&
      rawChannel.toUpperCase() !== 'WEB_STOREFRONT'
        ? normOmni
        : rawChannel.toUpperCase();
  }

  let primarySnParamIdx: number | null = null;
  if (cleanedSn) {
    params.push(cleanedSn);
    primarySnParamIdx = params.length;
    const prefixMatch = /^(SHP|TTS|ZLO|ZOA|FBM)-(.+)$/i.exec(cleanedSn);
    if (prefixMatch && prefixMatch[2]?.trim()) {
      params.push(prefixMatch[2].trim());
      const tailIdx = params.length;
      clauses.push(
        `(UPPER(external_order_sn) = UPPER($${primarySnParamIdx}) OR UPPER(order_code) = UPPER($${primarySnParamIdx}) OR UPPER(external_order_sn) = UPPER($${tailIdx}))`,
      );
    } else {
      clauses.push(
        `(UPPER(external_order_sn) = UPPER($${primarySnParamIdx}) OR UPPER(order_code) = UPPER($${primarySnParamIdx}))`,
      );
    }
  }

  if (normalizedChannelFilter) {
    params.push(normalizedChannelFilter);
    clauses.push(`UPPER(order_channel) = $${params.length}`);
  }

  if (cleanedBuyerHash) {
    params.push(cleanedBuyerHash);
    clauses.push(`external_buyer_hash = $${params.length}`);
  }

  if (cleanedUserId && UUID_REGEX.test(cleanedUserId)) {
    params.push(cleanedUserId);
    clauses.push(`user_id = $${params.length}::uuid`);
  }

  const limit = Math.min(50, Math.max(1, rawQuery.limit ?? 10));
  params.push(limit);

  const orderByPriority =
    primarySnParamIdx !== null
      ? `CASE
           WHEN UPPER(external_order_sn) = UPPER($${primarySnParamIdx}) THEN 0
           WHEN UPPER(order_code) = UPPER($${primarySnParamIdx}) THEN 1
           ELSE 2
         END, `
      : '';

  const res = await ctx.db.query<OrderRow>(
    `SELECT *
     FROM orders
     WHERE ${clauses.join(' AND ')}
     ORDER BY ${orderByPriority}created_at DESC
     LIMIT $${params.length}`,
    params,
  );

  const orders = await ctx.hydrateOrders(res.rows);
  return {
    matched: orders.length > 0,
    order: orders[0] ?? null,
    orders,
  };
}
