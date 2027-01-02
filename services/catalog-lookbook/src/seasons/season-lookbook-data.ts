import type {
  MaterialOpticalProfile,
  ProductSpuDto,
  ProductVariantDto,
  SeasonalCollectionDto,
  SeasonInteractiveLookbook,
  SeasonOutfitFormula,
  SeasonWearableSlot,
  SeasonWearableSlotKey,
  SeasonWearableVariant,
} from '@atelier/contracts';

interface StoredVariantEntry {
  colorKey?: string;
  colorName?: string;
  colorHex?: string;
  studioCutoutUrl?: string;
  macroSwatchUrl?: string;
  fabricSpecText?: string;
  prebakedSceneUrl?: string | null;
}

interface StoredSlotEntry {
  slotKey?: SeasonWearableSlotKey;
  productSlug?: string;
  shortPinLabel?: string;
  defaultColorKey?: string;
  pinPosition?: { xPercent?: number; yPercent?: number };
  garmentRegionMask?: string;
  maskBbox?: { x?: number; y?: number; w?: number; h?: number };
  materialOpticalProfile?: Partial<MaterialOpticalProfile>;
  variants?: StoredVariantEntry[];
}

export interface SeasonSwatchEntry {
  name: string;
  hex: string;
  fabricNote?: string | null;
  colorKey?: string | null;
  sheen?: string | null;
}

export interface SeasonDbRow {
  id: string;
  slug: string;
  months: string;
  title: string;
  season_tag?: string | null;
  subtitle: string;
  palette_hex?: string | null;
  hero_image_url: string | null;
  is_current: boolean;
  sort_order: number;
  code?: string | null;
  short_name?: string | null;
  material_headline?: string | null;
  swatches_jsonb?: unknown;
  palette_jsonb?: unknown;
  lookbook_meta_jsonb?: unknown;
  spu_ids_jsonb?: unknown;
  product_slugs_jsonb?: unknown;
  is_active?: boolean | null;
  seo_title?: string | null;
  seo_description?: string | null;
  og_image_url?: string | null;
  updated_at?: Date | string | null;
}

export interface HydratedSeasonCollectionDto extends SeasonalCollectionDto {
  code: string;
  subtitle: string;
  seasonTag: string;
  seasonOrder: number;
  paletteHex: string;
  heroImageUrl: string | null;
  swatches: SeasonSwatchEntry[];
  paletteJsonb: SeasonSwatchEntry[];
  lookbookMeta: Record<string, unknown>;
  spuIds: string[];
  isActive: boolean;
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  updatedAt?: string;
}

const SIZE_DISPLAY_ORDER: readonly string[] = [
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
  '38',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '38-39',
  '40-41',
  '42-43',
  '44-45',
  '8ML',
  '50ML',
  'COMBO_3',
  'COMBO_5',
  'FREESIZE',
];

function sanitizeRealStoredUrl(candidate: unknown): string | null {
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  const isValidMinioSeedUrl =
    (lower.startsWith('http://') || lower.startsWith('https://')) &&
    (lower.includes('/atelier-public/seed/') || lower.includes('/atelier-public/campaigns/'));
  if (
    lower.includes('/seasons/season-') ||
    lower.includes('/seasons-vitrine/') ||
    lower.includes('/media/atelier-hero-poster.webp') ||
    lower.startsWith('/media/') ||
    (lower.includes('/seed/') && !isValidMinioSeedUrl)
  ) {
    return null;
  }
  return trimmed;
}

function hexLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '').trim();
  if (clean.length !== 6) return 128;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return 128;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function pickClosestDbVariant(
  dbProduct: ProductSpuDto | undefined,
  colorHex: string,
  colorName: string,
): ProductVariantDto | undefined {
  if (!dbProduct || dbProduct.variants.length === 0) {
    return undefined;
  }
  if (dbProduct.variants.length === 1) {
    return dbProduct.variants[0];
  }

  const normalizedName = colorName.trim().toLowerCase();
  const byName = dbProduct.variants.find(
    (v) => v.colorName.trim().toLowerCase() === normalizedName,
  );
  if (byName) {
    return byName;
  }

  const targetLum = hexLuminance(colorHex);
  let best = dbProduct.variants[0];
  let bestDiff = Math.abs(hexLuminance(best.colorHex) - targetLum);
  for (let i = 1; i < dbProduct.variants.length; i += 1) {
    const candidate = dbProduct.variants[i];
    const diff = Math.abs(hexLuminance(candidate.colorHex) - targetLum);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best;
}

function sortSizesCanonically(sizes: readonly string[]): string[] {
  const unique = Array.from(new Set(sizes));
  return unique.sort((a, b) => {
    const ia = SIZE_DISPLAY_ORDER.indexOf(a);
    const ib = SIZE_DISPLAY_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

function pickDefaultSkuId(dbVariant: ProductVariantDto | undefined, fallbackId: string): string {
  if (!dbVariant || dbVariant.skus.length === 0) {
    return fallbackId;
  }
  const inStock = dbVariant.skus.filter((s) => s.inStock);
  const pool = inStock.length > 0 ? inStock : dbVariant.skus;
  const preferred =
    pool.find((s) => s.sizeCode === 'M') ??
    pool.find((s) => s.sizeCode === 'S') ??
    pool[0];
  return preferred?.id ?? fallbackId;
}

function buildSizeSkuMap(dbVariant: ProductVariantDto | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!dbVariant) return map;
  for (const sku of dbVariant.skus) {
    if (!map[sku.sizeCode] || sku.inStock) {
      map[sku.sizeCode] = sku.id;
    }
  }
  return map;
}

function sanitizeSlotKey(raw: unknown): SeasonWearableSlotKey | null {
  if (
    raw === 'TOP' ||
    raw === 'BOTTOM' ||
    raw === 'ONE_PIECE' ||
    raw === 'OUTERWEAR' ||
    raw === 'ACCESSORY'
  ) {
    return raw;
  }
  return null;
}

function sanitizeOpticalProfile(
  raw: Partial<MaterialOpticalProfile> | undefined,
): MaterialOpticalProfile {
  const sheen =
    raw?.sheen === 'silk' ||
    raw?.sheen === 'linen' ||
    raw?.sheen === 'tweed' ||
    raw?.sheen === 'leather'
      ? raw.sheen
      : 'silk';
  const specularIntensity =
    typeof raw?.specularIntensity === 'number' && Number.isFinite(raw.specularIntensity)
      ? raw.specularIntensity
      : 0.3;
  const shadowDepth =
    typeof raw?.shadowDepth === 'number' && Number.isFinite(raw.shadowDepth)
      ? raw.shadowDepth
      : 0.3;
  return { sheen, specularIntensity, shadowDepth };
}

function parseSeasonJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function normalizeSwatchesList(raw: unknown): SeasonSwatchEntry[] {
  const parsed = parseSeasonJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: SeasonSwatchEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? rec.colorName ?? rec.label ?? '').trim();
    const hex = String(rec.hex ?? rec.colorHex ?? '').trim();
    if (!name && !hex) continue;
    out.push({
      name: name || hex,
      hex: hex || '#B08A4A',
      ...(rec.fabricNote !== undefined
        ? { fabricNote: rec.fabricNote === null ? null : String(rec.fabricNote) }
        : {}),
      ...(rec.colorKey !== undefined
        ? { colorKey: rec.colorKey === null ? null : String(rec.colorKey) }
        : {}),
      ...(rec.sheen !== undefined
        ? { sheen: rec.sheen === null ? null : String(rec.sheen) }
        : {}),
    });
  }
  return out;
}

function buildInteractiveLookbookFromDbMeta(
  row: SeasonDbRow,
  coverUrl: string | null,
  shortName: string,
  materialHeadline: string,
  lookbookMeta: Record<string, unknown>,
  productBySlug: Map<string, ProductSpuDto>,
  allSeasonSlugsCount: number,
): SeasonInteractiveLookbook | null {
  if (!coverUrl) {
    return null;
  }
  const rawSlots = Array.isArray(lookbookMeta.wearableSlots)
    ? (lookbookMeta.wearableSlots as StoredSlotEntry[])
    : [];
  if (rawSlots.length === 0) {
    return null;
  }

  const wearableSlots: SeasonWearableSlot[] = [];
  for (const slot of rawSlots) {
    const slotKey = sanitizeSlotKey(slot?.slotKey);
    const productSlug = typeof slot?.productSlug === 'string' ? slot.productSlug.trim() : '';
    const garmentRegionMask = sanitizeRealStoredUrl(slot?.garmentRegionMask);
    if (!slotKey || !productSlug || !garmentRegionMask) {
      continue;
    }
    const dbProduct = productBySlug.get(productSlug);
    if (!dbProduct) {
      continue;
    }

    const rawVariants = Array.isArray(slot.variants) ? slot.variants : [];
    const hydratedVariants: SeasonWearableVariant[] = [];
    for (let vIdx = 0; vIdx < rawVariants.length; vIdx += 1) {
      const mv = rawVariants[vIdx];
      const colorName = (mv?.colorName || '').trim();
      const colorHex = (mv?.colorHex || '#F4EFE6').trim();
      const dbVariant = pickClosestDbVariant(dbProduct, colorHex, colorName);
      const studioCutoutUrl =
        sanitizeRealStoredUrl(mv?.studioCutoutUrl) ??
        sanitizeRealStoredUrl(dbVariant?.rackFrontUrl) ??
        sanitizeRealStoredUrl(dbVariant?.lookbookMainUrl);
      const macroSwatchUrl =
        sanitizeRealStoredUrl(mv?.macroSwatchUrl) ??
        sanitizeRealStoredUrl(dbVariant?.lookbookMainUrl);
      if (!studioCutoutUrl || !macroSwatchUrl) {
        continue;
      }

      const colorKey = (mv?.colorKey || `variant-${vIdx}`).trim();
      const variantId = dbVariant?.id ?? `season-${row.slug}-${slotKey.toLowerCase()}-${colorKey}`;
      const skuDefaultId = pickDefaultSkuId(dbVariant, `sku-${variantId}`);
      const sizeSkuMap = buildSizeSkuMap(dbVariant);
      const inStockSizes = sortSizesCanonically(
        dbVariant ? dbVariant.skus.filter((s) => s.inStock).map((s) => s.sizeCode) : [],
      );

      hydratedVariants.push({
        variantId,
        skuDefaultId,
        ...(Object.keys(sizeSkuMap).length > 0 ? { sizeSkuMap } : {}),
        colorKey,
        colorName: colorName || dbVariant?.colorName || colorKey,
        colorHex: colorHex || dbVariant?.colorHex || '#F4EFE6',
        inStockSizes,
        studioCutoutUrl,
        macroSwatchUrl,
        fabricSpecText:
          (mv?.fabricSpecText && mv.fabricSpecText.trim()) ||
          dbProduct.fabricComposition ||
          materialHeadline,
        prebakedSceneUrl: sanitizeRealStoredUrl(mv?.prebakedSceneUrl),
      });
    }

    if (hydratedVariants.length === 0) {
      continue;
    }

    const firstSku = dbProduct.variants[0]?.skus[0];
    const basePriceVnd =
      dbProduct.minPriceVnd ?? firstSku?.salePriceVnd ?? firstSku?.basePriceVnd ?? 0;

    wearableSlots.push({
      slotKey,
      productId: dbProduct.id,
      productSlug: dbProduct.slug,
      productName: dbProduct.name,
      shortPinLabel:
        (slot.shortPinLabel && slot.shortPinLabel.trim()) || dbProduct.name,
      defaultColorKey:
        (slot.defaultColorKey && slot.defaultColorKey.trim()) ||
        hydratedVariants[0]?.colorKey,
      basePriceVnd: Math.max(0, Math.round(basePriceVnd)),
      pinPosition: {
        xPercent:
          typeof slot.pinPosition?.xPercent === 'number' ? slot.pinPosition.xPercent : 50,
        yPercent:
          typeof slot.pinPosition?.yPercent === 'number' ? slot.pinPosition.yPercent : 50,
      },
      garmentRegionMask,
      ...(slot.maskBbox &&
      typeof slot.maskBbox.x === 'number' &&
      typeof slot.maskBbox.y === 'number' &&
      typeof slot.maskBbox.w === 'number' &&
      typeof slot.maskBbox.h === 'number'
        ? {
            maskBbox: {
              x: slot.maskBbox.x,
              y: slot.maskBbox.y,
              w: slot.maskBbox.w,
              h: slot.maskBbox.h,
            },
          }
        : {}),
      materialOpticalProfile: sanitizeOpticalProfile(slot.materialOpticalProfile),
      variants: hydratedVariants,
    });
  }

  if (wearableSlots.length === 0) {
    return null;
  }

  const keys = wearableSlots.map((s) => s.slotKey);
  const hasOnePiece = keys.includes('ONE_PIECE');
  const rawFormula = lookbookMeta.outfitFormula;
  const outfitFormula: SeasonOutfitFormula =
    rawFormula === 'TOP_BOTTOM_ACCESSORY' || rawFormula === 'ONE_PIECE_OUTERWEAR_ACCESSORY'
      ? rawFormula
      : hasOnePiece
        ? 'ONE_PIECE_OUTERWEAR_ACCESSORY'
        : 'TOP_BOTTOM_ACCESSORY';

  const restyleCacheMap: Record<string, string> = {};
  const rawCache = lookbookMeta.restyleCacheMap;
  if (rawCache && typeof rawCache === 'object' && !Array.isArray(rawCache)) {
    for (const [k, v] of Object.entries(rawCache as Record<string, unknown>)) {
      const cleanUrl = sanitizeRealStoredUrl(v);
      if (cleanUrl) {
        restyleCacheMap[k] = cleanUrl;
      }
    }
  }

  const rawDefaultMacro = sanitizeSlotKey(lookbookMeta.defaultMacroSlotKey);

  return {
    baseEditorialImageUrl: coverUrl,
    materialHeadline,
    shortName,
    totalDesigns: Math.max(allSeasonSlugsCount, wearableSlots.length),
    outfitFormula,
    defaultMacroSlotKey: rawDefaultMacro ?? wearableSlots[0]?.slotKey,
    wearableSlots,
    restyleCacheMap,
  };
}

/**
 * Hydrates a real `seasonal_collections` database row strictly from persisted DB data
 * and real linked products — zero hardcoded demo seasons or static fallback image paths.
 */
export function hydrateSeasonCollectionDto(
  row: SeasonDbRow,
  cleanProducts: readonly ProductSpuDto[],
): HydratedSeasonCollectionDto {
  const productBySlug = new Map<string, ProductSpuDto>(
    cleanProducts.map((p) => [p.slug, p]),
  );
  const productById = new Map<string, ProductSpuDto>(
    cleanProducts.map((p) => [p.id, p]),
  );

  const dbSpuIds = parseSeasonJson<unknown[]>(row.spu_ids_jsonb, []).filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const dbProductSlugs = parseSeasonJson<unknown[]>(row.product_slugs_jsonb, []).filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );

  const dbLinkedProducts: ProductSpuDto[] = [];
  const seenDbProdIds = new Set<string>();
  for (const spuId of dbSpuIds) {
    const prod = productById.get(spuId);
    if (prod && !seenDbProdIds.has(prod.id)) {
      seenDbProdIds.add(prod.id);
      dbLinkedProducts.push(prod);
    }
  }
  for (const pSlug of dbProductSlugs) {
    const prod = productBySlug.get(pSlug);
    if (prod && !seenDbProdIds.has(prod.id)) {
      seenDbProdIds.add(prod.id);
      dbLinkedProducts.push(prod);
    }
  }

  const seasonMatchedProducts = cleanProducts.filter((p) =>
    p.seasonSlugs.includes(row.slug),
  );

  const heroProductsMap = new Map<string, ProductSpuDto>();
  for (const prod of dbLinkedProducts) {
    heroProductsMap.set(prod.slug, prod);
  }
  for (const prod of seasonMatchedProducts) {
    if (heroProductsMap.size >= 6) break;
    heroProductsMap.set(prod.slug, prod);
  }
  const heroProducts = Array.from(heroProductsMap.values()).slice(0, 6);

  const allSeasonSlugs = Array.from(
    new Set([
      ...dbLinkedProducts.map((p) => p.slug),
      ...dbProductSlugs,
      ...heroProducts.map((p) => p.slug),
      ...seasonMatchedProducts.map((p) => p.slug),
    ]),
  );
  const allSpuIds = Array.from(
    new Set([
      ...dbSpuIds,
      ...dbLinkedProducts.map((p) => p.id),
      ...seasonMatchedProducts.map((p) => p.id),
    ]),
  );

  const shortName = (row.short_name && row.short_name.trim()) || row.title;
  const materialHeadline =
    (row.material_headline && row.material_headline.trim()) || row.subtitle || row.title;
  const coverUrl = sanitizeRealStoredUrl(row.hero_image_url);
  const ogImageUrl = sanitizeRealStoredUrl(row.og_image_url) ?? coverUrl;

  const rawMeta = parseSeasonJson<Record<string, unknown>>(row.lookbook_meta_jsonb, {});
  const lookbookMeta: Record<string, unknown> =
    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta : {};

  const interactiveLookbook = buildInteractiveLookbookFromDbMeta(
    row,
    coverUrl,
    shortName,
    materialHeadline,
    lookbookMeta,
    productBySlug,
    allSeasonSlugs.length,
  );

  const dbSwatches = normalizeSwatchesList(row.swatches_jsonb);
  const dbPalette = normalizeSwatchesList(row.palette_jsonb);
  let effectiveSwatches: SeasonSwatchEntry[] =
    dbSwatches.length > 0 ? dbSwatches : dbPalette;
  if (effectiveSwatches.length === 0) {
    const derivedMap = new Map<string, SeasonSwatchEntry>();
    for (const prod of heroProducts) {
      for (const variant of prod.variants) {
        const key = variant.colorHex.toUpperCase();
        if (!derivedMap.has(key)) {
          derivedMap.set(key, {
            name: variant.colorName,
            hex: variant.colorHex,
            fabricNote: prod.fabricComposition,
          });
        }
      }
    }
    effectiveSwatches =
      derivedMap.size > 0
        ? Array.from(derivedMap.values())
        : row.palette_hex
          ? [
              {
                name: row.season_tag || row.title,
                hex: row.palette_hex,
                fabricNote: materialHeadline,
              },
            ]
          : [];
  }

  const isCurrent = Boolean(row.is_current);
  const sortOrder = Number(row.sort_order ?? 0);

  return {
    id: row.id,
    code: (row.code && row.code.trim()) || row.slug,
    slug: row.slug,
    months: row.months || 'T1–T12',
    name: row.title || row.slug,
    subtitle: row.subtitle || '',
    shortName,
    materialHeadline,
    seasonTag: row.season_tag || shortName,
    paletteHex: row.palette_hex || effectiveSwatches[0]?.hex || '#B08A4A',
    note: row.subtitle || '',
    coverAssetUrl: coverUrl,
    heroImageUrl: coverUrl,
    launchAt: null,
    endAt: null,
    isCurrent,
    isCurrentSeason: isCurrent,
    isNow: isCurrent,
    isActive: row.is_active !== false,
    sortOrder,
    seasonOrder: sortOrder,
    swatches: effectiveSwatches,
    paletteJsonb: effectiveSwatches,
    lookbookMeta,
    spuIds: allSpuIds,
    productSlugs: allSeasonSlugs,
    productCount: allSeasonSlugs.length,
    featuredProductSlugs: allSeasonSlugs.slice(0, 4),
    interactiveLookbook,
    heroProducts,
    seoTitle: row.seo_title ?? null,
    seoDescription: row.seo_description ?? null,
    ogImageUrl,
    ...(row.updated_at
      ? {
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at),
        }
      : {}),
  };
}
