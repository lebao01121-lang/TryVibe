import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErrorCode,
  LookbookCollectionType,
  type LookbookCollectionType as LookbookCollectionTypeValue,
  type LookbookHotspotDto,
  type LookbookHotspotSizeOption,
  type UpsertLookbookHotspotItem,
} from '@atelier/contracts';
import { CatalogDbService } from '../db/catalog-db.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HydratedLookbookHotspotDto extends LookbookHotspotDto {
  variantId: string | null;
  slotKey: string | null;
  salePriceVnd: number | undefined;
  originalPriceVnd?: number;
  labelVi?: string | null;
  availableSizes: LookbookHotspotSizeOption[];
  inStock: boolean;
}

export interface LookbookHotspotsCollectionResponse {
  collectionType: LookbookCollectionTypeValue;
  collectionId: string;
  collectionSlug: string;
  collectionTitle: string;
  heroImageUrl: string | null;
  items: HydratedLookbookHotspotDto[];
  hotspots: HydratedLookbookHotspotDto[];
}

interface ResolvedCollectionTarget {
  collectionType: LookbookCollectionTypeValue;
  collectionId: string;
  collectionSlug: string;
  collectionTitle: string;
  heroImageUrl: string | null;
}

interface HotspotJoinedRow {
  id: string;
  collection_type: string;
  collection_id: string;
  product_id: string;
  variant_id: string | null;
  sku_id: string | null;
  pin_x_pct: number | string;
  pin_y_pct: number | string;
  label: string | null;
  label_vi: string | null;
  slot_label: string | null;
  slot_key: string | null;
  sort_order: number | string;
  created_at: Date | string;
  updated_at: Date | string;
  product_slug: string;
  product_name: string;
  min_price_vnd: number | string;
  is_tryon_enabled: boolean;
  stock_status_summary: string;
  image_url: string | null;
  sale_price_vnd: number | string | null;
  original_price_vnd: number | string | null;
  default_sku_id: string | null;
}

interface HotspotSkuRow {
  product_id: string;
  sku_id: string;
  sku_code: string;
  size_code: string;
  color_name: string;
  base_price_vnd: number | string;
  sale_price_vnd: number | string | null;
  in_stock: boolean;
}

function toIso(val: Date | string | null | undefined): string {
  if (!val) return new Date().toISOString();
  return val instanceof Date ? val.toISOString() : String(val);
}

function normalizeCollectionType(raw: string): LookbookCollectionTypeValue {
  const upper = raw.trim().toUpperCase();
  if (upper === 'SEASONAL' || upper === 'SEASON' || upper === 'SEASONS') {
    return LookbookCollectionType.SEASONAL;
  }
  if (upper === 'OCCASION' || upper === 'OCCASIONS') {
    return LookbookCollectionType.OCCASION;
  }
  if (upper === 'EDITORIAL' || upper === 'CAMPAIGN' || upper === 'HOMEPAGE') {
    return LookbookCollectionType.EDITORIAL;
  }
  throw new BadRequestException({
    code: ErrorCode.VALIDATION_ERROR,
    message: `Invalid collectionType "${raw}". Expected OCCASION, SEASONAL, or EDITORIAL.`,
  });
}

@Injectable()
export class LookbookHotspotsService {
  constructor(private readonly dbService: CatalogDbService) {}

  private async resolveCollectionByTypeAndId(
    collectionTypeRaw: string,
    idOrSlug: string,
  ): Promise<ResolvedCollectionTarget> {
    const collectionType = normalizeCollectionType(collectionTypeRaw);
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = UUID_REGEX.test(key);

    if (collectionType === LookbookCollectionType.SEASONAL) {
      const res = await db.query<{
        id: string;
        slug: string;
        title: string;
        hero_image_url: string | null;
      }>(
        `SELECT id, slug, title, hero_image_url
         FROM seasonal_collections
         WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1) OR LOWER(COALESCE(code, \'\')) = LOWER($1)'}
         LIMIT 1`,
        [key],
      );
      if (res.rows[0]) {
        const row = res.rows[0];
        return {
          collectionType,
          collectionId: row.id,
          collectionSlug: row.slug,
          collectionTitle: row.title,
          heroImageUrl: row.hero_image_url ?? null,
        };
      }
    } else if (collectionType === LookbookCollectionType.OCCASION) {
      const res = await db.query<{
        id: string;
        slug: string;
        title: string;
        hero_image_url: string | null;
        cover_image_url: string | null;
      }>(
        `SELECT id, slug, title, hero_image_url, cover_image_url
         FROM occasion_lookbooks
         WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
         LIMIT 1`,
        [key],
      );
      if (res.rows[0]) {
        const row = res.rows[0];
        return {
          collectionType,
          collectionId: row.id,
          collectionSlug: row.slug,
          collectionTitle: row.title,
          heroImageUrl: row.cover_image_url ?? row.hero_image_url ?? null,
        };
      }
    } else {
      const articleRes = await db.query<{
        id: string;
        slug: string;
        title: string;
        cover_image_url: string | null;
      }>(
        `SELECT id, slug, title, cover_image_url
         FROM editorial_articles
         WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
         LIMIT 1`,
        [key],
      );
      if (articleRes.rows[0]) {
        const row = articleRes.rows[0];
        return {
          collectionType,
          collectionId: row.id,
          collectionSlug: row.slug,
          collectionTitle: row.title,
          heroImageUrl: row.cover_image_url ?? null,
        };
      }

      const res = await db.query<{
        id: string;
        slug: string;
        hero_title: string;
        hero_image_url: string | null;
      }>(
        `SELECT id, slug, hero_title, hero_image_url
         FROM homepage_campaigns
         WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
         LIMIT 1`,
        [key],
      );
      if (res.rows[0]) {
        const row = res.rows[0];
        return {
          collectionType,
          collectionId: row.id,
          collectionSlug: row.slug,
          collectionTitle: row.hero_title,
          heroImageUrl: row.hero_image_url ?? null,
        };
      }
    }

    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Lookbook collection (${collectionType}) "${idOrSlug}" not found.`,
    });
  }

  public async resolveCollectionByIdOrSlug(
    idOrSlug: string,
    hintType?: string,
  ): Promise<ResolvedCollectionTarget> {
    if (hintType) {
      return this.resolveCollectionByTypeAndId(hintType, idOrSlug);
    }

    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = UUID_REGEX.test(key);

    // 1. Try seasonal_collections first
    const seasonRes = await db.query<{
      id: string;
      slug: string;
      title: string;
      hero_image_url: string | null;
    }>(
      `SELECT id, slug, title, hero_image_url
       FROM seasonal_collections
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1) OR LOWER(COALESCE(code, \'\')) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    if (seasonRes.rows[0]) {
      const row = seasonRes.rows[0];
      return {
        collectionType: LookbookCollectionType.SEASONAL,
        collectionId: row.id,
        collectionSlug: row.slug,
        collectionTitle: row.title,
        heroImageUrl: row.hero_image_url ?? null,
      };
    }

    // 2. Try occasion_lookbooks
    const occRes = await db.query<{
      id: string;
      slug: string;
      title: string;
      hero_image_url: string | null;
      cover_image_url: string | null;
    }>(
      `SELECT id, slug, title, hero_image_url, cover_image_url
       FROM occasion_lookbooks
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    if (occRes.rows[0]) {
      const row = occRes.rows[0];
      return {
        collectionType: LookbookCollectionType.OCCASION,
        collectionId: row.id,
        collectionSlug: row.slug,
        collectionTitle: row.title,
        heroImageUrl: row.cover_image_url ?? row.hero_image_url ?? null,
      };
    }

    // 3. Try editorial_articles (EDITORIAL)
    const editorialRes = await db.query<{
      id: string;
      slug: string;
      title: string;
      cover_image_url: string | null;
    }>(
      `SELECT id, slug, title, cover_image_url
       FROM editorial_articles
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    if (editorialRes.rows[0]) {
      const row = editorialRes.rows[0];
      return {
        collectionType: LookbookCollectionType.EDITORIAL,
        collectionId: row.id,
        collectionSlug: row.slug,
        collectionTitle: row.title,
        heroImageUrl: row.cover_image_url ?? null,
      };
    }

    // 4. Try homepage_campaigns (EDITORIAL fallback)
    const campRes = await db.query<{
      id: string;
      slug: string;
      hero_title: string;
      hero_image_url: string | null;
    }>(
      `SELECT id, slug, hero_title, hero_image_url
       FROM homepage_campaigns
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    if (campRes.rows[0]) {
      const row = campRes.rows[0];
      return {
        collectionType: LookbookCollectionType.EDITORIAL,
        collectionId: row.id,
        collectionSlug: row.slug,
        collectionTitle: row.hero_title,
        heroImageUrl: row.hero_image_url ?? null,
      };
    }

    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Lookbook collection "${idOrSlug}" not found in seasonal, occasion, or editorial tables.`,
    });
  }

  private async queryHydratedHotspots(
    target: ResolvedCollectionTarget,
  ): Promise<LookbookHotspotsCollectionResponse> {
    const db = await this.dbService.getClient();
    const res = await db.query<HotspotJoinedRow>(
      `SELECT
         h.id,
         h.collection_type,
         h.collection_id,
         h.product_id,
         h.variant_id,
         h.sku_id,
         h.pin_x_pct,
         h.pin_y_pct,
         h.label,
         h.label_vi,
         h.slot_label,
         h.slot_key,
         h.sort_order,
         h.created_at,
         h.updated_at,
         p.slug AS product_slug,
         p.name AS product_name,
         p.min_price_vnd,
         p.is_tryon_enabled,
         p.stock_status_summary,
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
       WHERE h.collection_type = $1
         AND h.collection_id = $2::uuid
       ORDER BY h.sort_order ASC, h.created_at ASC`,
      [target.collectionType, target.collectionId],
    );

    const productIds = Array.from(new Set(res.rows.map((r) => r.product_id)));
    const sizesByProduct = new Map<string, LookbookHotspotSizeOption[]>();

    if (productIds.length > 0) {
      const skuRes = await db.query<HotspotSkuRow>(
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
    }

    const items: HydratedLookbookHotspotDto[] = res.rows.map((row) => {
      const resolvedLabel = row.label_vi ?? row.label ?? row.product_name;
      const salePrice =
        row.sale_price_vnd !== null && row.sale_price_vnd !== undefined
          ? Number(row.sale_price_vnd)
          : undefined;
      const origPrice =
        row.original_price_vnd !== null && row.original_price_vnd !== undefined
          ? Number(row.original_price_vnd)
          : undefined;
      return {
        id: row.id,
        collectionType: row.collection_type as LookbookCollectionTypeValue,
        collectionId: row.collection_id,
        productId: row.product_id,
        variantId: row.variant_id ?? null,
        skuId: row.sku_id ?? row.default_sku_id ?? null,
        pinXPct: Number(row.pin_x_pct),
        pinYPct: Number(row.pin_y_pct),
        label: resolvedLabel,
        labelVi: resolvedLabel,
        slotLabel: row.slot_label ?? row.slot_key ?? null,
        slotKey: row.slot_key ?? row.slot_label ?? null,
        sortOrder: Number(row.sort_order ?? 0),
        productSlug: row.product_slug,
        productName: row.product_name,
        minPriceVnd: Number(row.min_price_vnd ?? 0),
        salePriceVnd: salePrice,
        ...(origPrice !== undefined ? { originalPriceVnd: origPrice } : {}),
        imageUrl: row.image_url ?? null,
        isTryonEnabled: Boolean(row.is_tryon_enabled),
        availableSizes: sizesByProduct.get(row.product_id) ?? [],
        inStock: row.stock_status_summary !== 'OUT_OF_STOCK',
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      };
    });

    return {
      collectionType: target.collectionType,
      collectionId: target.collectionId,
      collectionSlug: target.collectionSlug,
      collectionTitle: target.collectionTitle,
      heroImageUrl: target.heroImageUrl,
      items,
      hotspots: items,
    };
  }

  public async getHotspotsByTypeAndId(
    collectionType: string,
    collectionId: string,
  ): Promise<LookbookHotspotsCollectionResponse> {
    const target = await this.resolveCollectionByTypeAndId(collectionType, collectionId);
    return this.queryHydratedHotspots(target);
  }

  public async getHotspotsByIdOrSlug(
    idOrSlug: string,
    hintType?: string,
  ): Promise<LookbookHotspotsCollectionResponse> {
    const target = await this.resolveCollectionByIdOrSlug(idOrSlug, hintType);
    return this.queryHydratedHotspots(target);
  }

  public async replaceHotspots(
    target: ResolvedCollectionTarget,
    hotspots: readonly (UpsertLookbookHotspotItem & {
      variantId?: string | null;
      slotKey?: string | null;
    })[],
  ): Promise<LookbookHotspotsCollectionResponse> {
    const db = await this.dbService.getClient();

    // Validate products exist (accept UUID or slug)
    const resolvedRows: Array<{
      id: string;
      productId: string;
      variantId: string | null;
      skuId: string | null;
      pinXPct: number;
      pinYPct: number;
      label: string | null;
      slotLabel: string | null;
      slotKey: string | null;
      sortOrder: number;
    }> = [];

    for (let idx = 0; idx < hotspots.length; idx += 1) {
      const h = hotspots[idx];
      const pinX = Number(h.pinXPct);
      const pinY = Number(h.pinYPct);
      if (!Number.isFinite(pinX) || pinX < 0 || pinX > 100) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} pinXPct (${h.pinXPct}) must be between 0 and 100.`,
        });
      }
      if (!Number.isFinite(pinY) || pinY < 0 || pinY > 100) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} pinYPct (${h.pinYPct}) must be between 0 and 100.`,
        });
      }

      const prodRef = h.productId.trim();
      const prodRes = await db.query<{ id: string; name: string }>(
        `SELECT id, name FROM products WHERE ${UUID_REGEX.test(prodRef) ? 'id = $1::uuid' : 'slug = $1'} LIMIT 1`,
        [prodRef],
      );
      if (!prodRes.rows[0]) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Hotspot #${idx + 1} references unknown product "${h.productId}".`,
        });
      }

      const validVariantId =
        h.variantId && UUID_REGEX.test(h.variantId.trim()) ? h.variantId.trim() : null;
      const validSkuId =
        h.skuId && UUID_REGEX.test(h.skuId.trim()) ? h.skuId.trim() : null;

      const resolvedLabel = h.labelVi?.trim() || h.label?.trim() || prodRes.rows[0].name;
      resolvedRows.push({
        id: randomUUID(),
        productId: prodRes.rows[0].id,
        variantId: validVariantId,
        skuId: validSkuId,
        pinXPct: Math.round(pinX * 100) / 100,
        pinYPct: Math.round(pinY * 100) / 100,
        label: resolvedLabel,
        slotLabel: h.slotLabel?.trim() || h.slotKey?.trim() || null,
        slotKey: h.slotKey?.trim() || h.slotLabel?.trim() || null,
        sortOrder: Number.isFinite(Number(h.sortOrder)) ? Math.trunc(Number(h.sortOrder)) : idx,
      });
    }

    await db.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM lookbook_hotspots
         WHERE collection_type = $1 AND collection_id = $2::uuid`,
        [target.collectionType, target.collectionId],
      );

      for (const row of resolvedRows) {
        await tx.query(
          `INSERT INTO lookbook_hotspots (
             id, collection_type, collection_id, product_id, variant_id, sku_id,
             pin_x_pct, pin_y_pct, label, label_vi, slot_label, slot_key, sort_order, created_at, updated_at
           ) VALUES (
             $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
             $7, $8, $9, $9, $10, $11, $12, NOW(), NOW()
           )`,
          [
            row.id,
            target.collectionType,
            target.collectionId,
            row.productId,
            row.variantId,
            row.skuId,
            row.pinXPct,
            row.pinYPct,
            row.label,
            row.slotLabel,
            row.slotKey,
            row.sortOrder,
          ],
        );
      }
    });

    return this.queryHydratedHotspots(target);
  }

  public async upsertHotspotsByTypeAndId(
    collectionType: string,
    collectionId: string,
    hotspots: readonly (UpsertLookbookHotspotItem & {
      variantId?: string | null;
      slotKey?: string | null;
    })[],
  ): Promise<LookbookHotspotsCollectionResponse> {
    const target = await this.resolveCollectionByTypeAndId(collectionType, collectionId);
    return this.replaceHotspots(target, hotspots);
  }

  public async upsertHotspotsByIdOrSlug(
    idOrSlug: string,
    hotspots: readonly (UpsertLookbookHotspotItem & {
      variantId?: string | null;
      slotKey?: string | null;
    })[],
    hintType?: string,
  ): Promise<LookbookHotspotsCollectionResponse> {
    const target = await this.resolveCollectionByIdOrSlug(idOrSlug, hintType);
    return this.replaceHotspots(target, hotspots);
  }

  /**
   * TEST-ONLY FIXTURE HELPER.
   * Refuses execution outside test environments (`NODE_ENV=test` / `VITEST`).
   */
  public async seedDefaultHotspots(): Promise<number> {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      throw new Error(
        '[seedDefaultHotspots] Refusing to seed demo lookbook hotspots outside test environments (NODE_ENV=test / VITEST).',
      );
    }

    const db = await this.dbService.getClient();
    const [seasonsRes, occasionsRes, productsRes, existingCountsRes] = await Promise.all([
      db.query<{ id: string; slug: string; title: string }>(
        'SELECT id, slug, title FROM seasonal_collections ORDER BY sort_order ASC',
      ),
      db.query<{ id: string; slug: string; title: string }>(
        'SELECT id, slug, title FROM occasion_lookbooks ORDER BY sort_order ASC',
      ),
      db.query<{ id: string; slug: string; name: string; season_slugs: string[] | string | null }>(
        `SELECT id, slug, name, season_slugs FROM products WHERE status <> 'ARCHIVED'`,
      ),
      db.query<{ collection_type: string; collection_id: string; cnt: number | string }>(
        `SELECT collection_type, collection_id, COUNT(*)::int AS cnt
         FROM lookbook_hotspots
         GROUP BY collection_type, collection_id`,
      ),
    ]);

    const firstProduct = productsRes.rows[0];
    if (!firstProduct) {
      return 0;
    }

    const existingMap = new Map<string, number>();
    for (const row of existingCountsRes.rows) {
      existingMap.set(`${row.collection_type}:${row.collection_id}`, Number(row.cnt ?? 0));
    }

    let insertedTotal = 0;

    // 1. Seed Seasonal Collections from products linked via season_slugs (test-only)
    const defaultSeasonPins = [
      { x: 52.0, y: 34.0, slotKey: 'TOP' },
      { x: 56.0, y: 72.0, slotKey: 'BOTTOM' },
      { x: 44.0, y: 56.0, slotKey: 'ACCESSORY' },
    ];
    for (const season of seasonsRes.rows) {
      if ((existingMap.get(`SEASONAL:${season.id}`) ?? 0) > 0) {
        continue;
      }
      const matchedProducts = productsRes.rows.filter((prod) => {
        const raw = prod.season_slugs;
        if (Array.isArray(raw)) {
          return raw.includes(season.slug);
        }
        if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse(raw) as unknown;
            return Array.isArray(parsed) && parsed.includes(season.slug);
          } catch {
            return false;
          }
        }
        return false;
      });

      for (let idx = 0; idx < Math.min(matchedProducts.length, defaultSeasonPins.length); idx += 1) {
        const prod = matchedProducts[idx]!;
        const pin = defaultSeasonPins[idx]!;
        await db.query(
          `INSERT INTO lookbook_hotspots (
             id, collection_type, collection_id, product_id, pin_x_pct, pin_y_pct,
             label, slot_label, slot_key, sort_order, created_at, updated_at
           ) VALUES ($1::uuid, 'SEASONAL', $2::uuid, $3::uuid, $4, $5, $6, $7, $7, $8, NOW(), NOW())`,
          [
            randomUUID(),
            season.id,
            prod.id,
            pin.x,
            pin.y,
            prod.name,
            pin.slotKey,
            idx,
          ],
        );
        insertedTotal += 1;
      }
    }

    // 2. Seed Occasion Lookbooks from occasion_lookbook_items
    const defaultOccPins = [
      { x: 38.5, y: 34.0 },
      { x: 58.0, y: 60.0 },
      { x: 44.0, y: 74.0 },
    ];
    for (const occ of occasionsRes.rows) {
      if ((existingMap.get(`OCCASION:${occ.id}`) ?? 0) > 0) {
        continue;
      }
      const itemsRes = await db.query<{
        product_id: string;
        slot_label: string;
        name: string;
      }>(
        `SELECT oli.product_id, oli.slot_label, p.name
         FROM occasion_lookbook_items oli
         JOIN products p ON p.id = oli.product_id
         WHERE oli.occasion_id = $1::uuid
         ORDER BY oli.sort_order ASC
         LIMIT 3`,
        [occ.id],
      );
      for (let idx = 0; idx < itemsRes.rows.length; idx += 1) {
        const item = itemsRes.rows[idx];
        const coords = defaultOccPins[idx % defaultOccPins.length];
        await db.query(
          `INSERT INTO lookbook_hotspots (
             id, collection_type, collection_id, product_id, pin_x_pct, pin_y_pct,
             label, slot_label, slot_key, sort_order, created_at, updated_at
           ) VALUES ($1::uuid, 'OCCASION', $2::uuid, $3::uuid, $4, $5, $6, $7, $7, $8, NOW(), NOW())`,
          [
            randomUUID(),
            occ.id,
            item.product_id,
            coords.x,
            coords.y,
            item.name,
            item.slot_label || 'FEATURED',
            idx,
          ],
        );
        insertedTotal += 1;
      }
    }

    return insertedTotal;
  }
}
