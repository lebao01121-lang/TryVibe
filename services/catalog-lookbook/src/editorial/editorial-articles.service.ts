import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  EditorialArticleStatus,
  EditorialArticleStatusSchema,
  ErrorCode,
  isValidUuid,
  LookbookCollectionType,
  slugifyVi,
  toIso,
  toIsoNullable,
  UpsertEditorialArticleInputSchema,
  type EditorialArticle,
  type EditorialBlock,
  type EditorialEmbeddedProductSummary,
  type LookbookHotspot,
  type LookbookHotspotSizeOption,
  type UpsertLookbookHotspotItem,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { CatalogDbService } from '../db/catalog-db.service';

const EDITORIAL_SCHEDULER_INTERVAL_MS = 30_000;

interface EditorialArticleRow {
  id: string;
  slug: string;
  campaign_id: string | null;
  title: string;
  summary: string | null;
  cover_image_url: string | null;
  cover_video_url: string | null;
  blocks_jsonb: EditorialBlock[] | string | null;
  embedded_product_ids_jsonb: string[] | string | null;
  auto_expire_with_campaign: boolean;
  status: EditorialArticleStatus;
  publish_at: Date | string | null;
  unpublish_at: Date | string | null;
  seo_title: string | null;
  seo_description: string | null;
  created_by: string | null;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface HydratedProductRow {
  id: string;
  slug: string;
  name: string;
  min_price_vnd: number | string;
  is_tryon_enabled: boolean;
  image_url: string | null;
}

interface HydratedSkuRow {
  product_id: string;
  sku_id: string;
  sku_code: string;
  size_code: string;
  color_name: string;
  base_price_vnd: number | string;
  sale_price_vnd: number | string | null;
  in_stock: boolean;
}

export interface ListEditorialArticlesQuery {
  status?: string;
  campaignId?: string;
  q?: string;
  publicOnly?: boolean;
  page?: number;
  pageSize?: number;
}

export interface ListEditorialArticlesResult {
  items: EditorialArticle[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ExpireEditorialByCampaignResult {
  campaignId: string;
  expiredCount: number;
  expiredArticleIds: string[];
}

export interface EditorialScheduledTransitionResult {
  checkedAt: string;
  publishedIds: string[];
  expiredIds: string[];
}

function parseJsonArray<T>(raw: T[] | string | null | undefined): T[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function slugifyVietnamese(input: string): string {
  return slugifyVi(input).slice(0, 140);
}

function parseOptionalIsoDate(raw: string | null | undefined, fieldName: string): Date | null {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return null;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: `Trường "${fieldName}" không phải mốc thời gian ISO hợp lệ.`,
    });
  }
  return d;
}

@Injectable()
export class EditorialArticlesService
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = createLogger(SERVICE_NAME);
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private schedulerRunning = false;

  constructor(
    @Inject(CATALOG_CONFIG_TOKEN) private readonly config: CatalogLookbookConfig,
    private readonly dbService: CatalogDbService,
  ) {}

  onModuleInit(): void {
    if (this.config.nodeEnv === 'test') {
      return;
    }
    this.startScheduler();
  }

  onModuleDestroy(): void {
    this.stopScheduler();
  }

  onApplicationShutdown(): void {
    this.stopScheduler();
  }

  public startScheduler(intervalMs = EDITORIAL_SCHEDULER_INTERVAL_MS): void {
    if (this.schedulerTimer) {
      return;
    }
    this.schedulerTimer = setInterval(() => {
      if (this.schedulerRunning) return;
      this.schedulerRunning = true;
      void this.runScheduledTransitions()
        .catch((err: unknown) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Editorial article scheduled transition tick failed',
          );
        })
        .finally(() => {
          this.schedulerRunning = false;
        });
    }, intervalMs);
    this.schedulerTimer.unref?.();
  }

  public stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /**
   * Transitions SCHEDULED -> PUBLISHED when publish_at <= now,
   * and PUBLISHED/SCHEDULED -> EXPIRED when unpublish_at <= now.
   */
  public async runScheduledTransitions(
    now: Date = new Date(),
  ): Promise<EditorialScheduledTransitionResult> {
    const db = await this.dbService.getClient();

    const [pubRes, expRes] = await Promise.all([
      db.query<{ id: string }>(
        `UPDATE editorial_articles
         SET status = 'PUBLISHED',
             published_at = COALESCE(published_at, $1::timestamptz),
             updated_at = $1::timestamptz
         WHERE status = 'SCHEDULED'
           AND publish_at IS NOT NULL
           AND publish_at <= $1::timestamptz
           AND (unpublish_at IS NULL OR unpublish_at > $1::timestamptz)
         RETURNING id`,
        [now.toISOString()],
      ),
      db.query<{ id: string }>(
        `UPDATE editorial_articles
         SET status = 'EXPIRED',
             updated_at = $1::timestamptz
         WHERE status IN ('PUBLISHED', 'SCHEDULED')
           AND unpublish_at IS NOT NULL
           AND unpublish_at <= $1::timestamptz
         RETURNING id`,
        [now.toISOString()],
      ),
    ]);

    return {
      checkedAt: now.toISOString(),
      publishedIds: pubRes.rows.map((r) => r.id),
      expiredIds: expRes.rows.map((r) => r.id),
    };
  }

  private mapRowBase(row: EditorialArticleRow): EditorialArticle {
    const blocks = parseJsonArray<EditorialBlock>(row.blocks_jsonb);
    const embeddedProductIds = parseJsonArray<string>(row.embedded_product_ids_jsonb);
    return {
      id: row.id,
      slug: row.slug,
      campaignId: row.campaign_id ?? null,
      title: row.title,
      summary: row.summary ?? null,
      coverImageUrl: row.cover_image_url ?? null,
      coverVideoUrl: row.cover_video_url ?? null,
      blocks,
      embeddedProductIds,
      autoExpireWithCampaign: Boolean(row.auto_expire_with_campaign),
      status: row.status,
      publishAt: toIsoNullable(row.publish_at),
      unpublishAt: toIsoNullable(row.unpublish_at),
      seoTitle: row.seo_title ?? null,
      seoDescription: row.seo_description ?? null,
      createdBy: row.created_by ?? null,
      publishedAt: toIsoNullable(row.published_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async hydrateEmbeddedProducts(
    productRefs: readonly string[],
  ): Promise<EditorialEmbeddedProductSummary[]> {
    const cleanRefs = Array.from(
      new Set(productRefs.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (cleanRefs.length === 0) {
      return [];
    }

    const db = await this.dbService.getClient();
    const uuidRefs = cleanRefs.filter((r) => isValidUuid(r));
    const slugRefs = cleanRefs.filter((r) => !isValidUuid(r));

    const prodRes = await db.query<HydratedProductRow>(
      `SELECT
         p.id,
         p.slug,
         p.name,
         p.min_price_vnd,
         p.is_tryon_enabled,
         (
           SELECT v.lookbook_main_url
           FROM product_variants v
           WHERE v.product_id = p.id
           ORDER BY v.id ASC
           LIMIT 1
         ) AS image_url
       FROM products p
       WHERE (cardinality($1::uuid[]) > 0 AND p.id = ANY($1::uuid[]))
          OR (cardinality($2::text[]) > 0 AND p.slug = ANY($2::text[]))`,
      [uuidRefs, slugRefs],
    );

    if (prodRes.rows.length === 0) {
      return [];
    }

    const foundIds = prodRes.rows.map((p) => p.id);
    const skuRes = await db.query<HydratedSkuRow>(
      `SELECT
         v.product_id,
         s.id AS sku_id,
         s.sku_code,
         s.size_code,
         v.color_name,
         s.base_price_vnd,
         s.sale_price_vnd,
         s.in_stock
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       WHERE v.product_id = ANY($1::uuid[])
         AND COALESCE(s.is_active, TRUE) = TRUE
       ORDER BY v.id ASC,
         CASE s.size_code
           WHEN 'XS' THEN 1 WHEN 'S' THEN 2 WHEN 'M' THEN 3
           WHEN 'L' THEN 4 WHEN 'XL' THEN 5 WHEN 'XXL' THEN 6 ELSE 7
         END ASC`,
      [foundIds],
    );

    const skusByProduct = new Map<string, { sizes: LookbookHotspotSizeOption[]; minSale: number | null; minOrig: number | null }>();
    for (const s of skuRes.rows) {
      const entry = skusByProduct.get(s.product_id) ?? {
        sizes: [],
        minSale: null,
        minOrig: null,
      };
      const base = Math.max(0, Number(s.base_price_vnd ?? 0));
      const rawSale =
        s.sale_price_vnd !== null && s.sale_price_vnd !== undefined
          ? Math.max(0, Number(s.sale_price_vnd))
          : null;
      const effective = rawSale !== null && rawSale > 0 ? rawSale : base;

      entry.sizes.push({
        skuId: s.sku_id,
        skuCode: s.sku_code,
        sizeCode: s.size_code,
        colorName: s.color_name,
        salePriceVnd: effective,
        inStock: Boolean(s.in_stock),
      });
      if (entry.minSale === null || effective < entry.minSale) {
        entry.minSale = effective;
        entry.minOrig = base;
      }
      skusByProduct.set(s.product_id, entry);
    }

    const byIdOrSlug = new Map<string, EditorialEmbeddedProductSummary>();
    for (const p of prodRes.rows) {
      const skuInfo = skusByProduct.get(p.id);
      const minPrice = Math.max(0, Number(p.min_price_vnd ?? 0));
      const summary: EditorialEmbeddedProductSummary = {
        productId: p.id,
        slug: p.slug,
        name: p.name,
        minPriceVnd: minPrice,
        salePriceVnd: skuInfo?.minSale ?? minPrice,
        originalPriceVnd: skuInfo?.minOrig ?? minPrice,
        imageUrl: p.image_url ?? null,
        isTryonEnabled: Boolean(p.is_tryon_enabled),
        sizes: skuInfo?.sizes ?? [],
      };
      byIdOrSlug.set(p.id, summary);
      byIdOrSlug.set(p.slug, summary);
    }

    // Preserve requested order while deduplicating
    const ordered: EditorialEmbeddedProductSummary[] = [];
    const seen = new Set<string>();
    for (const ref of cleanRefs) {
      const hit = byIdOrSlug.get(ref);
      if (hit && !seen.has(hit.productId)) {
        seen.add(hit.productId);
        ordered.push(hit);
      }
    }
    return ordered;
  }

  private async loadEditorialHotspots(articleId: string): Promise<LookbookHotspot[]> {
    const db = await this.dbService.getClient();
    const res = await db.query<{
      id: string;
      product_id: string;
      sku_id: string | null;
      pin_x_pct: number | string;
      pin_y_pct: number | string;
      label: string | null;
      label_vi: string | null;
      slot_label: string | null;
      sort_order: number | string;
      product_slug: string;
      product_name: string;
      min_price_vnd: number | string;
      is_tryon_enabled: boolean;
      image_url: string | null;
      sale_price_vnd: number | string | null;
      original_price_vnd: number | string | null;
      default_sku_id: string | null;
    }>(
      `SELECT
         h.id,
         h.product_id,
         h.sku_id,
         h.pin_x_pct,
         h.pin_y_pct,
         h.label,
         h.label_vi,
         h.slot_label,
         h.sort_order,
         p.slug AS product_slug,
         p.name AS product_name,
         p.min_price_vnd,
         p.is_tryon_enabled,
         COALESCE(
           (SELECT v.lookbook_main_url FROM product_variants v WHERE v.id = h.variant_id LIMIT 1),
           (SELECT v.lookbook_main_url FROM product_variants v WHERE v.product_id = p.id ORDER BY v.id ASC LIMIT 1)
         ) AS image_url,
         (
           SELECT COALESCE(s.sale_price_vnd, s.base_price_vnd)
           FROM skus s
           JOIN product_variants v ON v.id = s.variant_id
           WHERE v.product_id = p.id
           ORDER BY s.in_stock DESC, COALESCE(s.sale_price_vnd, s.base_price_vnd) ASC
           LIMIT 1
         ) AS sale_price_vnd,
         (
           SELECT s.base_price_vnd
           FROM skus s
           JOIN product_variants v ON v.id = s.variant_id
           WHERE v.product_id = p.id
           ORDER BY s.in_stock DESC, COALESCE(s.sale_price_vnd, s.base_price_vnd) ASC
           LIMIT 1
         ) AS original_price_vnd,
         COALESCE(
           h.sku_id,
           (
             SELECT s.id
             FROM skus s
             JOIN product_variants v ON v.id = s.variant_id
             WHERE v.product_id = p.id
             ORDER BY s.in_stock DESC, CASE s.size_code WHEN 'M' THEN 0 WHEN 'S' THEN 1 ELSE 2 END ASC
             LIMIT 1
           )
         ) AS default_sku_id
       FROM lookbook_hotspots h
       JOIN products p ON p.id = h.product_id
       WHERE h.collection_type = 'EDITORIAL'
         AND h.collection_id = $1::uuid
       ORDER BY h.sort_order ASC, h.created_at ASC`,
      [articleId],
    );

    if (res.rows.length === 0) {
      return [];
    }

    const productIds = Array.from(new Set(res.rows.map((r) => r.product_id)));
    const skuRes = await db.query<HydratedSkuRow>(
      `SELECT
         v.product_id,
         s.id AS sku_id,
         s.sku_code,
         s.size_code,
         v.color_name,
         s.base_price_vnd,
         s.sale_price_vnd,
         s.in_stock
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       WHERE v.product_id = ANY($1::uuid[])
         AND COALESCE(s.is_active, TRUE) = TRUE
       ORDER BY v.id ASC,
         CASE s.size_code
           WHEN 'XS' THEN 1 WHEN 'S' THEN 2 WHEN 'M' THEN 3
           WHEN 'L' THEN 4 WHEN 'XL' THEN 5 WHEN 'XXL' THEN 6 ELSE 7
         END ASC`,
      [productIds],
    );

    const sizesByProduct = new Map<string, LookbookHotspotSizeOption[]>();
    for (const s of skuRes.rows) {
      const list = sizesByProduct.get(s.product_id) ?? [];
      const base = Number(s.base_price_vnd ?? 0);
      const sale =
        s.sale_price_vnd !== null && s.sale_price_vnd !== undefined
          ? Number(s.sale_price_vnd)
          : base;
      list.push({
        skuId: s.sku_id,
        skuCode: s.sku_code,
        sizeCode: s.size_code,
        colorName: s.color_name,
        salePriceVnd: sale > 0 ? sale : base,
        inStock: Boolean(s.in_stock),
      });
      sizesByProduct.set(s.product_id, list);
    }

    return res.rows.map((h) => {
      const resolvedLabel = h.label_vi ?? h.label ?? h.product_name;
      return {
        id: h.id,
        collectionType: LookbookCollectionType.EDITORIAL,
        collectionId: articleId,
        articleId,
        productId: h.product_id,
        skuId: h.sku_id ?? h.default_sku_id ?? null,
        pinXPct: Number(h.pin_x_pct),
        pinYPct: Number(h.pin_y_pct),
        label: resolvedLabel,
        labelVi: resolvedLabel,
        slotLabel: h.slot_label ?? null,
        sortOrder: Number(h.sort_order ?? 0),
        productSlug: h.product_slug,
        productName: h.product_name,
        minPriceVnd: Number(h.min_price_vnd ?? 0),
        salePriceVnd:
          h.sale_price_vnd !== null && h.sale_price_vnd !== undefined
            ? Number(h.sale_price_vnd)
            : undefined,
        originalPriceVnd:
          h.original_price_vnd !== null && h.original_price_vnd !== undefined
            ? Number(h.original_price_vnd)
            : undefined,
        imageUrl: h.image_url ?? null,
        isTryonEnabled: Boolean(h.is_tryon_enabled),
        availableSizes: sizesByProduct.get(h.product_id) ?? [],
      };
    });
  }

  private async hydrateArticle(row: EditorialArticleRow): Promise<EditorialArticle> {
    const base = this.mapRowBase(row);
    const hotspots = await this.loadEditorialHotspots(row.id).catch(() => []);

    const blockProductIds = base.blocks.flatMap((b) =>
      Array.isArray(b.productIds) ? b.productIds : [],
    );
    const hotspotProductIds = hotspots.map((h) => h.productId);
    const allProductIds = Array.from(
      new Set([...base.embeddedProductIds, ...blockProductIds, ...hotspotProductIds]),
    );
    const embeddedProducts = await this.hydrateEmbeddedProducts(allProductIds);

    return {
      ...base,
      embeddedProducts,
      hotspots,
    };
  }

  public async listArticles(
    query: ListEditorialArticlesQuery = {},
  ): Promise<ListEditorialArticlesResult> {
    const db = await this.dbService.getClient();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.publicOnly) {
      conditions.push(`status = 'PUBLISHED'`);
      conditions.push(`(publish_at IS NULL OR publish_at <= NOW())`);
      conditions.push(`(unpublish_at IS NULL OR unpublish_at > NOW())`);
    } else if (query.status) {
      const parsed = EditorialArticleStatusSchema.safeParse(query.status.trim().toUpperCase());
      if (!parsed.success) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Trạng thái bài viết "${query.status}" không hợp lệ.`,
        });
      }
      params.push(parsed.data);
      conditions.push(`status = $${params.length}`);
    }

    if (query.campaignId && query.campaignId.trim().length > 0) {
      if (!isValidUuid(query.campaignId.trim())) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'campaignId phải là UUID hợp lệ.',
        });
      }
      params.push(query.campaignId.trim());
      conditions.push(`campaign_id = $${params.length}::uuid`);
    }

    if (query.q && query.q.trim().length > 0) {
      params.push(`%${query.q.trim()}%`);
      conditions.push(
        `(title ILIKE $${params.length} OR summary ILIKE $${params.length} OR slug ILIKE $${params.length})`,
      );
    }

    const page = Math.max(1, Number.isFinite(query.page) ? Math.trunc(query.page as number) : 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number.isFinite(query.pageSize) ? Math.trunc(query.pageSize as number) : 20),
    );
    const offset = (page - 1) * pageSize;

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await db.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM editorial_articles ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const listParams = [...params, pageSize, offset];
    const rowsRes = await db.query<EditorialArticleRow>(
      `SELECT *
       FROM editorial_articles
       ${whereClause}
       ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    const items = await Promise.all(rowsRes.rows.map((r) => this.hydrateArticle(r)));
    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  public async getArticleBySlugOrId(
    slugOrId: string,
    opts: { publicOnly?: boolean } = {},
  ): Promise<EditorialArticle> {
    const db = await this.dbService.getClient();
    const key = slugOrId.trim();
    const isUuid = isValidUuid(key);
    const extraWhere = opts.publicOnly
      ? `AND status = 'PUBLISHED' AND (publish_at IS NULL OR publish_at <= NOW()) AND (unpublish_at IS NULL OR unpublish_at > NOW())`
      : '';

    const res = await db.query<EditorialArticleRow>(
      `SELECT *
       FROM editorial_articles
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
       ${extraWhere}
       LIMIT 1`,
      [key],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bài Editorial "${slugOrId}".`,
      });
    }
    return this.hydrateArticle(row);
  }

  public async createArticle(
    rawBody: unknown,
    createdBy?: string | null,
  ): Promise<EditorialArticle> {
    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? { ...(rawBody as Record<string, unknown>) }
        : {};
    if ((!rawObj.slug || String(rawObj.slug).trim() === '') && typeof rawObj.title === 'string') {
      const baseSlug = slugifyVietnamese(rawObj.title) || `editorial-${Date.now()}`;
      rawObj.slug = baseSlug;
    }

    const parsed = UpsertEditorialArticleInputSchema.safeParse(rawObj);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo bài Editorial không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }

    const input = parsed.data;
    const slug = slugifyVietnamese(input.slug) || input.slug.trim().toLowerCase();
    const campaignId = input.campaignId?.trim() || null;
    if (campaignId && !isValidUuid(campaignId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'campaignId phải là UUID hợp lệ.',
      });
    }

    const publishAt = parseOptionalIsoDate(input.publishAt, 'publishAt');
    const unpublishAt = parseOptionalIsoDate(input.unpublishAt, 'unpublishAt');
    const now = new Date();
    const publishedAt =
      input.status === EditorialArticleStatus.PUBLISHED ? now.toISOString() : null;

    const db = await this.dbService.getClient();
    const dupRes = await db.query<{ id: string }>(
      `SELECT id FROM editorial_articles WHERE LOWER(slug) = LOWER($1) LIMIT 1`,
      [slug],
    );
    if (dupRes.rows[0]) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Slug bài viết "${slug}" đã tồn tại.`,
      });
    }

    const id = randomUUID();
    await db.query(
      `INSERT INTO editorial_articles (
         id, slug, campaign_id, title, summary, cover_image_url, cover_video_url,
         blocks_jsonb, embedded_product_ids_jsonb, auto_expire_with_campaign,
         status, publish_at, unpublish_at, seo_title, seo_description,
         created_by, published_at, created_at, updated_at
       ) VALUES (
         $1::uuid, $2, $3::uuid, $4, $5, $6, $7,
         $8::jsonb, $9::jsonb, $10,
         $11, $12::timestamptz, $13::timestamptz, $14, $15,
         $16, $17::timestamptz, NOW(), NOW()
       )`,
      [
        id,
        slug,
        campaignId,
        input.title,
        input.summary ?? null,
        input.coverImageUrl ?? null,
        input.coverVideoUrl ?? null,
        JSON.stringify(input.blocks ?? []),
        JSON.stringify(input.embeddedProductIds ?? []),
        Boolean(input.autoExpireWithCampaign),
        input.status,
        publishAt ? publishAt.toISOString() : null,
        unpublishAt ? unpublishAt.toISOString() : null,
        input.seoTitle ?? null,
        input.seoDescription ?? null,
        createdBy ?? null,
        publishedAt,
      ],
    );

    if (Array.isArray(input.hotspots) && input.hotspots.length > 0) {
      await this.upsertArticleHotspots(id, input.hotspots);
    }

    return this.getArticleBySlugOrId(id);
  }

  public async updateArticle(
    idOrSlug: string,
    rawBody: unknown,
  ): Promise<EditorialArticle> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<EditorialArticleRow>(
      `SELECT * FROM editorial_articles WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'} LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bài Editorial "${idOrSlug}".`,
      });
    }

    const parsed = UpsertEditorialArticleInputSchema.partial().safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật bài Editorial không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }

    const patch = parsed.data;
    const nextSlug =
      patch.slug !== undefined
        ? slugifyVietnamese(patch.slug) || patch.slug.trim().toLowerCase()
        : existing.slug;

    if (nextSlug.toLowerCase() !== existing.slug.toLowerCase()) {
      const dupRes = await db.query<{ id: string }>(
        `SELECT id FROM editorial_articles WHERE LOWER(slug) = LOWER($1) AND id <> $2::uuid LIMIT 1`,
        [nextSlug, existing.id],
      );
      if (dupRes.rows[0]) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Slug bài viết "${nextSlug}" đã tồn tại.`,
        });
      }
    }

    const nextCampaignId =
      patch.campaignId !== undefined ? (patch.campaignId?.trim() || null) : existing.campaign_id;
    if (nextCampaignId && !isValidUuid(nextCampaignId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'campaignId phải là UUID hợp lệ.',
      });
    }

    const nextPublishAt =
      patch.publishAt !== undefined
        ? parseOptionalIsoDate(patch.publishAt, 'publishAt')?.toISOString() ?? null
        : toIsoNullable(existing.publish_at);
    const nextUnpublishAt =
      patch.unpublishAt !== undefined
        ? parseOptionalIsoDate(patch.unpublishAt, 'unpublishAt')?.toISOString() ?? null
        : toIsoNullable(existing.unpublish_at);
    const nextStatus = patch.status ?? existing.status;
    const nextPublishedAt =
      nextStatus === EditorialArticleStatus.PUBLISHED && !existing.published_at
        ? new Date().toISOString()
        : toIsoNullable(existing.published_at);

    await db.query(
      `UPDATE editorial_articles
       SET slug = $2,
           campaign_id = $3::uuid,
           title = $4,
           summary = $5,
           cover_image_url = $6,
           cover_video_url = $7,
           blocks_jsonb = $8::jsonb,
           embedded_product_ids_jsonb = $9::jsonb,
           auto_expire_with_campaign = $10,
           status = $11,
           publish_at = $12::timestamptz,
           unpublish_at = $13::timestamptz,
           seo_title = $14,
           seo_description = $15,
           published_at = $16::timestamptz,
           updated_at = NOW()
       WHERE id = $1::uuid`,
      [
        existing.id,
        nextSlug,
        nextCampaignId,
        patch.title ?? existing.title,
        patch.summary !== undefined ? patch.summary : existing.summary,
        patch.coverImageUrl !== undefined ? patch.coverImageUrl : existing.cover_image_url,
        patch.coverVideoUrl !== undefined ? patch.coverVideoUrl : existing.cover_video_url,
        JSON.stringify(
          patch.blocks !== undefined
            ? patch.blocks
            : parseJsonArray<EditorialBlock>(existing.blocks_jsonb),
        ),
        JSON.stringify(
          patch.embeddedProductIds !== undefined
            ? patch.embeddedProductIds
            : parseJsonArray<string>(existing.embedded_product_ids_jsonb),
        ),
        patch.autoExpireWithCampaign !== undefined
          ? patch.autoExpireWithCampaign
          : existing.auto_expire_with_campaign,
        nextStatus,
        nextPublishAt,
        nextUnpublishAt,
        patch.seoTitle !== undefined ? patch.seoTitle : existing.seo_title,
        patch.seoDescription !== undefined ? patch.seoDescription : existing.seo_description,
        nextPublishedAt,
      ],
    );

    if (patch.hotspots !== undefined) {
      await this.upsertArticleHotspots(existing.id, patch.hotspots);
    }

    return this.getArticleBySlugOrId(existing.id);
  }

  public async upsertArticleHotspots(
    idOrSlug: string,
    hotspots: readonly (UpsertLookbookHotspotItem | LookbookHotspot)[],
  ): Promise<EditorialArticle> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = isValidUuid(key);
    const res = await db.query<{ id: string }>(
      `SELECT id FROM editorial_articles WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'} LIMIT 1`,
      [key],
    );
    const articleId = res.rows[0]?.id;
    if (!articleId) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bài Editorial "${idOrSlug}".`,
      });
    }

    const uuidRefs: string[] = [];
    const slugRefs: string[] = [];
    for (let idx = 0; idx < hotspots.length; idx += 1) {
      const h = hotspots[idx]!;
      const pinX = Number(h.pinXPct);
      const pinY = Number(h.pinYPct);
      if (!Number.isFinite(pinX) || pinX < 0 || pinX > 100) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} pinXPct (${h.pinXPct}) phải nằm trong khoảng 0..100.`,
        });
      }
      if (!Number.isFinite(pinY) || pinY < 0 || pinY > 100) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} pinYPct (${h.pinYPct}) phải nằm trong khoảng 0..100.`,
        });
      }
      const prodRef = h.productId.trim();
      if (isValidUuid(prodRef)) uuidRefs.push(prodRef);
      else if (prodRef) slugRefs.push(prodRef);
    }

    const productById = new Map<string, { id: string; name: string }>();
    const productBySlug = new Map<string, { id: string; name: string }>();
    if (uuidRefs.length > 0 || slugRefs.length > 0) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (uuidRefs.length > 0) {
        params.push(Array.from(new Set(uuidRefs)));
        clauses.push(`id = ANY($${params.length}::uuid[])`);
      }
      if (slugRefs.length > 0) {
        params.push(Array.from(new Set(slugRefs)));
        clauses.push(`slug = ANY($${params.length}::text[])`);
      }
      const prodRes = await db.query<{ id: string; slug: string; name: string }>(
        `SELECT id, slug, name FROM products WHERE ${clauses.join(' OR ')}`,
        params,
      );
      for (const p of prodRes.rows) {
        productById.set(p.id, p);
        productBySlug.set(p.slug, p);
      }
    }

    const resolvedRows = hotspots.map((h, idx) => {
      const prodRef = h.productId.trim();
      const matched = isValidUuid(prodRef) ? productById.get(prodRef) : productBySlug.get(prodRef);
      if (!matched) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} tham chiếu sản phẩm không tồn tại "${h.productId}".`,
        });
      }
      const validSkuId = h.skuId && isValidUuid(h.skuId.trim()) ? h.skuId.trim() : null;
      const resolvedLabel = h.labelVi?.trim() || h.label?.trim() || matched.name;
      return {
        id: randomUUID(),
        productId: matched.id,
        skuId: validSkuId,
        pinXPct: Math.round(Number(h.pinXPct) * 100) / 100,
        pinYPct: Math.round(Number(h.pinYPct) * 100) / 100,
        label: resolvedLabel,
        slotLabel: h.slotLabel?.trim() || null,
        sortOrder: Number.isFinite(Number(h.sortOrder)) ? Math.trunc(Number(h.sortOrder)) : idx,
      };
    });

    await db.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM lookbook_hotspots
         WHERE collection_type = 'EDITORIAL' AND collection_id = $1::uuid`,
        [articleId],
      );
      if (resolvedRows.length > 0) {
        await tx.query(
          `INSERT INTO lookbook_hotspots (
             id, collection_type, collection_id, product_id, sku_id,
             pin_x_pct, pin_y_pct, label, label_vi, slot_label, slot_key, sort_order, created_at, updated_at
           )
           SELECT u.id, 'EDITORIAL', $1::uuid, u.product_id, u.sku_id,
                  u.pin_x_pct, u.pin_y_pct, u.label, u.label, u.slot_label, u.slot_label, u.sort_order, NOW(), NOW()
           FROM unnest(
             $2::uuid[], $3::uuid[], $4::uuid[],
             $5::numeric[], $6::numeric[], $7::text[], $8::text[], $9::int[]
           ) AS u(id, product_id, sku_id, pin_x_pct, pin_y_pct, label, slot_label, sort_order)`,
          [
            articleId,
            resolvedRows.map((r) => r.id),
            resolvedRows.map((r) => r.productId),
            resolvedRows.map((r) => r.skuId),
            resolvedRows.map((r) => r.pinXPct),
            resolvedRows.map((r) => r.pinYPct),
            resolvedRows.map((r) => r.label),
            resolvedRows.map((r) => r.slotLabel),
            resolvedRows.map((r) => r.sortOrder),
          ],
        );
      }
    });

    return this.getArticleBySlugOrId(articleId);
  }

  public async deleteArticle(idOrSlug: string): Promise<{ deleted: true; id: string }> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = isValidUuid(key);
    const res = await db.query<{ id: string }>(
      `SELECT id FROM editorial_articles WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'} LIMIT 1`,
      [key],
    );
    const id = res.rows[0]?.id;
    if (!id) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bài Editorial "${idOrSlug}".`,
      });
    }

    await db.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM lookbook_hotspots
         WHERE collection_type = 'EDITORIAL' AND collection_id = $1::uuid`,
        [id],
      );
      await tx.query(`DELETE FROM editorial_articles WHERE id = $1::uuid`, [id]);
    });

    return { deleted: true, id };
  }

  public async expireByCampaign(
    campaignId: string,
  ): Promise<ExpireEditorialByCampaignResult> {
    const cleanId = campaignId.trim();
    if (!isValidUuid(cleanId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'campaignId phải là UUID hợp lệ.',
      });
    }

    const db = await this.dbService.getClient();
    const res = await db.query<{ id: string }>(
      `UPDATE editorial_articles
       SET status = 'EXPIRED',
           unpublish_at = COALESCE(unpublish_at, NOW()),
           updated_at = NOW()
       WHERE campaign_id = $1::uuid
         AND auto_expire_with_campaign = TRUE
         AND status IN ('PUBLISHED', 'SCHEDULED')
       RETURNING id`,
      [cleanId],
    );

    const expiredArticleIds = res.rows.map((r) => r.id);
    return {
      campaignId: cleanId,
      expiredCount: expiredArticleIds.length,
      expiredArticleIds,
    };
  }
}
