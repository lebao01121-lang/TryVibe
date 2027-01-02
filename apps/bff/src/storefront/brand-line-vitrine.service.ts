import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  asRecord,
  BrandDtoSchema,
  BrandProductLineDtoSchema,
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  createApiErrorResponse,
  ErrorCode,
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HeroCarouselSlideDtoSchema,
  HeroTargetScope,
  normalizeHeroDisplayMode,
  ProductLineMerchandisingProductItemSchema,
  ProductLineMerchandisingReadinessDtoSchema,
  PromotedBrandLineDtoSchema,
  PromotedBrandLineItemSchema,
  resolveCanonicalYaMeLineSlug,
  Role,
  ShowcasePromotedProductDtoSchema,
  TrendingShowcaseItemDtoSchema,
  type BrandDto,
  type BrandProductLineDto,
  type HeroCarouselSlideDto,
  type ProductLineMerchandisingColorSwatch,
  type ProductLineMerchandisingProductItem,
  type ProductLineMerchandisingReadinessDto,
  type PromotedBrandLineDto,
  type PromotedBrandLineItem,
  type ShowcasePromotedProductDto,
  type TrendingShowcaseItemDto,
  type TryOnGarmentCategory,
} from '@atelier/contracts';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const INVENTORY_BATCH_CHUNK_SIZE = 200;
const MAX_PROMOTED_FILMSTRIP_ITEMS = 12;
const MAX_HOME_STAGE_DOWNGRADE_ATTEMPTS = 3;

export const PRODUCT_LINE_LICENSE_EXPIRED_CODE = 'PRODUCT_LINE_LICENSE_EXPIRED' as const;

export interface ReadinessBaseSkuItem {
  id: string;
  skuCode?: string;
  sizeCode: string;
  basePriceVnd: number;
  salePriceVnd: number;
  inStock: boolean;
  isReturnable?: boolean;
}

export interface ReadinessBaseVariantItem {
  id: string;
  colorName: string;
  colorHex: string;
  lookbookMainUrl?: string | null;
  tryonFlatPreviewUrl?: string | null;
  rackFrontUrl?: string | null;
  skus: ReadinessBaseSkuItem[];
}

export interface ReadinessBaseProductItem {
  productId: string;
  slug: string;
  name: string;
  subtitle?: string | null;
  minPriceVnd: number;
  salePriceVnd?: number | null;
  primaryImageUrl?: string | null;
  tryonFlatAssetUrl?: string | null;
  colorSwatches?: Array<{
    variantId?: string;
    colorName: string;
    colorHex: string;
  }>;
  availableQty?: number;
  inStock?: boolean;
  inStockSizes?: string[];
  defaultSkuId?: string | null;
  defaultVariantId?: string | null;
  isTryonEnabled?: boolean;
  tryonGarmentCategory?: TryOnGarmentCategory | null;
  skuIds?: string[];
  variants?: ReadinessBaseVariantItem[];
}

export interface ReadinessBasePayload {
  brand: BrandDto;
  line: BrandProductLineDto;
  canonicalUrl?: string;
  publishedCount?: number;
  inStockCount?: number;
  tryonEnabledCount?: number;
  copyrightStatus?: CopyrightReadinessStatus;
  licenseId?: string | null;
  ngayHetHan?: string | null;
  expiresAt?: string | null;
  daysUntilExpiry?: number | null;
  canPublishOnHero?: boolean;
  warnings?: string[];
  products?: ReadinessBaseProductItem[];
}

export interface ReadinessBaseFetchResult {
  ok: boolean;
  status: number;
  data: ReadinessBasePayload | null;
  upstream: ProxyResponseResult;
}

export interface FlashSaleOverlay {
  flashPriceVnd: number;
  flashSaleItemId: string | null;
  flashSaleId: string | null;
  skuId: string | null;
  skuCode: string | null;
  productId: string | null;
  endsAt: string | null;
  remainingQuota: number;
}

export interface FlashSaleOverlayMaps {
  bySkuId: Map<string, FlashSaleOverlay>;
  bySkuCode: Map<string, FlashSaleOverlay>;
  byProductId: Map<string, FlashSaleOverlay>;
  byProductWide: Map<string, FlashSaleOverlay>;
}

export type HeroSlotBrandLineValidationResult =
  | {
      blocked: false;
      normalizedBody: Record<string, unknown>;
      canonicalUrl?: string;
    }
  | {
      blocked: true;
      status: number;
      body: unknown;
    };


function toSafeNonNegInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

function toOptionalPositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

function toOptionalNonNegNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function extractList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rec = asRecord(body);
  if (!rec) return [];
  const root = rec.data !== undefined ? rec.data : rec;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rootObj = asRecord(root);
  if (rootObj) {
    const candidate =
      rootObj.list ?? rootObj.items ?? rootObj.products ?? rootObj.events ?? rootObj.flashSales;
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> =>
        Boolean(asRecord(item)),
      );
    }
  }
  return [];
}

function normalizeCanonicalUrl(brandSlug: string, lineSlug: string): string {
  return `/thuong-hieu/${brandSlug.trim()}/${lineSlug.trim()}`;
}

function normalizeColorSwatches(
  rawSwatches: unknown,
  variants?: readonly ReadinessBaseVariantItem[],
): ProductLineMerchandisingColorSwatch[] {
  const source = Array.isArray(rawSwatches) && rawSwatches.length > 0 ? rawSwatches : variants ?? [];
  const result: ProductLineMerchandisingColorSwatch[] = [];
  const seen = new Set<string>();

  for (const entry of source) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const colorName = toNonEmptyString(rec.colorName);
    const colorHexRaw = toNonEmptyString(rec.colorHex) ?? '#1C1410';
    if (!colorName) continue;
    const variantId = toNonEmptyString(rec.variantId) ?? toNonEmptyString(rec.id) ?? undefined;
    const dedupeKey = `${variantId ?? ''}|${colorName}|${colorHexRaw}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const colorHex = colorHexRaw.length >= 4 && colorHexRaw.length <= 16 ? colorHexRaw : '#1C1410';
    result.push({
      ...(variantId ? { variantId } : {}),
      colorName,
      colorHex,
    });
  }

  return result;
}

function parseReadinessBaseData(body: unknown): ReadinessBasePayload | null {
  const cleaned = stripStorefrontSensitiveFields(body);
  const root = asRecord(cleaned);
  if (!root) return null;
  const data = asRecord(root.data) ?? root;
  const brand = asRecord(data.brand);
  const line = asRecord(data.line);
  if (!brand || !line) {
    return null;
  }
  return data as unknown as ReadinessBasePayload;
}

@Injectable()
export class BrandLineVitrineService {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private buildInternalHeaders(correlationId?: string): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
    };
  }

  public evaluateEffectiveCopyright(
    base: ReadinessBasePayload,
    nowMs = Date.now(),
  ): {
    copyrightStatus: CopyrightReadinessStatus;
    licenseId: string | null;
    ngayHetHan: string | null;
    daysUntilExpiry: number | null;
    isExpired: boolean;
  } {
    const licenseId =
      toNonEmptyString(base.licenseId) ?? toNonEmptyString(base.line?.licenseId) ?? null;
    const ngayHetHan =
      toNonEmptyString(base.ngayHetHan) ??
      toNonEmptyString(base.expiresAt) ??
      toNonEmptyString(base.line?.ngayHetHan) ??
      toNonEmptyString(base.line?.licenseExpiresAt) ??
      null;

    const expiryMs = ngayHetHan ? Date.parse(ngayHetHan) : Number.NaN;
    const computedDaysUntilExpiry = Number.isFinite(expiryMs)
      ? Math.floor((expiryMs - nowMs) / MS_PER_DAY)
      : typeof base.daysUntilExpiry === 'number' && Number.isFinite(base.daysUntilExpiry)
        ? Math.floor(base.daysUntilExpiry)
        : null;

    const rawStatus = base.copyrightStatus ?? base.line?.copyrightStatus;
    const expiredByDate = Number.isFinite(expiryMs) && expiryMs < nowMs;
    const isExpired =
      rawStatus === CopyrightReadinessStatus.EXPIRED || expiredByDate;

    let copyrightStatus: CopyrightReadinessStatus;
    if (isExpired) {
      copyrightStatus = CopyrightReadinessStatus.EXPIRED;
    } else if (
      rawStatus === CopyrightReadinessStatus.VALID ||
      rawStatus === CopyrightReadinessStatus.IN_HOUSE_EXEMPT ||
      rawStatus === CopyrightReadinessStatus.EXPIRING_SOON
    ) {
      copyrightStatus = rawStatus;
    } else if (base.brand?.brandType === BrandType.IN_HOUSE_ATELIER && !licenseId) {
      copyrightStatus = CopyrightReadinessStatus.IN_HOUSE_EXEMPT;
    } else {
      copyrightStatus = CopyrightReadinessStatus.VALID;
    }

    return {
      copyrightStatus,
      licenseId,
      ngayHetHan,
      daysUntilExpiry: computedDaysUntilExpiry,
      isExpired,
    };
  }

  public async fetchReadinessBase(
    lineId: string,
    correlationId?: string,
  ): Promise<ReadinessBaseFetchResult> {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/product-lines/${encodeURIComponent(lineId)}/readiness-base`,
      correlationId,
      timeoutMs: 5000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    const data = upstream.ok ? parseReadinessBaseData(upstream.body) : null;
    return {
      ok: upstream.ok,
      status: upstream.status,
      data,
      upstream,
    };
  }

  public async fetchInventoryAvailabilityMap(
    skuIds: readonly string[],
    correlationId?: string,
  ): Promise<Map<string, number>> {
    const liveStockBySkuId = new Map<string, number>();
    const uniqueSkuIds = Array.from(
      new Set(skuIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (uniqueSkuIds.length === 0) {
      return liveStockBySkuId;
    }

    const internalHeaders = this.buildInternalHeaders(correlationId);
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueSkuIds.length; i += INVENTORY_BATCH_CHUNK_SIZE) {
      chunks.push(uniqueSkuIds.slice(i, i + INVENTORY_BATCH_CHUNK_SIZE));
    }

    const responses = await Promise.all(
      chunks.map((chunk) =>
        this.proxy
          .request({
            method: 'POST',
            url: `${this.config.inventoryServiceUrl}/v1/inventory/availability/batch`,
            body: { skuIds: chunk },
            correlationId,
            timeoutMs: 3500,
            extraHeaders: internalHeaders,
          })
          .catch(() => null),
      ),
    );

    for (const invRes of responses) {
      if (!invRes?.ok) continue;
      this.ingestInventoryResponse(invRes.body, liveStockBySkuId);
    }

    return liveStockBySkuId;
  }

  private ingestInventoryResponse(
    rawBody: unknown,
    target: Map<string, number>,
  ): void {
    const root = asRecord(rawBody);
    const data = root && root.data !== undefined ? root.data : rawBody;

    const ingestRows = (rows: unknown[]): number => {
      let ingested = 0;
      for (const rawRow of rows) {
        const row = asRecord(rawRow);
        if (!row) continue;
        const sid = toNonEmptyString(row.skuId ?? row.sku_id ?? row.id);
        if (!sid) continue;
        const qty = toSafeNonNegInt(
          row.availableQty ?? row.available_qty ?? row.available ?? row.totalAvailable,
          0,
        );
        target.set(sid, qty);
        ingested += 1;
      }
      return ingested;
    };

    const ingestRecordMap = (record: Record<string, unknown>): number => {
      let ingested = 0;
      for (const [sid, val] of Object.entries(record)) {
        const trimmedSid = sid.trim();
        if (!trimmedSid) continue;
        if (typeof val === 'number' && Number.isFinite(val)) {
          target.set(trimmedSid, Math.max(0, Math.round(val)));
          ingested += 1;
        } else {
          const vRec = asRecord(val);
          if (vRec) {
            const rawQty =
              vRec.availableQty ?? vRec.available_qty ?? vRec.available ?? vRec.totalAvailable;
            if (rawQty !== undefined && rawQty !== null) {
              target.set(trimmedSid, toSafeNonNegInt(rawQty, 0));
              ingested += 1;
            }
          }
        }
      }
      return ingested;
    };

    if (Array.isArray(data)) {
      ingestRows(data);
      return;
    }

    const dataObj = asRecord(data);
    if (!dataObj) return;

    let ingested = 0;
    if (Array.isArray(dataObj.list)) {
      ingested += ingestRows(dataObj.list);
    }
    if (Array.isArray(dataObj.items)) {
      ingested += ingestRows(dataObj.items);
    } else {
      const itemsRec = asRecord(dataObj.items);
      if (itemsRec) {
        ingested += ingestRecordMap(itemsRec);
      }
    }

    if (ingested === 0) {
      ingestRecordMap(dataObj);
    }
  }

  public async fetchActiveFlashSaleOverlays(
    correlationId?: string,
  ): Promise<FlashSaleOverlayMaps> {
    const bySkuId = new Map<string, FlashSaleOverlay>();
    const bySkuCode = new Map<string, FlashSaleOverlay>();
    const byProductId = new Map<string, FlashSaleOverlay>();
    const byProductWide = new Map<string, FlashSaleOverlay>();

    const flashSalesRes = await this.proxy
      .request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales/active`,
        correlationId,
        timeoutMs: 3000,
        disableRetry: true,
        extraHeaders: this.buildInternalHeaders(correlationId),
      })
      .catch(() => null);

    if (!flashSalesRes?.ok) {
      return { bySkuId, bySkuCode, byProductId, byProductWide };
    }

    const nowMs = Date.now();
    const events = extractList(flashSalesRes.body);

    const recordOverlay = (
      item: Record<string, unknown>,
      parentEventId: string | null,
      parentStartsAt: string | null,
      parentEndsAt: string | null,
    ) => {
      if (item.isActive === false || item.is_active === false) {
        return;
      }
      if (item.status !== undefined && item.status !== null) {
        const itemStatus = String(item.status).trim().toUpperCase();
        if (itemStatus && itemStatus !== 'ACTIVE') {
          return;
        }
      }

      const itemStartsAt =
        toNonEmptyString(item.startsAt ?? item.starts_at) ?? parentStartsAt;
      const itemEndsAt =
        toNonEmptyString(item.endsAt ?? item.ends_at) ?? parentEndsAt;
      const itemStartsMs = itemStartsAt ? Date.parse(itemStartsAt) : Number.NaN;
      const itemEndsMs = itemEndsAt ? Date.parse(itemEndsAt) : Number.NaN;
      if (Number.isFinite(itemStartsMs) && itemStartsMs > nowMs) return;
      if (Number.isFinite(itemEndsMs) && itemEndsMs <= nowMs) return;

      const flashPriceVnd = toOptionalPositiveInt(
        item.flashPriceVnd ?? item.flash_price_vnd ?? item.salePriceVnd,
      );
      if (!flashPriceVnd) return;

      const hasQuota =
        item.flashQuota !== undefined || item.flash_quota !== undefined;
      const hasRemaining =
        item.remainingQuota !== undefined || item.remaining_quota !== undefined;
      const quota = toSafeNonNegInt(item.flashQuota ?? item.flash_quota, 0);
      const sold = toSafeNonNegInt(item.flashSold ?? item.flash_sold, 0);
      if (hasQuota && (quota <= 0 || sold >= quota)) {
        return;
      }

      const computedRemaining = hasQuota ? Math.max(0, quota - sold) : null;
      const explicitRemaining = hasRemaining
        ? toSafeNonNegInt(item.remainingQuota ?? item.remaining_quota, 0)
        : null;
      const remaining =
        explicitRemaining !== null && computedRemaining !== null
          ? Math.min(explicitRemaining, computedRemaining)
          : explicitRemaining !== null
            ? explicitRemaining
            : computedRemaining !== null
              ? computedRemaining
              : 0;
      if ((hasQuota || hasRemaining) && remaining <= 0) {
        return;
      }

      const skuId = toNonEmptyString(item.skuId ?? item.sku_id);
      const skuCode =
        toNonEmptyString(item.skuCode ?? item.sku_code)?.toUpperCase() ?? null;
      const productId = toNonEmptyString(item.productId ?? item.product_id);
      const flashSaleItemId =
        toNonEmptyString(
          item.flashSaleItemId ?? item.flash_sale_item_id ?? item.id,
        ) ?? null;
      const flashSaleId =
        toNonEmptyString(
          item.flashSaleId ?? item.flash_sale_id ?? parentEventId,
        ) ?? null;

      const overlay: FlashSaleOverlay = {
        flashPriceVnd,
        flashSaleItemId,
        flashSaleId,
        skuId,
        skuCode,
        productId,
        endsAt: itemEndsAt,
        remainingQuota: remaining,
      };

      if (skuId) {
        const prev = bySkuId.get(skuId);
        if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
          bySkuId.set(skuId, overlay);
        }
      }
      if (skuCode) {
        const prev = bySkuCode.get(skuCode);
        if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
          bySkuCode.set(skuCode, overlay);
        }
      }
      if (productId) {
        const prev = byProductId.get(productId);
        if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
          byProductId.set(productId, overlay);
        }
        if (!skuId && !skuCode) {
          const prevWide = byProductWide.get(productId);
          if (!prevWide || overlay.flashPriceVnd < prevWide.flashPriceVnd) {
            byProductWide.set(productId, overlay);
          }
        }
      }
    };

    for (const ev of events) {
      const evStatus = String(ev.status ?? 'ACTIVE').trim().toUpperCase();
      if (evStatus !== 'ACTIVE') continue;

      const evStartsAt = toNonEmptyString(ev.startsAt ?? ev.starts_at);
      const evEndsAt = toNonEmptyString(ev.endsAt ?? ev.ends_at);
      const startsMs = evStartsAt ? Date.parse(evStartsAt) : Number.NaN;
      const endsMs = evEndsAt ? Date.parse(evEndsAt) : Number.NaN;
      if (Number.isFinite(startsMs) && startsMs > nowMs) continue;
      if (Number.isFinite(endsMs) && endsMs <= nowMs) continue;

      const evId = toNonEmptyString(ev.id ?? ev.flashSaleId ?? ev.flash_sale_id);
      if (Array.isArray(ev.items)) {
        for (const rawItem of ev.items) {
          const item = asRecord(rawItem);
          if (item) {
            recordOverlay(item, evId, evStartsAt, evEndsAt);
          }
        }
      } else if (ev.flashPriceVnd !== undefined || ev.flash_price_vnd !== undefined) {
        recordOverlay(ev, evId, evStartsAt, evEndsAt);
      }
    }

    return { bySkuId, bySkuCode, byProductId, byProductWide };
  }

  private resolveFlashOverlayForSku(
    flashMaps: FlashSaleOverlayMaps,
    skuId?: string | null,
    skuCode?: string | null,
    productId?: string | null,
  ): FlashSaleOverlay | null {
    const candidates: FlashSaleOverlay[] = [];
    if (skuId) {
      const hit = flashMaps.bySkuId.get(skuId);
      if (hit) candidates.push(hit);
    }
    if (skuCode) {
      const hit = flashMaps.bySkuCode.get(skuCode.toUpperCase());
      if (hit) candidates.push(hit);
    }
    if (productId) {
      const hit = flashMaps.byProductId.get(productId);
      if (hit) candidates.push(hit);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.flashPriceVnd - b.flashPriceVnd);
    return candidates[0] ?? null;
  }

  public async buildMerchandisingReadiness(
    base: ReadinessBasePayload,
    correlationId?: string,
    roles: readonly Role[] = [Role.CATALOG_AI_OPERATOR],
  ): Promise<ProductLineMerchandisingReadinessDto> {
    const cleanBase = stripStorefrontSensitiveFields(base);
    const rawProducts = Array.isArray(cleanBase.products) ? cleanBase.products : [];

    // Collect all SKU IDs across the product line
    const allSkuIds: string[] = [];
    for (const product of rawProducts) {
      if (Array.isArray(product.skuIds)) {
        for (const sid of product.skuIds) {
          if (typeof sid === 'string' && sid.trim()) {
            allSkuIds.push(sid.trim());
          }
        }
      }
      if (Array.isArray(product.variants)) {
        for (const variant of product.variants) {
          if (Array.isArray(variant.skus)) {
            for (const sku of variant.skus) {
              if (typeof sku.id === 'string' && sku.id.trim()) {
                allSkuIds.push(sku.id.trim());
              }
            }
          }
        }
      }
    }

    const [liveStockBySkuId, flashMaps] = await Promise.all([
      this.fetchInventoryAvailabilityMap(allSkuIds, correlationId),
      this.fetchActiveFlashSaleOverlays(correlationId),
    ]);

    const enrichedProducts: ProductLineMerchandisingProductItem[] = rawProducts.map((product) => {
      const variants = Array.isArray(product.variants) ? product.variants : [];
      const hasVariantSkus = variants.some(
        (v) => Array.isArray(v.skus) && v.skus.length > 0,
      );

      let availableQty = 0;
      const inStockSizesSet = new Set<string>();
      let defaultSkuId: string | null = toNonEmptyString(product.defaultSkuId);
      let defaultVariantId: string | null = toNonEmptyString(product.defaultVariantId);
      let firstSkuId: string | null = null;
      let firstVariantId: string | null = null;
      let firstInStockSkuId: string | null = null;
      let firstInStockVariantId: string | null = null;
      let lowestFlashPriceVnd: number | null = null;

      if (hasVariantSkus) {
        for (const variant of variants) {
          if (!firstVariantId && toNonEmptyString(variant.id)) {
            firstVariantId = variant.id;
          }
          const skus = Array.isArray(variant.skus) ? variant.skus : [];
          for (const sku of skus) {
            const sid = toNonEmptyString(sku.id);
            if (!sid) continue;
            if (!firstSkuId) {
              firstSkuId = sid;
              firstVariantId = toNonEmptyString(variant.id) ?? firstVariantId;
            }
            // Use exact inventory availableQty when returned; only fallback to SKU inStock if missing
            const skuQty = liveStockBySkuId.has(sid)
              ? (liveStockBySkuId.get(sid) ?? 0)
              : sku.inStock
                ? 1
                : 0;
            availableQty += skuQty;

            if (skuQty > 0) {
              if (toNonEmptyString(sku.sizeCode)) {
                inStockSizesSet.add(sku.sizeCode.trim());
              }
              if (!firstInStockSkuId) {
                firstInStockSkuId = sid;
                firstInStockVariantId = toNonEmptyString(variant.id);
              }
            }

            const overlay = this.resolveFlashOverlayForSku(
              flashMaps,
              sid,
              sku.skuCode,
              product.productId,
            );
            const skuComparePrice = toSafeNonNegInt(
              sku.salePriceVnd ?? sku.basePriceVnd ?? product.minPriceVnd,
              0,
            );
            if (
              overlay &&
              (skuComparePrice === 0 || overlay.flashPriceVnd < skuComparePrice)
            ) {
              lowestFlashPriceVnd =
                lowestFlashPriceVnd === null
                  ? overlay.flashPriceVnd
                  : Math.min(lowestFlashPriceVnd, overlay.flashPriceVnd);
            }
          }
        }
        defaultSkuId = firstInStockSkuId ?? firstSkuId ?? defaultSkuId;
        defaultVariantId = firstInStockVariantId ?? firstVariantId ?? defaultVariantId;
      } else {
        const productSkuIds = Array.isArray(product.skuIds)
          ? product.skuIds.map((id) => id.trim()).filter(Boolean)
          : [];
        if (productSkuIds.length > 0) {
          let matchedAnyLive = false;
          for (const sid of productSkuIds) {
            if (liveStockBySkuId.has(sid)) {
              matchedAnyLive = true;
              availableQty += liveStockBySkuId.get(sid) ?? 0;
            } else {
              availableQty += product.inStock ? 1 : 0;
            }
            const overlay = this.resolveFlashOverlayForSku(
              flashMaps,
              sid,
              null,
              product.productId,
            );
            if (
              overlay &&
              (product.minPriceVnd === 0 || overlay.flashPriceVnd < product.minPriceVnd)
            ) {
              lowestFlashPriceVnd =
                lowestFlashPriceVnd === null
                  ? overlay.flashPriceVnd
                  : Math.min(lowestFlashPriceVnd, overlay.flashPriceVnd);
            }
          }
          if (!matchedAnyLive && typeof product.availableQty === 'number') {
            availableQty = toSafeNonNegInt(product.availableQty, 0);
          }
          if (!defaultSkuId) {
            defaultSkuId = productSkuIds[0] ?? null;
          }
        } else {
          availableQty = toSafeNonNegInt(product.availableQty, product.inStock ? 1 : 0);
          const overlay = this.resolveFlashOverlayForSku(
            flashMaps,
            null,
            null,
            product.productId,
          );
          if (
            overlay &&
            (product.minPriceVnd === 0 || overlay.flashPriceVnd < product.minPriceVnd)
          ) {
            lowestFlashPriceVnd = overlay.flashPriceVnd;
          }
        }

        if (availableQty > 0 && Array.isArray(product.inStockSizes)) {
          for (const sz of product.inStockSizes) {
            if (typeof sz === 'string' && sz.trim()) {
              inStockSizesSet.add(sz.trim());
            }
          }
        }
      }

      const inStock = availableQty > 0;
      const inStockSizes = inStock ? Array.from(inStockSizesSet) : [];
      const minPriceVnd = toSafeNonNegInt(product.minPriceVnd, 0);
      const salePriceVnd =
        product.salePriceVnd !== null && product.salePriceVnd !== undefined
          ? toSafeNonNegInt(product.salePriceVnd, 0)
          : null;

      const strictCandidate = {
        productId: product.productId,
        slug: product.slug,
        name: product.name,
        subtitle: product.subtitle ?? null,
        minPriceVnd,
        salePriceVnd,
        flashPriceVnd: lowestFlashPriceVnd,
        isFlashSale: lowestFlashPriceVnd !== null,
        primaryImageUrl: product.primaryImageUrl ?? null,
        tryonFlatAssetUrl: product.tryonFlatAssetUrl ?? null,
        colorSwatches: normalizeColorSwatches(product.colorSwatches, variants),
        availableQty,
        inStock,
        inStockSizes,
        defaultSkuId,
        defaultVariantId,
        isTryonEnabled: Boolean(product.isTryonEnabled),
        tryonGarmentCategory: product.tryonGarmentCategory ?? null,
      };

      return ProductLineMerchandisingProductItemSchema.parse(
        stripStorefrontSensitiveFields(strictCandidate),
      );
    });

    const publishedCount = enrichedProducts.length;
    const inStockCount = enrichedProducts.filter((item) => item.availableQty > 0).length;
    const tryonEnabledCount = enrichedProducts.filter((item) => item.isTryonEnabled).length;

    const brand = BrandDtoSchema.parse(stripStorefrontSensitiveFields(cleanBase.brand));
    const copyright = this.evaluateEffectiveCopyright(cleanBase);
    const canonicalUrl = normalizeCanonicalUrl(brand.slug, cleanBase.line.slug);

    const nowIso = new Date().toISOString();
    const line = BrandProductLineDtoSchema.parse(
      stripStorefrontSensitiveFields({
        ...cleanBase.line,
        code: toNonEmptyString(cleanBase.line.code) ?? cleanBase.line.slug.toUpperCase(),
        brandId: brand.id,
        brandSlug: brand.slug,
        brandName: brand.name,
        brandLogoUrl: brand.logoUrl ?? null,
        brandType: brand.brandType,
        licenseId: copyright.licenseId,
        ngayHetHan: copyright.ngayHetHan,
        licenseExpiresAt: copyright.ngayHetHan,
        copyrightStatus: copyright.copyrightStatus,
        canonicalUrl,
        publishedProductCount: publishedCount,
        inStockProductCount: inStockCount,
        tryonProductCount: tryonEnabledCount,
        createdAt: toNonEmptyString(cleanBase.line.createdAt) ?? nowIso,
        updatedAt: toNonEmptyString(cleanBase.line.updatedAt) ?? nowIso,
      }),
    );

    const warningsSet = new Set<string>();
    const rawWarnings = Array.isArray(cleanBase.warnings) ? cleanBase.warnings : [];
    for (const warning of rawWarnings) {
      if (typeof warning !== 'string' || !warning.trim()) continue;
      // Drop stale catalog-level zero-stock warning if live inventory now confirms stock > 0
      if (
        inStockCount > 0 &&
        warning.toLowerCase().includes('chưa có sản phẩm còn hàng')
      ) {
        continue;
      }
      warningsSet.add(warning.trim());
    }

    if (inStockCount === 0) {
      const hasStockWarning = Array.from(warningsSet).some(
        (w) =>
          w.toLowerCase().includes('còn hàng') ||
          w.toLowerCase().includes('tồn kho') ||
          w.toLowerCase().includes('hết hàng'),
      );
      if (!hasStockWarning) {
        warningsSet.add(
          'Chưa có sản phẩm còn tồn kho thực tế (availableQty > 0) trong dòng sản phẩm này.',
        );
      }
    }

    if (copyright.copyrightStatus === CopyrightReadinessStatus.EXPIRED) {
      const hasCopyrightWarning = Array.from(warningsSet).some(
        (w) =>
          w.toLowerCase().includes('bản quyền') ||
          w.toLowerCase().includes('hết hạn') ||
          w.toLowerCase().includes('thu hồi'),
      );
      if (!hasCopyrightWarning) {
        warningsSet.add(
          'Giấy phép bản quyền của dòng sản phẩm đã hết hạn — không thể kích hoạt trên Hero.',
        );
      }
    }

    const canPublishOnHero = Boolean(
      brand.isActive &&
        line.status === BrandProductLineStatus.ACTIVE &&
        copyright.copyrightStatus !== CopyrightReadinessStatus.EXPIRED &&
        publishedCount > 0,
    );

    const readinessCandidate = {
      brand,
      line,
      canonicalUrl,
      publishedCount,
      inStockCount,
      tryonEnabledCount,
      copyrightStatus: copyright.copyrightStatus,
      licenseId: copyright.licenseId,
      ngayHetHan: copyright.ngayHetHan,
      expiresAt: copyright.ngayHetHan,
      daysUntilExpiry: copyright.daysUntilExpiry,
      canPublishOnHero,
      warnings: Array.from(warningsSet),
      products: enrichedProducts,
    };

    const fullyStripped = redactBffLayer5Fields(
      stripStorefrontSensitiveFields(readinessCandidate),
      roles,
    );
    return ProductLineMerchandisingReadinessDtoSchema.parse(fullyStripped);
  }

  public async validateAndNormalizeHeroSlotBrandLine(
    bodyObj: Record<string, unknown>,
    correlationId?: string,
  ): Promise<HeroSlotBrandLineValidationResult> {
    const rawScope = toNonEmptyString(bodyObj.targetScope)?.toUpperCase();
    const targetProductLineId = toNonEmptyString(bodyObj.targetProductLineId);

    const appliesToBrandLine =
      Boolean(targetProductLineId) &&
      (rawScope === undefined || rawScope === HeroTargetScope.BRAND_PRODUCT_LINE);

    if (!appliesToBrandLine || !targetProductLineId) {
      return {
        blocked: false,
        normalizedBody: bodyObj,
      };
    }

    const baseRes = await this.fetchReadinessBase(targetProductLineId, correlationId);
    if (!baseRes.ok || !baseRes.data) {
      return {
        blocked: true,
        status: baseRes.status || HttpStatus.BAD_GATEWAY,
        body:
          baseRes.upstream.body ??
          createApiErrorResponse(
            ErrorCode.NOT_FOUND,
            `Không tìm thấy dòng sản phẩm "${targetProductLineId}" để gắn vào Hero Stage.`,
            { targetProductLineId },
            { correlationId, service: this.config.serviceName },
          ),
      };
    }

    const copyright = this.evaluateEffectiveCopyright(baseRes.data);
    const rawStatus = toNonEmptyString(bodyObj.status)?.toUpperCase() ?? 'SCHEDULED';
    const isActiveOrScheduled =
      rawStatus !== 'DRAFT' && rawStatus !== 'PAUSED' && rawStatus !== 'EXPIRED';

    if (copyright.isExpired && isActiveOrScheduled) {
      const lineName = baseRes.data.line?.nameVi || targetProductLineId;
      const expirySuffix = copyright.ngayHetHan
        ? ` (hạn bản quyền: ${copyright.ngayHetHan.slice(0, 10)})`
        : '';
      const message = `Không thể lưu Hero ở trạng thái ${rawStatus} cho dòng "${lineName}" vì giấy phép bản quyền đã hết hạn${expirySuffix}. Vui lòng gia hạn bản quyền hoặc lưu dưới dạng Nháp (DRAFT).`;

      const envelope = createApiErrorResponse(
        ErrorCode.CONFLICT,
        message,
        {
          code: PRODUCT_LINE_LICENSE_EXPIRED_CODE,
          productLineId: targetProductLineId,
          copyrightStatus: CopyrightReadinessStatus.EXPIRED,
          licenseId: copyright.licenseId,
          ngayHetHan: copyright.ngayHetHan,
          daysUntilExpiry: copyright.daysUntilExpiry,
        },
        { correlationId, service: this.config.serviceName },
      );

      return {
        blocked: true,
        status: HttpStatus.CONFLICT,
        body: {
          ...envelope,
          code: PRODUCT_LINE_LICENSE_EXPIRED_CODE,
          error: {
            ...envelope.error,
            code: PRODUCT_LINE_LICENSE_EXPIRED_CODE,
          },
        },
      };
    }

    const brand = baseRes.data.brand;
    const line = baseRes.data.line;
    const canonicalUrl = normalizeCanonicalUrl(brand.slug, line.slug);

    return {
      blocked: false,
      canonicalUrl,
      normalizedBody: {
        ...bodyObj,
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        targetBrandId: brand.id,
        targetBrandSlug: brand.slug,
        targetBrandName: brand.name,
        targetProductLineId: line.id,
        targetProductLineSlug: line.slug,
        targetProductLineName: line.nameVi,
        primaryCtaUrl: canonicalUrl,
      },
    };
  }

  public async enrichStorefrontBrandLineDetailEnvelope(
    rawEnvelope: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const cleaned = stripStorefrontSensitiveFields(rawEnvelope);
    const root = asRecord(cleaned);
    if (!root) return cleaned;

    const hasDataWrapper = root.data !== undefined && asRecord(root.data) !== null;
    const dataObj = hasDataWrapper ? { ...(root.data as Record<string, unknown>) } : { ...root };

    const rawProducts = Array.isArray(dataObj.products)
      ? dataObj.products.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : [];
    const rawRackItems = Array.isArray(dataObj.rackItems)
      ? dataObj.rackItems.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : [];

    const skuIds: string[] = [];
    const collectVariantSkus = (entry: Record<string, unknown>) => {
      const variants = Array.isArray(entry.variants) ? entry.variants : [];
      for (const rawVar of variants) {
        const vRec = asRecord(rawVar);
        const skus = Array.isArray(vRec?.skus) ? vRec.skus : [];
        for (const rawSku of skus) {
          const sRec = asRecord(rawSku);
          const sid = toNonEmptyString(sRec?.id);
          if (sid) skuIds.push(sid);
        }
      }
    };

    for (const p of rawProducts) collectVariantSkus(p);
    for (const r of rawRackItems) collectVariantSkus(r);

    const [liveStockBySkuId, flashMaps] = await Promise.all([
      this.fetchInventoryAvailabilityMap(skuIds, correlationId),
      this.fetchActiveFlashSaleOverlays(correlationId),
    ]);

    interface EnrichedProductSortWrapper {
      record: Record<string, unknown>;
      inStock: boolean;
      inStockSizeCount: number;
      availableQty: number;
      originalIndex: number;
    }

    const enrichedProductWrappers: EnrichedProductSortWrapper[] = rawProducts.map(
      (product, index) => {
        const productId = toNonEmptyString(product.id) ?? '';
        const variants = Array.isArray(product.variants) ? product.variants : [];
        let totalAvailableQty = 0;
        const productInStockSizes = new Set<string>();
        let lowestFlashPriceVnd: number | null = null;
        let lowestEffectivePriceVnd: number | null = null;
        let sawAnySku = false;

        const updatedVariants = variants.map((rawVar) => {
          const vRec = asRecord(rawVar);
          if (!vRec) return rawVar;
          const skus = Array.isArray(vRec.skus) ? vRec.skus : [];
          const variantInStockSizes = new Set<string>();
          const updatedSkus = skus.map((rawSku) => {
            const sRec = asRecord(rawSku);
            if (!sRec) return rawSku;
            sawAnySku = true;
            const sid = toNonEmptyString(sRec.id);
            const skuCode = toNonEmptyString(sRec.skuCode);
            const sizeCode = toNonEmptyString(sRec.sizeCode);
            const basePrice = toSafeNonNegInt(sRec.basePriceVnd, 0);
            const catalogSale = toSafeNonNegInt(sRec.salePriceVnd ?? sRec.basePriceVnd, basePrice);

            const skuQty =
              sid && liveStockBySkuId.has(sid)
                ? (liveStockBySkuId.get(sid) ?? 0)
                : sRec.inStock === true
                  ? 1
                  : 0;
            const skuInStock = skuQty > 0;
            totalAvailableQty += skuQty;
            if (skuInStock && sizeCode) {
              productInStockSizes.add(sizeCode);
              variantInStockSizes.add(sizeCode);
            }

            const overlay = this.resolveFlashOverlayForSku(
              flashMaps,
              sid,
              skuCode,
              productId,
            );
            let effectiveSalePrice = catalogSale;
            if (overlay && (catalogSale === 0 || overlay.flashPriceVnd < catalogSale)) {
              effectiveSalePrice = overlay.flashPriceVnd;
              lowestFlashPriceVnd =
                lowestFlashPriceVnd === null
                  ? overlay.flashPriceVnd
                  : Math.min(lowestFlashPriceVnd, overlay.flashPriceVnd);
            }
            if (effectiveSalePrice > 0) {
              lowestEffectivePriceVnd =
                lowestEffectivePriceVnd === null
                  ? effectiveSalePrice
                  : Math.min(lowestEffectivePriceVnd, effectiveSalePrice);
            }

            return {
              ...sRec,
              salePriceVnd: effectiveSalePrice,
              inStock: skuInStock,
              availableQty: skuQty,
            };
          });

          return {
            ...vRec,
            inStockSizes: Array.from(variantInStockSizes),
            skus: updatedSkus,
          };
        });

        if (!sawAnySku) {
          totalAvailableQty = toSafeNonNegInt(
            product.availableQty,
            product.inStock === true ? 1 : 0,
          );
          if (totalAvailableQty > 0 && Array.isArray(product.inStockSizes)) {
            for (const sz of product.inStockSizes) {
              if (typeof sz === 'string' && sz.trim()) {
                productInStockSizes.add(sz.trim());
              }
            }
          }
        }

        const inStock = totalAvailableQty > 0;
        const inStockSizes = inStock ? Array.from(productInStockSizes) : [];
        const stockStatusSummary =
          totalAvailableQty === 0
            ? 'OUT_OF_STOCK'
            : totalAvailableQty <= 3
              ? 'LOW_STOCK'
              : 'IN_STOCK';

        const enrichedRecord: Record<string, unknown> = {
          ...product,
          variants: updatedVariants,
          availableQty: totalAvailableQty,
          inStock,
          inStockSizes,
          stockStatusSummary,
          ...(lowestEffectivePriceVnd !== null
            ? { minPriceVnd: lowestEffectivePriceVnd }
            : {}),
          flashPriceVnd: lowestFlashPriceVnd,
          isFlashSale: lowestFlashPriceVnd !== null,
        };

        return {
          record: enrichedRecord,
          inStock,
          inStockSizeCount: inStockSizes.length,
          availableQty: totalAvailableQty,
          originalIndex: index,
        };
      },
    );

    // Sort: inStock DESC, inStockSizes.length DESC, availableQty DESC (out-of-stock at bottom)
    enrichedProductWrappers.sort((a, b) => {
      const aStock = a.inStock ? 1 : 0;
      const bStock = b.inStock ? 1 : 0;
      if (bStock !== aStock) return bStock - aStock;
      if (b.inStockSizeCount !== a.inStockSizeCount) {
        return b.inStockSizeCount - a.inStockSizeCount;
      }
      if (b.availableQty !== a.availableQty) {
        return b.availableQty - a.availableQty;
      }
      return a.originalIndex - b.originalIndex;
    });

    const sortedProducts = enrichedProductWrappers.map((w) => w.record);
    const productOrderIndex = new Map<string, number>();
    sortedProducts.forEach((p, idx) => {
      const pid = toNonEmptyString(p.id);
      if (pid) productOrderIndex.set(pid, idx);
    });

    const enrichedRackWrappers = rawRackItems.map((rackItem, index) => {
      const productId = toNonEmptyString(rackItem.productId) ?? '';
      const variants = Array.isArray(rackItem.variants) ? rackItem.variants : [];
      let rackAvailableQty = 0;
      const rackInStockSizes = new Set<string>();
      let lowestRackPrice: number | null = null;

      const updatedVariants = variants.map((rawVar) => {
        const vRec = asRecord(rawVar);
        if (!vRec) return rawVar;
        const skus = Array.isArray(vRec.skus) ? vRec.skus : [];
        const variantSizes = new Set<string>();
        const updatedSkus = skus.map((rawSku) => {
          const sRec = asRecord(rawSku);
          if (!sRec) return rawSku;
          const sid = toNonEmptyString(sRec.id);
          const skuCode = toNonEmptyString(sRec.skuCode);
          const sizeCode = toNonEmptyString(sRec.sizeCode);
          const catalogSale = toSafeNonNegInt(sRec.salePriceVnd ?? sRec.basePriceVnd, 0);

          const skuQty =
            sid && liveStockBySkuId.has(sid)
              ? (liveStockBySkuId.get(sid) ?? 0)
              : sRec.inStock === true
                ? 1
                : 0;
          const skuInStock = skuQty > 0;
          rackAvailableQty += skuQty;
          if (skuInStock && sizeCode) {
            variantSizes.add(sizeCode);
            rackInStockSizes.add(sizeCode);
          }

          const overlay = this.resolveFlashOverlayForSku(
            flashMaps,
            sid,
            skuCode,
            productId,
          );
          const effectiveSalePrice =
            overlay && (catalogSale === 0 || overlay.flashPriceVnd < catalogSale)
              ? overlay.flashPriceVnd
              : catalogSale;
          if (effectiveSalePrice > 0) {
            lowestRackPrice =
              lowestRackPrice === null
                ? effectiveSalePrice
                : Math.min(lowestRackPrice, effectiveSalePrice);
          }

          return {
            ...sRec,
            salePriceVnd: effectiveSalePrice,
            inStock: skuInStock,
            availableQty: skuQty,
          };
        });

        return {
          ...vRec,
          inStockSizes: Array.from(variantSizes),
          skus: updatedSkus,
        };
      });

      const inStock = rackAvailableQty > 0;
      const inStockSizes = inStock ? Array.from(rackInStockSizes) : [];

      return {
        record: {
          ...rackItem,
          variants: updatedVariants,
          availableQty: rackAvailableQty,
          inStock,
          inStockSizes,
          ...(lowestRackPrice !== null ? { minPriceVnd: lowestRackPrice } : {}),
        },
        inStock,
        inStockSizeCount: inStockSizes.length,
        availableQty: rackAvailableQty,
        productRank: productOrderIndex.get(productId) ?? Number.MAX_SAFE_INTEGER,
        originalIndex: index,
      };
    });

    enrichedRackWrappers.sort((a, b) => {
      const aStock = a.inStock ? 1 : 0;
      const bStock = b.inStock ? 1 : 0;
      if (bStock !== aStock) return bStock - aStock;
      if (b.inStockSizeCount !== a.inStockSizeCount) {
        return b.inStockSizeCount - a.inStockSizeCount;
      }
      if (b.availableQty !== a.availableQty) {
        return b.availableQty - a.availableQty;
      }
      if (a.productRank !== b.productRank) {
        return a.productRank - b.productRank;
      }
      return a.originalIndex - b.originalIndex;
    });

    const sortedRackItems = enrichedRackWrappers.map((w) => w.record);
    const tryonProducts = sortedProducts.filter((p) => p.isTryonEnabled === true);
    const stats = {
      totalPublished: sortedProducts.length,
      inStockCount: sortedProducts.filter((p) => p.inStock === true).length,
      tryonEnabledCount: tryonProducts.length,
    };

    const brandRec = asRecord(dataObj.brand);
    const lineRec = asRecord(dataObj.line);
    const brandSlug = toNonEmptyString(brandRec?.slug);
    const lineSlug = toNonEmptyString(lineRec?.slug);

    if (lineRec) {
      dataObj.line = {
        ...lineRec,
        ...(brandSlug && lineSlug
          ? { canonicalUrl: normalizeCanonicalUrl(brandSlug, lineSlug) }
          : {}),
        publishedProductCount: stats.totalPublished,
        inStockProductCount: stats.inStockCount,
        tryonProductCount: stats.tryonEnabledCount,
      };
    }

    dataObj.products = sortedProducts;
    dataObj.rackItems = sortedRackItems;
    dataObj.tryonProducts = tryonProducts;
    dataObj.stats = stats;

    const finalPayload = hasDataWrapper ? { ...root, data: dataObj } : dataObj;
    return stripStorefrontSensitiveFields(finalPayload);
  }

  public async enrichHomeStageEnvelope(
    rawEnvelope: unknown,
    options: {
      correlationId?: string;
      req?: AuthenticatedRequest;
      isPreview: boolean;
      previewQuery?: Record<string, unknown>;
    },
  ): Promise<unknown> {
    const cleaned = stripStorefrontSensitiveFields(rawEnvelope);
    const initialRoot = asRecord(cleaned);
    if (!initialRoot) {
      return cleaned;
    }

    let currentRoot: Record<string, unknown> = initialRoot;
    let hasDataWrapper =
      currentRoot.data !== undefined && asRecord(currentRoot.data) !== null;
    let dataObj: Record<string, unknown> = hasDataWrapper
      ? { ...(currentRoot.data as Record<string, unknown>) }
      : { ...currentRoot };

    const excludedSlotIds: string[] = [];

    for (let attempt = 0; attempt < MAX_HOME_STAGE_DOWNGRADE_ATTEMPTS; attempt += 1) {
      const activeSlot = asRecord(dataObj.activeSlot);
      if (!activeSlot) {
        break;
      }

      const targetScope = toNonEmptyString(activeSlot.targetScope)?.toUpperCase();
      const targetProductLineId = toNonEmptyString(activeSlot.targetProductLineId);

      // Only enrich BRAND_PRODUCT_LINE slots that reference a product line
      if (targetScope !== HeroTargetScope.BRAND_PRODUCT_LINE || !targetProductLineId) {
        break;
      }

      const baseRes = await this.fetchReadinessBase(
        targetProductLineId,
        options.correlationId,
      );
      const baseData = baseRes.ok ? baseRes.data : null;
      const copyright = baseData ? this.evaluateEffectiveCopyright(baseData) : null;

      const isLineBlocked =
        (!baseRes.ok && baseRes.status === HttpStatus.NOT_FOUND) ||
        (baseRes.ok &&
          (!baseData ||
            baseData.brand?.isActive === false ||
            baseData.line?.status !== BrandProductLineStatus.ACTIVE ||
            Boolean(copyright?.isExpired)));

      if (isLineBlocked) {
        const slotKind = toNonEmptyString(activeSlot.slotKind)?.toUpperCase();
        const activeSlotId = toNonEmptyString(activeSlot.id);

        if (
          slotKind === 'CAMPAIGN_TAKEOVER' &&
          activeSlotId &&
          !excludedSlotIds.includes(activeSlotId)
        ) {
          excludedSlotIds.push(activeSlotId);

          // Re-query payment-promo excluding this expired/unavailable takeover slot
          const retryQuery: Record<string, unknown> = {
            ...(options.isPreview && options.previewQuery ? options.previewQuery : {}),
            excludeSlotIds: excludedSlotIds.join(','),
          };
          const qs = buildCanonicalQueryString(retryQuery);
          const retryRes = await this.proxy
            .request({
              method: 'GET',
              url: `${this.config.paymentPromoServiceUrl}/internal/marketing/home-stage${qs ? `?${qs}` : ''}`,
              req: options.req,
              correlationId: options.correlationId,
              timeoutMs: 5000,
              extraHeaders: this.buildInternalHeaders(options.correlationId),
            })
            .catch(() => null);

          if (retryRes?.ok) {
            const retryClean = stripStorefrontSensitiveFields(retryRes.body);
            const retryRoot = asRecord(retryClean);
            const retryHasWrapper =
              retryRoot !== null &&
              retryRoot.data !== undefined &&
              asRecord(retryRoot.data) !== null;
            const retryData = retryRoot
              ? retryHasWrapper
                ? { ...(retryRoot.data as Record<string, unknown>) }
                : { ...retryRoot }
              : null;
            const retryActive = asRecord(retryData?.activeSlot);
            const retryActiveId = toNonEmptyString(retryActive?.id);

            if (retryRoot && retryData && retryActive && retryActiveId !== activeSlotId) {
              currentRoot = retryRoot;
              hasDataWrapper = retryHasWrapper;
              dataObj = retryData;
              continue;
            }
          }

          // Fallback in-place to fallbackSlot if retry returned same slot or failed
          const fallbackSlot = asRecord(dataObj.fallbackSlot);
          if (fallbackSlot && toNonEmptyString(fallbackSlot.id) !== activeSlotId) {
            dataObj.activeSlot = { ...fallbackSlot };
            dataObj.activeCampaign = null;
            dataObj.carouselSlots = [{ ...fallbackSlot }];
            dataObj.effectiveMediaMode =
              toNonEmptyString(fallbackSlot.effectiveMediaMode) ??
              (fallbackSlot.videoDesktopUrl || fallbackSlot.videoMobileUrl
                ? 'VIDEO'
                : 'POSTER');
            dataObj.promotedBrandLine = null;
            continue;
          }
        }

        // Fallback slot itself had an expired/hidden line: omit promotedBrandLine safely
        dataObj.promotedBrandLine = null;
        break;
      }

      // Transient error fetching catalog-lookbook (e.g. 503): degrade gracefully without 500
      if (!baseData) {
        break;
      }

      // Line is valid -> enrich with live inventory & Flash Sales
      const readiness = await this.buildMerchandisingReadiness(
        baseData,
        options.correlationId,
        [Role.CUSTOMER],
      );

      // Dynamic canonical URL resolution (DoD 2 — 0% 404 even if hero_stage_slots holds old slug)
      const canonicalUrl = readiness.canonicalUrl;
      const syncedSlotPatch: Record<string, unknown> = {
        targetBrandId: readiness.brand.id,
        targetBrandSlug: readiness.brand.slug,
        targetBrandName: readiness.brand.name,
        targetProductLineId: readiness.line.id,
        targetProductLineSlug: readiness.line.slug,
        targetProductLineName: readiness.line.nameVi,
        primaryCtaUrl: canonicalUrl,
      };

      const updatedActiveSlot: Record<string, unknown> = {
        ...activeSlot,
        ...syncedSlotPatch,
      };
      dataObj.activeSlot = updatedActiveSlot;

      const activeId = toNonEmptyString(updatedActiveSlot.id);
      const fallbackSlot = asRecord(dataObj.fallbackSlot);
      if (fallbackSlot && activeId && toNonEmptyString(fallbackSlot.id) === activeId) {
        dataObj.fallbackSlot = {
          ...fallbackSlot,
          ...syncedSlotPatch,
        };
      }
      if (Array.isArray(dataObj.carouselSlots) && activeId) {
        dataObj.carouselSlots = dataObj.carouselSlots.map((slot) => {
          const sRec = asRecord(slot);
          if (sRec && toNonEmptyString(sRec.id) === activeId) {
            return { ...sRec, ...syncedSlotPatch };
          }
          return slot;
        });
      }

      dataObj.promotedBrandLine = this.buildPromotedBrandLineDto(
        readiness,
        updatedActiveSlot,
      );
      break;
    }

    await this.enrichDualZoneSlidingShowcase(dataObj, options.correlationId);

    const finalPayload = hasDataWrapper ? { ...currentRoot, data: dataObj } : dataObj;
    return stripStorefrontSensitiveFields(finalPayload);
  }

  private async enrichDualZoneSlidingShowcase(
    dataObj: Record<string, unknown>,
    correlationId?: string,
  ): Promise<void> {
    const rawActiveSlides = Array.isArray(dataObj.activeSlides) ? dataObj.activeSlides : null;
    const promotedLine = asRecord(dataObj.promotedBrandLine);
    const promotedLineItems = Array.isArray(promotedLine?.items) ? promotedLine.items : [];

    // Lightweight in-memory synthesis for minimal legacy unit-test stubs without activeSlides
    if (!rawActiveSlides || rawActiveSlides.length === 0) {
      const slot = asRecord(dataObj.activeSlot);
      if (!slot || !toNonEmptyString(slot.id) || !toNonEmptyString(slot.headlineVi)) {
        dataObj.activeSlides = [];
        dataObj.trendingShowcaseItems = [];
        dataObj.autoSlideIntervalMs = HERO_AUTO_SLIDE_DEFAULT_MS;
        return;
      }
      const lineProducts: ShowcasePromotedProductDto[] = promotedLineItems
        .map((raw) => asRecord(raw))
        .filter((it): it is Record<string, unknown> => Boolean(it && toNonEmptyString(it.productId)))
        .slice(0, 8)
        .map((it) => {
          const slug = toNonEmptyString(it.slug) ?? 'san-pham-nam';
          const basePrice = toSafeNonNegInt(it.minPriceVnd, 197_000);
          const salePrice = toSafeNonNegInt(
            it.flashPriceVnd ?? it.salePriceVnd ?? basePrice,
            basePrice,
          );
          const discountPct =
            basePrice > salePrice && basePrice > 0
              ? Math.round(((basePrice - salePrice) * 100) / basePrice)
              : 0;
          return ShowcasePromotedProductDtoSchema.parse({
            productId: toNonEmptyString(it.productId)!,
            slug,
            name: toNonEmptyString(it.name) ?? slug,
            imageUrl: toNonEmptyString(it.primaryImageUrl) ?? `/products/${slug}-1.webp`,
            secondaryImageUrl: `/products/${slug}-2.webp`,
            basePriceVnd: basePrice,
            salePriceVnd: salePrice,
            discountPct,
            availableQty: toSafeNonNegInt(it.availableQty, 0),
            tryonEnabled: it.isTryonEnabled === true,
            defaultSkuId: toNonEmptyString(it.defaultSkuId),
            defaultSize: Array.isArray(it.inStockSizes)
              ? toNonEmptyString(it.inStockSizes[0])
              : null,
          });
        });

      const inStockCnt = lineProducts.filter((p) => p.availableQty > 0).length;
      const maxPct = lineProducts.reduce((m, p) => Math.max(m, p.discountPct), 0);
      const parsedSlide = HeroCarouselSlideDtoSchema.safeParse({
        slotId: toNonEmptyString(slot.id)!,
        campaignId: toNonEmptyString(slot.campaignId),
        campaignSlug: toNonEmptyString(slot.campaignSlug),
        campaignName: toNonEmptyString(slot.campaignName),
        displayMode: normalizeHeroDisplayMode(slot.displayMode),
        priority: Number(slot.priority ?? 0) || 0,
        categoryPillLabel: toNonEmptyString(slot.categoryPillLabel) ?? 'Dòng Sản Phẩm Thương Hiệu',
        badgeLabel: toNonEmptyString(slot.eyebrowText) ?? '✦ TRYVIBE MEN',
        headlineVi: toNonEmptyString(slot.headlineVi)!,
        subheadlineVi: toNonEmptyString(slot.subheadlineVi)?.slice(0, 600) ?? null,
        posterImageUrl: toNonEmptyString(slot.posterImageUrl),
        primaryCtaLabel: toNonEmptyString(slot.primaryCtaLabel),
        primaryCtaUrl: toNonEmptyString(slot.primaryCtaUrl) ?? undefined,
        secondaryCtaLabel: toNonEmptyString(slot.secondaryCtaLabel),
        secondaryCtaUrl: toNonEmptyString(slot.secondaryCtaUrl) ?? undefined,
        startsAt: toNonEmptyString(slot.startsAt),
        endsAt: toNonEmptyString(slot.endsAt),
        autoSlideIntervalMs: toSafeNonNegInt(slot.autoSlideIntervalMs, HERO_AUTO_SLIDE_DEFAULT_MS) || HERO_AUTO_SLIDE_DEFAULT_MS,
        brandSlug: toNonEmptyString(slot.targetBrandSlug),
        brandName: toNonEmptyString(slot.targetBrandName),
        lineSlug: toNonEmptyString(slot.targetProductLineSlug),
        lineName: toNonEmptyString(slot.targetProductLineName),
        liveHighlights: {
          discountLabel: maxPct > 0 ? `Ưu đãi tới -${maxPct}%` : 'Freeship 100% đơn từ 50K',
          maxDiscountPct: maxPct,
          inStockDesignCount: inStockCnt,
          voucherCode: null,
          remainingQuota: null,
          endsAt: toNonEmptyString(slot.endsAt),
          statusLabel: inStockCnt > 0 ? `${inStockCnt} thiết kế sẵn size` : 'Đang diễn ra',
        },
        promotedProducts: lineProducts,
      });
      dataObj.activeSlides = parsedSlide.success ? [parsedSlide.data] : [];
      dataObj.trendingShowcaseItems = lineProducts.slice(0, 12).map((p, idx) =>
        TrendingShowcaseItemDtoSchema.parse({
          rankNumber: idx + 1,
          productId: p.productId,
          slug: p.slug,
          name: p.name,
          brandName: toNonEmptyString(slot.targetBrandName) ?? 'TryVibe Men',
          imageUrl: p.imageUrl,
          secondaryImageUrl: p.secondaryImageUrl ?? null,
          basePriceVnd: p.basePriceVnd,
          salePriceVnd: p.salePriceVnd,
          discountPct: p.discountPct,
          availableQty: p.availableQty,
          campaignId: toNonEmptyString(slot.campaignId),
          categoryPill: toNonEmptyString(slot.categoryPillLabel) ?? 'Dòng Sản Phẩm Thương Hiệu',
          isOnSale: p.discountPct > 0,
          tryonEnabled: p.tryonEnabled,
          defaultSkuId: p.defaultSkuId ?? null,
          defaultSize: p.defaultSize ?? null,
        }),
      );
      dataObj.autoSlideIntervalMs =
        toSafeNonNegInt(dataObj.autoSlideIntervalMs, HERO_AUTO_SLIDE_DEFAULT_MS) ||
        HERO_AUTO_SLIDE_DEFAULT_MS;
      return;
    }

    // Full Multi-Slide Catalog (:4002) + Inventory (:4004) + Flash Sale (:4007) Enrichment
    const [catalogRes, flashMaps] = await Promise.all([
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products?pageSize=200`,
          correlationId,
          timeoutMs: 4000,
          disableRetry: true,
          extraHeaders: this.buildInternalHeaders(correlationId),
        })
        .catch(() => null),
      this.fetchActiveFlashSaleOverlays(correlationId),
    ]);

    const rawCatalogProducts = catalogRes?.ok ? extractList(catalogRes.body) : [];
    const skuIdsToQuery: string[] = [];
    for (const prod of rawCatalogProducts) {
      const defSku = toNonEmptyString(prod.defaultSkuId);
      if (defSku) skuIdsToQuery.push(defSku);
      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const vRaw of variants) {
        const vRec = asRecord(vRaw);
        const skus = Array.isArray(vRec?.skus) ? vRec.skus : [];
        for (const sRaw of skus) {
          const sid = toNonEmptyString(asRecord(sRaw)?.id ?? asRecord(sRaw)?.skuId);
          if (sid) skuIdsToQuery.push(sid);
        }
      }
    }

    const liveStockBySkuId =
      skuIdsToQuery.length > 0
        ? await this.fetchInventoryAvailabilityMap(skuIdsToQuery, correlationId)
        : new Map<string, number>();

    interface EnrichedCatalogCandidate {
      item: ShowcasePromotedProductDto;
      brandName: string | null;
      lineSlug: string | null;
      categorySlug: string | null;
      isFlashSale: boolean;
      flashRemainingQuota: number | null;
    }

    const candidates: EnrichedCatalogCandidate[] = [];
    for (const prod of rawCatalogProducts) {
      const status = toNonEmptyString(prod.status)?.toUpperCase();
      if (status && status !== 'PUBLISHED' && status !== 'ACTIVE') continue;
      const productId = toNonEmptyString(prod.id ?? prod.productId);
      const slug = toNonEmptyString(prod.slug);
      const name = toNonEmptyString(prod.name ?? prod.title);
      if (!productId || !slug || !name) continue;

      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      const firstVar = asRecord(variants[0]);
      let totalQty = 0;
      let matchedLiveSku = false;
      let bestBasePrice = toSafeNonNegInt(prod.basePriceVnd ?? prod.minPriceVnd ?? prod.priceVnd, 0);
      let bestSalePrice = toSafeNonNegInt(
        prod.salePriceVnd ?? prod.minPriceVnd ?? prod.priceVnd ?? bestBasePrice,
        bestBasePrice,
      );
      let defaultSkuId = toNonEmptyString(prod.defaultSkuId);
      let defaultSize: string | null = null;
      let isFlashSale = false;
      let flashRemainingQuota: number | null = null;

      for (const vRaw of variants) {
        const vRec = asRecord(vRaw);
        const skus = Array.isArray(vRec?.skus) ? vRec.skus : [];
        for (const sRaw of skus) {
          const sRec = asRecord(sRaw);
          if (!sRec) continue;
          const sid = toNonEmptyString(sRec.id ?? sRec.skuId);
          const sCode = toNonEmptyString(sRec.skuCode);
          const sz = toNonEmptyString(sRec.sizeCode ?? sRec.size);
          const sBase = toSafeNonNegInt(sRec.basePriceVnd ?? sRec.priceVnd, bestBasePrice);
          const sSale = toSafeNonNegInt(sRec.salePriceVnd ?? sBase, sBase);
          if (bestBasePrice === 0 || (sBase > 0 && sBase > bestBasePrice)) bestBasePrice = sBase;
          if (bestSalePrice === 0 || (sSale > 0 && sSale < bestSalePrice)) bestSalePrice = sSale;

          const skuQty =
            sid && liveStockBySkuId.has(sid)
              ? (liveStockBySkuId.get(sid) ?? 0)
              : toSafeNonNegInt(sRec.availableQty, sRec.inStock === true ? 1 : 0);
          if (sid && liveStockBySkuId.has(sid)) matchedLiveSku = true;
          totalQty += skuQty;
          if (skuQty > 0 && !defaultSize) {
            defaultSize = sz;
            if (sid) defaultSkuId = sid;
          }

          const overlay = this.resolveFlashOverlayForSku(flashMaps, sid, sCode, productId);
          if (overlay && overlay.flashPriceVnd > 0 && (bestSalePrice === 0 || overlay.flashPriceVnd < bestSalePrice)) {
            bestSalePrice = overlay.flashPriceVnd;
            isFlashSale = true;
            flashRemainingQuota = (flashRemainingQuota ?? 0) + overlay.remainingQuota;
          }
        }
      }

      if (!matchedLiveSku && totalQty === 0) {
        if (defaultSkuId && liveStockBySkuId.has(defaultSkuId)) {
          totalQty = liveStockBySkuId.get(defaultSkuId) ?? 0;
        } else {
          totalQty = toSafeNonNegInt(prod.availableQty, prod.inStock === false ? 0 : 12);
        }
      }

      const prodWideFlash = flashMaps.byProductId.get(productId) ?? flashMaps.byProductWide.get(productId);
      if (prodWideFlash && prodWideFlash.flashPriceVnd > 0 && (bestSalePrice === 0 || prodWideFlash.flashPriceVnd < bestSalePrice)) {
        bestSalePrice = prodWideFlash.flashPriceVnd;
        isFlashSale = true;
        flashRemainingQuota = prodWideFlash.remainingQuota;
      }

      if (bestBasePrice <= 0) bestBasePrice = bestSalePrice > 0 ? bestSalePrice : 197_000;
      if (bestSalePrice <= 0 || bestSalePrice > bestBasePrice) bestSalePrice = bestBasePrice;
      const discountPct =
        bestBasePrice > bestSalePrice
          ? Math.round(((bestBasePrice - bestSalePrice) * 100) / bestBasePrice)
          : 0;

      const imageUrl =
        toNonEmptyString(firstVar?.lookbookMainUrl) ??
        toNonEmptyString(prod.primaryImageUrl) ??
        toNonEmptyString(prod.lookbookMainUrl) ??
        toNonEmptyString(prod.imageUrl) ??
        `/products/${slug}-1.webp`;
      const gallery = Array.isArray(prod.lookbookGalleryUrls) ? prod.lookbookGalleryUrls : [];
      const secondaryImageUrl =
        toNonEmptyString(firstVar?.rackBackUrl) ??
        toNonEmptyString(prod.rackBackUrl) ??
        toNonEmptyString(gallery[1]) ??
        `/products/${slug}-2.webp`;

      const garmentCat = toNonEmptyString(prod.tryonGarmentCategory)?.toUpperCase();
      const tryonEnabled = Boolean(
        (prod.isTryonEnabled === true || prod.tryonEnabled === true || !garmentCat) &&
          garmentCat !== 'NONE',
      );

      candidates.push({
        item: ShowcasePromotedProductDtoSchema.parse({
          productId,
          slug,
          name,
          imageUrl,
          secondaryImageUrl,
          basePriceVnd: bestBasePrice,
          salePriceVnd: bestSalePrice,
          discountPct,
          availableQty: totalQty,
          tryonEnabled,
          defaultSkuId,
          defaultSize,
        }),
        brandName: toNonEmptyString(asRecord(prod.brand)?.name ?? prod.brandName) ?? 'TryVibe Men',
        lineSlug: toNonEmptyString(asRecord(prod.productLine)?.slug ?? prod.productLineSlug ?? prod.lineSlug),
        categorySlug: toNonEmptyString(asRecord(prod.category)?.slug ?? prod.categorySlug),
        isFlashSale,
        flashRemainingQuota,
      });
    }

    // Sort candidates: in-stock (availableQty > 0) ALWAYS first, then Flash Sale, then highest discountPct, then stock
    candidates.sort((a, b) => {
      const aStock = a.item.availableQty > 0 ? 1 : 0;
      const bStock = b.item.availableQty > 0 ? 1 : 0;
      if (bStock !== aStock) return bStock - aStock;
      const aFlash = a.isFlashSale ? 1 : 0;
      const bFlash = b.isFlashSale ? 1 : 0;
      if (bFlash !== aFlash) return bFlash - aFlash;
      if (b.item.discountPct !== a.item.discountPct) return b.item.discountPct - a.item.discountPct;
      return b.item.availableQty - a.item.availableQty;
    });

    const activeSlotRec = asRecord(dataObj.activeSlot);
    const activeSlotSyncedId = toNonEmptyString(activeSlotRec?.id);
    const carouselSlotsList = Array.isArray(dataObj.carouselSlots) ? dataObj.carouselSlots : [];
    const slotMetaById = new Map<string, Record<string, unknown>>();
    for (const cs of carouselSlotsList) {
      const csRec = asRecord(cs);
      const cid = toNonEmptyString(csRec?.id);
      if (csRec && cid) slotMetaById.set(cid, csRec);
    }
    const lineCheckCache = new Map<
      string,
      { blocked: boolean; brandSlug?: string; lineSlug?: string; canonicalUrl?: string }
    >();
    const nowMs = Date.now();
    const transitionCandidatesMs: number[] = [];
    const existingTransStr = toNonEmptyString(dataObj.nearestTransitionAt);
    if (existingTransStr) {
      const ms = Date.parse(existingTransStr);
      if (Number.isFinite(ms) && ms > nowMs) transitionCandidatesMs.push(ms);
    }

    const enrichedSlides: HeroCarouselSlideDto[] = [];
    for (const rawSlide of rawActiveSlides) {
      const sRec = asRecord(rawSlide);
      if (!sRec) continue;
      const slotId = toNonEmptyString(sRec.slotId ?? sRec.id);
      const headlineVi = toNonEmptyString(sRec.headlineVi);
      if (!slotId || !headlineVi) continue;

      const isPrimarySynced = Boolean(activeSlotSyncedId && slotId === activeSlotSyncedId);
      let secondaryLinePatch: { brandSlug?: string; lineSlug?: string; canonicalUrl?: string } = {};
      if (!isPrimarySynced && sRec.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE) {
        const lineId = toNonEmptyString(slotMetaById.get(slotId)?.targetProductLineId);
        if (lineId) {
          let cachedLine = lineCheckCache.get(lineId);
          if (!cachedLine) {
            const baseRes = await this.fetchReadinessBase(lineId, correlationId).catch(() => null);
            const baseData = baseRes?.ok ? baseRes.data : null;
            const copyright = baseData ? this.evaluateEffectiveCopyright(baseData) : null;
            const blocked = Boolean(
              (baseRes && !baseRes.ok && baseRes.status === HttpStatus.NOT_FOUND) ||
                (baseRes?.ok &&
                  (!baseData ||
                    baseData.brand?.isActive === false ||
                    baseData.line?.status !== BrandProductLineStatus.ACTIVE ||
                    Boolean(copyright?.isExpired))),
            );
            cachedLine = blocked
              ? { blocked: true }
              : baseData
                ? {
                    blocked: false,
                    brandSlug: baseData.brand.slug,
                    lineSlug: baseData.line.slug,
                    canonicalUrl: normalizeCanonicalUrl(baseData.brand.slug, baseData.line.slug),
                  }
                : { blocked: false };
            lineCheckCache.set(lineId, cachedLine);
          }
          if (cachedLine.blocked) continue;
          secondaryLinePatch = cachedLine;
        }
      }

      const lineSlug =
        (isPrimarySynced ? toNonEmptyString(activeSlotRec?.targetProductLineSlug) : null) ??
        secondaryLinePatch.lineSlug ??
        toNonEmptyString(sRec.lineSlug);
      const brandSlug =
        (isPrimarySynced ? toNonEmptyString(activeSlotRec?.targetBrandSlug) : null) ??
        secondaryLinePatch.brandSlug ??
        toNonEmptyString(sRec.brandSlug);
      const primaryCtaUrl =
        (isPrimarySynced ? toNonEmptyString(activeSlotRec?.primaryCtaUrl) : null) ??
        secondaryLinePatch.canonicalUrl ??
        toNonEmptyString(sRec.primaryCtaUrl);
      const pill = toNonEmptyString(sRec.categoryPillLabel);
      const isFlashSlide =
        sRec.targetScope === HeroTargetScope.FLASH_SALE_CAMPAIGN ||
        Boolean(pill && pill.toLowerCase().includes('flash'));

      let matched = candidates;
      if (isFlashSlide) {
        const flashOnly = candidates.filter((c) => c.isFlashSale || c.item.discountPct >= 15);
        if (flashOnly.length > 0) matched = flashOnly;
      } else if (lineSlug) {
        const targetCanonicalLine = resolveCanonicalYaMeLineSlug(lineSlug) ?? lineSlug;
        const byLine = candidates.filter(
          (c) => (resolveCanonicalYaMeLineSlug(c.lineSlug) ?? c.lineSlug) === targetCanonicalLine,
        );
        if (byLine.length > 0) matched = byLine;
      }

      const inStockMatches = matched.filter((c) => c.item.availableQty > 0);
      const promotedProducts = (inStockMatches.length > 0 ? inStockMatches : matched)
        .slice(0, 8)
        .map((c) => c.item);

      const rawHl = asRecord(sRec.liveHighlights) ?? {};
      const maxDiscountPct = Math.max(
        toSafeNonNegInt(rawHl.maxDiscountPct, 0),
        ...promotedProducts.map((p) => p.discountPct),
      );
      const inStockDesignCount =
        inStockMatches.length > 0
          ? inStockMatches.length
          : toSafeNonNegInt(rawHl.inStockDesignCount, promotedProducts.filter((p) => p.availableQty > 0).length);
      const voucherCode = toNonEmptyString(rawHl.voucherCode);
      const flashQuotaFromItems = matched.reduce(
        (sum, c) => sum + (c.flashRemainingQuota ?? 0),
        0,
      );
      const remainingQuota =
        toOptionalPositiveInt(rawHl.remainingQuota) ??
        (isFlashSlide && flashQuotaFromItems > 0 ? flashQuotaFromItems : null);
      const slideEndsAt = toNonEmptyString(sRec.endsAt);
      const hlEndsAt = toNonEmptyString(rawHl.endsAt) ?? slideEndsAt;
      for (const ts of [slideEndsAt, hlEndsAt]) {
        if (ts) {
          const ms = Date.parse(ts);
          if (Number.isFinite(ms) && ms > nowMs) transitionCandidatesMs.push(ms);
        }
      }

      const parsed = HeroCarouselSlideDtoSchema.safeParse({
        ...sRec,
        slotId,
        headlineVi,
        brandSlug,
        lineSlug,
        primaryCtaUrl: primaryCtaUrl ?? undefined,
        secondaryCtaUrl: toNonEmptyString(sRec.secondaryCtaUrl) ?? undefined,
        liveHighlights: {
          discountLabel:
            maxDiscountPct > 0
              ? `Ưu đãi tới -${maxDiscountPct}%`
              : toNonEmptyString(rawHl.discountLabel) ?? 'Freeship 100% đơn từ 50K',
          maxDiscountPct,
          inStockDesignCount,
          voucherCode,
          remainingQuota,
          endsAt: hlEndsAt,
          statusLabel:
            remainingQuota !== null
              ? `⚡ Còn ${remainingQuota} suất Flash Sale`
              : inStockDesignCount > 0
                ? `${inStockDesignCount} thiết kế sẵn size`
                : toNonEmptyString(rawHl.statusLabel) ?? 'Đang diễn ra',
        },
        promotedProducts,
      });
      if (parsed.success) {
        enrichedSlides.push(parsed.data);
      }
    }

    const flashSlide = enrichedSlides.find((s) =>
      Boolean(s.categoryPillLabel?.toLowerCase().includes('flash') || s.targetScope === 'FLASH_SALE_CAMPAIGN'),
    );
    const trendingShowcaseItems: TrendingShowcaseItemDto[] = candidates
      .slice(0, 12)
      .map((c, idx) => {
        const matchedLineSlide = c.lineSlug
          ? enrichedSlides.find((s) => s.lineSlug === c.lineSlug)
          : undefined;
        const categoryPill = c.isFlashSale
          ? flashSlide?.categoryPillLabel ?? '⚡ Flash Sale'
          : matchedLineSlide?.categoryPillLabel ??
            (c.item.discountPct >= 18
              ? 'Bộ Sưu Tập Mới'
              : c.item.discountPct > 0
                ? 'Ưu Đãi VIP'
                : 'Dòng Sản Phẩm Thương Hiệu');
        const campaignId = c.isFlashSale
          ? flashSlide?.campaignId ?? null
          : matchedLineSlide?.campaignId ?? enrichedSlides[0]?.campaignId ?? null;
        return TrendingShowcaseItemDtoSchema.parse({
          rankNumber: idx + 1,
          productId: c.item.productId,
          slug: c.item.slug,
          name: c.item.name,
          brandName: c.brandName,
          imageUrl: c.item.imageUrl,
          secondaryImageUrl: c.item.secondaryImageUrl ?? null,
          basePriceVnd: c.item.basePriceVnd,
          salePriceVnd: c.item.salePriceVnd,
          discountPct: c.item.discountPct,
          availableQty: c.item.availableQty,
          campaignId,
          categoryPill,
          isOnSale: c.isFlashSale || c.item.discountPct > 0,
          tryonEnabled: c.item.tryonEnabled,
          defaultSkuId: c.item.defaultSkuId ?? null,
          defaultSize: c.item.defaultSize ?? null,
        });
      });

    dataObj.activeSlides = enrichedSlides;
    dataObj.trendingShowcaseItems = trendingShowcaseItems;
    dataObj.autoSlideIntervalMs =
      enrichedSlides[0]?.autoSlideIntervalMs ??
      (toSafeNonNegInt(dataObj.autoSlideIntervalMs, HERO_AUTO_SLIDE_DEFAULT_MS) ||
        HERO_AUTO_SLIDE_DEFAULT_MS);
    if (transitionCandidatesMs.length > 0) {
      dataObj.nearestTransitionAt = new Date(Math.min(...transitionCandidatesMs)).toISOString();
    }
  }

  private buildPromotedBrandLineDto(
    readiness: ProductLineMerchandisingReadinessDto,
    activeSlot: Record<string, unknown>,
  ): PromotedBrandLineDto {
    const productById = new Map<string, ProductLineMerchandisingProductItem>();
    for (const product of readiness.products) {
      productById.set(product.productId, product);
    }

    const rawFeatured = Array.isArray(activeSlot.featuredLineItems)
      ? activeSlot.featuredLineItems
      : Array.isArray(activeSlot.featuredLineItemsJsonb)
        ? activeSlot.featuredLineItemsJsonb
        : [];

    interface NormalizedPin {
      productId: string;
      sortOrder: number;
      cueStartSec: number | null;
      cueEndSec: number | null;
      highlightNoteVi: string | null;
    }

    const pins: NormalizedPin[] = [];
    for (let i = 0; i < rawFeatured.length; i += 1) {
      const rec = asRecord(rawFeatured[i]);
      if (!rec) continue;
      const productId = toNonEmptyString(rec.productId);
      if (!productId) continue;

      const sortOrder =
        typeof rec.sortOrder === 'number' && Number.isFinite(rec.sortOrder)
          ? Math.round(rec.sortOrder)
          : i;
      let cueStartSec = toOptionalNonNegNumber(rec.cueStartSec);
      let cueEndSec = toOptionalNonNegNumber(rec.cueEndSec);
      if (cueStartSec !== null && cueEndSec !== null && cueEndSec < cueStartSec) {
        cueStartSec = null;
        cueEndSec = null;
      }
      const highlightNoteVi = toNonEmptyString(rec.highlightNoteVi)?.slice(0, 240) ?? null;

      pins.push({
        productId,
        sortOrder,
        cueStartSec,
        cueEndSec,
        highlightNoteVi,
      });
    }
    pins.sort((a, b) => a.sortOrder - b.sortOrder);

    const selectedItems: PromotedBrandLineItem[] = [];
    const usedProductIds = new Set<string>();

    const toPromotedItem = (
      product: ProductLineMerchandisingProductItem,
      pinMeta: {
        sortOrder: number;
        cueStartSec: number | null;
        cueEndSec: number | null;
        highlightNoteVi: string | null;
      },
    ): PromotedBrandLineItem =>
      PromotedBrandLineItemSchema.parse(
        stripStorefrontSensitiveFields({
          productId: product.productId,
          slug: product.slug,
          name: product.name,
          subtitle: product.subtitle ?? null,
          minPriceVnd: product.minPriceVnd,
          salePriceVnd: product.salePriceVnd ?? null,
          flashPriceVnd: product.flashPriceVnd ?? null,
          isFlashSale: Boolean(product.isFlashSale),
          primaryImageUrl: product.primaryImageUrl ?? null,
          tryonFlatAssetUrl: product.tryonFlatAssetUrl ?? null,
          colorSwatches: product.colorSwatches,
          availableQty: product.availableQty,
          inStock: product.inStock,
          inStockSizes: product.inStockSizes,
          defaultSkuId: product.defaultSkuId ?? null,
          defaultVariantId: product.defaultVariantId ?? null,
          isTryonEnabled: product.isTryonEnabled,
          tryonGarmentCategory: product.tryonGarmentCategory ?? null,
          sortOrder: pinMeta.sortOrder,
          cueStartSec: pinMeta.cueStartSec,
          cueEndSec: pinMeta.cueEndSec,
          highlightNoteVi: pinMeta.highlightNoteVi,
        }),
      );

    // 1. Prioritize pinned in-stock items from featuredLineItems (keeping sortOrder & cues)
    for (const pin of pins) {
      if (selectedItems.length >= MAX_PROMOTED_FILMSTRIP_ITEMS) break;
      if (usedProductIds.has(pin.productId)) continue;
      const product = productById.get(pin.productId);
      if (!product || !product.inStock) continue;
      usedProductIds.add(pin.productId);
      selectedItems.push(toPromotedItem(product, pin));
    }

    // 2. Backfill with remaining in-stock PUBLISHED products sorted by highest availableQty
    const remainingInStock = readiness.products
      .filter((p) => p.inStock && !usedProductIds.has(p.productId))
      .sort((a, b) => {
        if (b.availableQty !== a.availableQty) return b.availableQty - a.availableQty;
        if (b.inStockSizes.length !== a.inStockSizes.length) {
          return b.inStockSizes.length - a.inStockSizes.length;
        }
        const aTryon = a.isTryonEnabled ? 1 : 0;
        const bTryon = b.isTryonEnabled ? 1 : 0;
        return bTryon - aTryon;
      });

    let nextSortOrder =
      selectedItems.reduce((max, item) => Math.max(max, item.sortOrder), -1) + 1;
    for (const product of remainingInStock) {
      if (selectedItems.length >= MAX_PROMOTED_FILMSTRIP_ITEMS) break;
      usedProductIds.add(product.productId);
      selectedItems.push(
        toPromotedItem(product, {
          sortOrder: nextSortOrder,
          cueStartSec: null,
          cueEndSec: null,
          highlightNoteVi: null,
        }),
      );
      nextSortOrder += 1;
    }

    const copyrightVerified =
      readiness.copyrightStatus !== CopyrightReadinessStatus.EXPIRED;
    const isInHouse = readiness.brand.brandType === BrandType.IN_HOUSE_ATELIER;
    const copyrightBadgeLabelVi = isInHouse
      ? `Chính hãng ${readiness.brand.name}`
      : copyrightVerified
        ? 'Bản quyền chính hãng xác thực'
        : null;

    const lineProductIds = Array.from(
      new Set([
        ...selectedItems.map((i) => i.productId),
        ...readiness.products.map((p) => p.productId),
      ]),
    );

    return PromotedBrandLineDtoSchema.parse(
      stripStorefrontSensitiveFields({
        brandId: readiness.brand.id,
        brandSlug: readiness.brand.slug,
        brandName: readiness.brand.name,
        brandLogoUrl: readiness.brand.logoUrl ?? null,
        brandType: readiness.brand.brandType,
        originCountry: readiness.brand.originCountry,
        productLineId: readiness.line.id,
        productLineCode: readiness.line.code,
        productLineSlug: readiness.line.slug,
        productLineNameVi: readiness.line.nameVi,
        taglineVi: readiness.line.taglineVi ?? null,
        storyVi: readiness.line.storyVi ?? null,
        signatureMaterial: readiness.line.signatureMaterial ?? null,
        heroBannerUrl: readiness.line.heroBannerUrl ?? null,
        heroVideoUrl: readiness.line.heroVideoUrl ?? null,
        lookbookMoodPreset: readiness.line.lookbookMoodPreset,
        enable3dRack: readiness.line.enable3dRack,
        canonicalUrl: readiness.canonicalUrl,
        copyrightStatus: readiness.copyrightStatus,
        copyrightVerified,
        copyrightBadgeLabelVi,
        publishedCount: readiness.publishedCount,
        inStockCount: readiness.inStockCount,
        tryonEnabledCount: readiness.tryonEnabledCount,
        lineProductIds,
        items: selectedItems,
      }),
    );
  }
}
