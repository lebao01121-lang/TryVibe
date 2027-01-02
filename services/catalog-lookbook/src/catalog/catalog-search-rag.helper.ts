import { NotFoundException } from '@nestjs/common';
import {
  ErrorCode,
  expandYaMeCategoryFilterSlugs,
  expandYaMeLineSlugAliases,
  foldVietnamese,
  isValidUuid,
  normalizeColorFamily,
  normalizeYaMeFitType,
  ProductStatus,
  StockStatusSummary,
  type ProductFitStatsDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import type { MeilisearchService } from '../search/meilisearch.service';
import type {
  CatalogFacetBucket,
  CatalogFacetDistributionResult,
  ProductListFilters,
  ProductListResult,
} from './catalog.service';

export interface StorefrontPublishedSnapshot {
  loadedAt: number;
  products: ProductSpuDto[];
  byId: Map<string, ProductSpuDto>;
  facetDistribution: CatalogFacetDistributionResult;
  occTitleBySlug: Map<string, string>;
  seasonTitleBySlug: Map<string, string>;
}

const PRICE_BUCKETS: Record<string, [number | undefined, number | undefined]> = {
  lt50k: [undefined, 49_999],
  '50k_100k': [50_000, 100_000],
  '100k_200k': [100_000, 200_000],
  '200k_400k': [200_000, 400_000],
  gt400k: [400_001, undefined],
};

const SYNONYM_REWRITES: ReadonlyArray<[string, string]> = [
  ['ao phong', 'ao thun'],
  ['quan bo', 'quan jeans'],
  ['quan au', 'quan tay'],
  ['dau thom', 'nuoc hoa'],
  ['bop da', 'vi da'],
  ['quan sip', 'boxer'],
];

export function buildFacetDistributionFromMaps(
  products: readonly ProductSpuDto[],
  occTitleBySlug: ReadonlyMap<string, string>,
  seasonTitleBySlug: ReadonlyMap<string, string>,
): CatalogFacetDistributionResult {
  const catMap = new Map<string, CatalogFacetBucket>();
  const brandMap = new Map<string, CatalogFacetBucket>();
  const lineMap = new Map<string, CatalogFacetBucket>();
  const colorMap = new Map<string, CatalogFacetBucket>();
  const occMap = new Map<string, CatalogFacetBucket>();
  const seasonMap = new Map<string, CatalogFacetBucket>();
  let minVnd = Number.MAX_SAFE_INTEGER;
  let maxVnd = 0;

  for (const prod of products) {
    if (prod.minPriceVnd > 0) {
      if (prod.minPriceVnd < minVnd) minVnd = prod.minPriceVnd;
      if (prod.minPriceVnd > maxVnd) maxVnd = prod.minPriceVnd;
    }

    const cat = catMap.get(prod.categorySlug) ?? {
      value: prod.categorySlug,
      slug: prod.categorySlug,
      name: prod.categoryName,
      label: prod.categoryName,
      parentSlug: prod.parentCategorySlug ?? null,
      count: 0,
    };
    cat.count += 1;
    catMap.set(prod.categorySlug, cat);

    if (prod.parentCategorySlug && prod.parentCategorySlug !== prod.categorySlug) {
      const parentLabel = prod.parentCategoryName || prod.parentCategorySlug;
      const pCat = catMap.get(prod.parentCategorySlug) ?? {
        value: prod.parentCategorySlug,
        slug: prod.parentCategorySlug,
        name: parentLabel,
        label: parentLabel,
        parentSlug: null,
        count: 0,
      };
      pCat.count += 1;
      catMap.set(prod.parentCategorySlug, pCat);
    }

    if (prod.brandSlug) {
      const brandBucket = brandMap.get(prod.brandSlug) ?? {
        value: prod.brandSlug,
        slug: prod.brandSlug,
        name: prod.brandName,
        label: prod.brandName,
        count: 0,
      };
      brandBucket.count += 1;
      brandMap.set(prod.brandSlug, brandBucket);
    }

    if (prod.productLineSlug) {
      const lineLabel = prod.productLineName || prod.productLineSlug;
      const lineBucket = lineMap.get(prod.productLineSlug) ?? {
        value: prod.productLineSlug,
        slug: prod.productLineSlug,
        name: lineLabel,
        label: lineLabel,
        count: 0,
      };
      lineBucket.count += 1;
      lineMap.set(prod.productLineSlug, lineBucket);
    }

    const seenColorsForProduct = new Set<string>();
    for (const variant of prod.variants) {
      const entry = normalizeColorFamily(variant.colorFamily || variant.colorName);
      if (!seenColorsForProduct.has(entry.slug)) {
        seenColorsForProduct.add(entry.slug);
        const bucket = colorMap.get(entry.slug) ?? {
          value: entry.slug,
          slug: entry.slug,
          name: entry.label,
          label: entry.label,
          hex: entry.hex,
          count: 0,
        };
        bucket.count += 1;
        colorMap.set(entry.slug, bucket);
      }
    }

    for (const occSlug of new Set(prod.occasionSlugs)) {
      const label = occTitleBySlug.get(occSlug) ?? occSlug;
      const bucket = occMap.get(occSlug) ?? {
        value: occSlug,
        slug: occSlug,
        name: label,
        label,
        count: 0,
      };
      bucket.count += 1;
      occMap.set(occSlug, bucket);
    }

    for (const seasonSlug of new Set(prod.seasonSlugs)) {
      const label = seasonTitleBySlug.get(seasonSlug) ?? seasonSlug;
      const bucket = seasonMap.get(seasonSlug) ?? {
        value: seasonSlug,
        slug: seasonSlug,
        name: label,
        label,
        count: 0,
      };
      bucket.count += 1;
      seasonMap.set(seasonSlug, bucket);
    }
  }

  const byCountDesc = (a: CatalogFacetBucket, b: CatalogFacetBucket) =>
    b.count - a.count || a.label.localeCompare(b.label);

  return {
    categories: Array.from(catMap.values()).sort(byCountDesc),
    brands: Array.from(brandMap.values()).sort(byCountDesc),
    productLines: Array.from(lineMap.values()).sort(byCountDesc),
    colorFamilies: Array.from(colorMap.values()).sort(byCountDesc),
    occasions: Array.from(occMap.values()).sort(byCountDesc),
    seasons: Array.from(seasonMap.values()).sort(byCountDesc),
    priceRange: {
      minVnd: minVnd === Number.MAX_SAFE_INTEGER ? 0 : minVnd,
      maxVnd,
    },
  };
}

export function buildPublishedStorefrontSnapshot(params: {
  publishedProducts: readonly ProductSpuDto[];
  occRows: ReadonlyArray<{ slug: string; title: string }>;
  seasonRows: ReadonlyArray<{ slug: string; title: string }>;
  stripSensitiveProductFields: (p: ProductSpuDto) => ProductSpuDto;
}): StorefrontPublishedSnapshot {
  const cleanProducts = params.publishedProducts.map(params.stripSensitiveProductFields);
  const byId = new Map<string, ProductSpuDto>(cleanProducts.map((p) => [p.id, p]));
  const occTitleBySlug = new Map(params.occRows.map((r) => [r.slug, r.title]));
  const seasonTitleBySlug = new Map(params.seasonRows.map((r) => [r.slug, r.title]));
  const facetDistribution = buildFacetDistributionFromMaps(
    cleanProducts,
    occTitleBySlug,
    seasonTitleBySlug,
  );
  return {
    loadedAt: Date.now(),
    products: cleanProducts,
    byId,
    facetDistribution,
    occTitleBySlug,
    seasonTitleBySlug,
  };
}

export async function executeCatalogProductListQuery(params: {
  filters: ProductListFilters;
  meili: MeilisearchService;
  storefrontCopyrightValidSql: string;
  getPublishedStorefrontSnapshot: () => Promise<StorefrontPublishedSnapshot>;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  computeFacetDistribution: (
    products: readonly ProductSpuDto[],
    preloadedMaps?: {
      occTitleBySlug: ReadonlyMap<string, string>;
      seasonTitleBySlug: ReadonlyMap<string, string>;
    },
  ) => Promise<CatalogFacetDistributionResult>;
  stripSensitiveProductFields: (product: ProductSpuDto) => ProductSpuDto;
}): Promise<ProductListResult> {
  const { filters, meili, storefrontCopyrightValidSql, stripSensitiveProductFields } = params;
  const startedAt = Date.now();
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, filters.pageSize ?? 20));
  const offset = (page - 1) * pageSize;
  const includeCostFields = Boolean(filters.includeCostFields);
  const includeArchived = filters.includeArchived;
  const statusFilter =
    filters.status ??
    (includeCostFields || includeArchived === true
      ? undefined
      : ProductStatus.PUBLISHED);

  const effectiveColorFilter = (filters.colorFamily ?? filters.color)?.trim() || undefined;
  const canUsePublishedSnapshot =
    !includeCostFields &&
    statusFilter === ProductStatus.PUBLISHED &&
    !filters.categoryId;

  const baseWhereClauses: string[] = [];
  const baseWhereParams: unknown[] = [];
  if (statusFilter) {
    baseWhereParams.push(statusFilter);
    baseWhereClauses.push(`p.status = $${baseWhereParams.length}`);
  } else if (includeArchived === false) {
    baseWhereClauses.push(`p.status <> 'ARCHIVED'`);
  }
  if (!includeCostFields) {
    baseWhereClauses.push(storefrontCopyrightValidSql);
  }
  if (filters.categoryId && isValidUuid(filters.categoryId)) {
    baseWhereParams.push(filters.categoryId);
    baseWhereClauses.push(`p.category_id = $${baseWhereParams.length}`);
  }

  const bucketBounds = filters.priceBucket
    ? PRICE_BUCKETS[filters.priceBucket.trim().toLowerCase()]
    : undefined;
  const effectiveMinPrice = filters.minPriceVnd ?? bucketBounds?.[0];
  const effectiveMaxPrice = filters.maxPriceVnd ?? bucketBounds?.[1];
  const canonicalFitFilter = filters.fitType?.trim()
    ? normalizeYaMeFitType(filters.fitType)
    : undefined;
  const saleModeFilter = filters.saleMode?.trim().toLowerCase();

  const shouldUseMeili = Boolean(
    !filters.categoryId &&
      !filters.brandId &&
      !saleModeFilter &&
      includeArchived === undefined &&
      (filters.q?.trim() ||
        (!includeCostFields &&
          (filters.categorySlug ||
            filters.subCategorySlug ||
            filters.brandSlug ||
            filters.productLineId ||
            filters.productLineSlug ||
            canonicalFitFilter ||
            filters.priceBucket ||
            filters.size ||
            filters.inStockSize ||
            filters.inStock !== undefined ||
            effectiveColorFilter ||
            filters.occasion ||
            filters.season ||
            filters.isTryonEnabled !== undefined))),
  );

  if (shouldUseMeili) {
    const meiliResult = await meili.searchProducts({
      q: filters.q,
      brandSlug: filters.brandSlug,
      productLineId: filters.productLineId,
      productLineSlug: filters.productLineSlug,
      categorySlug: filters.categorySlug,
      subCategorySlug: filters.subCategorySlug,
      fitType: canonicalFitFilter,
      priceBucket: filters.priceBucket,
      size: filters.size,
      inStockSize: filters.inStockSize,
      inStock: filters.inStock,
      colorFamily: effectiveColorFilter,
      color: effectiveColorFilter,
      occasion: filters.occasion,
      season: filters.season,
      gender: filters.gender,
      isTryonEnabled: filters.isTryonEnabled,
      minPriceVnd: effectiveMinPrice,
      maxPriceVnd: effectiveMaxPrice,
      status: statusFilter,
      sort: filters.sort,
      limit: pageSize,
      offset,
    });

    if (meiliResult.usedMeilisearch) {
      if (canUsePublishedSnapshot) {
        const snapshot = await params.getPublishedStorefrontSnapshot();
        const facetDistribution = snapshot.facetDistribution;

        if (meiliResult.hitIds.length === 0) {
          return {
            items: [],
            total: 0,
            page,
            pageSize,
            limit: pageSize,
            totalPages: 1,
            pagination: { page, limit: pageSize, total: 0, totalPages: 1 },
            facetDistribution,
            usedMeilisearch: true,
            processingTimeMs: meiliResult.processingTimeMs,
          };
        }

        const missingIds = meiliResult.hitIds.filter((id) => !snapshot.byId.has(id));
        let extraById: Map<string, ProductSpuDto> | null = null;
        if (missingIds.length > 0) {
          const extraHydrated = await params.loadProductsByWhere(
            `p.id = ANY($1::uuid[]) AND p.status = $2 AND ${storefrontCopyrightValidSql}`,
            [missingIds, ProductStatus.PUBLISHED],
            false,
          );
          extraById = new Map(
            extraHydrated.map((p) => [p.id, stripSensitiveProductFields(p)]),
          );
        }

        const ordered = meiliResult.hitIds
          .map((id) => snapshot.byId.get(id) ?? extraById?.get(id))
          .filter((p): p is ProductSpuDto => p !== undefined);

        const totalPages = Math.max(1, Math.ceil(meiliResult.totalHits / pageSize));
        return {
          items: ordered,
          total: meiliResult.totalHits,
          page,
          pageSize,
          limit: pageSize,
          totalPages,
          pagination: { page, limit: pageSize, total: meiliResult.totalHits, totalPages },
          facetDistribution,
          usedMeilisearch: true,
          processingTimeMs: meiliResult.processingTimeMs,
        };
      }

      const baseProducts = await params.loadProductsByWhere(
        baseWhereClauses.join(' AND '),
        baseWhereParams,
        includeCostFields,
      );
      const facetDistribution = await params.computeFacetDistribution(baseProducts);

      if (meiliResult.hitIds.length === 0) {
        return {
          items: [],
          total: 0,
          page,
          pageSize,
          limit: pageSize,
          totalPages: 1,
          pagination: { page, limit: pageSize, total: 0, totalPages: 1 },
          facetDistribution,
          usedMeilisearch: true,
          processingTimeMs: meiliResult.processingTimeMs,
        };
      }

      const byId = new Map(baseProducts.map((p) => [p.id, p]));
      const ordered = meiliResult.hitIds
        .map((id) => byId.get(id))
        .filter((p): p is ProductSpuDto => p !== undefined)
        .map((p) => (includeCostFields ? p : stripSensitiveProductFields(p)));

      const totalPages = Math.max(1, Math.ceil(meiliResult.totalHits / pageSize));
      return {
        items: ordered,
        total: meiliResult.totalHits,
        page,
        pageSize,
        limit: pageSize,
        totalPages,
        pagination: { page, limit: pageSize, total: meiliResult.totalHits, totalPages },
        facetDistribution,
        usedMeilisearch: true,
        processingTimeMs: meiliResult.processingTimeMs,
      };
    }
  }

  const publishedSnap = canUsePublishedSnapshot
    ? await params.getPublishedStorefrontSnapshot()
    : null;
  const all = publishedSnap
    ? publishedSnap.products
    : await params.loadProductsByWhere(
        baseWhereClauses.join(' AND '),
        baseWhereParams,
        includeCostFields,
      );

  let normalizedFoldedQ = filters.q ? foldVietnamese(filters.q) : '';
  for (const [src, dst] of SYNONYM_REWRITES) {
    normalizedFoldedQ = normalizedFoldedQ.replace(src, dst);
  }
  const foldedQ = normalizedFoldedQ;
  const matchesSearchQ = (prod: ProductSpuDto): boolean => {
    if (!foldedQ) return true;
    const skuText = prod.variants
      .flatMap((v) => v.skus.map((s) => s.skuCode))
      .join(' ');
    const haystack = foldVietnamese(
      `${prod.name} ${prod.slug} ${prod.subtitle ?? ''} ${prod.brandName} ${prod.brandSlug ?? ''} ${prod.productLineName ?? ''} ${prod.productLineSlug ?? ''} ${prod.categoryName} ${prod.fabricComposition} ${prod.description} ${skuText}`,
    );
    const tokens = foldedQ.split(' ').filter(Boolean);
    return tokens.every((tok) => haystack.includes(tok));
  };

  const searchScoped = foldedQ ? all.filter(matchesSearchQ) : all;
  const facetDistribution =
    publishedSnap && !foldedQ
      ? publishedSnap.facetDistribution
      : await params.computeFacetDistribution(
          searchScoped,
          publishedSnap
            ? {
                occTitleBySlug: publishedSnap.occTitleBySlug,
                seasonTitleBySlug: publishedSnap.seasonTitleBySlug,
              }
            : undefined,
        );

  const normalizedColorFilter = effectiveColorFilter
    ? normalizeColorFamily(effectiveColorFilter)
    : null;
  const foldedColorFilter = effectiveColorFilter
    ? foldVietnamese(effectiveColorFilter)
    : '';

  const allowedCategorySlugs = filters.categorySlug
    ? new Set(expandYaMeCategoryFilterSlugs(filters.categorySlug))
    : null;
  const allowedSubCategorySlugs = filters.subCategorySlug
    ? new Set(expandYaMeCategoryFilterSlugs(filters.subCategorySlug))
    : null;
  const allowedLineSlugs = filters.productLineSlug
    ? new Set(expandYaMeLineSlugAliases(filters.productLineSlug))
    : null;

  const filtered = searchScoped.filter((prod) => {
    if (filters.categoryId && !isValidUuid(filters.categoryId)) {
      if (
        prod.categoryId !== filters.categoryId &&
        prod.categorySlug !== filters.categoryId &&
        prod.parentCategorySlug !== filters.categoryId
      ) {
        return false;
      }
    }
    if (allowedCategorySlugs && allowedCategorySlugs.size > 0) {
      const matchesCat =
        allowedCategorySlugs.has(prod.categorySlug) ||
        Boolean(prod.parentCategorySlug && allowedCategorySlugs.has(prod.parentCategorySlug));
      if (!matchesCat) return false;
    }
    if (allowedSubCategorySlugs && allowedSubCategorySlugs.size > 0) {
      const matchesSub =
        allowedSubCategorySlugs.has(prod.categorySlug) ||
        Boolean(
          prod.parentCategorySlug && allowedSubCategorySlugs.has(prod.parentCategorySlug),
        );
      if (!matchesSub) return false;
    }
    if (filters.brandId && prod.brandId !== filters.brandId) {
      return false;
    }
    if (
      filters.brandSlug &&
      prod.brandSlug?.toLowerCase() !== filters.brandSlug.toLowerCase()
    ) {
      return false;
    }
    if (filters.productLineId && prod.productLineId !== filters.productLineId) {
      return false;
    }
    if (allowedLineSlugs && allowedLineSlugs.size > 0) {
      if (!prod.productLineSlug || !allowedLineSlugs.has(prod.productLineSlug.toLowerCase())) {
        return false;
      }
    }
    if (filters.gender && prod.gender !== filters.gender.toUpperCase()) {
      return false;
    }
    if (
      filters.isTryonEnabled !== undefined &&
      prod.isTryonEnabled !== filters.isTryonEnabled
    ) {
      return false;
    }
    if (
      canonicalFitFilter &&
      normalizeYaMeFitType(prod.fitType) !== canonicalFitFilter
    ) {
      return false;
    }
    if (saleModeFilter) {
      const skus = prod.variants.flatMap((v) => v.skus);
      const maxBase = skus.reduce((m, s) => Math.max(m, s.basePriceVnd), prod.minPriceVnd);
      const offPct = maxBase > 0 ? Math.round(((maxBase - prod.minPriceVnd) / maxBase) * 100) : 0;
      if (saleModeFilter === 'launch_20' && !prod.isNewLaunchTrial && !(offPct >= 18 && offPct <= 22)) {
        return false;
      }
      if (saleModeFilter === 'outlet' && offPct < 30) {
        return false;
      }
      if (saleModeFilter === 'flash_sale' && offPct < 15) {
        return false;
      }
      if (
        saleModeFilter === 'combo' &&
        (prod.packQty ?? 1) < 2 &&
        !skus.some((s) => s.sizeCode.startsWith('COMBO_'))
      ) {
        return false;
      }
    }
    if (effectiveMinPrice !== undefined && prod.minPriceVnd < effectiveMinPrice) {
      return false;
    }
    if (effectiveMaxPrice !== undefined && prod.minPriceVnd > effectiveMaxPrice) {
      return false;
    }
    if (filters.occasion && !prod.occasionSlugs.includes(filters.occasion)) {
      return false;
    }
    if (filters.season && !prod.seasonSlugs.includes(filters.season)) {
      return false;
    }
    if (filters.inStock === true) {
      const hasAnyStock = prod.variants.some((v) => v.skus.some((s) => s.inStock));
      if (!hasAnyStock) return false;
    }
    if (filters.size) {
      const want = filters.size.toUpperCase();
      const hasSize = prod.variants.some((v) =>
        v.skus.some((s) => s.sizeCode === want),
      );
      if (!hasSize) return false;
    }
    if (filters.inStockSize) {
      const want = filters.inStockSize.toUpperCase();
      const hasStock = prod.variants.some((v) =>
        v.skus.some((s) => s.sizeCode === want && s.inStock),
      );
      if (!hasStock) return false;
    }
    if (effectiveColorFilter) {
      const hasColor = prod.variants.some((v) => {
        const variantFamily = normalizeColorFamily(v.colorFamily || v.colorName);
        if (
          normalizedColorFilter &&
          normalizedColorFilter.slug !== 'khac' &&
          variantFamily.slug === normalizedColorFilter.slug
        ) {
          return true;
        }
        if (v.colorFamily && foldVietnamese(v.colorFamily).includes(foldedColorFilter)) {
          return true;
        }
        return foldVietnamese(v.colorName).includes(foldedColorFilter);
      });
      if (!hasColor) return false;
    }
    return true;
  });

  type WithFitStats = ProductSpuDto & { fitStats?: ProductFitStatsDto | null };
  if (filters.sort === 'price_asc' || filters.sort === 'minPriceVnd:asc') {
    filtered.sort((a, b) => a.minPriceVnd - b.minPriceVnd);
  } else if (filters.sort === 'price_desc' || filters.sort === 'minPriceVnd:desc') {
    filtered.sort((a, b) => b.minPriceVnd - a.minPriceVnd);
  } else if (filters.sort === 'newest' || filters.sort === 'createdAt:desc') {
    filtered.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  } else if (filters.sort === 'rating') {
    filtered.sort((a, b) => {
      const ra = Number((a as WithFitStats).fitStats?.averageRating ?? 0);
      const rb = Number((b as WithFitStats).fitStats?.averageRating ?? 0);
      if (rb !== ra) return rb - ra;
      const ca = Number((a as WithFitStats).fitStats?.totalReviews ?? 0);
      const cb = Number((b as WithFitStats).fitStats?.totalReviews ?? 0);
      return cb - ca || a.name.localeCompare(b.name);
    });
  } else if (filters.sort === 'bestseller') {
    filtered.sort((a, b) => {
      const ca = Number((a as WithFitStats).fitStats?.totalReviews ?? 0);
      const cb = Number((b as WithFitStats).fitStats?.totalReviews ?? 0);
      if (cb !== ca) return cb - ca;
      const ra = Number((a as WithFitStats).fitStats?.averageRating ?? 0);
      const rb = Number((b as WithFitStats).fitStats?.averageRating ?? 0);
      return rb - ra || a.name.localeCompare(b.name);
    });
  }

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageItems = filtered
    .slice(offset, offset + pageSize)
    .map((p) => (includeCostFields ? p : stripSensitiveProductFields(p)));

  return {
    items: pageItems,
    total,
    page,
    pageSize,
    limit: pageSize,
    totalPages,
    pagination: { page, limit: pageSize, total, totalPages },
    facetDistribution,
    usedMeilisearch: false,
    processingTimeMs: Date.now() - startedAt,
  };
}

export async function findSimilarPublishedProducts(params: {
  slugOrId: string;
  limitRaw?: number;
  storefrontCopyrightValidSql: string;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  stripSensitiveProductFields: (product: ProductSpuDto) => ProductSpuDto;
}): Promise<{ productId: string; productSlug: string; items: ProductSpuDto[] }> {
  const key = params.slugOrId.trim();
  const isUuid = isValidUuid(key);
  const targetList = await params.loadProductsByWhere(
    isUuid ? 'p.id = $1::uuid' : 'p.slug = $1',
    [key],
    false,
  );
  const target = targetList[0];
  if (!target) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Product "${params.slugOrId}" not found`,
    });
  }

  const limit = Math.min(20, Math.max(1, Math.trunc(params.limitRaw ?? 6)));
  const candidates = await params.loadProductsByWhere(
    `p.status = $1 AND COALESCE(p.is_active, TRUE) = TRUE AND p.id <> $2::uuid AND ${params.storefrontCopyrightValidSql}`,
    [ProductStatus.PUBLISHED, target.id],
    false,
  );

  const targetOcc = new Set(target.occasionSlugs);
  const targetSeason = new Set(target.seasonSlugs);

  const scored = candidates
    .map((cand) => {
      let score = 0;
      if (cand.categoryId === target.categoryId) score += 4;
      for (const occ of cand.occasionSlugs) {
        if (targetOcc.has(occ)) score += 2;
      }
      for (const s of cand.seasonSlugs) {
        if (targetSeason.has(s)) score += 1;
      }
      if (cand.stockStatusSummary !== StockStatusSummary.OUT_OF_STOCK) {
        score += 1;
      }
      return { cand, score };
    })
    .sort((a, b) => b.score - a.score || a.cand.name.localeCompare(b.cand.name))
    .slice(0, limit)
    .map(({ cand }) => params.stripSensitiveProductFields(cand));

  return {
    productId: target.id,
    productSlug: target.slug,
    items: scored,
  };
}
