import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  BrandCopyrightStatus,
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  ErrorCode,
  type BrandCopyrightDto,
  type BrandDto,
  type BrandProductLineDto,
  type CreateBrandCopyrightInput,
  type CreateBrandInput,
  type CreateBrandProductLineInput,
  type ProductSpuDto,
  type RackGarmentItemDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandLineProductDto,
  type StorefrontBrandLineStats,
  type StorefrontBrandOverviewDto,
  type TryOnGarmentCategory,
  type UpdateBrandCopyrightInput,
  type UpdateBrandInput,
  type UpdateBrandProductLineInput,
} from '@atelier/contracts';
import { CatalogService } from '../catalog/catalog.service';
import { CatalogDbService } from '../db/catalog-db.service';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPIRING_SOON_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface BrandRow {
  id: string;
  slug: string;
  name: string;
  logo_url: string | null;
  cover_image_url: string | null;
  origin_country: string;
  brand_type: BrandType;
  story_vi: string | null;
  is_active: boolean;
  sort_order: number;
  product_line_count?: number | string;
  published_product_count?: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface CopyrightRow {
  id: string;
  code: string;
  brand_id: string | null;
  title_vi: string;
  licensor_name: string;
  contract_ref: string | null;
  starts_at: Date | string | null;
  ngay_het_han: Date | string;
  status: BrandCopyrightStatus;
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface BrandProductLineJoinedRow {
  id: string;
  brand_id: string;
  brand_slug: string;
  brand_name: string;
  brand_logo_url: string | null;
  brand_cover_image_url?: string | null;
  brand_origin_country?: string;
  brand_type: BrandType;
  brand_story_vi?: string | null;
  brand_is_active?: boolean;
  brand_sort_order?: number;
  brand_created_at?: Date | string;
  brand_updated_at?: Date | string;
  license_id: string | null;
  copyright_status_row: BrandCopyrightStatus | null;
  copyright_ngay_het_han: Date | string | null;
  copyright_licensor_name: string | null;
  code: string;
  slug: string;
  name_vi: string;
  tagline_vi: string | null;
  story_vi: string | null;
  signature_material: string | null;
  hero_banner_url: string | null;
  hero_video_url: string | null;
  lookbook_mood_preset: string;
  enable_3d_rack: boolean;
  status: BrandProductLineStatus;
  sort_order: number;
  published_product_count?: number | string;
  in_stock_product_count?: number | string;
  tryon_product_count?: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface CopyrightEvaluation {
  copyrightStatus: CopyrightReadinessStatus;
  ngayHetHan: string | null;
  daysUntilExpiry: number | null;
  copyrightVerified: boolean;
  copyrightBadgeLabelVi: string | null;
  isExpiredOrRevoked: boolean;
  warnings: string[];
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface AdminBrandProductLineDetailDto extends BrandProductLineDto {
  productIds: string[];
}

export interface UpdateBrandProductLineResult extends BrandProductLineDto {
  slugChanged: boolean;
  previousSlug?: string;
}

export interface AssignProductsToLineInput {
  productIds: string[];
  mode?: 'SET' | 'ADD' | 'REMOVE';
}

export interface AssignProductsToLineResult {
  line: BrandProductLineDto;
  mode: 'SET' | 'ADD' | 'REMOVE';
  assignedProductIds: string[];
  affectedCount: number;
}

export interface ReadinessBaseSkuItem {
  id: string;
  skuCode: string;
  sizeCode: string;
  basePriceVnd: number;
  salePriceVnd: number;
  inStock: boolean;
  isReturnable: boolean;
}

export interface ReadinessBaseVariantItem {
  id: string;
  colorName: string;
  colorHex: string;
  lookbookMainUrl: string | null;
  tryonFlatPreviewUrl: string | null;
  rackFrontUrl: string | null;
  skus: ReadinessBaseSkuItem[];
}

export interface ReadinessBaseProductItem {
  productId: string;
  slug: string;
  name: string;
  subtitle: string | null;
  minPriceVnd: number;
  salePriceVnd: number | null;
  primaryImageUrl: string | null;
  tryonFlatAssetUrl: string | null;
  colorSwatches: Array<{
    variantId: string;
    colorName: string;
    colorHex: string;
  }>;
  availableQty: number;
  inStock: boolean;
  inStockSizes: string[];
  defaultSkuId: string | null;
  defaultVariantId: string | null;
  isTryonEnabled: boolean;
  tryonGarmentCategory: TryOnGarmentCategory;
  skuIds: string[];
  variants: ReadinessBaseVariantItem[];
}

/**
 * Internal Layer-5 safe payload returned by
 * `GET /internal/catalog/product-lines/:id/readiness-base`.
 * Strictly contains ZERO cost / WAC / COGS / supplier fields.
 */
export interface ProductLineReadinessBaseDto {
  brand: BrandDto;
  line: BrandProductLineDto;
  canonicalUrl: string;
  publishedCount: number;
  inStockCount: number;
  tryonEnabledCount: number;
  copyrightStatus: CopyrightReadinessStatus;
  licenseId: string | null;
  ngayHetHan: string | null;
  expiresAt: string | null;
  daysUntilExpiry: number | null;
  canPublishOnHero: boolean;
  warnings: string[];
  products: ReadinessBaseProductItem[];
}

export interface StorefrontBrandListItemDto extends BrandDto {
  brand: BrandDto;
  lines: BrandProductLineDto[];
  copyrightVerified: boolean;
  copyrightBadgeLabelVi: string | null;
  stats: StorefrontBrandLineStats;
}

function toIsoString(val: Date | string | null | undefined): string {
  if (!val) {
    return new Date().toISOString();
  }
  return val instanceof Date ? val.toISOString() : new Date(String(val)).toISOString();
}

function toNullableIsoString(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined || val === '') {
    return null;
  }
  const ms = val instanceof Date ? val.getTime() : Date.parse(String(val));
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

function parseRequiredDateIso(raw: string, fieldName: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: `Trường ngày giờ "${fieldName}" không đúng định dạng ISO hợp lệ.`,
    });
  }
  return new Date(ms).toISOString();
}

export function slugifyVietnamese(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

export function evaluateLineCopyright(params: {
  brandType: BrandType;
  brandName?: string;
  licenseId: string | null;
  copyrightStatusRow: BrandCopyrightStatus | null;
  ngayHetHan: Date | string | null;
  licensorName?: string | null;
  now?: Date;
}): CopyrightEvaluation {
  const nowMs = (params.now ?? new Date()).getTime();
  const brandLabel = params.brandName?.trim() || 'TryVibe Atelier';

  if (!params.licenseId) {
    if (params.brandType === BrandType.IN_HOUSE_ATELIER) {
      return {
        copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
        ngayHetHan: null,
        daysUntilExpiry: null,
        copyrightVerified: true,
        copyrightBadgeLabelVi: `Chính hãng ${brandLabel}`,
        isExpiredOrRevoked: false,
        warnings: [],
      };
    }

    return {
      copyrightStatus: CopyrightReadinessStatus.EXPIRED,
      ngayHetHan: null,
      daysUntilExpiry: null,
      copyrightVerified: false,
      copyrightBadgeLabelVi: null,
      isExpiredOrRevoked: false,
      warnings: [
        'Dòng sản phẩm thuộc thương hiệu đối tác/collab chưa gắn giấy phép bản quyền hợp lệ.',
      ],
    };
  }

  const expiryIso = toNullableIsoString(params.ngayHetHan);
  const expiryMs = expiryIso ? Date.parse(expiryIso) : Number.NaN;
  const daysUntilExpiry = Number.isFinite(expiryMs)
    ? Math.floor((expiryMs - nowMs) / MS_PER_DAY)
    : null;

  const isStatusBlocked =
    params.copyrightStatusRow === BrandCopyrightStatus.EXPIRED ||
    params.copyrightStatusRow === BrandCopyrightStatus.REVOKED;

  if (isStatusBlocked || !Number.isFinite(expiryMs) || expiryMs < nowMs) {
    const reason =
      params.copyrightStatusRow === BrandCopyrightStatus.REVOKED
        ? 'Giấy phép bản quyền của dòng sản phẩm đã bị thu hồi (REVOKED).'
        : 'Giấy phép bản quyền của dòng sản phẩm đã hết hạn.';
    return {
      copyrightStatus: CopyrightReadinessStatus.EXPIRED,
      ngayHetHan: expiryIso,
      daysUntilExpiry,
      copyrightVerified: false,
      copyrightBadgeLabelVi: null,
      isExpiredOrRevoked: true,
      warnings: [reason],
    };
  }

  const badgeLabel = params.licensorName?.trim()
    ? `Bản quyền chính hãng · ${params.licensorName.trim()}`
    : 'Bản quyền chính hãng xác thực';

  if (expiryMs <= nowMs + EXPIRING_SOON_DAYS * MS_PER_DAY) {
    const remainingDays = Math.max(0, daysUntilExpiry ?? 0);
    return {
      copyrightStatus: CopyrightReadinessStatus.EXPIRING_SOON,
      ngayHetHan: expiryIso,
      daysUntilExpiry,
      copyrightVerified: true,
      copyrightBadgeLabelVi: badgeLabel,
      isExpiredOrRevoked: false,
      warnings: [
        `Giấy phép bản quyền sắp hết hạn trong ${remainingDays} ngày.`,
      ],
    };
  }

  return {
    copyrightStatus: CopyrightReadinessStatus.VALID,
    ngayHetHan: expiryIso,
    daysUntilExpiry,
    copyrightVerified: true,
    copyrightBadgeLabelVi: badgeLabel,
    isExpiredOrRevoked: false,
    warnings: [],
  };
}

@Injectable()
export class BrandLinesService {
  constructor(
    @Inject(CatalogDbService) private readonly dbService: CatalogDbService,
    @Optional() @Inject(CatalogService) private readonly catalogService?: CatalogService,
  ) {}

  private mapBrandRow(row: BrandRow): BrandDto {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      logoUrl: row.logo_url ?? null,
      coverImageUrl: row.cover_image_url ?? null,
      originCountry: row.origin_country || 'Việt Nam',
      brandType: row.brand_type,
      storyVi: row.story_vi ?? null,
      isActive: Boolean(row.is_active),
      sortOrder: Number(row.sort_order ?? 0),
      productLineCount: Number(row.product_line_count ?? 0),
      publishedProductCount: Number(row.published_product_count ?? 0),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private mapCopyrightRow(row: CopyrightRow): BrandCopyrightDto {
    return {
      id: row.id,
      code: row.code,
      brandId: row.brand_id ?? null,
      titleVi: row.title_vi,
      licensorName: row.licensor_name,
      contractRef: row.contract_ref ?? null,
      startsAt: toNullableIsoString(row.starts_at),
      ngayHetHan: toIsoString(row.ngay_het_han),
      status: row.status,
      notes: row.notes ?? null,
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  private mapLineRow(
    row: BrandProductLineJoinedRow,
    now = new Date(),
  ): { dto: BrandProductLineDto; evaluation: CopyrightEvaluation } {
    const evaluation = evaluateLineCopyright({
      brandType: row.brand_type,
      brandName: row.brand_name,
      licenseId: row.license_id,
      copyrightStatusRow: row.copyright_status_row,
      ngayHetHan: row.copyright_ngay_het_han,
      licensorName: row.copyright_licensor_name,
      now,
    });

    const dto: BrandProductLineDto = {
      id: row.id,
      brandId: row.brand_id,
      brandSlug: row.brand_slug,
      brandName: row.brand_name,
      brandLogoUrl: row.brand_logo_url ?? null,
      brandType: row.brand_type,
      licenseId: row.license_id ?? null,
      ngayHetHan: evaluation.ngayHetHan,
      licenseExpiresAt: evaluation.ngayHetHan,
      copyrightStatus: evaluation.copyrightStatus,
      code: row.code,
      slug: row.slug,
      nameVi: row.name_vi,
      taglineVi: row.tagline_vi ?? null,
      storyVi: row.story_vi ?? null,
      signatureMaterial: row.signature_material ?? null,
      heroBannerUrl: row.hero_banner_url ?? null,
      heroVideoUrl: row.hero_video_url ?? null,
      lookbookMoodPreset: row.lookbook_mood_preset || 'ATELIER_GOLD',
      enable3dRack: Boolean(row.enable_3d_rack),
      status: row.status,
      sortOrder: Number(row.sort_order ?? 0),
      canonicalUrl: `/thuong-hieu/${row.brand_slug}/${row.slug}`,
      publishedProductCount: Number(row.published_product_count ?? 0),
      inStockProductCount: Number(row.in_stock_product_count ?? 0),
      tryonProductCount: Number(row.tryon_product_count ?? 0),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };

    return { dto, evaluation };
  }

  private buildLineSelectSql(whereClause = ''): string {
    return `
      SELECT
        pl.id,
        pl.brand_id,
        b.slug AS brand_slug,
        b.name AS brand_name,
        b.logo_url AS brand_logo_url,
        b.cover_image_url AS brand_cover_image_url,
        b.origin_country AS brand_origin_country,
        b.brand_type,
        b.story_vi AS brand_story_vi,
        b.is_active AS brand_is_active,
        b.sort_order AS brand_sort_order,
        b.created_at AS brand_created_at,
        b.updated_at AS brand_updated_at,
        pl.license_id,
        cp.status AS copyright_status_row,
        cp.ngay_het_han AS copyright_ngay_het_han,
        cp.licensor_name AS copyright_licensor_name,
        pl.code,
        pl.slug,
        pl.name_vi,
        pl.tagline_vi,
        pl.story_vi,
        pl.signature_material,
        pl.hero_banner_url,
        pl.hero_video_url,
        pl.lookbook_mood_preset,
        pl.enable_3d_rack,
        pl.status,
        pl.sort_order,
        pl.created_at,
        pl.updated_at,
        (
          SELECT COUNT(*)::int
          FROM products p
          WHERE p.product_line_id = pl.id
            AND p.status = 'PUBLISHED'
            AND COALESCE(p.is_active, TRUE) = TRUE
        ) AS published_product_count,
        (
          SELECT COUNT(DISTINCT p.id)::int
          FROM products p
          JOIN product_variants v ON v.product_id = p.id
          JOIN skus s ON s.variant_id = v.id AND s.in_stock = TRUE
          WHERE p.product_line_id = pl.id
            AND p.status = 'PUBLISHED'
            AND COALESCE(p.is_active, TRUE) = TRUE
        ) AS in_stock_product_count,
        (
          SELECT COUNT(*)::int
          FROM products p
          WHERE p.product_line_id = pl.id
            AND p.status = 'PUBLISHED'
            AND COALESCE(p.is_active, TRUE) = TRUE
            AND p.is_tryon_enabled = TRUE
        ) AS tryon_product_count
      FROM brand_product_lines pl
      JOIN brands b ON b.id = pl.brand_id
      LEFT JOIN copyrights cp ON cp.id = pl.license_id
      ${whereClause ? `WHERE ${whereClause}` : ''}
      ORDER BY pl.sort_order ASC, pl.name_vi ASC
    `;
  }

  private async fetchLineRowByIdOrCodeOrSlug(
    idOrKey: string,
  ): Promise<BrandProductLineJoinedRow | null> {
    const db = await this.dbService.getClient();
    const trimmed = idOrKey.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const whereClause = isUuid
      ? 'pl.id = $1::uuid'
      : 'LOWER(pl.code) = LOWER($1) OR LOWER(pl.slug) = LOWER($1)';
    const res = await db.query<BrandProductLineJoinedRow>(
      this.buildLineSelectSql(whereClause),
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async getBrandProductIds(brandId: string): Promise<string[]> {
    const db = await this.dbService.getClient();
    const res = await db.query<{ id: string }>(
      'SELECT id FROM products WHERE brand_id = $1::uuid',
      [brandId],
    );
    return res.rows.map((r) => r.id);
  }

  private async getLineProductIds(lineId: string): Promise<string[]> {
    const db = await this.dbService.getClient();
    const res = await db.query<{ id: string }>(
      'SELECT id FROM products WHERE product_line_id = $1::uuid ORDER BY created_at DESC, name ASC',
      [lineId],
    );
    return res.rows.map((r) => r.id);
  }

  private async afterMutationSync(productIds: readonly string[] = []): Promise<void> {
    await this.catalogService?.invalidateCaches();
    if (productIds.length > 0) {
      await this.catalogService?.syncProductIdsToMeilisearch(productIds);
    }
  }

  // ==========================================================================
  // Admin Brands CRUD
  // ==========================================================================

  public async listAdminBrands(filters?: {
    q?: string;
    brandType?: string;
    isActive?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<PaginatedResult<BrandDto>> {
    const db = await this.dbService.getClient();
    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters?.pageSize ?? 50));

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.brandType?.trim()) {
      params.push(filters.brandType.trim().toUpperCase());
      clauses.push(`b.brand_type = $${params.length}`);
    }
    if (filters?.isActive !== undefined) {
      params.push(filters.isActive);
      clauses.push(`b.is_active = $${params.length}`);
    }
    if (filters?.q?.trim()) {
      params.push(`%${filters.q.trim()}%`);
      clauses.push(
        `(b.name ILIKE $${params.length} OR b.slug ILIKE $${params.length} OR COALESCE(b.origin_country, '') ILIKE $${params.length})`,
      );
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await db.query<BrandRow>(
      `SELECT b.*,
              (SELECT COUNT(*)::int FROM brand_product_lines pl WHERE pl.brand_id = b.id) AS product_line_count,
              (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id AND p.status = 'PUBLISHED' AND COALESCE(p.is_active, TRUE) = TRUE) AS published_product_count
       FROM brands b
       ${whereClause}
       ORDER BY b.sort_order ASC, b.name ASC`,
      params,
    );

    const all = res.rows.map((row) => this.mapBrandRow(row));
    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    return {
      items: all.slice(offset, offset + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  }

  public async createBrand(input: CreateBrandInput): Promise<BrandDto> {
    const db = await this.dbService.getClient();
    const slug = slugifyVietnamese(input.slug || input.name);
    if (!slug) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Slug thương hiệu không hợp lệ.',
      });
    }

    const dup = await db.query<{ id: string }>(
      'SELECT id FROM brands WHERE LOWER(slug) = LOWER($1)',
      [slug],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Slug thương hiệu "${slug}" đã tồn tại.`,
      });
    }

    const id = randomUUID();
    const res = await db.query<BrandRow>(
      `INSERT INTO brands (
         id, slug, name, logo_url, cover_image_url, origin_country,
         brand_type, story_vi, is_active, sort_order
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        id,
        slug,
        input.name.trim(),
        input.logoUrl ?? null,
        input.coverImageUrl ?? null,
        input.originCountry?.trim() || 'Việt Nam',
        input.brandType ?? BrandType.IN_HOUSE_ATELIER,
        input.storyVi ?? null,
        input.isActive ?? true,
        Number(input.sortOrder ?? 0),
      ],
    );

    await this.afterMutationSync();
    return this.mapBrandRow({
      ...res.rows[0],
      product_line_count: 0,
      published_product_count: 0,
    });
  }

  public async updateBrand(
    idOrSlug: string,
    input: UpdateBrandInput,
  ): Promise<BrandDto> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = UUID_REGEX.test(key);
    const existingRes = await db.query<BrandRow>(
      `SELECT * FROM brands WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Thương hiệu "${idOrSlug}" không tồn tại.`,
      });
    }

    let nextSlug = existing.slug;
    if (input.slug !== undefined && input.slug.trim()) {
      nextSlug = slugifyVietnamese(input.slug);
      if (!nextSlug) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Slug thương hiệu mới không hợp lệ.',
        });
      }
      if (nextSlug !== existing.slug.toLowerCase()) {
        const dup = await db.query<{ id: string }>(
          'SELECT id FROM brands WHERE LOWER(slug) = LOWER($1) AND id <> $2::uuid',
          [nextSlug, existing.id],
        );
        if (dup.rows.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Slug thương hiệu "${nextSlug}" đã tồn tại.`,
          });
        }
      }
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const updatedRes = await db.query<BrandRow>(
      `UPDATE brands SET
         slug = $2,
         name = $3,
         logo_url = $4,
         cover_image_url = $5,
         origin_country = $6,
         brand_type = $7,
         story_vi = $8,
         is_active = $9,
         sort_order = $10,
         updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING *`,
      [
        existing.id,
        nextSlug,
        nextName,
        input.logoUrl !== undefined ? input.logoUrl : existing.logo_url,
        input.coverImageUrl !== undefined
          ? input.coverImageUrl
          : existing.cover_image_url,
        input.originCountry !== undefined
          ? input.originCountry.trim()
          : existing.origin_country,
        input.brandType ?? existing.brand_type,
        input.storyVi !== undefined ? input.storyVi : existing.story_vi,
        input.isActive !== undefined ? Boolean(input.isActive) : Boolean(existing.is_active),
        input.sortOrder !== undefined
          ? Number(input.sortOrder)
          : Number(existing.sort_order),
      ],
    );

    if (nextName !== existing.name) {
      await db.query(
        'UPDATE products SET brand_name = $2, updated_at = NOW() WHERE brand_id = $1::uuid',
        [existing.id, nextName],
      );
    }

    const affectedProductIds =
      nextSlug !== existing.slug || nextName !== existing.name
        ? await this.getBrandProductIds(existing.id)
        : [];
    await this.afterMutationSync(affectedProductIds);

    const countsRes = await db.query<{
      line_cnt: number | string;
      pub_cnt: number | string;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM brand_product_lines WHERE brand_id = $1::uuid) AS line_cnt,
         (SELECT COUNT(*)::int FROM products WHERE brand_id = $1::uuid AND status = 'PUBLISHED' AND COALESCE(is_active, TRUE) = TRUE) AS pub_cnt`,
      [existing.id],
    );

    return this.mapBrandRow({
      ...updatedRes.rows[0],
      product_line_count: countsRes.rows[0]?.line_cnt ?? 0,
      published_product_count: countsRes.rows[0]?.pub_cnt ?? 0,
    });
  }

  // ==========================================================================
  // Admin Copyrights (BanQuyen) CRUD
  // ==========================================================================

  public async listAdminCopyrights(filters?: {
    brandId?: string;
    status?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }): Promise<PaginatedResult<BrandCopyrightDto>> {
    const db = await this.dbService.getClient();
    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters?.pageSize ?? 50));

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.brandId?.trim()) {
      if (!UUID_REGEX.test(filters.brandId.trim())) {
        return { items: [], total: 0, page: 1, pageSize, totalPages: 1 };
      }
      params.push(filters.brandId.trim());
      clauses.push(`brand_id = $${params.length}::uuid`);
    }
    if (filters?.status?.trim()) {
      params.push(filters.status.trim().toUpperCase());
      clauses.push(`status = $${params.length}`);
    }
    if (filters?.q?.trim()) {
      params.push(`%${filters.q.trim()}%`);
      clauses.push(
        `(code ILIKE $${params.length} OR title_vi ILIKE $${params.length} OR licensor_name ILIKE $${params.length} OR COALESCE(contract_ref, '') ILIKE $${params.length})`,
      );
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await db.query<CopyrightRow>(
      `SELECT * FROM copyrights ${whereClause} ORDER BY ngay_het_han ASC, created_at DESC`,
      params,
    );

    const all = res.rows.map((row) => this.mapCopyrightRow(row));
    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    return {
      items: all.slice(offset, offset + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  }

  public async createCopyright(
    input: CreateBrandCopyrightInput,
  ): Promise<BrandCopyrightDto> {
    const db = await this.dbService.getClient();
    const ngayHetHanIso = parseRequiredDateIso(input.ngayHetHan, 'ngayHetHan');
    const startsAtIso = input.startsAt?.trim()
      ? parseRequiredDateIso(input.startsAt, 'startsAt')
      : new Date().toISOString();

    let brandId: string | null = null;
    if (input.brandId && input.brandId.trim()) {
      const candidate = input.brandId.trim();
      if (!UUID_REGEX.test(candidate)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `brandId "${candidate}" không phải UUID hợp lệ.`,
        });
      }
      const brandCheck = await db.query<{ id: string }>(
        'SELECT id FROM brands WHERE id = $1::uuid',
        [candidate],
      );
      if (brandCheck.rows.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Thương hiệu "${candidate}" không tồn tại.`,
        });
      }
      brandId = candidate;
    }

    const id = randomUUID();
    const code =
      input.code?.trim().toUpperCase() ||
      `BQ-${Date.now().toString(36).toUpperCase()}-${id.slice(0, 4).toUpperCase()}`;

    const dup = await db.query<{ id: string }>(
      'SELECT id FROM copyrights WHERE UPPER(code) = UPPER($1)',
      [code],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Mã bản quyền "${code}" đã tồn tại.`,
      });
    }

    const res = await db.query<CopyrightRow>(
      `INSERT INTO copyrights (
         id, code, brand_id, title_vi, licensor_name, contract_ref,
         starts_at, ngay_het_han, status, notes
       ) VALUES ($1, $2, $3::uuid, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, $10)
       RETURNING *`,
      [
        id,
        code,
        brandId,
        input.titleVi.trim(),
        input.licensorName.trim(),
        input.contractRef ?? null,
        startsAtIso,
        ngayHetHanIso,
        input.status ?? BrandCopyrightStatus.ACTIVE,
        input.notes ?? null,
      ],
    );

    await this.afterMutationSync();
    return this.mapCopyrightRow(res.rows[0]);
  }

  public async updateCopyright(
    idOrCode: string,
    input: UpdateBrandCopyrightInput,
  ): Promise<BrandCopyrightDto> {
    const db = await this.dbService.getClient();
    const key = idOrCode.trim();
    const isUuid = UUID_REGEX.test(key);
    const existingRes = await db.query<CopyrightRow>(
      `SELECT * FROM copyrights WHERE ${isUuid ? 'id = $1::uuid' : 'UPPER(code) = UPPER($1)'}`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Bản ghi bản quyền "${idOrCode}" không tồn tại.`,
      });
    }

    let nextCode = existing.code;
    if (input.code !== undefined && input.code.trim()) {
      nextCode = input.code.trim().toUpperCase();
      if (nextCode !== existing.code.toUpperCase()) {
        const dup = await db.query<{ id: string }>(
          'SELECT id FROM copyrights WHERE UPPER(code) = UPPER($1) AND id <> $2::uuid',
          [nextCode, existing.id],
        );
        if (dup.rows.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Mã bản quyền "${nextCode}" đã tồn tại.`,
          });
        }
      }
    }

    let nextBrandId = existing.brand_id;
    if (input.brandId !== undefined) {
      if (input.brandId === null || input.brandId.trim() === '') {
        nextBrandId = null;
      } else {
        const candidate = input.brandId.trim();
        if (!UUID_REGEX.test(candidate)) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `brandId "${candidate}" không phải UUID hợp lệ.`,
          });
        }
        const brandCheck = await db.query<{ id: string }>(
          'SELECT id FROM brands WHERE id = $1::uuid',
          [candidate],
        );
        if (brandCheck.rows.length === 0) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Thương hiệu "${candidate}" không tồn tại.`,
          });
        }
        nextBrandId = candidate;
      }
    }

    const nextStartsAt =
      input.startsAt !== undefined
        ? input.startsAt
          ? parseRequiredDateIso(input.startsAt, 'startsAt')
          : toIsoString(existing.starts_at)
        : toIsoString(existing.starts_at);

    const nextNgayHetHan =
      input.ngayHetHan !== undefined
        ? parseRequiredDateIso(input.ngayHetHan, 'ngayHetHan')
        : toIsoString(existing.ngay_het_han);

    const res = await db.query<CopyrightRow>(
      `UPDATE copyrights SET
         code = $2,
         brand_id = $3::uuid,
         title_vi = $4,
         licensor_name = $5,
         contract_ref = $6,
         starts_at = $7::timestamptz,
         ngay_het_han = $8::timestamptz,
         status = $9,
         notes = $10,
         updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING *`,
      [
        existing.id,
        nextCode,
        nextBrandId,
        input.titleVi !== undefined ? input.titleVi.trim() : existing.title_vi,
        input.licensorName !== undefined
          ? input.licensorName.trim()
          : existing.licensor_name,
        input.contractRef !== undefined ? input.contractRef : existing.contract_ref,
        nextStartsAt,
        nextNgayHetHan,
        input.status ?? existing.status,
        input.notes !== undefined ? input.notes : existing.notes,
      ],
    );

    await this.afterMutationSync();
    return this.mapCopyrightRow(res.rows[0]);
  }

  // ==========================================================================
  // Admin Product Lines CRUD & Product Assignment
  // ==========================================================================

  public async listAdminProductLines(filters?: {
    brandId?: string;
    brandSlug?: string;
    status?: string;
    copyrightStatus?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }): Promise<PaginatedResult<BrandProductLineDto>> {
    const db = await this.dbService.getClient();
    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters?.pageSize ?? 50));

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.brandId?.trim()) {
      if (!UUID_REGEX.test(filters.brandId.trim())) {
        return { items: [], total: 0, page: 1, pageSize, totalPages: 1 };
      }
      params.push(filters.brandId.trim());
      clauses.push(`pl.brand_id = $${params.length}::uuid`);
    }
    if (filters?.brandSlug?.trim()) {
      params.push(filters.brandSlug.trim().toLowerCase());
      clauses.push(`LOWER(b.slug) = $${params.length}`);
    }
    if (filters?.status?.trim()) {
      params.push(filters.status.trim().toUpperCase());
      clauses.push(`pl.status = $${params.length}`);
    }
    if (filters?.q?.trim()) {
      params.push(`%${filters.q.trim()}%`);
      clauses.push(
        `(pl.name_vi ILIKE $${params.length} OR pl.code ILIKE $${params.length} OR pl.slug ILIKE $${params.length} OR COALESCE(pl.signature_material, '') ILIKE $${params.length} OR b.name ILIKE $${params.length})`,
      );
    }

    const res = await db.query<BrandProductLineJoinedRow>(
      this.buildLineSelectSql(clauses.join(' AND ')),
      params,
    );

    const now = new Date();
    let mapped = res.rows.map((row) => this.mapLineRow(row, now).dto);

    if (filters?.copyrightStatus?.trim()) {
      const target = filters.copyrightStatus.trim().toUpperCase();
      mapped = mapped.filter((line) => line.copyrightStatus === target);
    }

    const total = mapped.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    return {
      items: mapped.slice(offset, offset + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  }

  public async getAdminProductLine(
    idOrKey: string,
  ): Promise<AdminBrandProductLineDetailDto> {
    const row = await this.fetchLineRowByIdOrCodeOrSlug(idOrKey);
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${idOrKey}" không tồn tại.`,
      });
    }
    const { dto } = this.mapLineRow(row);
    const productIds = await this.getLineProductIds(row.id);
    return {
      ...dto,
      productIds,
    };
  }

  private validateProductIdsArray(productIds: readonly string[]): string[] {
    const unique = Array.from(new Set(productIds.map((id) => id.trim()).filter(Boolean)));
    for (const id of unique) {
      if (!UUID_REGEX.test(id)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `productId "${id}" không phải UUID hợp lệ.`,
        });
      }
    }
    return unique;
  }

  public async createProductLine(
    input: CreateBrandProductLineInput,
  ): Promise<BrandProductLineDto> {
    const db = await this.dbService.getClient();

    const brandKey = input.brandId.trim();
    if (!UUID_REGEX.test(brandKey)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `brandId "${brandKey}" không phải UUID hợp lệ.`,
      });
    }
    const brandRes = await db.query<BrandRow>(
      'SELECT * FROM brands WHERE id = $1::uuid',
      [brandKey],
    );
    const brand = brandRes.rows[0];
    if (!brand) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Thương hiệu "${brandKey}" không tồn tại.`,
      });
    }

    const slug = slugifyVietnamese(input.slug || input.nameVi);
    if (!slug) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Slug dòng sản phẩm không hợp lệ.',
      });
    }

    const lineId = randomUUID();
    const code =
      input.code?.trim().toUpperCase() ||
      `LINE-${slug.replace(/[^a-z0-9]+/gi, '-').toUpperCase().slice(0, 24)}-${lineId.slice(0, 4).toUpperCase()}`;

    const dupSlug = await db.query<{ id: string }>(
      'SELECT id FROM brand_product_lines WHERE brand_id = $1::uuid AND LOWER(slug) = LOWER($2)',
      [brand.id, slug],
    );
    if (dupSlug.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Dòng sản phẩm slug "${slug}" đã tồn tại trong thương hiệu "${brand.name}".`,
      });
    }

    const dupCode = await db.query<{ id: string }>(
      'SELECT id FROM brand_product_lines WHERE UPPER(code) = UPPER($1)',
      [code],
    );
    if (dupCode.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Mã dòng sản phẩm "${code}" đã tồn tại.`,
      });
    }

    const productIds = input.productIds
      ? this.validateProductIdsArray(input.productIds)
      : [];

    const parsedNgayHetHan =
      input.ngayHetHan && input.ngayHetHan.trim()
        ? parseRequiredDateIso(input.ngayHetHan.trim(), 'ngayHetHan')
        : null;

    let resolvedLicenseId: string | null = input.licenseId?.trim() || null;

    await db.transaction(async (tx) => {
      if (resolvedLicenseId) {
        if (!UUID_REGEX.test(resolvedLicenseId)) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `licenseId "${resolvedLicenseId}" không phải UUID hợp lệ.`,
          });
        }
        const licCheck = await tx.query<{ id: string }>(
          'SELECT id FROM copyrights WHERE id = $1::uuid',
          [resolvedLicenseId],
        );
        if (licCheck.rows.length === 0) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Giấy phép bản quyền "${resolvedLicenseId}" không tồn tại.`,
          });
        }
        if (parsedNgayHetHan) {
          await tx.query(
            `UPDATE copyrights
             SET ngay_het_han = $2::timestamptz,
                 licensor_name = COALESCE($3, licensor_name),
                 updated_at = NOW()
             WHERE id = $1::uuid`,
            [
              resolvedLicenseId,
              parsedNgayHetHan,
              input.licensorName?.trim() || null,
            ],
          );
        }
      } else if (parsedNgayHetHan) {
        const licCode = (
          input.licenseCode?.trim() || `LIC-${code}`
        ).toUpperCase().slice(0, 80);
        const licRes = await tx.query<{ id: string }>(
          `INSERT INTO copyrights (
             id, code, brand_id, title_vi, licensor_name, starts_at, ngay_het_han, status
           ) VALUES ($1, $2, $3::uuid, $4, $5, NOW(), $6::timestamptz, 'ACTIVE')
           ON CONFLICT (code) DO UPDATE SET
             brand_id = EXCLUDED.brand_id,
             title_vi = EXCLUDED.title_vi,
             licensor_name = EXCLUDED.licensor_name,
             ngay_het_han = EXCLUDED.ngay_het_han,
             status = CASE WHEN copyrights.status = 'REVOKED' THEN copyrights.status ELSE 'ACTIVE' END,
             updated_at = NOW()
           RETURNING id`,
          [
            randomUUID(),
            licCode,
            brand.id,
            `Bản quyền ${input.nameVi.trim()}`.slice(0, 240),
            (input.licensorName?.trim() || brand.name).slice(0, 180),
            parsedNgayHetHan,
          ],
        );
        resolvedLicenseId = licRes.rows[0].id;
      }

      await tx.query(
        `INSERT INTO brand_product_lines (
           id, brand_id, license_id, code, slug, name_vi, tagline_vi, story_vi,
           signature_material, hero_banner_url, hero_video_url,
           lookbook_mood_preset, enable_3d_rack, status, sort_order
         ) VALUES (
           $1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15
         )`,
        [
          lineId,
          brand.id,
          resolvedLicenseId,
          code,
          slug,
          input.nameVi.trim(),
          input.taglineVi ?? null,
          input.storyVi ?? null,
          input.signatureMaterial ?? null,
          input.heroBannerUrl ?? null,
          input.heroVideoUrl ?? null,
          input.lookbookMoodPreset?.trim() || 'ATELIER_GOLD',
          input.enable3dRack ?? true,
          input.status ?? BrandProductLineStatus.ACTIVE,
          Number(input.sortOrder ?? 0),
        ],
      );

      if (productIds.length > 0) {
        await tx.query(
          `UPDATE products
           SET product_line_id = $1::uuid,
               brand_id = $2::uuid,
               brand_name = $3,
               updated_at = NOW()
           WHERE id = ANY($4::uuid[])`,
          [lineId, brand.id, brand.name, productIds],
        );
      }
    });

    await this.afterMutationSync(productIds);
    const createdRow = await this.fetchLineRowByIdOrCodeOrSlug(lineId);
    if (!createdRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Không thể tải lại dòng sản phẩm vừa tạo.',
      });
    }
    return this.mapLineRow(createdRow).dto;
  }

  public async updateProductLine(
    idOrKey: string,
    input: UpdateBrandProductLineInput,
  ): Promise<UpdateBrandProductLineResult> {
    const db = await this.dbService.getClient();
    const existing = await this.fetchLineRowByIdOrCodeOrSlug(idOrKey);
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${idOrKey}" không tồn tại.`,
      });
    }

    let nextBrandId = existing.brand_id;
    let nextBrandName = existing.brand_name;
    if (input.brandId !== undefined && input.brandId.trim()) {
      const candidateBrandId = input.brandId.trim();
      if (!UUID_REGEX.test(candidateBrandId)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `brandId "${candidateBrandId}" không phải UUID hợp lệ.`,
        });
      }
      const brandRes = await db.query<BrandRow>(
        'SELECT * FROM brands WHERE id = $1::uuid',
        [candidateBrandId],
      );
      if (!brandRes.rows[0]) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Thương hiệu "${candidateBrandId}" không tồn tại.`,
        });
      }
      nextBrandId = brandRes.rows[0].id;
      nextBrandName = brandRes.rows[0].name;
    }

    const previousSlug = existing.slug;
    let nextSlug = existing.slug;
    if (input.slug !== undefined && input.slug.trim()) {
      nextSlug = slugifyVietnamese(input.slug);
      if (!nextSlug) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Slug dòng sản phẩm mới không hợp lệ.',
        });
      }
    }

    if (
      nextSlug !== existing.slug.toLowerCase() ||
      nextBrandId !== existing.brand_id
    ) {
      const dupSlug = await db.query<{ id: string }>(
        'SELECT id FROM brand_product_lines WHERE brand_id = $1::uuid AND LOWER(slug) = LOWER($2) AND id <> $3::uuid',
        [nextBrandId, nextSlug, existing.id],
      );
      if (dupSlug.rows.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Slug dòng sản phẩm "${nextSlug}" đã tồn tại trong thương hiệu này.`,
        });
      }
    }

    let nextCode = existing.code;
    if (input.code !== undefined && input.code.trim()) {
      nextCode = input.code.trim().toUpperCase();
      if (nextCode !== existing.code.toUpperCase()) {
        const dupCode = await db.query<{ id: string }>(
          'SELECT id FROM brand_product_lines WHERE UPPER(code) = UPPER($1) AND id <> $2::uuid',
          [nextCode, existing.id],
        );
        if (dupCode.rows.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Mã dòng sản phẩm "${nextCode}" đã tồn tại.`,
          });
        }
      }
    }

    const nextNameVi =
      input.nameVi !== undefined ? input.nameVi.trim() : existing.name_vi;

    const parsedNgayHetHan =
      input.ngayHetHan !== undefined &&
      input.ngayHetHan !== null &&
      input.ngayHetHan.trim() !== ''
        ? parseRequiredDateIso(input.ngayHetHan.trim(), 'ngayHetHan')
        : null;

    const previousProductIds = await this.getLineProductIds(existing.id);
    const nextProductIds =
      input.productIds !== undefined
        ? this.validateProductIdsArray(input.productIds)
        : null;

    let nextLicenseId: string | null = existing.license_id;

    await db.transaction(async (tx) => {
      if (input.licenseId !== undefined) {
        if (input.licenseId === null || input.licenseId.trim() === '') {
          nextLicenseId = null;
        } else {
          const candidateLic = input.licenseId.trim();
          if (!UUID_REGEX.test(candidateLic)) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: `licenseId "${candidateLic}" không phải UUID hợp lệ.`,
            });
          }
          const licCheck = await tx.query<{ id: string }>(
            'SELECT id FROM copyrights WHERE id = $1::uuid',
            [candidateLic],
          );
          if (licCheck.rows.length === 0) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: `Giấy phép bản quyền "${candidateLic}" không tồn tại.`,
            });
          }
          nextLicenseId = candidateLic;
          if (parsedNgayHetHan) {
            await tx.query(
              `UPDATE copyrights
               SET ngay_het_han = $2::timestamptz,
                   licensor_name = COALESCE($3, licensor_name),
                   status = CASE WHEN status = 'EXPIRED' AND $2::timestamptz >= NOW() THEN 'ACTIVE' ELSE status END,
                   updated_at = NOW()
               WHERE id = $1::uuid`,
              [
                nextLicenseId,
                parsedNgayHetHan,
                input.licensorName?.trim() || null,
              ],
            );
          }
        }
      } else if (parsedNgayHetHan) {
        if (existing.license_id) {
          await tx.query(
            `UPDATE copyrights
             SET ngay_het_han = $2::timestamptz,
                 licensor_name = COALESCE($3, licensor_name),
                 status = CASE WHEN status = 'EXPIRED' AND $2::timestamptz >= NOW() THEN 'ACTIVE' ELSE status END,
                 updated_at = NOW()
             WHERE id = $1::uuid`,
            [
              existing.license_id,
              parsedNgayHetHan,
              input.licensorName?.trim() || null,
            ],
          );
        } else {
          const licCode = (
            input.licenseCode?.trim() || `LIC-${nextCode}`
          ).toUpperCase().slice(0, 80);
          const licRes = await tx.query<{ id: string }>(
            `INSERT INTO copyrights (
               id, code, brand_id, title_vi, licensor_name, starts_at, ngay_het_han, status
             ) VALUES ($1, $2, $3::uuid, $4, $5, NOW(), $6::timestamptz, 'ACTIVE')
             ON CONFLICT (code) DO UPDATE SET
               brand_id = EXCLUDED.brand_id,
               title_vi = EXCLUDED.title_vi,
               licensor_name = EXCLUDED.licensor_name,
               ngay_het_han = EXCLUDED.ngay_het_han,
               status = CASE WHEN copyrights.status = 'REVOKED' THEN copyrights.status ELSE 'ACTIVE' END,
               updated_at = NOW()
             RETURNING id`,
            [
              randomUUID(),
              licCode,
              nextBrandId,
              `Bản quyền ${nextNameVi}`.slice(0, 240),
              (input.licensorName?.trim() || nextBrandName).slice(0, 180),
              parsedNgayHetHan,
            ],
          );
          nextLicenseId = licRes.rows[0].id;
        }
      }

      await tx.query(
        `UPDATE brand_product_lines SET
           brand_id = $2::uuid,
           license_id = $3::uuid,
           code = $4,
           slug = $5,
           name_vi = $6,
           tagline_vi = $7,
           story_vi = $8,
           signature_material = $9,
           hero_banner_url = $10,
           hero_video_url = $11,
           lookbook_mood_preset = $12,
           enable_3d_rack = $13,
           status = $14,
           sort_order = $15,
           updated_at = NOW()
         WHERE id = $1::uuid`,
        [
          existing.id,
          nextBrandId,
          nextLicenseId,
          nextCode,
          nextSlug,
          nextNameVi,
          input.taglineVi !== undefined ? input.taglineVi : existing.tagline_vi,
          input.storyVi !== undefined ? input.storyVi : existing.story_vi,
          input.signatureMaterial !== undefined
            ? input.signatureMaterial
            : existing.signature_material,
          input.heroBannerUrl !== undefined
            ? input.heroBannerUrl
            : existing.hero_banner_url,
          input.heroVideoUrl !== undefined
            ? input.heroVideoUrl
            : existing.hero_video_url,
          input.lookbookMoodPreset !== undefined
            ? input.lookbookMoodPreset.trim()
            : existing.lookbook_mood_preset,
          input.enable3dRack !== undefined
            ? Boolean(input.enable3dRack)
            : Boolean(existing.enable_3d_rack),
          input.status ?? existing.status,
          input.sortOrder !== undefined
            ? Number(input.sortOrder)
            : Number(existing.sort_order),
        ],
      );

      if (nextProductIds !== null) {
        if (nextProductIds.length === 0) {
          await tx.query(
            `UPDATE products
             SET product_line_id = NULL, updated_at = NOW()
             WHERE product_line_id = $1::uuid`,
            [existing.id],
          );
        } else {
          await tx.query(
            `UPDATE products
             SET product_line_id = NULL, updated_at = NOW()
             WHERE product_line_id = $1::uuid
               AND NOT (id = ANY($2::uuid[]))`,
            [existing.id, nextProductIds],
          );
          await tx.query(
            `UPDATE products
             SET product_line_id = $1::uuid,
                 brand_id = $2::uuid,
                 brand_name = $3,
                 updated_at = NOW()
             WHERE id = ANY($4::uuid[])`,
            [existing.id, nextBrandId, nextBrandName, nextProductIds],
          );
        }
      } else if (nextBrandId !== existing.brand_id) {
        await tx.query(
          `UPDATE products
           SET brand_id = $2::uuid, brand_name = $3, updated_at = NOW()
           WHERE product_line_id = $1::uuid`,
          [existing.id, nextBrandId, nextBrandName],
        );
      }
    });

    const slugChanged = nextSlug !== previousSlug;
    const metadataChanged =
      slugChanged ||
      nextNameVi !== existing.name_vi ||
      nextBrandId !== existing.brand_id;

    const affectedProductIds = Array.from(
      new Set([
        ...(nextProductIds !== null ? [...previousProductIds, ...nextProductIds] : []),
        ...(metadataChanged ? previousProductIds : []),
      ]),
    );

    await this.afterMutationSync(affectedProductIds);

    const updatedRow = await this.fetchLineRowByIdOrCodeOrSlug(existing.id);
    if (!updatedRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Không thể tải lại dòng sản phẩm sau khi cập nhật.',
      });
    }
    const { dto } = this.mapLineRow(updatedRow);
    return {
      ...dto,
      slugChanged,
      ...(slugChanged ? { previousSlug } : {}),
    };
  }

  public async assignProductsToLine(
    lineIdOrKey: string,
    input: AssignProductsToLineInput,
  ): Promise<AssignProductsToLineResult> {
    const db = await this.dbService.getClient();
    const existing = await this.fetchLineRowByIdOrCodeOrSlug(lineIdOrKey);
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${lineIdOrKey}" không tồn tại.`,
      });
    }

    const mode: 'SET' | 'ADD' | 'REMOVE' = input.mode ?? 'SET';
    const targetIds = this.validateProductIdsArray(input.productIds);
    const previousIds = await this.getLineProductIds(existing.id);

    if (mode !== 'REMOVE' && targetIds.length > 0) {
      const checkRes = await db.query<{ id: string }>(
        'SELECT id FROM products WHERE id = ANY($1::uuid[])',
        [targetIds],
      );
      const found = new Set(checkRes.rows.map((r) => r.id));
      const missing = targetIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Không tìm thấy sản phẩm với ID: ${missing.join(', ')}`,
        });
      }
    }

    await db.transaction(async (tx) => {
      if (mode === 'SET') {
        if (targetIds.length === 0) {
          await tx.query(
            `UPDATE products
             SET product_line_id = NULL, updated_at = NOW()
             WHERE product_line_id = $1::uuid`,
            [existing.id],
          );
        } else {
          await tx.query(
            `UPDATE products
             SET product_line_id = NULL, updated_at = NOW()
             WHERE product_line_id = $1::uuid
               AND NOT (id = ANY($2::uuid[]))`,
            [existing.id, targetIds],
          );
          await tx.query(
            `UPDATE products
             SET product_line_id = $1::uuid,
                 brand_id = $2::uuid,
                 brand_name = $3,
                 updated_at = NOW()
             WHERE id = ANY($4::uuid[])`,
            [existing.id, existing.brand_id, existing.brand_name, targetIds],
          );
        }
      } else if (mode === 'ADD') {
        if (targetIds.length > 0) {
          await tx.query(
            `UPDATE products
             SET product_line_id = $1::uuid,
                 brand_id = $2::uuid,
                 brand_name = $3,
                 updated_at = NOW()
             WHERE id = ANY($4::uuid[])`,
            [existing.id, existing.brand_id, existing.brand_name, targetIds],
          );
        }
      } else if (mode === 'REMOVE') {
        if (targetIds.length > 0) {
          await tx.query(
            `UPDATE products
             SET product_line_id = NULL, updated_at = NOW()
             WHERE product_line_id = $1::uuid
               AND id = ANY($2::uuid[])`,
            [existing.id, targetIds],
          );
        }
      }
    });

    const assignedProductIds = await this.getLineProductIds(existing.id);
    const affectedIds = Array.from(
      new Set([...previousIds, ...targetIds, ...assignedProductIds]),
    );
    await this.afterMutationSync(affectedIds);

    const refreshed = await this.fetchLineRowByIdOrCodeOrSlug(existing.id);
    const { dto } = this.mapLineRow(refreshed ?? existing);

    return {
      line: dto,
      mode,
      assignedProductIds,
      affectedCount: affectedIds.length,
    };
  }

  // ==========================================================================
  // Internal Merchandising Readiness Base (Layer-5 Safe, ZERO cost fields)
  // ==========================================================================

  private buildReadinessBaseProductItem(
    product: ProductSpuDto,
  ): ReadinessBaseProductItem {
    const firstVariant = product.variants[0];
    const allSkus = product.variants.flatMap((v) => v.skus);
    const inStockSkus = allSkus.filter((s) => s.inStock);
    const inStockSizes = Array.from(new Set(inStockSkus.map((s) => s.sizeCode)));

    let lowestSalePrice: number | null = null;
    for (const sku of allSkus) {
      if (sku.salePriceVnd < sku.basePriceVnd) {
        lowestSalePrice =
          lowestSalePrice === null
            ? sku.salePriceVnd
            : Math.min(lowestSalePrice, sku.salePriceVnd);
      }
    }

    const firstInStockVariant =
      product.variants.find((v) => v.skus.some((s) => s.inStock)) ?? firstVariant;
    const defaultSku =
      firstInStockVariant?.skus.find((s) => s.inStock) ??
      firstInStockVariant?.skus[0] ??
      allSkus[0] ??
      null;

    const primaryImageUrl =
      firstVariant?.lookbookMainUrl ??
      product.ogImageUrl ??
      firstVariant?.rackFrontUrl ??
      null;

    return {
      productId: product.id,
      slug: product.slug,
      name: product.name,
      subtitle: product.subtitle ?? null,
      minPriceVnd: product.minPriceVnd,
      salePriceVnd: lowestSalePrice,
      primaryImageUrl,
      tryonFlatAssetUrl:
        product.tryonFlatAssetUrl ?? firstVariant?.tryonFlatPreviewUrl ?? null,
      colorSwatches: product.variants.map((v) => ({
        variantId: v.id,
        colorName: v.colorName,
        colorHex: v.colorHex,
      })),
      availableQty: inStockSkus.length,
      inStock: inStockSkus.length > 0,
      inStockSizes,
      defaultSkuId: defaultSku?.id ?? null,
      defaultVariantId: firstInStockVariant?.id ?? null,
      isTryonEnabled: product.isTryonEnabled,
      tryonGarmentCategory: product.tryonGarmentCategory,
      skuIds: allSkus.map((s) => s.id),
      variants: product.variants.map((v) => ({
        id: v.id,
        colorName: v.colorName,
        colorHex: v.colorHex,
        lookbookMainUrl: v.lookbookMainUrl,
        tryonFlatPreviewUrl: v.tryonFlatPreviewUrl,
        rackFrontUrl: v.rackFrontUrl ?? null,
        skus: v.skus.map((s) => ({
          id: s.id,
          skuCode: s.skuCode,
          sizeCode: s.sizeCode,
          basePriceVnd: s.basePriceVnd,
          salePriceVnd: s.salePriceVnd,
          inStock: s.inStock,
          isReturnable: s.isReturnable,
        })),
      })),
    };
  }

  public async getProductLineReadinessBase(
    lineIdOrKey: string,
  ): Promise<ProductLineReadinessBaseDto> {
    const row = await this.fetchLineRowByIdOrCodeOrSlug(lineIdOrKey);
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${lineIdOrKey}" không tồn tại.`,
      });
    }

    const db = await this.dbService.getClient();
    const brandRes = await db.query<BrandRow>(
      `SELECT b.*,
              (SELECT COUNT(*)::int FROM brand_product_lines pl WHERE pl.brand_id = b.id) AS product_line_count,
              (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id AND p.status = 'PUBLISHED' AND COALESCE(p.is_active, TRUE) = TRUE) AS published_product_count
       FROM brands b
       WHERE b.id = $1::uuid`,
      [row.brand_id],
    );
    const brandDto = this.mapBrandRow(brandRes.rows[0]);
    const { dto: lineDto, evaluation } = this.mapLineRow(row);

    const publishedProducts = this.catalogService
      ? await this.catalogService.loadProductsForLine(row.id, {
          publishedOnly: true,
          includeCostFields: false,
        })
      : [];

    const items = publishedProducts.map((p) => this.buildReadinessBaseProductItem(p));
    const publishedCount = items.length;
    const inStockCount = items.filter((item) => item.inStock).length;
    const tryonEnabledCount = items.filter((item) => item.isTryonEnabled).length;

    const warnings: string[] = [...evaluation.warnings];
    if (!brandDto.isActive) {
      warnings.push('Thương hiệu đang bị tạm ẩn (isActive = false).');
    }
    if (lineDto.status !== BrandProductLineStatus.ACTIVE) {
      warnings.push(
        `Dòng sản phẩm đang ở trạng thái ${lineDto.status}, chưa ở trạng thái ACTIVE.`,
      );
    }
    if (publishedCount === 0) {
      warnings.push('Dòng sản phẩm chưa có sản phẩm PUBLISHED nào.');
    } else if (inStockCount === 0) {
      warnings.push('Chưa có sản phẩm còn hàng (inStock) trong dòng sản phẩm này.');
    }

    const canPublishOnHero = Boolean(
      brandDto.isActive &&
        lineDto.status === BrandProductLineStatus.ACTIVE &&
        evaluation.copyrightStatus !== CopyrightReadinessStatus.EXPIRED &&
        publishedCount > 0,
    );

    const canonicalUrl = `/thuong-hieu/${brandDto.slug}/${lineDto.slug}`;

    return {
      brand: brandDto,
      line: {
        ...lineDto,
        canonicalUrl,
        publishedProductCount: publishedCount,
        inStockProductCount: inStockCount,
        tryonProductCount: tryonEnabledCount,
      },
      canonicalUrl,
      publishedCount,
      inStockCount,
      tryonEnabledCount,
      copyrightStatus: evaluation.copyrightStatus,
      licenseId: lineDto.licenseId,
      ngayHetHan: evaluation.ngayHetHan,
      expiresAt: evaluation.ngayHetHan,
      daysUntilExpiry: evaluation.daysUntilExpiry,
      canPublishOnHero,
      warnings,
      products: items,
    };
  }

  // ==========================================================================
  // Public Storefront Endpoints (:4002)
  // ==========================================================================

  private buildPublicLineFilterSql(): string {
    return `
      b.is_active = TRUE
      AND pl.status = 'ACTIVE'
      AND (
        pl.license_id IS NULL
        OR (
          cp.id IS NOT NULL
          AND cp.status = 'ACTIVE'
          AND cp.ngay_het_han >= NOW()
        )
      )
    `;
  }

  public async listStorefrontBrands(filters?: {
    page?: number;
    pageSize?: number;
  }): Promise<PaginatedResult<StorefrontBrandListItemDto>> {
    const db = await this.dbService.getClient();
    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filters?.pageSize ?? 20));

    const [brandsRes, linesRes] = await Promise.all([
      db.query<BrandRow>(
        `SELECT b.*,
                (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id AND p.status = 'PUBLISHED' AND COALESCE(p.is_active, TRUE) = TRUE) AS published_product_count
         FROM brands b
         WHERE b.is_active = TRUE
         ORDER BY b.sort_order ASC, b.name ASC`,
      ),
      db.query<BrandProductLineJoinedRow>(
        this.buildLineSelectSql(this.buildPublicLineFilterSql()),
      ),
    ]);

    const now = new Date();
    const linesByBrand = new Map<string, BrandProductLineDto[]>();
    for (const lineRow of linesRes.rows) {
      const { dto, evaluation } = this.mapLineRow(lineRow, now);
      if (evaluation.isExpiredOrRevoked) {
        continue;
      }
      const list = linesByBrand.get(lineRow.brand_id) ?? [];
      list.push(dto);
      linesByBrand.set(lineRow.brand_id, list);
    }

    const items: StorefrontBrandListItemDto[] = brandsRes.rows.map((brandRow) => {
      const activeLines = linesByBrand.get(brandRow.id) ?? [];
      const brandDto = this.mapBrandRow({
        ...brandRow,
        product_line_count: activeLines.length,
      });

      const totalPublished = activeLines.reduce(
        (sum, l) => sum + (l.publishedProductCount ?? 0),
        0,
      );
      const inStockCount = activeLines.reduce(
        (sum, l) => sum + (l.inStockProductCount ?? 0),
        0,
      );
      const tryonEnabledCount = activeLines.reduce(
        (sum, l) => sum + (l.tryonProductCount ?? 0),
        0,
      );

      const isInHouse = brandDto.brandType === BrandType.IN_HOUSE_ATELIER;
      const copyrightVerified =
        isInHouse ||
        activeLines.some(
          (l) =>
            l.copyrightStatus === CopyrightReadinessStatus.VALID ||
            l.copyrightStatus === CopyrightReadinessStatus.EXPIRING_SOON,
        );
      const copyrightBadgeLabelVi = isInHouse
        ? `Chính hãng ${brandDto.name}`
        : copyrightVerified
          ? 'Bản quyền chính hãng xác thực'
          : null;

      return {
        ...brandDto,
        brand: brandDto,
        lines: activeLines,
        copyrightVerified,
        copyrightBadgeLabelVi,
        stats: {
          totalPublished: Math.max(totalPublished, brandDto.publishedProductCount ?? 0),
          inStockCount,
          tryonEnabledCount,
        },
      };
    });

    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    return {
      items: items.slice(offset, offset + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  }

  public async getStorefrontBrandBySlug(
    brandSlug: string,
  ): Promise<StorefrontBrandOverviewDto> {
    const db = await this.dbService.getClient();
    const slug = brandSlug.trim().toLowerCase();

    const brandRes = await db.query<BrandRow>(
      `SELECT b.*,
              (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id AND p.status = 'PUBLISHED' AND COALESCE(p.is_active, TRUE) = TRUE) AS published_product_count
       FROM brands b
       WHERE LOWER(b.slug) = $1
         AND b.is_active = TRUE
       LIMIT 1`,
      [slug],
    );
    const brandRow = brandRes.rows[0];
    if (!brandRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Thương hiệu "${brandSlug}" không tồn tại hoặc đang tạm ẩn.`,
      });
    }

    const linesRes = await db.query<BrandProductLineJoinedRow>(
      this.buildLineSelectSql(
        `pl.brand_id = $1::uuid AND ${this.buildPublicLineFilterSql()}`,
      ),
      [brandRow.id],
    );

    const now = new Date();
    const activeLines = linesRes.rows
      .map((r) => this.mapLineRow(r, now))
      .filter(({ evaluation }) => !evaluation.isExpiredOrRevoked)
      .map(({ dto }) => dto);

    const brandDto = this.mapBrandRow({
      ...brandRow,
      product_line_count: activeLines.length,
    });

    const rawProducts = this.catalogService
      ? await this.catalogService.loadProductsForBrand(brandRow.id, {
          publishedOnly: true,
          excludeExpiredCopyright: true,
          includeCostFields: false,
        })
      : [];

    const products: StorefrontBrandLineProductDto[] = rawProducts.map((p) => {
      const inStockSkus = p.variants.flatMap((v) => v.skus).filter((s) => s.inStock);
      return {
        ...p,
        availableQty: inStockSkus.length,
        inStock: inStockSkus.length > 0,
      };
    });

    const rackItems: RackGarmentItemDto[] = this.catalogService
      ? await this.catalogService.buildRackItemsForProducts(rawProducts)
      : [];

    const tryonProducts = rawProducts.filter((p) => p.isTryonEnabled);
    const stats: StorefrontBrandLineStats = {
      totalPublished: products.length,
      inStockCount: products.filter((p) => p.inStock).length,
      tryonEnabledCount: tryonProducts.length,
    };

    const isInHouse = brandDto.brandType === BrandType.IN_HOUSE_ATELIER;
    const copyrightVerified =
      isInHouse ||
      activeLines.some(
        (l) =>
          l.copyrightStatus === CopyrightReadinessStatus.VALID ||
          l.copyrightStatus === CopyrightReadinessStatus.EXPIRING_SOON,
      );
    const copyrightBadgeLabelVi = isInHouse
      ? `Chính hãng ${brandDto.name}`
      : copyrightVerified
        ? 'Bản quyền chính hãng xác thực'
        : null;

    return {
      brand: brandDto,
      lines: activeLines,
      copyrightVerified,
      copyrightBadgeLabelVi,
      stats,
      products,
      rackItems,
      tryonProducts,
    };
  }

  public async getStorefrontBrandLineDetail(
    brandSlug: string,
    lineSlug: string,
  ): Promise<StorefrontBrandLineDetailDto> {
    const db = await this.dbService.getClient();
    const res = await db.query<BrandProductLineJoinedRow>(
      this.buildLineSelectSql(
        'LOWER(b.slug) = LOWER($1) AND LOWER(pl.slug) = LOWER($2)',
      ),
      [brandSlug.trim(), lineSlug.trim()],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${brandSlug}/${lineSlug}" không tồn tại.`,
      });
    }

    // Strict 404 gate: hidden brand, non-ACTIVE line, or expired/revoked copyright
    if (!row.brand_is_active) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Thương hiệu "${brandSlug}" hiện không công khai.`,
      });
    }
    if (row.status !== BrandProductLineStatus.ACTIVE) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${lineSlug}" hiện không khả dụng trên cửa hàng.`,
      });
    }

    const { dto: lineDto, evaluation } = this.mapLineRow(row);
    if (evaluation.isExpiredOrRevoked) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Dòng sản phẩm "${lineSlug}" đã hết hạn hoặc bị thu hồi bản quyền.`,
      });
    }

    const brandRes = await db.query<BrandRow>(
      `SELECT b.*,
              (SELECT COUNT(*)::int FROM brand_product_lines pl WHERE pl.brand_id = b.id AND pl.status = 'ACTIVE') AS product_line_count,
              (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id AND p.status = 'PUBLISHED' AND COALESCE(p.is_active, TRUE) = TRUE) AS published_product_count
       FROM brands b
       WHERE b.id = $1::uuid`,
      [row.brand_id],
    );
    const brandDto = this.mapBrandRow(brandRes.rows[0]);

    const rawProducts = this.catalogService
      ? await this.catalogService.loadProductsForLine(row.id, {
          publishedOnly: true,
          includeCostFields: false,
        })
      : [];

    const products: StorefrontBrandLineProductDto[] = rawProducts.map((p) => {
      const inStockSkus = p.variants.flatMap((v) => v.skus).filter((s) => s.inStock);
      return {
        ...p,
        availableQty: inStockSkus.length,
        inStock: inStockSkus.length > 0,
      };
    });

    const rackItems: RackGarmentItemDto[] =
      lineDto.enable3dRack && this.catalogService
        ? await this.catalogService.buildRackItemsForProducts(rawProducts)
        : [];

    const tryonProducts = rawProducts.filter((p) => p.isTryonEnabled);
    const stats: StorefrontBrandLineStats = {
      totalPublished: products.length,
      inStockCount: products.filter((p) => p.inStock).length,
      tryonEnabledCount: tryonProducts.length,
    };

    return {
      brand: brandDto,
      line: {
        ...lineDto,
        publishedProductCount: stats.totalPublished,
        inStockProductCount: stats.inStockCount,
        tryonProductCount: stats.tryonEnabledCount,
      },
      copyrightVerified: evaluation.copyrightVerified,
      copyrightBadgeLabelVi: evaluation.copyrightBadgeLabelVi,
      stats,
      products,
      rackItems,
      tryonProducts,
    };
  }
}
