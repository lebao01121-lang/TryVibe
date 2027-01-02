import { Inject, Injectable, Optional } from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  GenderSwitchMode,
  ModelRenderTier,
  ResolveOutfitAction,
  Role,
  type OutfitBundleReplacementSuggestionDto,
  type OutfitSlot,
} from '@atelier/contracts';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  BrandLineVitrineService,
  type FlashSaleOverlay,
  type FlashSaleOverlayMaps,
} from './brand-line-vitrine.service';

export type ModelStylingFlashSaleOverlay = FlashSaleOverlay;
export type ModelStylingFlashSaleMaps = FlashSaleOverlayMaps;

const LOW_STOCK_THRESHOLD = 3;

const EXISTING_STUDIO_LOOK_FILES: ReadonlySet<string> = new Set<string>([
  'atelier-loft-bg.webp',
  'model-male-base.webp',
  'model-male-back.webp',
  'preset-cong-so-ceo.webp',
  'preset-cong-so-ceo-thumb.webp',
  'preset-dao-pho-weekend.webp',
  'preset-dao-pho-weekend-thumb.webp',
  'preset-the-thao-active.webp',
  'preset-the-thao-active-thumb.webp',
  'preset-du-lich-outdoor.webp',
  'preset-du-lich-outdoor-thumb.webp',
]);

const DEFAULT_STUDIO_LOOK_ASSETS = {
  maleFront: '/studio-looks/model-male-base.webp',
  maleBack: '/studio-looks/model-male-back.webp',
  presetCongSo: '/studio-looks/preset-cong-so-ceo.webp',
  presetDaoPho: '/studio-looks/preset-dao-pho-weekend.webp',
  presetTheThao: '/studio-looks/preset-the-thao-active.webp',
  presetDuLich: '/studio-looks/preset-du-lich-outdoor.webp',
  maleCashmereTrench: '/studio-looks/preset-cong-so-ceo.webp',
  malePoloGabardine: '/studio-looks/preset-dao-pho-weekend.webp',
} as const;

export type BffModelStylingAssetKind =
  | 'model_front'
  | 'model_back'
  | 'preset_front'
  | 'preset_back'
  | 'preset_thumb'
  | 'combo_front'
  | 'combo_back'
  | 'product_image'
  | 'fabric_closeup'
  | 'accessory_cutout'
  | 'hand_mask';

export interface BffNormalizeAssetUrlOptions {
  kind: BffModelStylingAssetKind;
  gender?: string | null;
  presetCode?: string | null;
  slug?: string | null;
  occasion?: string | null;
  minioPublicBaseUrl?: string | null;
}

const INTERNAL_MINIO_HOST_REGEX =
  /^https?:\/\/(?:minio|atelier-minio|atelier_minio|tryvibe-minio)(?::\d+)?(\/.*)?$/i;

const UNCUTOUT_LOOKBOOK_IMAGE_REGEX =
  /(?:-lookbook|-flat-preview)\.(?:webp|jpe?g|png|avif)$/i;

const PUBLIC_RELATIVE_ASSET_PREFIXES = [
  '/bff/v1/media/',
  '/v1/media/public/atelier-assets/',
  '/v1/media/public/atelier-public/',
  '/v1/media/public/atelier-garments/',
  '/storage/atelier-assets/',
  '/storage/atelier-public/',
  '/storage/atelier-garments/',
  '/atelier-assets/',
  '/atelier-public/',
  '/studio-alpha/',
  '/products/',
  '/campaigns/',
  '/images/',
  '/media/',
] as const;

function foldAssetHint(parts: ReadonlyArray<string | null | undefined>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function resolveBffPresetOrComboFallback(
  options: BffNormalizeAssetUrlOptions,
  rawUrl: string | null | undefined,
): string {
  const hint = foldAssetHint([
    options.presetCode,
    options.slug,
    options.occasion,
    rawUrl,
  ]);
  if (/(du-lich|du_lich|resort|outdoor|khoac-gio|windbreaker)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetDuLich;
  }
  if (/(the-thao|the_thao|active|gym|tiec|su-kien|su_kien)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetTheThao;
  }
  if (/(blazer|trench|ceo|cong-so|cong_so|oxford)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetCongSo;
  }
  return DEFAULT_STUDIO_LOOK_ASSETS.presetDaoPho;
}

function resolveBffProductFallback(
  options: BffNormalizeAssetUrlOptions,
  rawUrl: string | null | undefined,
): string {
  return resolveBffPresetOrComboFallback(options, rawUrl);
}

function resolvePresetThumbPath(frontImageUrl: string): string {
  const clean = (frontImageUrl.split(/[?#]/)[0] ?? frontImageUrl).trim();
  const match = /^\/studio-looks\/((?:look-\d{2}|preset)-[a-z0-9-]+)\.webp$/i.exec(clean);
  if (match && match[1]) {
    const thumbFile = `${match[1]}-thumb.webp`;
    if (EXISTING_STUDIO_LOOK_FILES.has(thumbFile)) {
      return `/studio-looks/${thumbFile}`;
    }
  }
  return frontImageUrl;
}

/**
 * BFF-layer Model Styling asset URL normalizer (defense-in-depth).
 * Rewrites unreachable Docker MinIO hosts (`minio:9000`, `atelier-minio:9000`) and
 * non-existent legacy `/studio-looks/*` or `/assets/*` paths to real public assets,
 * and strictly suppresses invalid Tier-3 `accessory_cutout` / `hand_mask` URLs.
 */
export function normalizeModelStylingAssetUrl(
  rawUrl: string | null | undefined,
  options: BffNormalizeAssetUrlOptions,
): string | null {
  const kind = options.kind;
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';

  const resolveRequiredFallback = (): string | null => {
    switch (kind) {
      case 'model_front':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
      case 'preset_front':
      case 'combo_front':
        return resolveBffPresetOrComboFallback(options, trimmed);
      case 'preset_thumb':
        return resolvePresetThumbPath(
          resolveBffPresetOrComboFallback(options, trimmed),
        );
      default:
        return null;
    }
  };

  if (!trimmed) {
    return resolveRequiredFallback();
  }

  if (trimmed.toLowerCase().includes('atelier-private-tryon')) {
    return resolveRequiredFallback();
  }

  let normalized = trimmed;
  const internalMinioMatch = INTERNAL_MINIO_HOST_REGEX.exec(normalized);
  if (internalMinioMatch) {
    const base = (
      options.minioPublicBaseUrl ||
      process.env.MINIO_PUBLIC_URL ||
      'http://127.0.0.1:9000'
    ).replace(/\/+$/, '');
    normalized = `${base}${internalMinioMatch[1] ?? ''}`;
  }

  let pathname = normalized.split(/[?#]/)[0] ?? normalized;
  let isAbsoluteHttp = false;
  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized);
      pathname = parsed.pathname;
      isAbsoluteHttp = true;
    } catch {
      return resolveRequiredFallback();
    }
  }

  if (kind === 'accessory_cutout' || kind === 'hand_mask') {
    if (
      pathname.startsWith('/studio-looks/') ||
      pathname.startsWith('/assets/')
    ) {
      return null;
    }
    if (
      kind === 'accessory_cutout' &&
      UNCUTOUT_LOOKBOOK_IMAGE_REGEX.test(pathname)
    ) {
      return null;
    }
    if (
      isAbsoluteHttp ||
      PUBLIC_RELATIVE_ASSET_PREFIXES.some((prefix) =>
        normalized.startsWith(prefix),
      )
    ) {
      return normalized;
    }
    return null;
  }

  if (pathname.startsWith('/studio-looks/')) {
    const relative = pathname.slice('/studio-looks/'.length);
    if (
      relative.length > 0 &&
      !relative.includes('/') &&
      EXISTING_STUDIO_LOOK_FILES.has(relative)
    ) {
      const canonical = `/studio-looks/${relative}`;
      return kind === 'preset_thumb' ? resolvePresetThumbPath(canonical) : canonical;
    }
    switch (kind) {
      case 'model_front':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
      case 'model_back':
      case 'preset_back':
      case 'combo_back':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleBack;
      case 'preset_front':
      case 'combo_front':
        return resolveBffPresetOrComboFallback(options, pathname);
      case 'preset_thumb':
        return resolvePresetThumbPath(
          resolveBffPresetOrComboFallback(options, pathname),
        );
      case 'product_image':
        return resolveBffProductFallback(options, pathname);
      case 'fabric_closeup':
        return null;
    }
  }

  if (pathname.startsWith('/assets/')) {
    switch (kind) {
      case 'model_front':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
      case 'model_back':
      case 'preset_back':
      case 'combo_back':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleBack;
      case 'preset_front':
      case 'combo_front':
        return resolveBffPresetOrComboFallback(options, pathname);
      case 'preset_thumb':
        return resolvePresetThumbPath(
          resolveBffPresetOrComboFallback(options, pathname),
        );
      case 'product_image':
        return resolveBffProductFallback(options, pathname);
      case 'fabric_closeup':
        return null;
    }
  }

  if (
    isAbsoluteHttp ||
    PUBLIC_RELATIVE_ASSET_PREFIXES.some((prefix) =>
      normalized.startsWith(prefix),
    )
  ) {
    return kind === 'preset_thumb' ? resolvePresetThumbPath(normalized) : normalized;
  }

  return resolveRequiredFallback();
}

function normalizeStudioModelRecord(
  rawModel: unknown,
  minioPublicBaseUrl?: string | null,
): unknown {
  const model = asRecord(rawModel);
  if (!model) return rawModel;
  const gender = toNonEmptyString(model.gender);
  const baseFrontImageUrl =
    normalizeModelStylingAssetUrl(toNonEmptyString(model.baseFrontImageUrl), {
      kind: 'model_front',
      gender,
      minioPublicBaseUrl,
    }) ?? DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
  const baseBackImageUrl =
    model.baseBackImageUrl !== undefined
      ? normalizeModelStylingAssetUrl(toNonEmptyString(model.baseBackImageUrl), {
          kind: 'model_back',
          gender,
          minioPublicBaseUrl,
        })
      : undefined;
  const foregroundHandMaskUrl =
    model.foregroundHandMaskUrl !== undefined
      ? normalizeModelStylingAssetUrl(
          toNonEmptyString(model.foregroundHandMaskUrl),
          {
            kind: 'hand_mask',
            gender,
            minioPublicBaseUrl,
          },
        )
      : undefined;
  return {
    ...model,
    baseFrontImageUrl,
    ...(baseBackImageUrl !== undefined ? { baseBackImageUrl } : {}),
    ...(foregroundHandMaskUrl !== undefined ? { foregroundHandMaskUrl } : {}),
  };
}

function normalizeAccessoryOverlayRecord(
  rawOverlay: unknown,
  minioPublicBaseUrl?: string | null,
): unknown {
  if (rawOverlay === null || rawOverlay === undefined) {
    return rawOverlay;
  }
  const overlay = asRecord(rawOverlay);
  if (!overlay) return null;
  const validCutoutUrl = normalizeModelStylingAssetUrl(
    toNonEmptyString(overlay.accessoryCutoutUrl),
    {
      kind: 'accessory_cutout',
      minioPublicBaseUrl,
    },
  );
  if (!validCutoutUrl) {
    return null;
  }
  const validHandMaskUrl = normalizeModelStylingAssetUrl(
    toNonEmptyString(overlay.foregroundHandMaskUrl),
    {
      kind: 'hand_mask',
      minioPublicBaseUrl,
    },
  );
  return {
    ...overlay,
    accessoryCutoutUrl: validCutoutUrl,
    foregroundHandMaskUrl: validHandMaskUrl,
    handOcclusionEnabled:
      Boolean(overlay.handOcclusionEnabled) && Boolean(validHandMaskUrl),
  };
}

function normalizeStageOverlaysList(
  rawOverlays: unknown,
  minioPublicBaseUrl?: string | null,
): unknown[] | undefined {
  if (!Array.isArray(rawOverlays)) {
    return undefined;
  }
  return rawOverlays
    .map((item) => normalizeAccessoryOverlayRecord(item, minioPublicBaseUrl))
    .filter((item) => item !== null && item !== undefined);
}

function normalizeProductAssetFields(
  product: Record<string, unknown>,
  minioPublicBaseUrl?: string | null,
): Record<string, unknown> {
  const slug = toNonEmptyString(product.slug);
  const gender = toNonEmptyString(product.genderAffinity ?? product.gender);
  const patch: Record<string, unknown> = {};

  if (product.imageUrl !== undefined) {
    patch.imageUrl = normalizeModelStylingAssetUrl(
      toNonEmptyString(product.imageUrl),
      { kind: 'product_image', slug, gender, minioPublicBaseUrl },
    );
  }
  if (product.flatAssetUrl !== undefined) {
    const rawFlat = toNonEmptyString(product.flatAssetUrl);
    patch.flatAssetUrl = rawFlat
      ? normalizeModelStylingAssetUrl(rawFlat, {
          kind: 'product_image',
          slug,
          gender,
          minioPublicBaseUrl,
        })
      : null;
  }
  if (product.fabricCloseupUrl !== undefined) {
    patch.fabricCloseupUrl = normalizeModelStylingAssetUrl(
      toNonEmptyString(product.fabricCloseupUrl),
      { kind: 'fabric_closeup', slug, gender, minioPublicBaseUrl },
    );
  }
  if (product.accessoryCutoutUrl !== undefined) {
    patch.accessoryCutoutUrl = normalizeModelStylingAssetUrl(
      toNonEmptyString(product.accessoryCutoutUrl),
      { kind: 'accessory_cutout', slug, gender, minioPublicBaseUrl },
    );
  }

  return Object.keys(patch).length > 0 ? { ...product, ...patch } : product;
}

function createEmptyFlashSaleMaps(): FlashSaleOverlayMaps {
  return {
    bySkuId: new Map<string, FlashSaleOverlay>(),
    bySkuCode: new Map<string, FlashSaleOverlay>(),
    byProductId: new Map<string, FlashSaleOverlay>(),
    byProductWide: new Map<string, FlashSaleOverlay>(),
  };
}

function computeFlashDiscountPct(
  basePriceVnd: number,
  flashPriceVnd: number,
): number {
  if (!Number.isFinite(basePriceVnd) || basePriceVnd <= 0) {
    return 0;
  }
  if (!Number.isFinite(flashPriceVnd) || flashPriceVnd >= basePriceVnd) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(99, Math.round(((basePriceVnd - flashPriceVnd) / basePriceVnd) * 100)),
  );
}

interface FlashSaleLookupParams {
  skuId?: string | null;
  skuCode?: string | null;
  productId?: string | null;
  allowProductFallback?: boolean;
}

function resolveActiveFlashSaleOverlay(
  flashMaps: FlashSaleOverlayMaps | undefined,
  params: FlashSaleLookupParams,
): FlashSaleOverlay | null {
  if (!flashMaps) {
    return null;
  }

  const candidates: FlashSaleOverlay[] = [];
  if (params.skuId) {
    const hit = flashMaps.bySkuId.get(params.skuId);
    if (hit) candidates.push(hit);
  }
  if (params.skuCode) {
    const hit = flashMaps.bySkuCode.get(params.skuCode.toUpperCase());
    if (hit) candidates.push(hit);
  }

  if (candidates.length === 0 && params.productId) {
    const wideHit = flashMaps.byProductWide.get(params.productId);
    if (wideHit) {
      candidates.push(wideHit);
    } else if (params.allowProductFallback) {
      const prodHit = flashMaps.byProductId.get(params.productId);
      if (prodHit) {
        candidates.push(prodHit);
      }
    }
  }

  const active = candidates.filter(
    (entry) => entry.flashPriceVnd > 0 && entry.remainingQuota > 0,
  );
  if (active.length === 0) {
    return null;
  }
  active.sort((a, b) => a.flashPriceVnd - b.flashPriceVnd);
  return active[0] ?? null;
}

interface ProductFlashSummary {
  flashSaleActive: boolean;
  flashSalePriceVnd?: number;
  flashSaleItemId?: string | null;
  flashQuotaRemaining?: number;
  discountPct?: number;
}

function buildFlashSaleFieldsForPrice(
  basePriceVnd: number,
  overlay: FlashSaleOverlay | null,
): Record<string, unknown> {
  if (
    overlay &&
    overlay.remainingQuota > 0 &&
    overlay.flashPriceVnd > 0 &&
    (basePriceVnd === 0 || overlay.flashPriceVnd < basePriceVnd)
  ) {
    const discountPct = computeFlashDiscountPct(basePriceVnd, overlay.flashPriceVnd);
    return {
      flashSaleActive: true,
      flashSalePriceVnd: overlay.flashPriceVnd,
      flashSaleItemId: overlay.flashSaleItemId,
      flashQuotaRemaining: overlay.remainingQuota,
      salePriceVnd: overlay.flashPriceVnd,
      effectivePriceVnd: overlay.flashPriceVnd,
      discountPct,
    };
  }
  return {
    flashSaleActive: false,
  };
}

export interface PresetLowOrZeroStockWarning {
  slot: string;
  productId: string;
  title: string;
  availableQty: number;
}

const PRESET_SLOT_ID_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['HEADWEAR', 'headwearProductId'],
  ['TOP', 'topProductId'],
  ['BOTTOM', 'bottomProductId'],
  ['ONE_PIECE', 'onePieceProductId'],
  ['OUTERWEAR', 'outerwearProductId'],
  ['SOCKS', 'socksProductId'],
  ['FOOTWEAR', 'footwearProductId'],
  ['ACCESSORY', 'accessoryProductId'],
  ['COMPANION', 'companionProductId'],
] as const;


function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function toSafeNonNegInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

/**
 * Unconditional public/storefront Layer-5 redaction for Model Styling responses.
 * Combines `@atelier/ai-harness`'s `redactRestrictedFields()` with BFF's recursive
 * Layer-5 & Storefront sensitive-field strippers so 0 cost/WAC/COGS/margin/supplier
 * keys can ever leak out of BFF responses.
 */
export function sanitizePublicModelStylingPayload<T>(payload: T): T {
  const harnessRedacted = redactRestrictedFields(payload, [Role.CUSTOMER]);
  const layer5Redacted = redactBffLayer5Fields(harnessRedacted, [Role.CUSTOMER]);
  return stripStorefrontSensitiveFields(layer5Redacted);
}

function collectSkuIdsFromProduct(product: unknown, out: Set<string>): void {
  const rec = asRecord(product);
  if (!rec) return;

  const defaultSkuId = toNonEmptyString(rec.defaultSkuId);
  if (defaultSkuId) {
    out.add(defaultSkuId);
  }

  if (Array.isArray(rec.skus)) {
    for (const rawSku of rec.skus) {
      const sku = asRecord(rawSku);
      if (!sku) continue;
      const sid = toNonEmptyString(sku.skuId ?? sku.id);
      if (sid) {
        out.add(sid);
      }
    }
  }
}

function collectSkuIdsFromSlots(slots: unknown, out: Set<string>): void {
  const rec = asRecord(slots);
  if (!rec) return;

  const defaultSkuIds = asRecord(rec.defaultSkuIds);
  if (defaultSkuIds) {
    for (const val of Object.values(defaultSkuIds)) {
      const sid = toNonEmptyString(val);
      if (sid) {
        out.add(sid);
      }
    }
  }

  if (Array.isArray(rec.items)) {
    for (const rawItem of rec.items) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const sid = toNonEmptyString(item.skuId);
      if (sid) {
        out.add(sid);
      }
    }
  }
}

function enrichProductWithStock(
  rawProduct: unknown,
  stockMap: ReadonlyMap<string, number>,
  flashMaps?: FlashSaleOverlayMaps,
  minioPublicBaseUrl?: string | null,
): Record<string, unknown> | unknown {
  const rawRec = asRecord(rawProduct);
  if (!rawRec) {
    return rawProduct;
  }
  const product = normalizeProductAssetFields(rawRec, minioPublicBaseUrl);

  const productId = toNonEmptyString(product.productId ?? product.id);
  const rawSkus = Array.isArray(product.skus) ? product.skus : null;
  let totalAvailableQty = 0;
  let firstSkuId: string | null = null;
  let firstInStockSkuId: string | null = null;
  let firstInStockSizeCode: string | null = null;
  let enrichedSkus: unknown[] | undefined;

  const activeFlashBySkuId = new Map<
    string,
    { overlay: FlashSaleOverlay; basePriceVnd: number }
  >();
  let lowestSkuFlash: { overlay: FlashSaleOverlay; basePriceVnd: number } | null = null;

  if (rawSkus && rawSkus.length > 0) {
    enrichedSkus = rawSkus.map((rawSku) => {
      const sku = asRecord(rawSku);
      if (!sku) return rawSku;
      const sid = toNonEmptyString(sku.skuId ?? sku.id);
      const skuCode = toNonEmptyString(sku.skuCode);
      if (sid && !firstSkuId) {
        firstSkuId = sid;
      }

      const fallbackQty =
        typeof sku.availableQty === 'number' && Number.isFinite(sku.availableQty)
          ? Math.max(0, Math.round(sku.availableQty))
          : sku.inStock === true
            ? 1
            : 0;
      const availableQty =
        sid && stockMap.has(sid) ? (stockMap.get(sid) ?? 0) : fallbackQty;
      const inStock = availableQty > 0;
      totalAvailableQty += availableQty;

      if (inStock && sid && !firstInStockSkuId) {
        firstInStockSkuId = sid;
        firstInStockSizeCode = toNonEmptyString(sku.sizeCode);
      }

      let flashFields: Record<string, unknown> = {};
      if (flashMaps) {
        const skuBasePriceVnd = toSafeNonNegInt(
          sku.basePriceVnd ??
            sku.originalPriceVnd ??
            sku.priceVnd ??
            sku.salePriceVnd ??
            product.basePriceVnd ??
            product.minPriceVnd,
          0,
        );
        const skuOverlay = resolveActiveFlashSaleOverlay(flashMaps, {
          skuId: sid,
          skuCode,
          productId,
          allowProductFallback: !sid && !skuCode,
        });
        flashFields = buildFlashSaleFieldsForPrice(skuBasePriceVnd, skuOverlay);
        if (flashFields.flashSaleActive === true && skuOverlay) {
          const entry = { overlay: skuOverlay, basePriceVnd: skuBasePriceVnd };
          if (sid) {
            activeFlashBySkuId.set(sid, entry);
          }
          if (
            !lowestSkuFlash ||
            skuOverlay.flashPriceVnd < lowestSkuFlash.overlay.flashPriceVnd
          ) {
            lowestSkuFlash = entry;
          }
        }
      }

      return {
        ...sku,
        availableQty,
        inStock,
        lowStockWarning: availableQty > 0 && availableQty <= LOW_STOCK_THRESHOLD,
        ...flashFields,
      };
    });
  } else {
    const defaultSkuId = toNonEmptyString(product.defaultSkuId);
    if (defaultSkuId && stockMap.has(defaultSkuId)) {
      totalAvailableQty = stockMap.get(defaultSkuId) ?? 0;
    } else if (
      typeof product.availableQty === 'number' &&
      Number.isFinite(product.availableQty)
    ) {
      totalAvailableQty = Math.max(0, Math.round(product.availableQty));
    } else if (
      typeof product.totalAvailableQty === 'number' &&
      Number.isFinite(product.totalAvailableQty)
    ) {
      totalAvailableQty = Math.max(0, Math.round(product.totalAvailableQty));
    } else {
      totalAvailableQty = product.inStock === true ? 1 : 0;
    }
  }

  const inStock = totalAvailableQty > 0;
  const existingDefaultSkuId = toNonEmptyString(product.defaultSkuId);
  const resolvedDefaultSkuId =
    existingDefaultSkuId ?? firstInStockSkuId ?? firstSkuId ?? null;
  const existingDefaultSizeCode = toNonEmptyString(product.defaultSizeCode);

  let productFlashFields: Record<string, unknown> = {};
  if (flashMaps) {
    if (rawSkus && rawSkus.length > 0) {
      const preferred =
        (resolvedDefaultSkuId ? activeFlashBySkuId.get(resolvedDefaultSkuId) : null) ??
        lowestSkuFlash;
      if (preferred) {
        const productBasePriceVnd =
          preferred.basePriceVnd > 0
            ? preferred.basePriceVnd
            : toSafeNonNegInt(
                product.basePriceVnd ??
                  product.originalPriceVnd ??
                  product.minPriceVnd ??
                  product.priceVnd,
                0,
              );
        productFlashFields = buildFlashSaleFieldsForPrice(
          productBasePriceVnd,
          preferred.overlay,
        );
      } else {
        productFlashFields = { flashSaleActive: false };
      }
    } else {
      const productBasePriceVnd = toSafeNonNegInt(
        product.basePriceVnd ??
          product.originalPriceVnd ??
          product.minPriceVnd ??
          product.priceVnd ??
          product.salePriceVnd,
        0,
      );
      const productOverlay = resolveActiveFlashSaleOverlay(flashMaps, {
        skuId: resolvedDefaultSkuId,
        skuCode: toNonEmptyString(product.skuCode),
        productId,
        allowProductFallback: true,
      });
      productFlashFields = buildFlashSaleFieldsForPrice(
        productBasePriceVnd,
        productOverlay,
      );
    }
  }

  return {
    ...product,
    ...(enrichedSkus !== undefined ? { skus: enrichedSkus } : {}),
    ...(resolvedDefaultSkuId !== null ? { defaultSkuId: resolvedDefaultSkuId } : {}),
    ...(!existingDefaultSizeCode && firstInStockSizeCode
      ? { defaultSizeCode: firstInStockSizeCode }
      : {}),
    availableQty: totalAvailableQty,
    totalAvailableQty,
    inStock,
    ...productFlashFields,
  };
}

function buildProductFlashSummaryMap(
  enrichedProducts: readonly unknown[],
): Map<string, ProductFlashSummary> {
  const map = new Map<string, ProductFlashSummary>();
  for (const rawProd of enrichedProducts) {
    const prod = asRecord(rawProd);
    if (!prod) continue;
    const pid = toNonEmptyString(prod.productId ?? prod.id);
    if (!pid) continue;
    if (
      prod.flashSaleActive === true &&
      typeof prod.flashSalePriceVnd === 'number' &&
      Number.isFinite(prod.flashSalePriceVnd)
    ) {
      map.set(pid, {
        flashSaleActive: true,
        flashSalePriceVnd: prod.flashSalePriceVnd,
        flashSaleItemId: toNonEmptyString(prod.flashSaleItemId),
        flashQuotaRemaining: toSafeNonNegInt(prod.flashQuotaRemaining, 0),
        discountPct: toSafeNonNegInt(prod.discountPct, 0),
      });
    } else if (prod.flashSaleActive === false) {
      map.set(pid, { flashSaleActive: false });
    }
  }
  return map;
}

function enrichSlotsWithStock(
  rawSlots: unknown,
  stockMap: ReadonlyMap<string, number>,
  productInStockMap: ReadonlyMap<string, { inStock: boolean; availableQty: number }>,
  flashMaps?: FlashSaleOverlayMaps,
  productFlashMap?: ReadonlyMap<string, ProductFlashSummary>,
  minioPublicBaseUrl?: string | null,
): unknown {
  const slots = asRecord(rawSlots);
  if (!slots || !Array.isArray(slots.items)) {
    return rawSlots;
  }

  const enrichedItems = slots.items.map((rawItem) => {
    const item = asRecord(rawItem);
    if (!item) return rawItem;
    const sid = toNonEmptyString(item.skuId);
    const skuCode = toNonEmptyString(item.skuCode);
    const pid = toNonEmptyString(item.productId);
    const normalizedImagePatch: Record<string, unknown> =
      item.imageUrl !== undefined
        ? {
            imageUrl: normalizeModelStylingAssetUrl(
              toNonEmptyString(item.imageUrl),
              {
                kind: 'product_image',
                slug: toNonEmptyString(item.slug),
                gender: toNonEmptyString(item.genderAffinity),
                minioPublicBaseUrl,
              },
            ),
          }
        : {};

    let stockPatch: Record<string, unknown> = {};
    if (sid && stockMap.has(sid)) {
      const availableQty = stockMap.get(sid) ?? 0;
      stockPatch = {
        availableQty,
        inStock: availableQty > 0,
      };
    } else if (pid && productInStockMap.has(pid)) {
      const info = productInStockMap.get(pid)!;
      stockPatch = {
        availableQty: info.availableQty,
        inStock: info.inStock,
      };
    }

    let flashPatch: Record<string, unknown> = {};
    if (flashMaps) {
      const basePriceVnd = toSafeNonNegInt(
        item.basePriceVnd ?? item.priceVnd ?? item.salePriceVnd,
        0,
      );
      const overlay = resolveActiveFlashSaleOverlay(flashMaps, {
        skuId: sid,
        skuCode,
        productId: pid,
        allowProductFallback: !sid && !skuCode,
      });
      if (overlay) {
        flashPatch = buildFlashSaleFieldsForPrice(basePriceVnd, overlay);
      } else if (pid && productFlashMap?.has(pid)) {
        const prodFlash = productFlashMap.get(pid)!;
        if (prodFlash.flashSaleActive && prodFlash.flashSalePriceVnd !== undefined) {
          flashPatch = {
            flashSaleActive: true,
            flashSalePriceVnd: prodFlash.flashSalePriceVnd,
            flashSaleItemId: prodFlash.flashSaleItemId ?? null,
            flashQuotaRemaining: prodFlash.flashQuotaRemaining ?? 0,
            salePriceVnd: prodFlash.flashSalePriceVnd,
            effectivePriceVnd: prodFlash.flashSalePriceVnd,
            discountPct: prodFlash.discountPct ?? 0,
          };
        } else {
          flashPatch = { flashSaleActive: false };
        }
      } else {
        flashPatch = { flashSaleActive: false };
      }
    }

    if (
      Object.keys(stockPatch).length === 0 &&
      Object.keys(flashPatch).length === 0 &&
      Object.keys(normalizedImagePatch).length === 0
    ) {
      return item;
    }

    return {
      ...item,
      ...normalizedImagePatch,
      ...stockPatch,
      ...flashPatch,
    };
  });

  return {
    ...slots,
    items: enrichedItems,
  };
}

function collectSkuIdsFromHotspots(hotspots: unknown, out: Set<string>): void {
  if (!Array.isArray(hotspots)) return;
  for (const rawPin of hotspots) {
    const pin = asRecord(rawPin);
    if (!pin) continue;
    const sid = toNonEmptyString(pin.skuId ?? pin.defaultSkuId);
    if (sid) {
      out.add(sid);
    }
  }
}

function collectSkuIdsFromComboRecord(comboRecord: unknown, out: Set<string>): void {
  const rec = asRecord(comboRecord);
  if (!rec) return;
  collectSkuIdsFromProduct(rec, out);
  collectSkuIdsFromSlots(rec.slots, out);
  collectSkuIdsFromHotspots(rec.hotspots, out);
  if (Array.isArray(rec.resolvedProducts)) {
    for (const prod of rec.resolvedProducts) {
      collectSkuIdsFromProduct(prod, out);
    }
  }
}

function enrichHotspotsWithStock(
  rawHotspots: unknown,
  productInStockMap: ReadonlyMap<string, { inStock: boolean; availableQty: number }>,
  stockMap?: ReadonlyMap<string, number>,
): unknown {
  if (!Array.isArray(rawHotspots)) {
    return rawHotspots;
  }
  return rawHotspots.map((rawPin) => {
    const pin = asRecord(rawPin);
    if (!pin) return rawPin;
    const sid = toNonEmptyString(pin.skuId ?? pin.defaultSkuId);
    if (sid && stockMap?.has(sid)) {
      const availableQty = stockMap.get(sid) ?? 0;
      return {
        ...pin,
        availableQty,
        inStock: availableQty > 0,
      };
    }
    const pid = toNonEmptyString(pin.productId);
    if (!pid || !productInStockMap.has(pid)) {
      return pin;
    }
    const info = productInStockMap.get(pid)!;
    return {
      ...pin,
      inStock: info.inStock,
      ...(pin.availableQty !== undefined ? { availableQty: info.availableQty } : {}),
    };
  });
}

function enrichComboRecordWithStock(
  rawComboRecord: unknown,
  stockMap: ReadonlyMap<string, number>,
  outerProductInStockMap: ReadonlyMap<string, { inStock: boolean; availableQty: number }>,
  flashMaps?: FlashSaleOverlayMaps,
  outerProductFlashMap?: ReadonlyMap<string, ProductFlashSummary>,
  minioPublicBaseUrl?: string | null,
  genderHint?: string | null,
): unknown {
  const combo = asRecord(rawComboRecord);
  if (!combo) {
    return rawComboRecord;
  }

  const enrichedResolvedProducts = Array.isArray(combo.resolvedProducts)
    ? combo.resolvedProducts.map((prod) =>
        enrichProductWithStock(prod, stockMap, flashMaps, minioPublicBaseUrl),
      )
    : combo.resolvedProducts;

  const mergedProductInStockMap = new Map<
    string,
    { inStock: boolean; availableQty: number }
  >(outerProductInStockMap);
  const mergedProductFlashMap = new Map<string, ProductFlashSummary>(
    outerProductFlashMap ?? [],
  );
  if (Array.isArray(enrichedResolvedProducts)) {
    for (const [pid, info] of buildProductInStockMap(enrichedResolvedProducts).entries()) {
      mergedProductInStockMap.set(pid, info);
    }
    if (flashMaps) {
      for (const [pid, info] of buildProductFlashSummaryMap(
        enrichedResolvedProducts,
      ).entries()) {
        mergedProductFlashMap.set(pid, info);
      }
    }
  }

  const enrichedSlots = enrichSlotsWithStock(
    combo.slots,
    stockMap,
    mergedProductInStockMap,
    flashMaps,
    mergedProductFlashMap,
    minioPublicBaseUrl,
  );
  const enrichedHotspots = enrichHotspotsWithStock(
    combo.hotspots,
    mergedProductInStockMap,
    stockMap,
  );

  const normalizedFrontUrl =
    combo.frontImageUrl !== undefined
      ? normalizeModelStylingAssetUrl(toNonEmptyString(combo.frontImageUrl), {
          kind: 'combo_front',
          gender: genderHint,
          minioPublicBaseUrl,
        })
      : undefined;
  const normalizedBackUrl =
    combo.backImageUrl !== undefined
      ? normalizeModelStylingAssetUrl(toNonEmptyString(combo.backImageUrl), {
          kind: 'combo_back',
          gender: genderHint,
          minioPublicBaseUrl,
        })
      : undefined;

  const enrichedSkus = Array.isArray(combo.skus)
    ? combo.skus.map((rawSku) => {
        const sku = asRecord(rawSku);
        if (!sku) return rawSku;
        const sid = toNonEmptyString(sku.skuId ?? sku.id);
        const skuCode = toNonEmptyString(sku.skuCode);
        const pid = toNonEmptyString(sku.productId);
        const hasLiveStock = Boolean(sid && stockMap.has(sid));
        const availableQty = hasLiveStock ? (stockMap.get(sid!) ?? 0) : undefined;
        let flashFields: Record<string, unknown> = {};
        if (flashMaps) {
          const basePriceVnd = toSafeNonNegInt(
            sku.basePriceVnd ?? sku.originalPriceVnd ?? sku.priceVnd ?? sku.salePriceVnd,
            0,
          );
          const overlay = resolveActiveFlashSaleOverlay(flashMaps, {
            skuId: sid,
            skuCode,
            productId: pid,
            allowProductFallback: !sid && !skuCode,
          });
          flashFields = buildFlashSaleFieldsForPrice(basePriceVnd, overlay);
        }
        if (!hasLiveStock && Object.keys(flashFields).length === 0) {
          return sku;
        }
        return {
          ...sku,
          ...(hasLiveStock && availableQty !== undefined
            ? {
                availableQty,
                inStock: availableQty > 0,
                lowStockWarning:
                  availableQty > 0 && availableQty <= LOW_STOCK_THRESHOLD,
              }
            : {}),
          ...flashFields,
        };
      })
    : combo.skus;

  return {
    ...combo,
    ...(normalizedFrontUrl !== undefined ? { frontImageUrl: normalizedFrontUrl } : {}),
    ...(normalizedBackUrl !== undefined ? { backImageUrl: normalizedBackUrl } : {}),
    ...(enrichedResolvedProducts !== undefined
      ? { resolvedProducts: enrichedResolvedProducts }
      : {}),
    ...(enrichedSlots !== undefined ? { slots: enrichedSlots } : {}),
    ...(enrichedHotspots !== undefined ? { hotspots: enrichedHotspots } : {}),
    ...(enrichedSkus !== undefined ? { skus: enrichedSkus } : {}),
  };
}

function buildProductInStockMap(
  enrichedProducts: readonly unknown[],
): Map<string, { inStock: boolean; availableQty: number }> {
  const map = new Map<string, { inStock: boolean; availableQty: number }>();
  for (const rawProd of enrichedProducts) {
    const prod = asRecord(rawProd);
    if (!prod) continue;
    const pid = toNonEmptyString(prod.productId ?? prod.id);
    if (!pid) continue;
    const availableQty = toSafeNonNegInt(
      prod.availableQty ?? prod.totalAvailableQty,
      0,
    );
    map.set(pid, {
      inStock: prod.inStock === true || availableQty > 0,
      availableQty,
    });
  }
  return map;
}

function extractCandidateArray(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const root = asRecord(body);
  if (!root) return [];
  const data = root.data !== undefined ? root.data : root;
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const dataObj = asRecord(data);
  if (!dataObj) return [];
  const list = dataObj.items ?? dataObj.candidates ?? dataObj.products ?? dataObj.list;
  if (Array.isArray(list)) {
    return list.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  return [];
}

function collectSkuIdsFromPreset(rawPreset: unknown, out: Set<string>): void {
  const preset = asRecord(rawPreset);
  if (!preset) return;
  if (Array.isArray(preset.resolvedProducts)) {
    for (const prod of preset.resolvedProducts) {
      collectSkuIdsFromProduct(prod, out);
    }
  }
  collectSkuIdsFromSlots(preset.slots, out);
  collectSkuIdsFromHotspots(preset.hotspots, out);
}

function enrichAdminPresetWithStockAndWarnings(
  rawPreset: unknown,
  stockMap: ReadonlyMap<string, number>,
): {
  preset: unknown;
  lowOrZeroStockWarnings: PresetLowOrZeroStockWarning[];
} {
  const preset = asRecord(rawPreset);
  if (!preset) {
    return { preset: rawPreset, lowOrZeroStockWarnings: [] };
  }

  const enrichedResolvedProducts = Array.isArray(preset.resolvedProducts)
    ? preset.resolvedProducts.map((prod) => enrichProductWithStock(prod, stockMap))
    : preset.resolvedProducts;

  const productInStockMap = Array.isArray(enrichedResolvedProducts)
    ? buildProductInStockMap(enrichedResolvedProducts)
    : new Map<string, { inStock: boolean; availableQty: number }>();

  const enrichedSlots = enrichSlotsWithStock(
    preset.slots,
    stockMap,
    productInStockMap,
  );
  const enrichedHotspots = enrichHotspotsWithStock(
    preset.hotspots,
    productInStockMap,
    stockMap,
  );

  const slotByProductId = new Map<string, string>();
  const titleByProductId = new Map<string, string>();

  const slotsRec = asRecord(enrichedSlots);
  if (slotsRec) {
    for (const [slotName, fieldName] of PRESET_SLOT_ID_FIELDS) {
      const pid = toNonEmptyString(slotsRec[fieldName]);
      if (pid && !slotByProductId.has(pid)) {
        slotByProductId.set(pid, slotName);
      }
    }
    if (Array.isArray(slotsRec.items)) {
      for (const rawItem of slotsRec.items) {
        const item = asRecord(rawItem);
        if (!item) continue;
        const pid = toNonEmptyString(item.productId);
        const slot = toNonEmptyString(item.slot);
        const title = toNonEmptyString(item.title ?? item.name);
        if (pid && slot && !slotByProductId.has(pid)) {
          slotByProductId.set(pid, slot);
        }
        if (pid && title && !titleByProductId.has(pid)) {
          titleByProductId.set(pid, title);
        }
      }
    }
  }

  if (Array.isArray(enrichedHotspots)) {
    for (const rawPin of enrichedHotspots) {
      const pin = asRecord(rawPin);
      if (!pin) continue;
      const pid = toNonEmptyString(pin.productId);
      const slot = toNonEmptyString(pin.slot);
      const label = toNonEmptyString(pin.labelVi ?? pin.title);
      if (pid && slot && !slotByProductId.has(pid)) {
        slotByProductId.set(pid, slot);
      }
      if (pid && label && !titleByProductId.has(pid)) {
        titleByProductId.set(pid, label);
      }
    }
  }

  const lowOrZeroStockWarnings: PresetLowOrZeroStockWarning[] = [];
  const warnedProductIds = new Set<string>();
  const coveredProductIds = new Set<string>();

  if (Array.isArray(enrichedResolvedProducts)) {
    for (const rawProd of enrichedResolvedProducts) {
      const prod = asRecord(rawProd);
      if (!prod) continue;
      const pid = toNonEmptyString(prod.productId ?? prod.id);
      if (!pid) continue;
      coveredProductIds.add(pid);
      const availableQty = toSafeNonNegInt(
        prod.availableQty ?? prod.totalAvailableQty,
        0,
      );
      const slot =
        toNonEmptyString(prod.outfitSlot ?? prod.slot) ??
        slotByProductId.get(pid) ??
        'UNKNOWN';
      const title =
        toNonEmptyString(prod.title ?? prod.name) ??
        titleByProductId.get(pid) ??
        pid;
      if (availableQty <= 0 && !warnedProductIds.has(pid)) {
        warnedProductIds.add(pid);
        lowOrZeroStockWarnings.push({
          slot,
          productId: pid,
          title,
          availableQty,
        });
      }
    }
  }

  if (slotsRec && Array.isArray(slotsRec.items)) {
    for (const rawItem of slotsRec.items) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const pid = toNonEmptyString(item.productId);
      if (!pid || coveredProductIds.has(pid)) continue;
      const sid = toNonEmptyString(item.skuId);
      let availableQty: number | null = null;
      if (typeof item.availableQty === 'number' && Number.isFinite(item.availableQty)) {
        availableQty = Math.max(0, Math.round(item.availableQty));
      } else if (sid && stockMap.has(sid)) {
        availableQty = stockMap.get(sid) ?? 0;
      } else if (item.inStock === false) {
        availableQty = 0;
      }
      if (availableQty === null) continue;
      coveredProductIds.add(pid);
      if (availableQty <= 0 && !warnedProductIds.has(pid)) {
        warnedProductIds.add(pid);
        lowOrZeroStockWarnings.push({
          slot: toNonEmptyString(item.slot) ?? slotByProductId.get(pid) ?? 'UNKNOWN',
          productId: pid,
          title:
            toNonEmptyString(item.title ?? item.name) ??
            titleByProductId.get(pid) ??
            pid,
          availableQty,
        });
      }
    }
  }

  const defaultSkuIds = asRecord(slotsRec?.defaultSkuIds);
  if (slotsRec && defaultSkuIds) {
    for (const [slotName, fieldName] of PRESET_SLOT_ID_FIELDS) {
      const pid = toNonEmptyString(slotsRec[fieldName]);
      if (!pid || coveredProductIds.has(pid)) continue;
      const sid = toNonEmptyString(defaultSkuIds[slotName]);
      if (!sid || !stockMap.has(sid)) continue;
      const availableQty = stockMap.get(sid) ?? 0;
      coveredProductIds.add(pid);
      if (availableQty <= 0 && !warnedProductIds.has(pid)) {
        warnedProductIds.add(pid);
        lowOrZeroStockWarnings.push({
          slot: slotName,
          productId: pid,
          title: titleByProductId.get(pid) ?? pid,
          availableQty,
        });
      }
    }
  }

  const allInStock =
    Array.isArray(enrichedResolvedProducts) && enrichedResolvedProducts.length > 0
      ? enrichedResolvedProducts.every((item) => asRecord(item)?.inStock === true)
      : coveredProductIds.size > 0
        ? lowOrZeroStockWarnings.length === 0
        : preset.allInStock;

  return {
    preset: {
      ...preset,
      ...(enrichedResolvedProducts !== undefined
        ? { resolvedProducts: enrichedResolvedProducts }
        : {}),
      ...(enrichedSlots !== undefined ? { slots: enrichedSlots } : {}),
      ...(enrichedHotspots !== undefined ? { hotspots: enrichedHotspots } : {}),
      ...(allInStock !== undefined ? { allInStock } : {}),
      lowOrZeroStockWarnings,
    },
    lowOrZeroStockWarnings,
  };
}

function transformEnvelopeData(
  payload: unknown,
  transformer: (data: unknown) => unknown,
): unknown {
  const root = asRecord(payload);
  if (root && 'data' in root && root.data !== undefined && root.data !== null) {
    return {
      ...root,
      data: transformer(root.data),
    };
  }
  return transformer(payload);
}

@Injectable()
export class ModelStylingInventoryService {
  private readonly vitrine: BrandLineVitrineService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Optional()
    @Inject(BrandLineVitrineService)
    vitrine?: BrandLineVitrineService,
  ) {
    this.vitrine = vitrine ?? new BrandLineVitrineService(config, proxy);
  }

  public async fetchAvailabilityMap(
    skuIds: readonly string[],
    correlationId?: string,
  ): Promise<Map<string, number>> {
    return this.vitrine.fetchInventoryAvailabilityMap(skuIds, correlationId);
  }

  public async fetchActiveFlashSaleMaps(
    correlationId?: string,
  ): Promise<FlashSaleOverlayMaps> {
    return this.vitrine
      .fetchActiveFlashSaleOverlays(correlationId)
      .catch(() => createEmptyFlashSaleMaps());
  }

  public resolveFlashSaleForSku(
    flashMaps: FlashSaleOverlayMaps,
    params: {
      skuId?: string | null;
      skuCode?: string | null;
      productId?: string | null;
      allowProductFallback?: boolean;
    },
  ): FlashSaleOverlay | null {
    return resolveActiveFlashSaleOverlay(flashMaps, params);
  }

  /**
   * Enriches Admin `GET /presets` payload with live `availableQty` from `inventory (:4004)`
   * and attaches `lowOrZeroStockWarnings` on each preset (role-aware Layer-5 redaction
   * is applied by `AdminModelStylingController`).
   */
  public async enrichAdminPresetsPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const skuIds = new Set<string>();
    const root = asRecord(payload);
    const dataVal = root && 'data' in root ? root.data : payload;
    const dataObj = asRecord(dataVal);

    const candidateLists: unknown[][] = [];
    if (Array.isArray(dataVal)) {
      candidateLists.push(dataVal);
    } else if (dataObj) {
      if (Array.isArray(dataObj.presets)) candidateLists.push(dataObj.presets);
      if (Array.isArray(dataObj.items)) candidateLists.push(dataObj.items);
    }

    for (const list of candidateLists) {
      for (const rawPreset of list) {
        collectSkuIdsFromPreset(rawPreset, skuIds);
      }
    }

    const stockMap =
      skuIds.size > 0
        ? await this.fetchAvailabilityMap(Array.from(skuIds), correlationId)
        : new Map<string, number>();

    const enrichList = (list: unknown[]): unknown[] =>
      list.map(
        (rawPreset) =>
          enrichAdminPresetWithStockAndWarnings(rawPreset, stockMap).preset,
      );

    return transformEnvelopeData(payload, (rawData) => {
      if (Array.isArray(rawData)) {
        return enrichList(rawData);
      }
      const data = asRecord(rawData);
      if (!data) return rawData;

      const hasPresets = Array.isArray(data.presets);
      const hasItems = Array.isArray(data.items);
      if (!hasPresets && !hasItems) {
        return rawData;
      }

      const enrichedPresets = hasPresets
        ? enrichList(data.presets as unknown[])
        : undefined;
      const enrichedItems = hasItems
        ? hasPresets && data.items === data.presets
          ? enrichedPresets
          : enrichList(data.items as unknown[])
        : undefined;

      return {
        ...data,
        ...(enrichedPresets !== undefined ? { presets: enrichedPresets } : {}),
        ...(enrichedItems !== undefined ? { items: enrichedItems } : {}),
      };
    });
  }

  /**
   * Enriches Admin `POST /presets/:id/publish` response with live `availableQty`
   * from `inventory (:4004)` and attaches `lowOrZeroStockWarnings` on both the
   * preset object and the response `data` envelope.
   */
  public async enrichAdminPublishPresetPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const skuIds = new Set<string>();
    const root = asRecord(payload);
    const dataObj = asRecord(root && 'data' in root ? root.data : payload);
    if (!dataObj) {
      return payload;
    }

    const targetPreset = asRecord(dataObj.preset) ?? dataObj;
    collectSkuIdsFromPreset(targetPreset, skuIds);

    const stockMap =
      skuIds.size > 0
        ? await this.fetchAvailabilityMap(Array.from(skuIds), correlationId)
        : new Map<string, number>();

    return transformEnvelopeData(payload, (rawData) => {
      const data = asRecord(rawData);
      if (!data) return rawData;

      if (asRecord(data.preset)) {
        const { preset, lowOrZeroStockWarnings } =
          enrichAdminPresetWithStockAndWarnings(data.preset, stockMap);
        return {
          ...data,
          preset,
          lowOrZeroStockWarnings,
        };
      }

      const { preset } = enrichAdminPresetWithStockAndWarnings(data, stockMap);
      return preset;
    });
  }

  public async enrichBootstrapPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const skuIds = new Set<string>();
    const root = asRecord(payload);
    const dataObj = asRecord(root?.data) ?? root;
    const presets = Array.isArray(dataObj?.presets) ? dataObj.presets : [];

    for (const rawPreset of presets) {
      const preset = asRecord(rawPreset);
      if (!preset) continue;
      if (Array.isArray(preset.resolvedProducts)) {
        for (const prod of preset.resolvedProducts) {
          collectSkuIdsFromProduct(prod, skuIds);
        }
      }
      collectSkuIdsFromSlots(preset.slots, skuIds);
    }

    const [stockMap, flashMaps] = await Promise.all([
      this.fetchAvailabilityMap(Array.from(skuIds), correlationId),
      this.fetchActiveFlashSaleMaps(correlationId),
    ]);

    const enriched = transformEnvelopeData(payload, (rawData) => {
      const data = asRecord(rawData);
      if (!data) {
        return rawData;
      }

      const minioBase = this.config.minioPublicUrl;
      const normalizedStudioModels = Array.isArray(data.studioModels)
        ? data.studioModels.map((rawModel) =>
            normalizeStudioModelRecord(rawModel, minioBase),
          )
        : data.studioModels;

      const enrichedPresets = Array.isArray(data.presets)
        ? data.presets.map((rawPreset) => {
            const preset = asRecord(rawPreset);
            if (!preset) return rawPreset;

            const presetGender = toNonEmptyString(
              preset.modelGender ?? asRecord(preset.studioModel)?.gender,
            );
            const presetCode = toNonEmptyString(preset.presetCode ?? preset.code);
            const presetSlug = toNonEmptyString(preset.slug);
            const presetOccasion = toNonEmptyString(
              preset.occasion ?? preset.occasionTag,
            );
            const rawFront = toNonEmptyString(
              preset.frontImageUrl ?? preset.heroImageUrl,
            );
            const normalizedFront = normalizeModelStylingAssetUrl(rawFront, {
              kind: 'preset_front',
              gender: presetGender,
              presetCode,
              slug: presetSlug,
              occasion: presetOccasion,
              minioPublicBaseUrl: minioBase,
            });
            const normalizedBack =
              preset.backImageUrl !== undefined
                ? normalizeModelStylingAssetUrl(
                    toNonEmptyString(preset.backImageUrl),
                    {
                      kind: 'preset_back',
                      gender: presetGender,
                      presetCode,
                      slug: presetSlug,
                      occasion: presetOccasion,
                      minioPublicBaseUrl: minioBase,
                    },
                  )
                : undefined;
            const normalizedThumb = normalizedFront
              ? resolvePresetThumbPath(normalizedFront)
              : undefined;
            const normalizedStudioModel =
              preset.studioModel !== undefined
                ? normalizeStudioModelRecord(preset.studioModel, minioBase)
                : undefined;

            const enrichedResolvedProducts = Array.isArray(preset.resolvedProducts)
              ? preset.resolvedProducts.map((prod) =>
                  enrichProductWithStock(prod, stockMap, flashMaps, minioBase),
                )
              : preset.resolvedProducts;

            const productInStockMap = Array.isArray(enrichedResolvedProducts)
              ? buildProductInStockMap(enrichedResolvedProducts)
              : new Map<string, { inStock: boolean; availableQty: number }>();
            const productFlashMap = Array.isArray(enrichedResolvedProducts)
              ? buildProductFlashSummaryMap(enrichedResolvedProducts)
              : new Map<string, ProductFlashSummary>();

            const enrichedSlots = enrichSlotsWithStock(
              preset.slots,
              stockMap,
              productInStockMap,
              flashMaps,
              productFlashMap,
              minioBase,
            );
            const enrichedHotspots = enrichHotspotsWithStock(
              preset.hotspots,
              productInStockMap,
            );
            const allInStock =
              Array.isArray(enrichedResolvedProducts) &&
              enrichedResolvedProducts.length > 0
                ? enrichedResolvedProducts.every(
                    (item) => asRecord(item)?.inStock === true,
                  )
                : preset.allInStock;

            const normalizedAccessoryOverlay =
              preset.accessoryOverlay !== undefined
                ? normalizeAccessoryOverlayRecord(
                    preset.accessoryOverlay,
                    minioBase,
                  )
                : undefined;
            const normalizedStageOverlays = normalizeStageOverlaysList(
              preset.stageOverlays,
              minioBase,
            );

            return {
              ...preset,
              ...(normalizedFront
                ? {
                    heroImageUrl: normalizedFront,
                    ...(preset.frontImageUrl !== undefined
                      ? { frontImageUrl: normalizedFront }
                      : {}),
                  }
                : {}),
              ...(normalizedBack !== undefined
                ? { backImageUrl: normalizedBack }
                : {}),
              ...(normalizedThumb !== undefined
                ? { thumbnailUrl: normalizedThumb }
                : {}),
              ...(normalizedStudioModel !== undefined
                ? { studioModel: normalizedStudioModel }
                : {}),
              ...(enrichedResolvedProducts !== undefined
                ? { resolvedProducts: enrichedResolvedProducts }
                : {}),
              ...(enrichedSlots !== undefined ? { slots: enrichedSlots } : {}),
              ...(enrichedHotspots !== undefined
                ? { hotspots: enrichedHotspots }
                : {}),
              ...(normalizedAccessoryOverlay !== undefined
                ? { accessoryOverlay: normalizedAccessoryOverlay }
                : {}),
              ...(normalizedStageOverlays !== undefined
                ? { stageOverlays: normalizedStageOverlays }
                : {}),
              ...(allInStock !== undefined ? { allInStock } : {}),
            };
          })
        : data.presets;

      const normalizedBrands = Array.isArray(data.brands)
        ? data.brands
            .map((rawBrand) => {
              const b = asRecord(rawBrand);
              if (!b) return null;
              const id = toNonEmptyString(b.id);
              const slug = toNonEmptyString(b.slug);
              const name = toNonEmptyString(b.name);
              if (!id || !slug || !name) return null;
              return {
                id,
                slug,
                name,
                productCount: toSafeNonNegInt(b.productCount, 0),
              };
            })
            .filter(
              (
                item,
              ): item is {
                id: string;
                slug: string;
                name: string;
                productCount: number;
              } => item !== null,
            )
        : undefined;

      return {
        ...data,
        ...(normalizedStudioModels !== undefined
          ? { studioModels: normalizedStudioModels }
          : {}),
        ...(enrichedPresets !== undefined ? { presets: enrichedPresets } : {}),
        ...(normalizedBrands !== undefined ? { brands: normalizedBrands } : {}),
      };
    });

    return sanitizePublicModelStylingPayload(enriched);
  }

  public async enrichResolveSlotsPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const skuIds = new Set<string>();
    const root = asRecord(payload);
    const dataObj = asRecord(root?.data) ?? root;

    if (Array.isArray(dataObj?.resolvedProducts)) {
      for (const prod of dataObj.resolvedProducts) {
        collectSkuIdsFromProduct(prod, skuIds);
      }
    }
    collectSkuIdsFromSlots(dataObj?.slots, skuIds);
    collectSkuIdsFromHotspots(dataObj?.hotspots, skuIds);
    collectSkuIdsFromComboRecord(dataObj?.comboRecord, skuIds);

    const [stockMap, flashMaps] = await Promise.all([
      this.fetchAvailabilityMap(Array.from(skuIds), correlationId),
      this.fetchActiveFlashSaleMaps(correlationId),
    ]);

    const enriched = transformEnvelopeData(payload, (rawData) => {
      const data = asRecord(rawData);
      if (!data) return rawData;

      const minioBase = this.config.minioPublicUrl;
      const activeGender = toNonEmptyString(data.activeModelGender);

      const enrichedResolvedProducts = Array.isArray(data.resolvedProducts)
        ? data.resolvedProducts.map((prod) =>
            enrichProductWithStock(prod, stockMap, flashMaps, minioBase),
          )
        : data.resolvedProducts;

      const productInStockMap = Array.isArray(enrichedResolvedProducts)
        ? buildProductInStockMap(enrichedResolvedProducts)
        : new Map<string, { inStock: boolean; availableQty: number }>();
      const productFlashMap = Array.isArray(enrichedResolvedProducts)
        ? buildProductFlashSummaryMap(enrichedResolvedProducts)
        : new Map<string, ProductFlashSummary>();

      const enrichedSlots = enrichSlotsWithStock(
        data.slots,
        stockMap,
        productInStockMap,
        flashMaps,
        productFlashMap,
        minioBase,
      );
      const enrichedHotspots = enrichHotspotsWithStock(
        data.hotspots,
        productInStockMap,
        stockMap,
      );
      const enrichedComboRecord = enrichComboRecordWithStock(
        data.comboRecord,
        stockMap,
        productInStockMap,
        flashMaps,
        productFlashMap,
        minioBase,
        activeGender,
      );
      const normalizedAccessoryOverlay =
        data.accessoryOverlay !== undefined
          ? normalizeAccessoryOverlayRecord(data.accessoryOverlay, minioBase)
          : undefined;
      const normalizedStageOverlays = normalizeStageOverlaysList(
        data.stageOverlays,
        minioBase,
      );

      const defaultTier2Hints =
        data.applied !== false && data.cacheHit === false
          ? {
              ...(data.renderTier === undefined
                ? { renderTier: ModelRenderTier.TIER2_ONDEMAND_AI }
                : {}),
              ...(data.requiresOnDemandRender === undefined
                ? { requiresOnDemandRender: true }
                : {}),
              ...(data.targetStudioModelId === undefined &&
              typeof data.activeStudioModelId === 'string'
                ? { targetStudioModelId: data.activeStudioModelId }
                : {}),
            }
          : {};

      return {
        ...data,
        ...defaultTier2Hints,
        ...(enrichedResolvedProducts !== undefined
          ? { resolvedProducts: enrichedResolvedProducts }
          : {}),
        ...(enrichedSlots !== undefined ? { slots: enrichedSlots } : {}),
        ...(enrichedHotspots !== undefined ? { hotspots: enrichedHotspots } : {}),
        ...(enrichedComboRecord !== undefined
          ? { comboRecord: enrichedComboRecord }
          : {}),
        ...(normalizedAccessoryOverlay !== undefined
          ? { accessoryOverlay: normalizedAccessoryOverlay }
          : {}),
        ...(normalizedStageOverlays !== undefined
          ? { stageOverlays: normalizedStageOverlays }
          : {}),
      };
    });

    return sanitizePublicModelStylingPayload(enriched);
  }

  /**
   * Enriches a Tier-2 `ModelComboRenderJobDto` response (when `SUCCEEDED` or `CACHE_HIT`)
   * with live `availableQty` & `inStock` from `inventory (:4004)` and active Flash Sale pricing
   * from `payment-promo (:4007)` across `resolvedProducts`, `slots`, `hotspots`, and
   * `comboRecord`, then unconditionally applies Layer-5 redaction.
   */
  public async enrichRenderJobPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const root = asRecord(payload);
    const dataObj = asRecord(root?.data) ?? root;
    if (!dataObj) {
      return sanitizePublicModelStylingPayload(payload);
    }

    const skuIds = new Set<string>();
    if (Array.isArray(dataObj.resolvedProducts)) {
      for (const prod of dataObj.resolvedProducts) {
        collectSkuIdsFromProduct(prod, skuIds);
      }
    }
    collectSkuIdsFromSlots(dataObj.slots, skuIds);
    collectSkuIdsFromHotspots(dataObj.hotspots, skuIds);
    collectSkuIdsFromComboRecord(dataObj.comboRecord, skuIds);

    let hydratedFallbackProducts: unknown[] | undefined;
    const comboRec = asRecord(dataObj.comboRecord);
    if (
      skuIds.size === 0 &&
      !Array.isArray(dataObj.resolvedProducts) &&
      comboRec &&
      toNonEmptyString(comboRec.studioModelId) &&
      (toNonEmptyString(comboRec.topProductId) ||
        toNonEmptyString(comboRec.bottomProductId) ||
        toNonEmptyString(comboRec.onePieceProductId) ||
        toNonEmptyString(comboRec.outerwearProductId))
    ) {
      const studioModelId = toNonEmptyString(comboRec.studioModelId)!;
      const resolveRes = await this.proxy
        .request({
          method: 'POST',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/resolve-slots`,
          body: {
            action: ResolveOutfitAction.SWITCH_MODEL,
            activeStudioModelId: studioModelId,
            targetStudioModelId: studioModelId,
            genderSwitchMode: GenderSwitchMode.PINNED,
            currentSlots: {
              topProductId: toNonEmptyString(comboRec.topProductId),
              bottomProductId: toNonEmptyString(comboRec.bottomProductId),
              onePieceProductId: toNonEmptyString(comboRec.onePieceProductId),
              outerwearProductId: toNonEmptyString(comboRec.outerwearProductId),
            },
            allowAutoFill: false,
          },
          correlationId,
          timeoutMs: 3500,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
          },
        })
        .catch(() => null);

      if (resolveRes?.ok) {
        const resolveRoot = asRecord(resolveRes.body);
        const resolveData = asRecord(resolveRoot?.data) ?? resolveRoot;
        if (Array.isArray(resolveData?.resolvedProducts)) {
          hydratedFallbackProducts = resolveData.resolvedProducts;
          for (const prod of hydratedFallbackProducts) {
            collectSkuIdsFromProduct(prod, skuIds);
          }
        }
      }
    }

    const [stockMap, flashMaps] = await Promise.all([
      this.fetchAvailabilityMap(Array.from(skuIds), correlationId),
      this.fetchActiveFlashSaleMaps(correlationId),
    ]);

    const enriched = transformEnvelopeData(payload, (rawData) => {
      const data = asRecord(rawData);
      if (!data) return rawData;

      const minioBase = this.config.minioPublicUrl;
      const sourceProducts = Array.isArray(data.resolvedProducts)
        ? data.resolvedProducts
        : hydratedFallbackProducts;

      const enrichedResolvedProducts = Array.isArray(sourceProducts)
        ? sourceProducts.map((prod) =>
            enrichProductWithStock(prod, stockMap, flashMaps, minioBase),
          )
        : data.resolvedProducts;

      const productInStockMap = Array.isArray(enrichedResolvedProducts)
        ? buildProductInStockMap(enrichedResolvedProducts)
        : new Map<string, { inStock: boolean; availableQty: number }>();
      const productFlashMap = Array.isArray(enrichedResolvedProducts)
        ? buildProductFlashSummaryMap(enrichedResolvedProducts)
        : new Map<string, ProductFlashSummary>();

      const enrichedSlots = enrichSlotsWithStock(
        data.slots,
        stockMap,
        productInStockMap,
        flashMaps,
        productFlashMap,
        minioBase,
      );
      const enrichedHotspots = enrichHotspotsWithStock(
        data.hotspots,
        productInStockMap,
        stockMap,
      );
      const enrichedComboRecord = enrichComboRecordWithStock(
        data.comboRecord,
        stockMap,
        productInStockMap,
        flashMaps,
        productFlashMap,
        minioBase,
      );
      const normalizedResultImageUrl =
        data.resultImageUrl !== undefined && data.resultImageUrl !== null
          ? normalizeModelStylingAssetUrl(toNonEmptyString(data.resultImageUrl), {
              kind: 'combo_front',
              minioPublicBaseUrl: minioBase,
            })
          : data.resultImageUrl;
      const normalizedAccessoryOverlay =
        data.accessoryOverlay !== undefined
          ? normalizeAccessoryOverlayRecord(data.accessoryOverlay, minioBase)
          : undefined;
      const normalizedStageOverlays = normalizeStageOverlaysList(
        data.stageOverlays,
        minioBase,
      );

      return {
        ...data,
        ...(normalizedResultImageUrl !== undefined
          ? { resultImageUrl: normalizedResultImageUrl }
          : {}),
        ...(enrichedResolvedProducts !== undefined
          ? { resolvedProducts: enrichedResolvedProducts }
          : {}),
        ...(enrichedSlots !== undefined ? { slots: enrichedSlots } : {}),
        ...(enrichedHotspots !== undefined ? { hotspots: enrichedHotspots } : {}),
        ...(enrichedComboRecord !== undefined
          ? { comboRecord: enrichedComboRecord }
          : {}),
        ...(normalizedAccessoryOverlay !== undefined
          ? { accessoryOverlay: normalizedAccessoryOverlay }
          : {}),
        ...(normalizedStageOverlays !== undefined
          ? { stageOverlays: normalizedStageOverlays }
          : {}),
      };
    });

    return sanitizePublicModelStylingPayload(enriched);
  }

  public async enrichWardrobeCandidatesPayload(
    payload: unknown,
    correlationId?: string,
  ): Promise<unknown> {
    const candidates = extractCandidateArray(payload);
    const skuIds = new Set<string>();
    for (const candidate of candidates) {
      collectSkuIdsFromProduct(candidate, skuIds);
    }

    const [stockMap, flashMaps] = await Promise.all([
      this.fetchAvailabilityMap(Array.from(skuIds), correlationId),
      this.fetchActiveFlashSaleMaps(correlationId),
    ]);

    const minioBase = this.config.minioPublicUrl;
    const enrichList = (list: unknown[]): unknown[] =>
      list.map((item) =>
        enrichProductWithStock(item, stockMap, flashMaps, minioBase),
      );

    const enriched = transformEnvelopeData(payload, (rawData) => {
      if (Array.isArray(rawData)) {
        return enrichList(rawData);
      }
      const data = asRecord(rawData);
      if (!data) return rawData;

      if (Array.isArray(data.items)) {
        return { ...data, items: enrichList(data.items) };
      }
      if (Array.isArray(data.candidates)) {
        return { ...data, candidates: enrichList(data.candidates) };
      }
      if (Array.isArray(data.products)) {
        return { ...data, products: enrichList(data.products) };
      }
      if (Array.isArray(data.list)) {
        return { ...data, list: enrichList(data.list) };
      }
      return data;
    });

    return sanitizePublicModelStylingPayload(enriched);
  }

  public async fetchInStockSuggestionsBySlot(
    slots: readonly OutfitSlot[],
    excludedProductIds: ReadonlySet<string>,
    excludedSkuIds: ReadonlySet<string>,
    correlationId?: string,
  ): Promise<Map<OutfitSlot, OutfitBundleReplacementSuggestionDto[]>> {
    const uniqueSlots = Array.from(new Set(slots));
    const result = new Map<OutfitSlot, OutfitBundleReplacementSuggestionDto[]>();
    if (uniqueSlots.length === 0) {
      return result;
    }

    const internalHeaders: Record<string, string> = {
      'x-internal-secret': this.config.internalServiceSecret,
      ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
    };

    const slotResponses = await Promise.all(
      uniqueSlots.map(async (slot) => {
        const res = await this.proxy
          .request({
            method: 'GET',
            url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/wardrobe-candidates?slot=${encodeURIComponent(slot)}&limit=4`,
            correlationId,
            timeoutMs: 3500,
            extraHeaders: internalHeaders,
          })
          .catch(() => null);
        return {
          slot,
          candidates: res?.ok ? extractCandidateArray(res.body) : [],
        };
      }),
    );

    const skuIds = new Set<string>();
    for (const entry of slotResponses) {
      for (const candidate of entry.candidates) {
        collectSkuIdsFromProduct(candidate, skuIds);
      }
    }

    const stockMap = await this.fetchAvailabilityMap(
      Array.from(skuIds),
      correlationId,
    );

    for (const { slot, candidates } of slotResponses) {
      const suggestions: OutfitBundleReplacementSuggestionDto[] = [];
      for (const rawCandidate of candidates) {
        const candidate = sanitizePublicModelStylingPayload(rawCandidate);
        const productId = toNonEmptyString(candidate.productId ?? candidate.id);
        const slug = toNonEmptyString(candidate.slug);
        const title = toNonEmptyString(candidate.title ?? candidate.name);
        if (!productId || !slug || !title || excludedProductIds.has(productId)) {
          continue;
        }

        let chosenSkuId: string | null = null;
        let chosenSizeCode: string | undefined;
        let chosenPriceVnd = toSafeNonNegInt(
          candidate.salePriceVnd ?? candidate.minPriceVnd ?? candidate.priceVnd,
          0,
        );
        let chosenAvailableQty = 0;

        if (Array.isArray(candidate.skus) && candidate.skus.length > 0) {
          for (const rawSku of candidate.skus) {
            const sku = asRecord(rawSku);
            if (!sku) continue;
            const sid = toNonEmptyString(sku.skuId ?? sku.id);
            if (!sid || excludedSkuIds.has(sid)) continue;
            const liveQty = stockMap.get(sid) ?? 0;
            if (liveQty > 0) {
              chosenSkuId = sid;
              chosenSizeCode = toNonEmptyString(sku.sizeCode) ?? undefined;
              chosenPriceVnd = toSafeNonNegInt(
                sku.salePriceVnd ??
                  sku.priceVnd ??
                  sku.basePriceVnd ??
                  candidate.salePriceVnd ??
                  candidate.minPriceVnd,
                chosenPriceVnd,
              );
              chosenAvailableQty = liveQty;
              break;
            }
          }
        } else {
          const defaultSkuId = toNonEmptyString(candidate.defaultSkuId);
          if (defaultSkuId && !excludedSkuIds.has(defaultSkuId)) {
            const liveQty = stockMap.get(defaultSkuId) ?? 0;
            if (liveQty > 0) {
              chosenSkuId = defaultSkuId;
              chosenSizeCode = toNonEmptyString(candidate.defaultSizeCode) ?? undefined;
              chosenAvailableQty = liveQty;
            }
          }
        }

        if (!chosenSkuId || chosenAvailableQty <= 0) {
          continue;
        }

        suggestions.push(
          sanitizePublicModelStylingPayload<OutfitBundleReplacementSuggestionDto>({
            slot,
            productId,
            slug,
            title,
            skuId: chosenSkuId,
            ...(chosenSizeCode ? { sizeCode: chosenSizeCode } : {}),
            priceVnd: chosenPriceVnd,
            imageUrl:
              normalizeModelStylingAssetUrl(
                toNonEmptyString(candidate.imageUrl) ??
                  toNonEmptyString(candidate.flatAssetUrl),
                {
                  kind: 'product_image',
                  slug,
                  gender: toNonEmptyString(candidate.genderAffinity),
                  minioPublicBaseUrl: this.config.minioPublicUrl,
                },
              ) ?? null,
            availableQty: chosenAvailableQty,
          }),
        );
      }

      result.set(slot, suggestions);
    }

    return result;
  }
}
