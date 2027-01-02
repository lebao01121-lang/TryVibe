import {
  BrandType,
  StockStatusSummary,
  normalizeColorFamily,
  type BrandProductLineDto,
  type ProductSpuDto,
  type RackGarmentItemDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandLineProductDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import {
  getPrimaryVariantImage,
  type CatalogColorFamilyBucket,
} from '../../lib/catalog-data';
import type { TryOnGarmentRef } from '../../lib/storefront-actions';

export type BrandLineSortOption =
  | 'default'
  | 'price_asc'
  | 'price_desc'
  | 'newest';

export interface BrandLineFilterState {
  size?: string;
  colorFamily?: string;
  minPriceVnd?: number | null;
  maxPriceVnd?: number | null;
  tryOnOnly?: boolean;
  sort?: BrandLineSortOption;
}

/**
 * Determines whether a product in a brand product line has real sellable stock.
 * Prefers explicit `availableQty` / `inStock` from BFF, then falls back to SKU & summary flags.
 */
export function isBrandLineProductInStock(
  product: StorefrontBrandLineProductDto,
): boolean {
  if (typeof product.availableQty === 'number') {
    return product.availableQty > 0;
  }
  if (typeof product.inStock === 'boolean') {
    return product.inStock;
  }
  if (product.stockStatusSummary === StockStatusSummary.OUT_OF_STOCK) {
    return false;
  }
  const hasAnySku = product.variants.some((v) => v.skus.length > 0);
  if (hasAnySku) {
    return product.variants.some((v) => v.skus.some((s) => s.inStock));
  }
  return true;
}

/**
 * Pure stable sort pushing all in-stock designs to the top and temporarily out-of-stock
 * designs to the bottom (while preserving original merchandising order inside each group).
 */
export function sortBrandLineProductsInStockFirst<
  T extends StorefrontBrandLineProductDto,
>(products: readonly T[]): T[] {
  const inStockList: T[] = [];
  const outOfStockList: T[] = [];
  for (const product of products) {
    if (isBrandLineProductInStock(product)) {
      inStockList.push(product);
    } else {
      outOfStockList.push(product);
    }
  }
  return [...inStockList, ...outOfStockList];
}

export function productHasInStockSize(
  product: ProductSpuDto,
  targetSize: string,
): boolean {
  const normalized = targetSize.trim().toUpperCase();
  if (!normalized) return true;
  return product.variants.some((variant) =>
    variant.skus.some(
      (sku) => sku.sizeCode.toUpperCase() === normalized && sku.inStock,
    ),
  );
}

export function productMatchesColorFamily(
  product: ProductSpuDto,
  targetFamilySlug: string,
): boolean {
  const want = targetFamilySlug.trim().toLowerCase();
  if (!want) return true;
  if (
    product.colorFamily &&
    normalizeColorFamily(product.colorFamily).slug === want
  ) {
    return true;
  }
  return product.variants.some((variant) => {
    const candidate = variant.colorFamily || variant.colorName;
    return normalizeColorFamily(candidate).slug === want;
  });
}

export function filterAndSortBrandLineProducts<
  T extends StorefrontBrandLineProductDto,
>(products: readonly T[], filters: BrandLineFilterState): T[] {
  const size = filters.size?.trim().toUpperCase() ?? '';
  const colorFamily = filters.colorFamily?.trim().toLowerCase() ?? '';
  const minPrice =
    typeof filters.minPriceVnd === 'number' &&
    Number.isFinite(filters.minPriceVnd) &&
    filters.minPriceVnd > 0
      ? filters.minPriceVnd
      : null;
  const maxPrice =
    typeof filters.maxPriceVnd === 'number' &&
    Number.isFinite(filters.maxPriceVnd) &&
    filters.maxPriceVnd > 0
      ? filters.maxPriceVnd
      : null;
  const tryOnOnly = Boolean(filters.tryOnOnly);
  const sort = filters.sort ?? 'default';

  const filtered = products.filter((product) => {
    if (size && !productHasInStockSize(product, size)) {
      return false;
    }
    if (colorFamily && !productMatchesColorFamily(product, colorFamily)) {
      return false;
    }
    if (minPrice !== null && product.minPriceVnd < minPrice) {
      return false;
    }
    if (maxPrice !== null && product.minPriceVnd > maxPrice) {
      return false;
    }
    if (tryOnOnly && !product.isTryonEnabled) {
      return false;
    }
    return true;
  });

  if (sort === 'price_asc') {
    return [...filtered].sort(
      (a, b) =>
        a.minPriceVnd - b.minPriceVnd ||
        Number(isBrandLineProductInStock(b)) -
          Number(isBrandLineProductInStock(a)),
    );
  }
  if (sort === 'price_desc') {
    return [...filtered].sort(
      (a, b) =>
        b.minPriceVnd - a.minPriceVnd ||
        Number(isBrandLineProductInStock(b)) -
          Number(isBrandLineProductInStock(a)),
    );
  }
  if (sort === 'newest') {
    return [...filtered].sort((a, b) => {
      const ta = Date.parse(a.createdAt || '') || 0;
      const tb = Date.parse(b.createdAt || '') || 0;
      return (
        tb - ta ||
        Number(isBrandLineProductInStock(b)) -
          Number(isBrandLineProductInStock(a))
      );
    });
  }

  return sortBrandLineProductsInStockFirst(filtered);
}

export function deriveLineColorSwatches(
  products: readonly ProductSpuDto[],
): CatalogColorFamilyBucket[] {
  const map = new Map<string, CatalogColorFamilyBucket>();
  for (const product of products) {
    const seenForProduct = new Set<string>();
    for (const variant of product.variants ?? []) {
      const fam = normalizeColorFamily(variant.colorFamily || variant.colorName);
      if (seenForProduct.has(fam.slug)) continue;
      seenForProduct.add(fam.slug);
      const prev = map.get(fam.slug);
      map.set(fam.slug, {
        slug: fam.slug,
        label: fam.label,
        hex: prev?.hex || fam.hex || variant.colorHex,
        count: (prev?.count ?? 0) + 1,
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'),
  );
}

function productBelongsToLine(
  product: StorefrontBrandLineProductDto,
  line: Pick<BrandProductLineDto, 'id' | 'slug'>,
): boolean {
  if (product.productLineId && product.productLineId !== line.id) {
    return false;
  }
  if (product.productLineSlug && product.productLineSlug !== line.slug) {
    return false;
  }
  return true;
}

function synthesizeRackItemFromProduct(
  product: StorefrontBrandLineProductDto,
): RackGarmentItemDto {
  return {
    productId: product.id,
    slug: product.slug,
    name: product.name,
    subtitle: product.subtitle ?? null,
    fabricComposition: product.fabricComposition,
    fabricWeight: product.fabricWeight || '210gsm',
    minPriceVnd: product.minPriceVnd,
    isTryonEnabled: product.isTryonEnabled,
    tryonGarmentCategory: product.tryonGarmentCategory,
    fitStats: null,
    variants: product.variants.map((variant, vIdx) => {
      const { lookbookUrl, flatUrl } = getPrimaryVariantImage(product, vIdx);
      return {
        id: variant.id,
        colorName: variant.colorName,
        colorHex: variant.colorHex,
        frontCutoutUrl: variant.rackFrontUrl ?? lookbookUrl,
        backCutoutUrl: variant.rackBackUrl ?? flatUrl,
        lookbookMainUrl: variant.lookbookMainUrl ?? lookbookUrl,
        tryonFlatPreviewUrl: variant.tryonFlatPreviewUrl ?? flatUrl,
        rackFrontAssetId: variant.rackFrontAssetId,
        hangerAnchorX: 0.5,
        hangerAnchorY: 0.14,
        inStockSizes: variant.skus
          .filter((sku) => sku.inStock)
          .map((sku) => sku.sizeCode),
        skus: variant.skus,
      };
    }),
  };
}

/**
 * Strictly scopes the 3D Showroom Clothing Rack to designs that belong to this
 * specific Product Line (ZERO out-of-line items allowed on the brass rail).
 */
export function buildLineRackItems(
  detail: Pick<StorefrontBrandLineDetailDto, 'line' | 'products' | 'rackItems'>,
): RackGarmentItemDto[] {
  const scopedProducts = sortBrandLineProductsInStockFirst(
    (detail.products ?? []).filter((product) =>
      productBelongsToLine(product, detail.line),
    ),
  );
  const allowedProductIds = new Set(scopedProducts.map((p) => p.id));

  const rackByProductId = new Map<string, RackGarmentItemDto>();
  for (const item of detail.rackItems ?? []) {
    if (!item?.productId || !allowedProductIds.has(item.productId)) {
      continue;
    }
    if (!rackByProductId.has(item.productId)) {
      rackByProductId.set(item.productId, item);
    }
  }

  const ordered: RackGarmentItemDto[] = [];
  for (const product of scopedProducts) {
    const existing = rackByProductId.get(product.id);
    if (existing) {
      ordered.push(existing);
    } else if (product.variants.length > 0) {
      ordered.push(synthesizeRackItemFromProduct(product));
    }
  }

  return ordered;
}

export function buildTryOnLineContext(
  detail: Pick<
    StorefrontBrandLineDetailDto,
    'brand' | 'line' | 'products' | 'tryonProducts'
  >,
): TryOnLineContext {
  const tryonPool =
    detail.tryonProducts && detail.tryonProducts.length > 0
      ? detail.tryonProducts
      : detail.products.filter((p) => p.isTryonEnabled);
  const source = tryonPool.length > 0 ? tryonPool : detail.products;
  const lineProductIds = Array.from(
    new Set(source.map((p) => p.id).filter((id) => id.trim().length > 0)),
  );

  return {
    productLineId: detail.line.id,
    productLineSlug: detail.line.slug,
    brandSlug: detail.brand.slug,
    productLineName: detail.line.nameVi,
    lineProductIds,
  };
}

export function buildInitialGarmentRef(
  product: ProductSpuDto | null | undefined,
): TryOnGarmentRef | null {
  if (!product) return null;
  const variant = product.variants[0];
  const sku = variant?.skus.find((s) => s.inStock) ?? variant?.skus[0];
  const { lookbookUrl, flatUrl } = getPrimaryVariantImage(product, 0);
  return {
    productId: product.id,
    variantId: variant?.id,
    skuId: sku?.id,
    slug: product.slug,
    productName: product.name,
    imageUrl: variant?.tryonFlatPreviewUrl || flatUrl || lookbookUrl || null,
    garmentCategory: product.tryonGarmentCategory,
  };
}

export function formatBrandTypeLabelVi(brandType: BrandType): string {
  switch (brandType) {
    case BrandType.PARTNER_BRAND:
      return 'Thương hiệu Đối tác Chính hãng';
    case BrandType.LIMITED_COLLAB:
      return 'Phiên bản Hợp tác Giới hạn';
    case BrandType.IN_HOUSE_ATELIER:
    default:
      return 'Thương hiệu Độc quyền TryVibe Fashion Store';
  }
}
