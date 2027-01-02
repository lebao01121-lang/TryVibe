import { Inject, Injectable } from '@nestjs/common';
import {
  expandYaMeCategoryFilterSlugs,
  expandYaMeLineSlugAliases,
  normalizeColorFamily,
  normalizeYaMeFitType,
  type ProductFitStatsDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { isTcpReachable } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { MeiliSearch } from 'meilisearch';
import {
  CATALOG_CONFIG_TOKEN,
  type CatalogLookbookConfig,
  SERVICE_NAME,
} from '../config/env';

export const ATELIER_PRODUCTS_INDEX = 'atelier_products';

export interface MeiliProductDocument {
  id: string;
  slug: string;
  name: string;
  subtitle: string;
  brandSlug: string | null;
  brandName: string;
  productLineId: string | null;
  productLineSlug: string | null;
  productLineName: string | null;
  categorySlug: string;
  categoryName: string;
  parentCategorySlug: string | null;
  categorySlugs: string[];
  fabricComposition: string;
  description: string;
  occasionSlugs: string[];
  seasonSlugs: string[];
  sizes: string[];
  inStockSizes: string[];
  inStock: boolean;
  stockStatusSummary: string;
  colorFamily: string[];
  colorFamilySlugs: string[];
  colorNames: string[];
  fitType: string;
  fitCode: string;
  priceBucket: string;
  gender: string;
  isTryonEnabled: boolean;
  isNewLaunchTrial: boolean;
  minPriceVnd: number;
  averageRating: number;
  reviewCount: number;
  status: string;
  createdAt: string;
}

export interface ProductSearchQuery {
  q?: string;
  brandSlug?: string;
  productLineId?: string;
  productLineSlug?: string;
  categorySlug?: string;
  subCategorySlug?: string;
  size?: string;
  inStockSize?: string;
  inStock?: boolean;
  color?: string;
  colorFamily?: string;
  occasion?: string;
  season?: string;
  gender?: string;
  fitType?: string;
  priceBucket?: string;
  isTryonEnabled?: boolean;
  isNewLaunchTrial?: boolean;
  minPriceVnd?: number;
  maxPriceVnd?: number;
  status?: string;
  sort?: string;
  limit: number;
  offset: number;
}

export interface MeiliSearchExecutionResult {
  usedMeilisearch: boolean;
  hitIds: string[];
  totalHits: number;
  processingTimeMs: number;
}

export const VIETNAMESE_CATALOG_SYNONYMS: Record<string, string[]> = {
  'áo thun': ['áo phông', 'ao thun', 'ao phong', 't-shirt', 'tee'],
  'áo phông': ['áo thun', 'ao thun', 'ao phong'],
  'quần jeans': ['quần bò', 'quan jeans', 'quan bo', 'denim'],
  'quần bò': ['quần jeans', 'quan jeans', 'denim'],
  'quần tây': ['quần âu', 'quan tay', 'quan au', 'smart trouser'],
  'quần âu': ['quần tây', 'quan tay'],
  'áo khoác': ['blazer', 'bomber', 'hoodie', 'ao khoac', 'khoác gió'],
  'nước hoa': ['dầu thơm', 'nuoc hoa', 'dau thom', 'edp', 'perfume'],
  'dầu thơm': ['nước hoa', 'nuoc hoa', 'edp'],
  'ví da': ['bóp da', 'vi da', 'bop da', 'wallet'],
  'bóp da': ['ví da', 'vi da', 'wallet'],
  'quần lót': ['quần sịp', 'boxer', 'quan lot', 'quan sip'],
  'quần sịp': ['quần lót', 'boxer', 'quan lot'],
};

function parseHostPort(urlString: string): { host: string; port: number } {
  try {
    const parsed = new URL(urlString);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol === 'https:'
          ? 443
          : 7700,
    };
  } catch {
    return { host: '127.0.0.1', port: 7700 };
  }
}

function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function computeMeiliPriceBucket(minPriceVnd: number): string {
  if (minPriceVnd < 50_000) return 'lt50k';
  if (minPriceVnd <= 100_000) return '50k_100k';
  if (minPriceVnd <= 200_000) return '100k_200k';
  if (minPriceVnd <= 400_000) return '200k_400k';
  return 'gt400k';
}

export function toMeiliDocument(
  product: ProductSpuDto & { fitStats?: ProductFitStatsDto | null },
): MeiliProductDocument {
  const sizesSet = new Set<string>();
  const inStockSizesSet = new Set<string>();
  const colorFamiliesSet = new Set<string>();
  const colorFamilySlugsSet = new Set<string>();
  const colorNamesSet = new Set<string>();

  for (const variant of product.variants) {
    colorNamesSet.add(variant.colorName);
    const normalized = normalizeColorFamily(variant.colorFamily || variant.colorName);
    colorFamiliesSet.add(normalized.label);
    colorFamilySlugsSet.add(normalized.slug);
    for (const sku of variant.skus) {
      sizesSet.add(sku.sizeCode);
      if (sku.inStock) {
        inStockSizesSet.add(sku.sizeCode);
      }
    }
  }

  const parentCatSlug = product.parentCategorySlug ?? null;
  const catSlugs = Array.from(
    new Set([
      ...(product.categorySlugs ?? []),
      product.categorySlug,
      ...(parentCatSlug ? [parentCatSlug] : []),
    ]),
  );
  const fitCode = normalizeYaMeFitType(product.fitType);

  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    subtitle: product.subtitle ?? '',
    brandSlug: product.brandSlug ?? null,
    brandName: product.brandName,
    productLineId: product.productLineId ?? null,
    productLineSlug: product.productLineSlug ?? null,
    productLineName: product.productLineName ?? null,
    categorySlug: product.categorySlug,
    categoryName: product.categoryName,
    parentCategorySlug: parentCatSlug,
    categorySlugs: catSlugs,
    fabricComposition: product.fabricComposition,
    description: product.description,
    occasionSlugs: product.occasionSlugs,
    seasonSlugs: product.seasonSlugs,
    sizes: Array.from(sizesSet),
    inStockSizes: Array.from(inStockSizesSet),
    inStock: inStockSizesSet.size > 0,
    stockStatusSummary: product.stockStatusSummary,
    colorFamily: Array.from(colorFamiliesSet),
    colorFamilySlugs: Array.from(colorFamilySlugsSet),
    colorNames: Array.from(colorNamesSet),
    fitType: product.fitType,
    fitCode,
    priceBucket: computeMeiliPriceBucket(product.minPriceVnd),
    gender: product.gender,
    isTryonEnabled: product.isTryonEnabled,
    isNewLaunchTrial: Boolean(product.isNewLaunchTrial),
    minPriceVnd: product.minPriceVnd,
    averageRating: Number(product.fitStats?.averageRating ?? 0),
    reviewCount: Number(product.fitStats?.totalReviews ?? 0),
    status: product.status,
    createdAt: product.createdAt,
  };
}

@Injectable()
export class MeilisearchService {
  private readonly logger = createLogger(`${SERVICE_NAME}:meilisearch`);
  private readonly client: MeiliSearch;
  private settingsConfigured = false;
  private lastKnownHealthy = false;

  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
  ) {
    this.client = new MeiliSearch({
      host: this.config.infra.meilisearchHost,
      apiKey: this.config.infra.meilisearchMasterKey,
    });
  }

  public isHealthy(): boolean {
    return this.lastKnownHealthy;
  }

  public async checkReachable(timeoutMs = 500): Promise<boolean> {
    const { host, port } = parseHostPort(this.config.infra.meilisearchHost);
    const ok = await isTcpReachable(host, port, timeoutMs);
    this.lastKnownHealthy = ok;
    return ok;
  }

  public async ensureIndexConfigured(): Promise<boolean> {
    if (!(await this.checkReachable(2500))) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!(await this.checkReachable(2500))) {
        return false;
      }
    }

    if (this.settingsConfigured) {
      return true;
    }

    try {
      try {
        const createTask = await this.client.createIndex(ATELIER_PRODUCTS_INDEX, {
          primaryKey: 'id',
        });
        await this.client.waitForTask(createTask.taskUid);
      } catch {
        // Index may already exist
      }

      const index = this.client.index<MeiliProductDocument>(
        ATELIER_PRODUCTS_INDEX,
      );
      const settingsTask = await index.updateSettings({
        searchableAttributes: [
          'name',
          'subtitle',
          'brandName',
          'brandSlug',
          'productLineName',
          'productLineSlug',
          'categoryName',
          'fabricComposition',
          'description',
          'occasionSlugs',
          'seasonSlugs',
        ],
        filterableAttributes: [
          'brandSlug',
          'brandName',
          'productLineId',
          'productLineSlug',
          'productLineName',
          'categorySlug',
          'parentCategorySlug',
          'categorySlugs',
          'sizes',
          'inStockSizes',
          'inStock',
          'stockStatusSummary',
          'colorFamily',
          'colorFamilySlugs',
          'colorNames',
          'occasionSlugs',
          'seasonSlugs',
          'fitType',
          'fitCode',
          'priceBucket',
          'gender',
          'isTryonEnabled',
          'isNewLaunchTrial',
          'minPriceVnd',
          'status',
        ],
        sortableAttributes: ['minPriceVnd', 'createdAt', 'averageRating', 'reviewCount'],
        synonyms: VIETNAMESE_CATALOG_SYNONYMS,
      });

      await this.client.waitForTask(settingsTask.taskUid);

      this.settingsConfigured = true;
      this.lastKnownHealthy = true;
      return true;
    } catch (error) {
      this.lastKnownHealthy = false;
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Meilisearch index configuration skipped (unavailable)',
      );
      return false;
    }
  }

  public async syncProducts(products: readonly ProductSpuDto[]): Promise<boolean> {
    if (products.length === 0) {
      return true;
    }
    const ready = await this.ensureIndexConfigured();
    if (!ready) {
      return false;
    }

    try {
      const index = this.client.index<MeiliProductDocument>(
        ATELIER_PRODUCTS_INDEX,
      );
      const docs = products.map((product) => toMeiliDocument(product));
      const task = await index.addDocuments(docs, { primaryKey: 'id' });
      await this.client.waitForTask(task.taskUid);
      this.lastKnownHealthy = true;
      return true;
    } catch (error) {
      this.lastKnownHealthy = false;
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Failed to sync products to Meilisearch',
      );
      return false;
    }
  }

  public async searchProducts(
    query: ProductSearchQuery,
  ): Promise<MeiliSearchExecutionResult> {
    const startedAt = Date.now();
    const ready = await this.ensureIndexConfigured();
    if (!ready) {
      return {
        usedMeilisearch: false,
        hitIds: [],
        totalHits: 0,
        processingTimeMs: Date.now() - startedAt,
      };
    }

    const filters: string[] = [];
    if (query.status) {
      filters.push(`status = "${escapeFilterValue(query.status)}"`);
    }
    if (query.brandSlug) {
      filters.push(`brandSlug = "${escapeFilterValue(query.brandSlug)}"`);
    }
    if (query.productLineId) {
      filters.push(`productLineId = "${escapeFilterValue(query.productLineId)}"`);
    }
    if (query.productLineSlug) {
      const lineAliases = expandYaMeLineSlugAliases(query.productLineSlug);
      if (lineAliases.length === 1) {
        filters.push(`productLineSlug = "${escapeFilterValue(lineAliases[0]!)}"`);
      } else if (lineAliases.length > 1) {
        filters.push(
          `(${lineAliases.map((s) => `productLineSlug = "${escapeFilterValue(s)}"`).join(' OR ')})`,
        );
      }
    }
    if (query.categorySlug) {
      const catSlugs = expandYaMeCategoryFilterSlugs(query.categorySlug);
      if (catSlugs.length > 0) {
        filters.push(
          `(${catSlugs
            .map(
              (s) =>
                `categorySlugs = "${escapeFilterValue(s)}" OR categorySlug = "${escapeFilterValue(s)}"`,
            )
            .join(' OR ')})`,
        );
      }
    }
    if (query.subCategorySlug) {
      const subSlugs = expandYaMeCategoryFilterSlugs(query.subCategorySlug);
      if (subSlugs.length > 0) {
        filters.push(
          `(${subSlugs
            .map(
              (s) =>
                `categorySlugs = "${escapeFilterValue(s)}" OR categorySlug = "${escapeFilterValue(s)}"`,
            )
            .join(' OR ')})`,
        );
      }
    }
    if (query.size) {
      filters.push(`sizes = "${escapeFilterValue(query.size.toUpperCase())}"`);
    }
    if (query.inStockSize) {
      filters.push(
        `inStockSizes = "${escapeFilterValue(query.inStockSize.toUpperCase())}"`,
      );
    }
    if (query.inStock === true) {
      filters.push('inStock = true');
    }
    const rawColorFilter = query.colorFamily ?? query.color;
    if (rawColorFilter) {
      const normalized = normalizeColorFamily(rawColorFilter);
      if (normalized.slug !== 'khac') {
        filters.push(
          `(colorFamilySlugs = "${escapeFilterValue(normalized.slug)}" OR colorFamily = "${escapeFilterValue(normalized.label)}" OR colorNames = "${escapeFilterValue(rawColorFilter)}")`,
        );
      } else {
        filters.push(
          `(colorFamily = "${escapeFilterValue(rawColorFilter)}" OR colorNames = "${escapeFilterValue(rawColorFilter)}")`,
        );
      }
    }
    if (query.occasion) {
      filters.push(`occasionSlugs = "${escapeFilterValue(query.occasion)}"`);
    }
    if (query.season) {
      filters.push(`seasonSlugs = "${escapeFilterValue(query.season)}"`);
    }
    if (query.gender) {
      filters.push(`gender = "${escapeFilterValue(query.gender.toUpperCase())}"`);
    }
    if (query.fitType) {
      const canonicalFit = normalizeYaMeFitType(query.fitType);
      filters.push(
        `(fitCode = "${escapeFilterValue(canonicalFit)}" OR fitType = "${escapeFilterValue(query.fitType.toUpperCase())}")`,
      );
    }
    if (query.priceBucket) {
      filters.push(`priceBucket = "${escapeFilterValue(query.priceBucket.toLowerCase())}"`);
    }
    if (query.isNewLaunchTrial !== undefined) {
      filters.push(`isNewLaunchTrial = ${query.isNewLaunchTrial ? 'true' : 'false'}`);
    }
    if (query.isTryonEnabled !== undefined) {
      filters.push(`isTryonEnabled = ${query.isTryonEnabled ? 'true' : 'false'}`);
    }
    if (query.minPriceVnd !== undefined) {
      filters.push(`minPriceVnd >= ${Math.floor(query.minPriceVnd)}`);
    }
    if (query.maxPriceVnd !== undefined) {
      filters.push(`minPriceVnd <= ${Math.floor(query.maxPriceVnd)}`);
    }

    const sort: string[] = [];
    if (query.sort === 'price_asc' || query.sort === 'minPriceVnd:asc') {
      sort.push('minPriceVnd:asc');
    } else if (query.sort === 'price_desc' || query.sort === 'minPriceVnd:desc') {
      sort.push('minPriceVnd:desc');
    } else if (query.sort === 'newest' || query.sort === 'createdAt:desc') {
      sort.push('createdAt:desc');
    } else if (query.sort === 'rating') {
      sort.push('averageRating:desc', 'reviewCount:desc');
    } else if (query.sort === 'bestseller') {
      sort.push('reviewCount:desc', 'averageRating:desc');
    }

    try {
      const index = this.client.index<MeiliProductDocument>(
        ATELIER_PRODUCTS_INDEX,
      );
      const res = await index.search(query.q ?? '', {
        filter: filters.length > 0 ? filters : undefined,
        sort: sort.length > 0 ? sort : undefined,
        limit: query.limit,
        offset: query.offset,
      });

      this.lastKnownHealthy = true;
      return {
        usedMeilisearch: true,
        hitIds: res.hits.map((hit) => hit.id),
        totalHits: res.estimatedTotalHits ?? res.hits.length,
        processingTimeMs: res.processingTimeMs ?? Date.now() - startedAt,
      };
    } catch (error) {
      this.lastKnownHealthy = false;
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Meilisearch search failed — falling back to PostgreSQL catalog search',
      );
      return {
        usedMeilisearch: false,
        hitIds: [],
        totalHits: 0,
        processingTimeMs: Date.now() - startedAt,
      };
    }
  }
}
