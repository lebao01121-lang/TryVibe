import * as crypto from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ChannelShortlinkTargetChannel,
  ErrorCode,
  isValidUuid,
  O2OInteractionChannel,
  toIso,
  toIsoNullable,
  UpsertChannelListingRequestSchema,
  getO2OChannelPolicyMeta,
  isAllowedShortlinkTargetUrl,
  normalizeO2OInteractionChannel,
  type CatalogChannelListing,
  type ChannelListingLookupItem,
  type ChannelListingLookupResponse,
  type ChannelShortlink,
  type ChannelShortlinkStats,
} from '@atelier/contracts';
import {
  CATALOG_CONFIG_TOKEN,
  type CatalogLookbookConfig,
} from '../config/env';
import { CatalogDbService } from '../db/catalog-db.service';

const SHORTLINK_CODE_REGEX = /^[A-Za-z0-9_-]{4,24}$/;
const SAFE_RELATIVE_PATH_REGEX = /^\/(?!\/|\\)[^\r\n\0]*$/;
const URL_SCHEME_REGEX = /[a-z][a-z0-9+.-]*:\/\//i;

interface ChannelListingJoinedRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  sku_id: string | null;
  sku_code: string | null;
  product_name: string | null;
  product_slug: string | null;
  product_stock_status: string | null;
  color_name: string | null;
  size_code: string | null;
  sku_in_stock: boolean | null;
  storefront_url: string | null;
  shopee_url: string | null;
  shopee_item_id: string | null;
  shopee_model_id: string | null;
  lazada_url: string | null;
  tiktok_shop_product_id: string | null;
  tiktok_shop_sku_id: string | null;
  is_active: boolean;
  updated_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export type MarketplaceSkuMatchedBy =
  | 'TIKTOK_SKU_ID'
  | 'TIKTOK_PRODUCT_ID'
  | 'SHOPEE_MODEL_ID'
  | 'SHOPEE_ITEM_ID'
  | 'PRODUCT_URL'
  | 'SKU_CODE';

export interface MarketplaceListingLookupQuery {
  shopeeItemId?: string | null;
  shopeeModelId?: string | null;
  tiktokShopProductId?: string | null;
  tiktokShopSkuId?: string | null;
  skuCode?: string | null;
  productUrl?: string | null;
}

export interface MarketplaceResolvedSkuRecord {
  matched: true;
  matchedBy: MarketplaceSkuMatchedBy;
  productId: string;
  productName: string;
  productSlug: string;
  categoryId: string;
  categorySlug: string | null;
  categoryName: string | null;
  variantId: string;
  colorName: string;
  skuId: string;
  skuCode: string;
  sizeCode: string;
  basePriceVnd: number;
  salePriceVnd: number;
  unitCostVnd: number;
  imageUrl: string | null;
  shopeeItemId: string | null;
  shopeeModelId: string | null;
  tiktokShopProductId: string | null;
  tiktokShopSkuId: string | null;
  shortlinks: ChannelShortlink[];
}

export interface MarketplaceListingLookupResponse {
  matched: boolean;
  matchedBy: MarketplaceSkuMatchedBy | null;
  productId: string | null;
  productName: string | null;
  productSlug?: string | null;
  categoryId: string | null;
  categorySlug?: string | null;
  categoryName?: string | null;
  variantId: string | null;
  colorName: string | null;
  skuId: string | null;
  skuCode: string | null;
  sizeCode: string | null;
  basePriceVnd?: number | null;
  salePriceVnd: number | null;
  unitCostVnd: number | null;
  imageUrl: string | null;
  shopeeItemId?: string | null;
  shopeeModelId?: string | null;
  tiktokShopProductId?: string | null;
  tiktokShopSkuId?: string | null;
  item: MarketplaceResolvedSkuRecord | null;
  items: MarketplaceResolvedSkuRecord[];
  resolvedCount: number;
}

interface SkuMetaRow {
  sku_id: string;
  variant_id: string;
  product_id: string;
  sku_code: string;
  size_code: string;
  in_stock: boolean;
  color_name: string;
  product_name: string;
  product_slug: string;
  product_stock_status: string;
}

interface ChannelShortlinkRow {
  code: string;
  product_id: string;
  sku_id: string | null;
  target_channel: string;
  target_url: string;
  source_channel: string;
  source_session_id: string | null;
  click_count: number | string;
  last_clicked_at: Date | string | null;
  created_at: Date | string;
}

export interface ListChannelListingsQuery {
  page?: number;
  limit?: number;
  search?: string;
  productId?: string;
  skuId?: string;
  shopeeItemId?: string;
  shopeeModelId?: string;
  tiktokShopProductId?: string;
  tiktokShopSkuId?: string;
  activeOnly?: boolean;
  isActive?: boolean;
}

export interface PaginatedChannelListingsResult {
  items: CatalogChannelListing[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface LookupChannelLinksInput {
  productIds?: string[];
  skuIds?: string[];
  stockBySkuId?: Record<string, number>;
  sourceChannel?: O2OInteractionChannel | string;
  sourceSessionId?: string | null;
  publicBaseUrl?: string | null;
}

export interface ResolvedChannelShortlink {
  code: string;
  targetUrl: string;
  targetChannel: ChannelShortlinkTargetChannel;
  productId: string;
  skuId: string | null;
  sourceChannel: O2OInteractionChannel;
  sourceSessionId: string | null;
  clickCount: number;
  lastClickedAt: string | null;
  shortUrl: string;
}

export interface ShortlinkStatsQuery {
  page?: number;
  limit?: number;
  sourceChannel?: string;
  targetChannel?: string;
  productId?: string;
}

export interface ChannelShortlinkStatsResponse extends ChannelShortlinkStats {
  items: ChannelShortlink[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

function dedupeUuids(rawList?: readonly string[]): string[] {
  if (!rawList || rawList.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (isValidUuid(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseOptionalTargetChannel(
  raw?: string,
): ChannelShortlinkTargetChannel | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (
    cleaned === ChannelShortlinkTargetChannel.STOREFRONT ||
    cleaned === 'WEB' ||
    cleaned === 'WEB_STOREFRONT'
  ) {
    return ChannelShortlinkTargetChannel.STOREFRONT;
  }
  if (
    cleaned === ChannelShortlinkTargetChannel.SHOPEE ||
    cleaned === 'SHOPEE_SHOP'
  ) {
    return ChannelShortlinkTargetChannel.SHOPEE;
  }
  if (cleaned === ChannelShortlinkTargetChannel.LAZADA) {
    return ChannelShortlinkTargetChannel.LAZADA;
  }
  if (
    cleaned === ChannelShortlinkTargetChannel.TIKTOK_SHOP ||
    cleaned === 'TIKTOK'
  ) {
    return ChannelShortlinkTargetChannel.TIKTOK_SHOP;
  }
  return null;
}

function normalizeTargetChannel(raw: string): ChannelShortlinkTargetChannel {
  return (
    parseOptionalTargetChannel(raw) ?? ChannelShortlinkTargetChannel.STOREFRONT
  );
}

function generateDeterministicShortlinkCode(params: {
  productId: string;
  skuId: string | null;
  targetChannel: ChannelShortlinkTargetChannel;
  sourceChannel: O2OInteractionChannel;
  targetUrl: string;
}): string {
  const hash = crypto
    .createHash('sha256')
    .update(
      [
        params.productId,
        params.skuId ?? 'spu',
        params.targetChannel,
        params.sourceChannel,
        params.targetUrl,
      ].join('|'),
    )
    .digest('base64url');
  return `tv_${hash.slice(0, 12)}`;
}

@Injectable()
export class ChannelListingsService {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(CatalogDbService)
    private readonly dbService: CatalogDbService,
  ) {}

  private getDefaultStorefrontBaseUrl(): string {
    const raw = (this.config.infra.storefrontUrl || 'http://127.0.0.1:3000')
      .trim()
      .replace(/\/+$/, '');
    if (isAllowedShortlinkTargetUrl(raw)) {
      return raw;
    }
    return 'http://127.0.0.1:3000';
  }

  private normalizeAndValidatePublicBaseUrl(
    publicBaseUrl?: string | null,
  ): string | null {
    if (!publicBaseUrl || !publicBaseUrl.trim()) {
      return null;
    }
    const trimmed = publicBaseUrl.trim().replace(/\/+$/, '');
    if (!isAllowedShortlinkTargetUrl(trimmed)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'publicBaseUrl không nằm trong danh sách tên miền được phép (anti-Open-Redirect).',
      });
    }
    return trimmed;
  }

  private resolveAbsoluteStorefrontUrl(
    rawUrl: string,
    baseUrl: string,
  ): string | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.startsWith('/')) {
      if (!SAFE_RELATIVE_PATH_REGEX.test(trimmed)) {
        return null;
      }
      try {
        const base = new URL(baseUrl);
        const resolved = new URL(trimmed, base);
        if (resolved.origin !== base.origin) {
          return null;
        }
        const resolvedStr = resolved.toString();
        return isAllowedShortlinkTargetUrl(resolvedStr) ? resolvedStr : null;
      } catch {
        return null;
      }
    }
    return isAllowedShortlinkTargetUrl(trimmed) ? trimmed : null;
  }

  private assertAllowedStorefrontUrl(rawUrl: string): void {
    const baseUrl = this.getDefaultStorefrontBaseUrl();
    const resolved = this.resolveAbsoluteStorefrontUrl(rawUrl, baseUrl);
    if (!resolved) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'storefrontUrl không hợp lệ hoặc không thuộc tên miền được phép (chặn Open-Redirect).',
      });
    }
  }

  private assertAllowedExternalListingUrl(
    fieldName: 'shopeeUrl' | 'lazadaUrl',
    rawUrl: string,
  ): void {
    if (!isAllowedShortlinkTargetUrl(rawUrl)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `${fieldName} không thuộc danh sách tên miền được phép (chặn Open-Redirect).`,
      });
    }
  }

  private assertSafeMarketplaceId(
    fieldName:
      | 'shopeeItemId'
      | 'shopeeModelId'
      | 'tiktokShopProductId'
      | 'tiktokShopSkuId',
    rawId: string,
  ): void {
    const trimmed = rawId.trim();
    if (
      !trimmed ||
      URL_SCHEME_REGEX.test(trimmed) ||
      /[\s\r\n\0/?#]/.test(trimmed)
    ) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `${fieldName} chỉ được chứa mã định danh sàn hợp lệ, không được chứa URL ngoài.`,
      });
    }
  }

  private mapListingRow(row: ChannelListingJoinedRow): CatalogChannelListing {
    return {
      id: row.id,
      productId: row.product_id,
      variantId: row.variant_id ?? null,
      skuId: row.sku_id ?? null,
      skuCode: row.sku_code ?? null,
      productName: row.product_name ?? null,
      productSlug: row.product_slug ?? null,
      colorName: row.color_name ?? null,
      sizeCode: row.size_code ?? null,
      storefrontUrl: row.storefront_url ?? null,
      shopeeUrl: row.shopee_url ?? null,
      shopeeItemId: row.shopee_item_id ?? null,
      shopeeModelId: row.shopee_model_id ?? null,
      lazadaUrl: row.lazada_url ?? null,
      tiktokShopProductId: row.tiktok_shop_product_id ?? null,
      tiktokShopSkuId: row.tiktok_shop_sku_id ?? null,
      isActive: Boolean(row.is_active),
      inStock:
        row.sku_in_stock !== null && row.sku_in_stock !== undefined
          ? Boolean(row.sku_in_stock)
          : row.product_stock_status !== 'OUT_OF_STOCK',
      updatedBy: row.updated_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapShortlinkRow(
    row: ChannelShortlinkRow,
    publicBaseUrl?: string | null,
  ): ChannelShortlink {
    const shortUrl = publicBaseUrl
      ? `${publicBaseUrl}/go/${row.code}`
      : `/go/${row.code}`;
    return {
      code: row.code,
      productId: row.product_id,
      skuId: row.sku_id ?? null,
      targetChannel: normalizeTargetChannel(row.target_channel),
      targetUrl: row.target_url,
      shortUrl,
      sourceChannel: normalizeO2OInteractionChannel(
        row.source_channel,
        O2OInteractionChannel.WEB_STOREFRONT,
      ),
      sourceSessionId: row.source_session_id ?? null,
      clickCount: Math.max(0, Number(row.click_count ?? 0)),
      lastClickedAt: toIsoNullable(row.last_clicked_at),
      createdAt: toIso(row.created_at),
    };
  }

  private async fetchListingById(
    id: string,
  ): Promise<ChannelListingJoinedRow | null> {
    const db = await this.dbService.getClient();
    const res = await db.query<ChannelListingJoinedRow>(
      `SELECT
         l.id,
         l.product_id,
         COALESCE(l.variant_id, s.variant_id) AS variant_id,
         l.sku_id,
         s.sku_code,
         p.name AS product_name,
         p.slug AS product_slug,
         p.stock_status_summary AS product_stock_status,
         COALESCE(v.color_name, sv.color_name) AS color_name,
         s.size_code,
         s.in_stock AS sku_in_stock,
         l.storefront_url,
         l.shopee_url,
         l.shopee_item_id,
         l.shopee_model_id,
         l.lazada_url,
         l.tiktok_shop_product_id,
         l.tiktok_shop_sku_id,
         l.is_active,
         l.updated_by,
         l.created_at,
         l.updated_at
       FROM catalog_channel_listings l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN skus s ON s.id = l.sku_id
       LEFT JOIN product_variants v ON v.id = l.variant_id
       LEFT JOIN product_variants sv ON sv.id = s.variant_id
       WHERE l.id = $1::uuid`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  // ==========================================================================
  // 1. Admin CRUD & Server-Side Paginated List
  // ==========================================================================

  public async listChannelListings(
    query: ListChannelListingsQuery = {},
  ): Promise<PaginatedChannelListingsResult> {
    const db = await this.dbService.getClient();
    const requestedPage = Math.max(1, Math.floor(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 20)));

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.productId?.trim()) {
      const pid = query.productId.trim();
      if (!isValidUuid(pid)) {
        return {
          items: [],
          total: 0,
          page: 1,
          limit,
          totalPages: 1,
        };
      }
      params.push(pid);
      conditions.push(`l.product_id = $${params.length}::uuid`);
    }

    if (query.skuId?.trim()) {
      const sid = query.skuId.trim();
      if (!isValidUuid(sid)) {
        return {
          items: [],
          total: 0,
          page: 1,
          limit,
          totalPages: 1,
        };
      }
      params.push(sid);
      conditions.push(`l.sku_id = $${params.length}::uuid`);
    }

    if (query.activeOnly === true) {
      conditions.push('l.is_active = TRUE');
    }

    if (query.isActive !== undefined) {
      params.push(Boolean(query.isActive));
      conditions.push(`l.is_active = $${params.length}`);
    }

    if (query.shopeeItemId?.trim()) {
      params.push(query.shopeeItemId.trim());
      conditions.push(`l.shopee_item_id = $${params.length}`);
    }

    if (query.shopeeModelId?.trim()) {
      params.push(query.shopeeModelId.trim());
      conditions.push(`l.shopee_model_id = $${params.length}`);
    }

    if (query.tiktokShopProductId?.trim()) {
      params.push(query.tiktokShopProductId.trim());
      conditions.push(`l.tiktok_shop_product_id = $${params.length}`);
    }

    if (query.tiktokShopSkuId?.trim()) {
      params.push(query.tiktokShopSkuId.trim());
      conditions.push(`l.tiktok_shop_sku_id = $${params.length}`);
    }

    if (query.search?.trim()) {
      params.push(`%${query.search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `(
          p.name ILIKE $${idx}
          OR p.slug ILIKE $${idx}
          OR COALESCE(s.sku_code, '') ILIKE $${idx}
          OR COALESCE(l.shopee_item_id, '') ILIKE $${idx}
          OR COALESCE(l.shopee_model_id, '') ILIKE $${idx}
          OR COALESCE(l.tiktok_shop_product_id, '') ILIKE $${idx}
          OR COALESCE(l.tiktok_shop_sku_id, '') ILIKE $${idx}
          OR COALESCE(l.storefront_url, '') ILIKE $${idx}
          OR COALESCE(l.shopee_url, '') ILIKE $${idx}
          OR COALESCE(l.lazada_url, '') ILIKE $${idx}
        )`,
      );
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await db.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total
       FROM catalog_channel_listings l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN skus s ON s.id = l.sku_id
       ${whereClause}`,
      params,
    );

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(requestedPage, totalPages);
    const offset = (safePage - 1) * limit;

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const rowsRes = await db.query<ChannelListingJoinedRow>(
      `SELECT
         l.id,
         l.product_id,
         COALESCE(l.variant_id, s.variant_id) AS variant_id,
         l.sku_id,
         s.sku_code,
         p.name AS product_name,
         p.slug AS product_slug,
         p.stock_status_summary AS product_stock_status,
         COALESCE(v.color_name, sv.color_name) AS color_name,
         s.size_code,
         s.in_stock AS sku_in_stock,
         l.storefront_url,
         l.shopee_url,
         l.shopee_item_id,
         l.shopee_model_id,
         l.lazada_url,
         l.tiktok_shop_product_id,
         l.tiktok_shop_sku_id,
         l.is_active,
         l.updated_by,
         l.created_at,
         l.updated_at
       FROM catalog_channel_listings l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN skus s ON s.id = l.sku_id
       LEFT JOIN product_variants v ON v.id = l.variant_id
       LEFT JOIN product_variants sv ON sv.id = s.variant_id
       ${whereClause}
       ORDER BY l.updated_at DESC, l.created_at DESC, l.id ASC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams,
    );

    return {
      items: rowsRes.rows.map((row) => this.mapListingRow(row)),
      total,
      page: safePage,
      limit,
      totalPages,
    };
  }

  public async upsertChannelListing(
    input: unknown,
    actor?: string | null,
  ): Promise<CatalogChannelListing> {
    const parsed = UpsertChannelListingRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cấu hình đường dẫn đa kênh không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }

    const data = parsed.data;
    if (!isValidUuid(data.productId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'productId phải là UUID hợp lệ.',
      });
    }
    if (data.variantId && !isValidUuid(data.variantId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'variantId phải là UUID hợp lệ.',
      });
    }
    if (data.skuId && !isValidUuid(data.skuId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'skuId phải là UUID hợp lệ.',
      });
    }

    const storefrontUrl = data.storefrontUrl?.trim() || null;
    const shopeeUrl = data.shopeeUrl?.trim() || null;
    const shopeeItemId = data.shopeeItemId?.trim() || null;
    const shopeeModelId = data.shopeeModelId?.trim() || null;
    const lazadaUrl = data.lazadaUrl?.trim() || null;
    const tiktokShopProductId = data.tiktokShopProductId?.trim() || null;
    const tiktokShopSkuId = data.tiktokShopSkuId?.trim() || null;

    if (storefrontUrl) {
      this.assertAllowedStorefrontUrl(storefrontUrl);
    }
    if (shopeeUrl) {
      this.assertAllowedExternalListingUrl('shopeeUrl', shopeeUrl);
    }
    if (shopeeItemId) {
      this.assertSafeMarketplaceId('shopeeItemId', shopeeItemId);
    }
    if (shopeeModelId) {
      this.assertSafeMarketplaceId('shopeeModelId', shopeeModelId);
    }
    if (lazadaUrl) {
      this.assertAllowedExternalListingUrl('lazadaUrl', lazadaUrl);
    }
    if (tiktokShopProductId) {
      this.assertSafeMarketplaceId('tiktokShopProductId', tiktokShopProductId);
    }
    if (tiktokShopSkuId) {
      this.assertSafeMarketplaceId('tiktokShopSkuId', tiktokShopSkuId);
    }

    const db = await this.dbService.getClient();

    const productRes = await db.query<{ id: string }>(
      'SELECT id FROM products WHERE id = $1::uuid',
      [data.productId],
    );
    if (productRes.rows.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy sản phẩm "${data.productId}".`,
      });
    }

    let resolvedVariantId: string | null = data.variantId ?? null;
    const resolvedSkuId: string | null = data.skuId ?? null;

    if (resolvedSkuId) {
      const skuRes = await db.query<{
        id: string;
        variant_id: string;
        product_id: string;
      }>(
        `SELECT s.id, s.variant_id, v.product_id
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         WHERE s.id = $1::uuid`,
        [resolvedSkuId],
      );
      const skuRow = skuRes.rows[0];
      if (!skuRow) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy SKU "${resolvedSkuId}".`,
        });
      }
      if (skuRow.product_id !== data.productId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'skuId không thuộc productId đã chỉ định.',
        });
      }
      if (resolvedVariantId && resolvedVariantId !== skuRow.variant_id) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'variantId không khớp với biến thể của skuId đã chỉ định.',
        });
      }
      resolvedVariantId = skuRow.variant_id;
    } else if (resolvedVariantId) {
      const variantRes = await db.query<{ id: string; product_id: string }>(
        'SELECT id, product_id FROM product_variants WHERE id = $1::uuid',
        [resolvedVariantId],
      );
      const variantRow = variantRes.rows[0];
      if (!variantRow) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy biến thể "${resolvedVariantId}".`,
        });
      }
      if (variantRow.product_id !== data.productId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'variantId không thuộc productId đã chỉ định.',
        });
      }
    }

    const updatedBy = (actor?.trim() || data.updatedBy?.trim() || null)?.slice(
      0,
      120,
    ) ?? null;

    const newId = crypto.randomUUID();
    const upsertRes = await db.query<{ id: string }>(
      `INSERT INTO catalog_channel_listings (
         id,
         product_id,
         variant_id,
         sku_id,
         storefront_url,
         shopee_url,
         shopee_item_id,
         shopee_model_id,
         lazada_url,
         tiktok_shop_product_id,
         tiktok_shop_sku_id,
         is_active,
         updated_by,
         created_at,
         updated_at
       ) VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::uuid,
         $5,
         $6,
         $7,
         $8,
         $9,
         $10,
         $11,
         $12,
         $13,
         NOW(),
         NOW()
       )
       ON CONFLICT (
         product_id,
         COALESCE(sku_id, '00000000-0000-0000-0000-000000000000'::uuid)
       )
       DO UPDATE SET
         variant_id = EXCLUDED.variant_id,
         storefront_url = EXCLUDED.storefront_url,
         shopee_url = EXCLUDED.shopee_url,
         shopee_item_id = EXCLUDED.shopee_item_id,
         shopee_model_id = EXCLUDED.shopee_model_id,
         lazada_url = EXCLUDED.lazada_url,
         tiktok_shop_product_id = EXCLUDED.tiktok_shop_product_id,
         tiktok_shop_sku_id = EXCLUDED.tiktok_shop_sku_id,
         is_active = EXCLUDED.is_active,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING id`,
      [
        newId,
        data.productId,
        resolvedVariantId,
        resolvedSkuId,
        storefrontUrl,
        shopeeUrl,
        shopeeItemId,
        shopeeModelId,
        lazadaUrl,
        tiktokShopProductId,
        tiktokShopSkuId,
        data.isActive ?? true,
        updatedBy,
      ],
    );

    const savedId = upsertRes.rows[0]?.id ?? newId;
    const hydrated = await this.fetchListingById(savedId);
    if (!hydrated) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Không thể tải lại bản ghi cấu hình đường dẫn vừa lưu.',
      });
    }
    return this.mapListingRow(hydrated);
  }

  public async deleteChannelListing(
    id: string,
  ): Promise<{ deleted: true; id: string }> {
    const trimmed = id.trim();
    if (!isValidUuid(trimmed)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Cấu hình đường dẫn đa kênh "${id}" không tồn tại.`,
      });
    }
    const db = await this.dbService.getClient();
    const res = await db.query<{ id: string }>(
      'DELETE FROM catalog_channel_listings WHERE id = $1::uuid RETURNING id',
      [trimmed],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Cấu hình đường dẫn đa kênh "${id}" không tồn tại.`,
      });
    }
    return { deleted: true, id: res.rows[0]!.id };
  }

  // ==========================================================================
  // 2. O2O Stock-Aware Lookup & Deterministic Shortlink Generation
  // ==========================================================================

  private async upsertDeterministicShortlink(params: {
    productId: string;
    skuId: string | null;
    targetChannel: ChannelShortlinkTargetChannel;
    targetUrl: string;
    sourceChannel: O2OInteractionChannel;
    sourceSessionId: string | null;
    publicBaseUrl: string | null;
  }): Promise<ChannelShortlink | null> {
    if (!isAllowedShortlinkTargetUrl(params.targetUrl)) {
      return null;
    }

    const code = generateDeterministicShortlinkCode({
      productId: params.productId,
      skuId: params.skuId,
      targetChannel: params.targetChannel,
      sourceChannel: params.sourceChannel,
      targetUrl: params.targetUrl,
    });

    const db = await this.dbService.getClient();
    const res = await db.query<ChannelShortlinkRow>(
      `INSERT INTO channel_shortlinks (
         code,
         product_id,
         sku_id,
         target_channel,
         target_url,
         source_channel,
         source_session_id,
         click_count,
         last_clicked_at,
         created_at
       ) VALUES (
         $1,
         $2::uuid,
         $3::uuid,
         $4,
         $5,
         $6,
         $7,
         0,
         NULL,
         NOW()
       )
       ON CONFLICT (code) DO UPDATE SET
         source_session_id = COALESCE(
           channel_shortlinks.source_session_id,
           EXCLUDED.source_session_id
         )
       RETURNING
         code,
         product_id,
         sku_id,
         target_channel,
         target_url,
         source_channel,
         source_session_id,
         click_count,
         last_clicked_at,
         created_at`,
      [
        code,
        params.productId,
        params.skuId,
        params.targetChannel,
        params.targetUrl,
        params.sourceChannel,
        params.sourceSessionId,
      ],
    );

    const row = res.rows[0];
    return row ? this.mapShortlinkRow(row, params.publicBaseUrl) : null;
  }

  public async lookupAvailableChannelLinks(
    input: LookupChannelLinksInput,
  ): Promise<ChannelListingLookupResponse> {
    const sourceChannel = normalizeO2OInteractionChannel(
      input.sourceChannel,
      O2OInteractionChannel.WEB_STOREFRONT,
    );
    const policy = getO2OChannelPolicyMeta(sourceChannel);
    const sourceSessionId =
      input.sourceSessionId?.trim().slice(0, 64) || null;
    const validatedPublicBaseUrl = this.normalizeAndValidatePublicBaseUrl(
      input.publicBaseUrl,
    );
    const storefrontBaseUrl =
      validatedPublicBaseUrl ?? this.getDefaultStorefrontBaseUrl();

    const requestedSkuIds = dedupeUuids(input.skuIds);
    const requestedProductIds = dedupeUuids(input.productIds);
    const stockBySkuId = input.stockBySkuId;

    if (requestedSkuIds.length === 0 && requestedProductIds.length === 0) {
      return {
        sourceChannel,
        items: [],
        totalRequestedSkus: 0,
        inStockCount: 0,
        hiddenOutOfStockCount: 0,
        externalUrlsStripped: false,
        checkedAt: new Date().toISOString(),
      };
    }

    const db = await this.dbService.getClient();

    // 1. Load metadata for any explicitly requested SKUs
    const skuMetaById = new Map<string, SkuMetaRow>();
    const allProductIdsSet = new Set<string>(requestedProductIds);

    if (requestedSkuIds.length > 0) {
      const skuRes = await db.query<SkuMetaRow>(
        `SELECT
           s.id AS sku_id,
           s.variant_id,
           v.product_id,
           s.sku_code,
           s.size_code,
           s.in_stock,
           v.color_name,
           p.name AS product_name,
           p.slug AS product_slug,
           p.stock_status_summary AS product_stock_status
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         JOIN products p ON p.id = v.product_id
         WHERE s.id = ANY($1::uuid[])`,
        [requestedSkuIds],
      );
      for (const row of skuRes.rows) {
        skuMetaById.set(row.sku_id, row);
        allProductIdsSet.add(row.product_id);
      }
    }

    const allProductIds = Array.from(allProductIdsSet);
    if (allProductIds.length === 0) {
      return {
        sourceChannel,
        items: [],
        totalRequestedSkus: requestedSkuIds.length,
        inStockCount: 0,
        hiddenOutOfStockCount: 0,
        externalUrlsStripped: false,
        checkedAt: new Date().toISOString(),
      };
    }

    // 2. Fetch all listings (both active & inactive so SKU-level inactive override doesn't silently fall back)
    const listingsRes = await db.query<ChannelListingJoinedRow>(
      `SELECT
         l.id,
         l.product_id,
         COALESCE(l.variant_id, s.variant_id) AS variant_id,
         l.sku_id,
         s.sku_code,
         p.name AS product_name,
         p.slug AS product_slug,
         p.stock_status_summary AS product_stock_status,
         COALESCE(v.color_name, sv.color_name) AS color_name,
         s.size_code,
         s.in_stock AS sku_in_stock,
         l.storefront_url,
         l.shopee_url,
         l.shopee_item_id,
         l.shopee_model_id,
         l.lazada_url,
         l.tiktok_shop_product_id,
         l.tiktok_shop_sku_id,
         l.is_active,
         l.updated_by,
         l.created_at,
         l.updated_at
       FROM catalog_channel_listings l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN skus s ON s.id = l.sku_id
       LEFT JOIN product_variants v ON v.id = l.variant_id
       LEFT JOIN product_variants sv ON sv.id = s.variant_id
       WHERE l.product_id = ANY($1::uuid[])
       ORDER BY l.updated_at DESC, l.id ASC`,
      [allProductIds],
    );

    const listingBySkuKey = new Map<string, ChannelListingJoinedRow>();
    const productDefaultListingByProductId = new Map<
      string,
      ChannelListingJoinedRow
    >();
    const listingsByProductId = new Map<string, ChannelListingJoinedRow[]>();

    for (const row of listingsRes.rows) {
      if (row.sku_id) {
        listingBySkuKey.set(`${row.product_id}:${row.sku_id}`, row);
      } else {
        productDefaultListingByProductId.set(row.product_id, row);
      }
      const arr = listingsByProductId.get(row.product_id) ?? [];
      arr.push(row);
      listingsByProductId.set(row.product_id, arr);
    }

    // If stockBySkuId is supplied and we have product-level listings queried by productIds,
    // fetch SKU IDs belonging to those products so product-level stock checks stay accurate.
    const skuIdsByProductId = new Map<string, string[]>();
    if (stockBySkuId && requestedProductIds.length > 0) {
      const prodSkusRes = await db.query<{ product_id: string; sku_id: string }>(
        `SELECT v.product_id, s.id AS sku_id
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         WHERE v.product_id = ANY($1::uuid[])`,
        [requestedProductIds],
      );
      for (const row of prodSkusRes.rows) {
        const list = skuIdsByProductId.get(row.product_id) ?? [];
        list.push(row.sku_id);
        skuIdsByProductId.set(row.product_id, list);
      }
    }

    interface ResolvedCandidate {
      productId: string;
      variantId: string | null;
      skuId: string | null;
      skuCode: string | null;
      productName: string | null;
      colorName: string | null;
      sizeCode: string | null;
      availableQty: number;
      inStock: boolean;
      listing: ChannelListingJoinedRow;
    }

    const candidates: ResolvedCandidate[] = [];
    const seenCandidateKeys = new Set<string>();

    const resolveSkuStock = (
      skuId: string,
      dbInStock: boolean | null,
    ): { availableQty: number; inStock: boolean } => {
      if (
        stockBySkuId &&
        Object.prototype.hasOwnProperty.call(stockBySkuId, skuId)
      ) {
        const raw = Number(stockBySkuId[skuId] ?? 0);
        const qty = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
        return { availableQty: qty, inStock: qty > 0 };
      }
      const inStock = Boolean(dbInStock);
      return { availableQty: inStock ? 1 : 0, inStock };
    };

    const resolveProductStock = (
      productId: string,
      productStockStatus: string | null,
    ): { availableQty: number; inStock: boolean } => {
      if (stockBySkuId) {
        const prodSkuIds = skuIdsByProductId.get(productId) ?? [];
        const matchedSkus = prodSkuIds.filter((id) =>
          Object.prototype.hasOwnProperty.call(stockBySkuId, id),
        );
        if (matchedSkus.length > 0) {
          let sum = 0;
          for (const id of matchedSkus) {
            const raw = Number(stockBySkuId[id] ?? 0);
            if (Number.isFinite(raw) && raw > 0) {
              sum += Math.floor(raw);
            }
          }
          return { availableQty: sum, inStock: sum > 0 };
        }
      }
      const inStock = productStockStatus !== 'OUT_OF_STOCK';
      return { availableQty: inStock ? 1 : 0, inStock };
    };

    // 3a. Resolve explicitly requested SKUs first
    const coveredProductIdsFromSkus = new Set<string>();
    for (const skuId of requestedSkuIds) {
      const skuMeta = skuMetaById.get(skuId);
      if (!skuMeta) {
        continue;
      }
      coveredProductIdsFromSkus.add(skuMeta.product_id);

      const skuSpecificListing = listingBySkuKey.get(
        `${skuMeta.product_id}:${skuId}`,
      );
      const effectiveListing =
        skuSpecificListing !== undefined
          ? skuSpecificListing.is_active
            ? skuSpecificListing
            : null
          : productDefaultListingByProductId.get(skuMeta.product_id)?.is_active
            ? productDefaultListingByProductId.get(skuMeta.product_id)!
            : null;

      if (!effectiveListing) {
        continue;
      }

      const key = `${skuMeta.product_id}:${skuId}`;
      if (seenCandidateKeys.has(key)) {
        continue;
      }
      seenCandidateKeys.add(key);

      const stock = resolveSkuStock(skuId, skuMeta.in_stock);
      candidates.push({
        productId: skuMeta.product_id,
        variantId: skuMeta.variant_id,
        skuId,
        skuCode: skuMeta.sku_code,
        productName: skuMeta.product_name,
        colorName: skuMeta.color_name,
        sizeCode: skuMeta.size_code,
        availableQty: stock.availableQty,
        inStock: stock.inStock,
        listing: effectiveListing,
      });
    }

    // 3b. Resolve requested productIds that were not already narrowed via skuIds
    for (const productId of requestedProductIds) {
      if (requestedSkuIds.length > 0 && coveredProductIdsFromSkus.has(productId)) {
        continue;
      }
      const productListings = (listingsByProductId.get(productId) ?? []).filter(
        (l) => l.is_active,
      );
      for (const listing of productListings) {
        const key = `${listing.product_id}:${listing.sku_id ?? 'spu'}`;
        if (seenCandidateKeys.has(key)) {
          continue;
        }
        seenCandidateKeys.add(key);

        const stock = listing.sku_id
          ? resolveSkuStock(listing.sku_id, listing.sku_in_stock)
          : resolveProductStock(listing.product_id, listing.product_stock_status);

        candidates.push({
          productId: listing.product_id,
          variantId: listing.variant_id ?? null,
          skuId: listing.sku_id ?? null,
          skuCode: listing.sku_code ?? null,
          productName: listing.product_name ?? null,
          colorName: listing.color_name ?? null,
          sizeCode: listing.size_code ?? null,
          availableQty: stock.availableQty,
          inStock: stock.inStock,
          listing,
        });
      }
    }

    // 4. Build stock-aware, policy-enforced lookup items + deterministic shortlinks
    const items: ChannelListingLookupItem[] = [];
    let inStockCount = 0;
    let hiddenOutOfStockCount = 0;
    let externalUrlsStripped = false;

    for (const candidate of candidates) {
      if (!candidate.inStock || candidate.availableQty <= 0) {
        hiddenOutOfStockCount += 1;
        items.push({
          productId: candidate.productId,
          variantId: candidate.variantId,
          skuId: candidate.skuId,
          skuCode: candidate.skuCode,
          productName: candidate.productName,
          colorName: candidate.colorName,
          sizeCode: candidate.sizeCode,
          availableQty: 0,
          inStock: false,
          linksHiddenDueToOutOfStock: true,
          storefrontUrl: null,
          shopeeUrl: null,
          shopeeItemId: null,
          shopeeModelId: null,
          lazadaUrl: null,
          tiktokShopProductId: null,
          tiktokShopSkuId: null,
          shortlinks: [],
        });
        continue;
      }

      inStockCount += 1;

      const rawStorefrontUrl = candidate.listing.storefront_url?.trim() || null;
      const rawShopeeUrl = candidate.listing.shopee_url?.trim() || null;
      const rawShopeeItemId = candidate.listing.shopee_item_id?.trim() || null;
      const rawShopeeModelId =
        candidate.listing.shopee_model_id?.trim() || null;
      const rawLazadaUrl = candidate.listing.lazada_url?.trim() || null;
      const rawTiktokId =
        candidate.listing.tiktok_shop_product_id?.trim() || null;
      const rawTiktokSkuId =
        candidate.listing.tiktok_shop_sku_id?.trim() || null;

      const safeStorefrontResolved = rawStorefrontUrl
        ? this.resolveAbsoluteStorefrontUrl(rawStorefrontUrl, storefrontBaseUrl)
        : null;
      const safeStorefrontDisplay = safeStorefrontResolved
        ? rawStorefrontUrl
        : null;
      const safeShopeeUrl =
        rawShopeeUrl && isAllowedShortlinkTargetUrl(rawShopeeUrl)
          ? rawShopeeUrl
          : null;
      const safeLazadaUrl =
        rawLazadaUrl && isAllowedShortlinkTargetUrl(rawLazadaUrl)
          ? rawLazadaUrl
          : null;
      const sanitizeSafeId = (val: string | null): string | null =>
        val && !URL_SCHEME_REGEX.test(val) && !/[\s\r\n\0/?#]/.test(val)
          ? val
          : null;
      const safeShopeeItemId = sanitizeSafeId(rawShopeeItemId);
      const safeShopeeModelId = sanitizeSafeId(rawShopeeModelId);
      const safeTiktokId = sanitizeSafeId(rawTiktokId);
      const safeTiktokSkuId = sanitizeSafeId(rawTiktokSkuId);

      if (policy.forbidExternalUrls) {
        if (safeStorefrontDisplay || safeShopeeUrl || safeLazadaUrl) {
          externalUrlsStripped = true;
        }
        items.push({
          productId: candidate.productId,
          variantId: candidate.variantId,
          skuId: candidate.skuId,
          skuCode: candidate.skuCode,
          productName: candidate.productName,
          colorName: candidate.colorName,
          sizeCode: candidate.sizeCode,
          availableQty: candidate.availableQty,
          inStock: true,
          linksHiddenDueToOutOfStock: false,
          storefrontUrl: null,
          shopeeUrl: null,
          shopeeItemId:
            sourceChannel === O2OInteractionChannel.SHOPEE_SHOP
              ? safeShopeeItemId
              : null,
          shopeeModelId:
            sourceChannel === O2OInteractionChannel.SHOPEE_SHOP
              ? safeShopeeModelId
              : null,
          lazadaUrl: null,
          tiktokShopProductId:
            sourceChannel === O2OInteractionChannel.TIKTOK_SHOP
              ? safeTiktokId
              : null,
          tiktokShopSkuId:
            sourceChannel === O2OInteractionChannel.TIKTOK_SHOP
              ? safeTiktokSkuId
              : null,
          shortlinks: [],
        });
        continue;
      }

      const shortlinks: ChannelShortlink[] = [];

      if (safeStorefrontResolved) {
        const sl = await this.upsertDeterministicShortlink({
          productId: candidate.productId,
          skuId: candidate.skuId,
          targetChannel: ChannelShortlinkTargetChannel.STOREFRONT,
          targetUrl: safeStorefrontResolved,
          sourceChannel,
          sourceSessionId,
          publicBaseUrl: validatedPublicBaseUrl,
        });
        if (sl) {
          shortlinks.push(sl);
        }
      }

      if (safeShopeeUrl) {
        const sl = await this.upsertDeterministicShortlink({
          productId: candidate.productId,
          skuId: candidate.skuId,
          targetChannel: ChannelShortlinkTargetChannel.SHOPEE,
          targetUrl: safeShopeeUrl,
          sourceChannel,
          sourceSessionId,
          publicBaseUrl: validatedPublicBaseUrl,
        });
        if (sl) {
          shortlinks.push(sl);
        }
      }

      if (safeLazadaUrl) {
        const sl = await this.upsertDeterministicShortlink({
          productId: candidate.productId,
          skuId: candidate.skuId,
          targetChannel: ChannelShortlinkTargetChannel.LAZADA,
          targetUrl: safeLazadaUrl,
          sourceChannel,
          sourceSessionId,
          publicBaseUrl: validatedPublicBaseUrl,
        });
        if (sl) {
          shortlinks.push(sl);
        }
      }

      items.push({
        productId: candidate.productId,
        variantId: candidate.variantId,
        skuId: candidate.skuId,
        skuCode: candidate.skuCode,
        productName: candidate.productName,
        colorName: candidate.colorName,
        sizeCode: candidate.sizeCode,
        availableQty: candidate.availableQty,
        inStock: true,
        linksHiddenDueToOutOfStock: false,
        storefrontUrl: safeStorefrontDisplay,
        shopeeUrl: safeShopeeUrl,
        shopeeItemId: safeShopeeItemId,
        shopeeModelId: safeShopeeModelId,
        lazadaUrl: safeLazadaUrl,
        tiktokShopProductId: safeTiktokId,
        tiktokShopSkuId: safeTiktokSkuId,
        shortlinks,
      });
    }

    return {
      sourceChannel,
      items,
      totalRequestedSkus: Math.max(requestedSkuIds.length, items.length),
      inStockCount,
      hiddenOutOfStockCount,
      externalUrlsStripped,
      checkedAt: new Date().toISOString(),
    };
  }

  // ==========================================================================
  // 2B. Marketplace Product / SKU Resolution (Shopee, TikTok Shop, URL, SKU Code)
  // ==========================================================================

  private buildUnmatchedMarketplaceLookup(
    items: MarketplaceResolvedSkuRecord[] = [],
  ): MarketplaceListingLookupResponse {
    const primary = items[0] ?? null;
    if (primary) {
      return {
        ...primary,
        item: primary,
        items,
        resolvedCount: items.length,
      };
    }
    return {
      matched: false,
      matchedBy: null,
      productId: null,
      productName: null,
      productSlug: null,
      categoryId: null,
      categorySlug: null,
      categoryName: null,
      variantId: null,
      colorName: null,
      skuId: null,
      skuCode: null,
      sizeCode: null,
      basePriceVnd: null,
      salePriceVnd: null,
      unitCostVnd: null,
      imageUrl: null,
      shopeeItemId: null,
      shopeeModelId: null,
      tiktokShopProductId: null,
      tiktokShopSkuId: null,
      item: null,
      items: [],
      resolvedCount: 0,
    };
  }

  private async resolveSingleMarketplaceSku(
    raw: MarketplaceListingLookupQuery,
  ): Promise<MarketplaceResolvedSkuRecord | null> {
    const shopeeItemId = raw.shopeeItemId?.trim() || null;
    const shopeeModelId = raw.shopeeModelId?.trim() || null;
    const tiktokShopProductId = raw.tiktokShopProductId?.trim() || null;
    const tiktokShopSkuId = raw.tiktokShopSkuId?.trim() || null;
    const skuCode = raw.skuCode?.trim() || null;
    const productUrl = raw.productUrl?.trim() || null;

    if (
      !shopeeItemId &&
      !shopeeModelId &&
      !tiktokShopProductId &&
      !tiktokShopSkuId &&
      !skuCode &&
      !productUrl
    ) {
      return null;
    }

    let urlPathCandidate: string | null = null;
    let urlSlugCandidate: string | null = null;
    let urlShopeeItemIdCandidate: string | null = null;
    if (productUrl) {
      const shopeeSuffix = /(?:-i\.\d+\.|\/product\/\d+\/)(\d{4,32})(?:[/?#]|$)/i.exec(
        productUrl,
      );
      if (shopeeSuffix?.[1]) {
        urlShopeeItemIdCandidate = shopeeSuffix[1];
      }
      try {
        const parsedUrl = productUrl.startsWith('/')
          ? new URL(productUrl, 'https://tryvibe.vn')
          : new URL(productUrl);
        urlPathCandidate = parsedUrl.pathname.replace(/\/+$/, '') || null;
        const slugMatch = /\/(?:san-pham|products)\/([a-z0-9-]+)$/i.exec(
          urlPathCandidate ?? '',
        );
        if (slugMatch?.[1]) {
          urlSlugCandidate = slugMatch[1].toLowerCase();
        }
      } catch {
        urlPathCandidate = null;
      }
    }

    const effectiveShopeeItemId = shopeeItemId ?? urlShopeeItemIdCandidate;
    const db = await this.dbService.getClient();

    interface ResolvedJoinRow {
      matched_by: MarketplaceSkuMatchedBy;
      product_id: string;
      product_name: string;
      product_slug: string;
      category_id: string;
      category_slug: string | null;
      category_name: string | null;
      variant_id: string;
      color_name: string;
      sku_id: string;
      sku_code: string;
      size_code: string;
      base_price_vnd: number | string;
      sale_price_vnd: number | string | null;
      cost_price_vnd: number | string | null;
      image_url: string | null;
      shopee_item_id: string | null;
      shopee_model_id: string | null;
      tiktok_shop_product_id: string | null;
      tiktok_shop_sku_id: string | null;
    }

    // 1. Primary resolution via catalog_channel_listings (active preferred, SKU-specific preferred)
    if (
      tiktokShopSkuId ||
      tiktokShopProductId ||
      shopeeModelId ||
      effectiveShopeeItemId ||
      productUrl
    ) {
      const listingRes = await db.query<ResolvedJoinRow>(
        `SELECT
           CASE
             WHEN $1::text IS NOT NULL AND l.tiktok_shop_sku_id = $1 THEN 'TIKTOK_SKU_ID'
             WHEN $2::text IS NOT NULL AND l.shopee_model_id = $2 THEN 'SHOPEE_MODEL_ID'
             WHEN $3::text IS NOT NULL AND l.tiktok_shop_product_id = $3 THEN 'TIKTOK_PRODUCT_ID'
             WHEN $4::text IS NOT NULL AND (
               l.shopee_item_id = $4
               OR COALESCE(l.shopee_url, '') ~ ('(-i\\.[0-9]+\\.|/product/[0-9]+/)' || $4 || '([/?#]|$)')
             ) THEN 'SHOPEE_ITEM_ID'
             ELSE 'PRODUCT_URL'
           END AS matched_by,
           p.id AS product_id,
           p.name AS product_name,
           p.slug AS product_slug,
           p.category_id::text AS category_id,
           c.slug AS category_slug,
           c.name AS category_name,
           v.id AS variant_id,
           v.color_name,
           s.id AS sku_id,
           s.sku_code,
           s.size_code,
           COALESCE(s.base_price_vnd, p.min_price_vnd, 0) AS base_price_vnd,
           COALESCE(s.sale_price_vnd, s.base_price_vnd, p.min_price_vnd, 0) AS sale_price_vnd,
           COALESCE(s.cost_price_vnd, 0) AS cost_price_vnd,
           COALESCE(
             v.lookbook_main_url,
             v.rack_front_url,
             v.tryon_flat_preview_url,
             (
               SELECT pm.url
               FROM product_media pm
               WHERE pm.product_id = p.id
               ORDER BY CASE WHEN pm.variant_id = v.id THEN 0 ELSE 1 END, pm.sort_order ASC, pm.created_at DESC
               LIMIT 1
             ),
             p.tryon_flat_asset_url,
             p.og_image_url
           ) AS image_url,
           l.shopee_item_id,
           l.shopee_model_id,
           l.tiktok_shop_product_id,
           l.tiktok_shop_sku_id
         FROM catalog_channel_listings l
         JOIN products p ON p.id = l.product_id
         LEFT JOIN categories c ON c.id = p.category_id
         JOIN product_variants v ON v.product_id = p.id
           AND (l.variant_id IS NULL OR v.id = l.variant_id)
         JOIN skus s ON s.variant_id = v.id
           AND (l.sku_id IS NULL OR s.id = l.sku_id)
         WHERE (
           ($1::text IS NOT NULL AND l.tiktok_shop_sku_id = $1 AND ($3::text IS NULL OR l.tiktok_shop_product_id IS NULL OR l.tiktok_shop_product_id = $3))
           OR ($2::text IS NOT NULL AND l.shopee_model_id = $2 AND ($4::text IS NULL OR l.shopee_item_id IS NULL OR l.shopee_item_id = $4))
           OR ($3::text IS NOT NULL AND l.tiktok_shop_product_id = $3)
           OR ($4::text IS NOT NULL AND (
             l.shopee_item_id = $4
             OR COALESCE(l.shopee_url, '') ~ ('(-i\\.[0-9]+\\.|/product/[0-9]+/)' || $4 || '([/?#]|$)')
           ))
           OR ($5::text IS NOT NULL AND (
             LOWER(BTRIM(COALESCE(l.shopee_url, ''))) = LOWER($5)
             OR LOWER(BTRIM(COALESCE(l.lazada_url, ''))) = LOWER($5)
             OR LOWER(BTRIM(COALESCE(l.storefront_url, ''))) = LOWER($5)
             OR ($6::text IS NOT NULL AND LOWER(BTRIM(COALESCE(l.storefront_url, ''))) = LOWER($6))
             OR ($7::text IS NOT NULL AND LOWER(p.slug) = LOWER($7))
           ))
         )
         ORDER BY
           l.is_active DESC,
           CASE
             WHEN $1::text IS NOT NULL AND l.tiktok_shop_sku_id = $1 THEN 0
             WHEN $2::text IS NOT NULL AND l.shopee_model_id = $2 THEN 1
             WHEN $3::text IS NOT NULL AND l.tiktok_shop_product_id = $3 AND l.sku_id IS NOT NULL THEN 2
             WHEN $4::text IS NOT NULL AND l.shopee_item_id = $4 AND l.sku_id IS NOT NULL THEN 3
             WHEN $3::text IS NOT NULL AND l.tiktok_shop_product_id = $3 THEN 4
             WHEN $4::text IS NOT NULL AND (
               l.shopee_item_id = $4
               OR COALESCE(l.shopee_url, '') ~ ('(-i\\.[0-9]+\\.|/product/[0-9]+/)' || $4 || '([/?#]|$)')
             ) THEN 5
             ELSE 6
           END ASC,
           CASE
             WHEN $8::text IS NOT NULL AND UPPER(BTRIM(s.sku_code)) = UPPER($8) THEN 0
             WHEN l.sku_id IS NOT NULL AND s.id = l.sku_id THEN 1
             ELSE 2
           END ASC,
           s.in_stock DESC,
           l.updated_at DESC,
           s.id ASC
         LIMIT 1`,
        [
          tiktokShopSkuId,
          shopeeModelId,
          tiktokShopProductId,
          effectiveShopeeItemId && /^\d+$/.test(effectiveShopeeItemId)
            ? effectiveShopeeItemId
            : shopeeItemId,
          productUrl,
          urlPathCandidate,
          urlSlugCandidate,
          skuCode,
        ],
      );

      const row = listingRes.rows[0];
      if (row) {
        return {
          matched: true,
          matchedBy: row.matched_by,
          productId: row.product_id,
          productName: row.product_name,
          productSlug: row.product_slug,
          categoryId: row.category_id,
          categorySlug: row.category_slug ?? null,
          categoryName: row.category_name ?? null,
          variantId: row.variant_id,
          colorName: row.color_name,
          skuId: row.sku_id,
          skuCode: row.sku_code,
          sizeCode: row.size_code,
          basePriceVnd: Math.max(0, Math.round(Number(row.base_price_vnd ?? 0))),
          salePriceVnd: Math.max(0, Math.round(Number(row.sale_price_vnd ?? 0))),
          unitCostVnd: Math.max(0, Math.round(Number(row.cost_price_vnd ?? 0))),
          imageUrl: row.image_url ?? null,
          shopeeItemId: row.shopee_item_id ?? null,
          shopeeModelId: row.shopee_model_id ?? null,
          tiktokShopProductId: row.tiktok_shop_product_id ?? null,
          tiktokShopSkuId: row.tiktok_shop_sku_id ?? null,
          shortlinks: [],
        };
      }
    }

    // 2. Fallback to case-insensitive seller SKU match against skus.sku_code (or URL slug)
    if (skuCode || urlSlugCandidate) {
      const skuFallbackRes = await db.query<ResolvedJoinRow>(
        `SELECT
           CASE
             WHEN $1::text IS NOT NULL AND UPPER(BTRIM(s.sku_code)) = UPPER($1) THEN 'SKU_CODE'
             ELSE 'PRODUCT_URL'
           END AS matched_by,
           p.id AS product_id,
           p.name AS product_name,
           p.slug AS product_slug,
           p.category_id::text AS category_id,
           c.slug AS category_slug,
           c.name AS category_name,
           v.id AS variant_id,
           v.color_name,
           s.id AS sku_id,
           s.sku_code,
           s.size_code,
           COALESCE(s.base_price_vnd, p.min_price_vnd, 0) AS base_price_vnd,
           COALESCE(s.sale_price_vnd, s.base_price_vnd, p.min_price_vnd, 0) AS sale_price_vnd,
           COALESCE(s.cost_price_vnd, 0) AS cost_price_vnd,
           COALESCE(
             v.lookbook_main_url,
             v.rack_front_url,
             v.tryon_flat_preview_url,
             (
               SELECT pm.url
               FROM product_media pm
               WHERE pm.product_id = p.id
               ORDER BY CASE WHEN pm.variant_id = v.id THEN 0 ELSE 1 END, pm.sort_order ASC, pm.created_at DESC
               LIMIT 1
             ),
             p.tryon_flat_asset_url,
             p.og_image_url
           ) AS image_url,
           l.shopee_item_id,
           l.shopee_model_id,
           l.tiktok_shop_product_id,
           l.tiktok_shop_sku_id
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         JOIN products p ON p.id = v.product_id
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN LATERAL (
           SELECT
             cl.shopee_item_id,
             cl.shopee_model_id,
             cl.tiktok_shop_product_id,
             cl.tiktok_shop_sku_id
           FROM catalog_channel_listings cl
           WHERE cl.product_id = p.id
             AND (cl.sku_id = s.id OR cl.sku_id IS NULL)
           ORDER BY cl.is_active DESC, CASE WHEN cl.sku_id = s.id THEN 0 ELSE 1 END ASC, cl.updated_at DESC
           LIMIT 1
         ) l ON TRUE
         WHERE (
           ($1::text IS NOT NULL AND UPPER(BTRIM(s.sku_code)) = UPPER($1))
           OR ($2::text IS NOT NULL AND LOWER(p.slug) = LOWER($2))
         )
         ORDER BY
           CASE WHEN $1::text IS NOT NULL AND UPPER(BTRIM(s.sku_code)) = UPPER($1) THEN 0 ELSE 1 END ASC,
           s.in_stock DESC,
           s.id ASC
         LIMIT 1`,
        [skuCode, urlSlugCandidate],
      );

      const row = skuFallbackRes.rows[0];
      if (row) {
        return {
          matched: true,
          matchedBy: row.matched_by,
          productId: row.product_id,
          productName: row.product_name,
          productSlug: row.product_slug,
          categoryId: row.category_id,
          categorySlug: row.category_slug ?? null,
          categoryName: row.category_name ?? null,
          variantId: row.variant_id,
          colorName: row.color_name,
          skuId: row.sku_id,
          skuCode: row.sku_code,
          sizeCode: row.size_code,
          basePriceVnd: Math.max(0, Math.round(Number(row.base_price_vnd ?? 0))),
          salePriceVnd: Math.max(0, Math.round(Number(row.sale_price_vnd ?? 0))),
          unitCostVnd: Math.max(0, Math.round(Number(row.cost_price_vnd ?? 0))),
          imageUrl: row.image_url ?? null,
          shopeeItemId: row.shopee_item_id ?? null,
          shopeeModelId: row.shopee_model_id ?? null,
          tiktokShopProductId: row.tiktok_shop_product_id ?? null,
          tiktokShopSkuId: row.tiktok_shop_sku_id ?? null,
          shortlinks: [],
        };
      }
    }

    return null;
  }

  public async resolveMarketplaceListingLookup(
    input: MarketplaceListingLookupQuery & {
      items?: MarketplaceListingLookupQuery[];
    },
  ): Promise<MarketplaceListingLookupResponse> {
    const queries =
      input.items && input.items.length > 0 ? input.items : [input];
    const resolvedItems: MarketplaceResolvedSkuRecord[] = [];
    for (const q of queries) {
      const resolved = await this.resolveSingleMarketplaceSku(q);
      if (resolved) {
        resolvedItems.push(resolved);
      }
    }
    return this.buildUnmatchedMarketplaceLookup(resolvedItems);
  }

  // ==========================================================================
  // 3. Shortlink Resolution (Anti-Open-Redirect + Atomic Click Count)
  // ==========================================================================

  public async resolveShortlink(
    code: string,
  ): Promise<ResolvedChannelShortlink> {
    const trimmed = code.trim();
    if (!SHORTLINK_CODE_REGEX.test(trimmed)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Mã shortlink không hợp lệ (cần 4–24 ký tự URL-safe).',
      });
    }

    const db = await this.dbService.getClient();
    const existingRes = await db.query<ChannelShortlinkRow>(
      `SELECT
         code,
         product_id,
         sku_id,
         target_channel,
         target_url,
         source_channel,
         source_session_id,
         click_count,
         last_clicked_at,
         created_at
       FROM channel_shortlinks
       WHERE code = $1`,
      [trimmed],
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy shortlink "${trimmed}".`,
      });
    }

    if (!isAllowedShortlinkTargetUrl(existing.target_url)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'URL đích của shortlink không nằm trong danh sách tên miền được phép (chặn Open-Redirect).',
      });
    }

    const updatedRes = await db.query<ChannelShortlinkRow>(
      `UPDATE channel_shortlinks
       SET click_count = click_count + 1,
           last_clicked_at = NOW()
       WHERE code = $1
       RETURNING
         code,
         product_id,
         sku_id,
         target_channel,
         target_url,
         source_channel,
         source_session_id,
         click_count,
         last_clicked_at,
         created_at`,
      [trimmed],
    );

    const updated = updatedRes.rows[0];
    if (!updated) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy shortlink "${trimmed}".`,
      });
    }

    return {
      code: updated.code,
      targetUrl: updated.target_url,
      targetChannel: normalizeTargetChannel(updated.target_channel),
      productId: updated.product_id,
      skuId: updated.sku_id ?? null,
      sourceChannel: normalizeO2OInteractionChannel(
        updated.source_channel,
        O2OInteractionChannel.WEB_STOREFRONT,
      ),
      sourceSessionId: updated.source_session_id ?? null,
      clickCount: Math.max(0, Number(updated.click_count ?? 0)),
      lastClickedAt: toIsoNullable(updated.last_clicked_at),
      shortUrl: `/go/${updated.code}`,
    };
  }

  // ==========================================================================
  // 4. Shortlink Analytics (Server-Side Paginated)
  // ==========================================================================

  public async getShortlinkStats(
    query: ShortlinkStatsQuery = {},
  ): Promise<ChannelShortlinkStatsResponse> {
    const db = await this.dbService.getClient();
    const requestedPage = Math.max(1, Math.floor(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 20)));

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.sourceChannel?.trim()) {
      const normalized = normalizeO2OInteractionChannel(
        query.sourceChannel,
        O2OInteractionChannel.WEB_STOREFRONT,
      );
      params.push(normalized);
      conditions.push(`source_channel = $${params.length}`);
    }

    if (query.targetChannel?.trim()) {
      const normalizedTarget = parseOptionalTargetChannel(query.targetChannel);
      if (!normalizedTarget) {
        return {
          totalShortlinks: 0,
          totalClicks: 0,
          clicksBySourceChannel: {},
          clicksByTargetChannel: {},
          topShortlinks: [],
          items: [],
          total: 0,
          page: 1,
          limit,
          totalPages: 1,
          generatedAt: new Date().toISOString(),
        };
      }
      params.push(normalizedTarget);
      conditions.push(`target_channel = $${params.length}`);
    }

    if (query.productId?.trim()) {
      const pid = query.productId.trim();
      if (!isValidUuid(pid)) {
        return {
          totalShortlinks: 0,
          totalClicks: 0,
          clicksBySourceChannel: {},
          clicksByTargetChannel: {},
          topShortlinks: [],
          items: [],
          total: 0,
          page: 1,
          limit,
          totalPages: 1,
          generatedAt: new Date().toISOString(),
        };
      }
      params.push(pid);
      conditions.push(`product_id = $${params.length}::uuid`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const summaryRes = await db.query<{
      total_shortlinks: number | string;
      total_clicks: number | string;
    }>(
      `SELECT
         COUNT(*)::int AS total_shortlinks,
         COALESCE(SUM(click_count), 0)::int AS total_clicks
       FROM channel_shortlinks
       ${whereClause}`,
      params,
    );

    const totalShortlinks = Number(summaryRes.rows[0]?.total_shortlinks ?? 0);
    const totalClicks = Number(summaryRes.rows[0]?.total_clicks ?? 0);

    const [bySourceRes, byTargetRes] = await Promise.all([
      db.query<{ source_channel: string; clicks: number | string }>(
        `SELECT source_channel, COALESCE(SUM(click_count), 0)::int AS clicks
         FROM channel_shortlinks
         ${whereClause}
         GROUP BY source_channel`,
        params,
      ),
      db.query<{ target_channel: string; clicks: number | string }>(
        `SELECT target_channel, COALESCE(SUM(click_count), 0)::int AS clicks
         FROM channel_shortlinks
         ${whereClause}
         GROUP BY target_channel`,
        params,
      ),
    ]);

    const clicksBySourceChannel: Record<string, number> = {};
    for (const row of bySourceRes.rows) {
      clicksBySourceChannel[row.source_channel] = Math.max(
        0,
        Number(row.clicks ?? 0),
      );
    }

    const clicksByTargetChannel: Record<string, number> = {};
    for (const row of byTargetRes.rows) {
      clicksByTargetChannel[row.target_channel] = Math.max(
        0,
        Number(row.clicks ?? 0),
      );
    }

    const totalPages = Math.max(1, Math.ceil(totalShortlinks / limit));
    const safePage = Math.min(requestedPage, totalPages);
    const offset = (safePage - 1) * limit;

    const listParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const rowsRes = await db.query<ChannelShortlinkRow>(
      `SELECT
         code,
         product_id,
         sku_id,
         target_channel,
         target_url,
         source_channel,
         source_session_id,
         click_count,
         last_clicked_at,
         created_at
       FROM channel_shortlinks
       ${whereClause}
       ORDER BY click_count DESC, last_clicked_at DESC NULLS LAST, created_at DESC, code ASC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams,
    );

    const mapped = rowsRes.rows.map((row) => this.mapShortlinkRow(row));

    return {
      totalShortlinks,
      totalClicks,
      clicksBySourceChannel,
      clicksByTargetChannel,
      topShortlinks: mapped,
      items: mapped,
      total: totalShortlinks,
      page: safePage,
      limit,
      totalPages,
      generatedAt: new Date().toISOString(),
    };
  }
}
