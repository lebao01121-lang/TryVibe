import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  ErrorCode,
  isValidUuid,
  normalizeColorFamily,
  ProductStatus,
  slugifyVi,
  toIso,
  type OccasionLookbookDto,
  type OccasionLookbookItemDto,
  type ProductSpuDto,
  type ProductVariantDto,
  type SkuDto,
  type VirtualModelCode,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';
import { createChildTraceparent, TRACEPARENT_HEADER } from '@atelier/observability';
import {
  hydrateSeasonCollectionDto,
  type HydratedSeasonCollectionDto,
  type SeasonDbRow,
  type SeasonSwatchEntry,
} from '../seasons/season-lookbook-data';

export interface SocialFeedProductItem {
  id: string;
  skuId: string;
  productId: string;
  itemGroupId: string;
  slug: string;
  title: string;
  description: string;
  canonicalPath: string;
  imageUrl: string;
  additionalImageUrls: string[];
  priceVnd: number;
  salePriceVnd: number | null;
  effectivePriceVnd: number;
  currency: 'VND';
  availability: 'in_stock' | 'out_of_stock';
  condition: 'new';
  sku: string;
  mpn: string;
  gtin: string | null;
  brand: string;
  category: string;
  categorySlug: string;
  color: string;
  colorFamily: string;
  colorHex: string;
  size: string;
}

export interface SocialFeedProductsResponse {
  generatedAt: string;
  totalActiveProducts: number;
  totalFeedItems: number;
  currency: 'VND';
  items: SocialFeedProductItem[];
}

export interface OccasionDbRow {
  id: string;
  slug: string;
  title: string;
  subtitle: string;
  description?: string | null;
  palette_bg: string;
  palette_ink: string;
  palette_accent: string;
  is_dark: boolean;
  badge_tag: string | null;
  hero_image_url: string | null;
  cover_image_url?: string | null;
  sort_order: number;
  is_active?: boolean | null;
  seo_title?: string | null;
  seo_description?: string | null;
  og_image_url?: string | null;
  updated_at?: Date | string | null;
}

export interface OccasionViewDto extends OccasionLookbookDto {
  title: string;
  coverImageUrl: string | null;
  heroImageUrl: string | null;
  isActive: boolean;
  spuIds: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  updatedAt?: string;
}

export interface CreateOccasionInput {
  slug?: string;
  key?: string;
  name: string;
  tagline?: string;
  description?: string | null;
  themeBg?: string;
  themeInk?: string;
  themeAccent?: string;
  isDark?: boolean;
  badgeTag?: string | null;
  coverImageUrl?: string | null;
  heroImageUrl?: string | null;
  heroCutoutUrl?: string | null;
  macroImageUrl?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  spuIds?: string[];
  productSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

export type UpdateOccasionInput = Partial<CreateOccasionInput>;

export interface CreateSeasonInput {
  slug?: string;
  code?: string;
  name: string;
  shortName?: string;
  subtitle?: string;
  months?: string;
  seasonTag?: string;
  materialHeadline?: string;
  note?: string;
  paletteHex?: string;
  seasonOrder?: number;
  sortOrder?: number;
  heroImageUrl?: string | null;
  coverAssetUrl?: string | null;
  swatches?: SeasonSwatchEntry[];
  paletteJsonb?: SeasonSwatchEntry[] | Record<string, unknown>;
  lookbookMeta?: Record<string, unknown> | null;
  isCurrent?: boolean;
  isActive?: boolean;
  spuIds?: string[];
  productSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

export type UpdateSeasonInput = Partial<CreateSeasonInput>;

export interface LookbookStudioSessionView {
  id: string;
  productId: string;
  variantId: string | null;
  virtualModelCode: VirtualModelCode;
  scenePrompt: string;
  sourceGarmentUrl: string | null;
  resultUrl: string;
  bucket: string;
  objectKey: string;
  providerUsed: string;
  width: number;
  height: number;
  status: 'GENERATED' | 'ATTACHED';
  approvedForGallery: boolean;
  attachedAt: string | null;
  createdByUserId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface LookbookSessionRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  virtual_model_code: VirtualModelCode;
  scene_prompt: string;
  source_garment_url: string | null;
  result_url: string;
  object_key: string;
  provider_used: string;
  status: string;
  attached_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
}

function parseJsonField<T>(raw: T | string | null | undefined, fallback: T): T {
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
  return raw;
}

function slugifyVietnamese(input: string): string {
  return slugifyVi(input).slice(0, 72);
}

export function buildSocialFeedProductsResponse(
  cleanProducts: readonly ProductSpuDto[],
): SocialFeedProductsResponse {
  const items: SocialFeedProductItem[] = [];
  for (const prod of cleanProducts) {
    const galleryUrls = Array.isArray(
      (prod as { galleryImages?: Array<{ url?: string }> }).galleryImages,
    )
      ? ((prod as { galleryImages?: Array<{ url?: string }> }).galleryImages ?? [])
          .map((g) => g.url)
          .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : [];

    for (const variant of prod.variants) {
      const primaryImage =
        variant.lookbookMainUrl ||
        prod.ogImageUrl ||
        variant.rackFrontUrl ||
        variant.tryonFlatPreviewUrl ||
        galleryUrls[0] ||
        `/images/products/${prod.slug}.webp`;
      const additionalImages = Array.from(
        new Set(
          [
            variant.rackFrontUrl,
            variant.rackBackUrl,
            variant.tryonFlatPreviewUrl,
            ...galleryUrls,
          ].filter((u): u is string => Boolean(u && u !== primaryImage)),
        ),
      );
      const colorFamily =
        variant.colorFamily?.trim() || normalizeColorFamily(variant.colorName).label;

      for (const sku of variant.skus) {
        const skuExt = sku as SkuDto & { barcode?: string | null; isActive?: boolean };
        if (skuExt.isActive === false) {
          continue;
        }
        const basePrice = Math.max(0, Math.round(sku.basePriceVnd));
        const rawSale = Math.max(0, Math.round(sku.salePriceVnd));
        const hasDiscount = rawSale > 0 && rawSale < basePrice;
        const salePriceVnd = hasDiscount ? rawSale : null;
        const effectivePriceVnd = hasDiscount ? rawSale : basePrice;

        items.push({
          id: sku.skuCode,
          skuId: sku.id,
          productId: prod.id,
          itemGroupId: prod.slug,
          slug: prod.slug,
          title: `${prod.name} — ${variant.colorName} (Size ${sku.sizeCode})`,
          description:
            prod.seoDescription || prod.description || prod.subtitle || prod.name,
          canonicalPath: `/san-pham/${prod.slug}`,
          imageUrl: primaryImage,
          additionalImageUrls: additionalImages,
          priceVnd: basePrice,
          salePriceVnd,
          effectivePriceVnd,
          currency: 'VND',
          availability: sku.inStock ? 'in_stock' : 'out_of_stock',
          condition: 'new',
          sku: sku.skuCode,
          mpn: sku.skuCode,
          gtin: skuExt.barcode ?? null,
          brand: prod.brandName || 'TryVibe Fashion Store',
          category: prod.categoryName,
          categorySlug: prod.categorySlug,
          color: variant.colorName,
          colorFamily,
          colorHex: variant.colorHex,
          size: sku.sizeCode,
        });
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    totalActiveProducts: cleanProducts.length,
    totalFeedItems: items.length,
    currency: 'VND',
    items,
  };
}

export function mapOccasionRow(
  occ: OccasionDbRow,
  occItems: Array<{ occasion_id: string; product_id: string; slot_label: string }>,
  productById: Map<string, ProductSpuDto>,
): OccasionViewDto {
  const linkedRows = occItems.filter(
    (row) => row.occasion_id === occ.id && productById.has(row.product_id),
  );
  const allLinkedProducts = linkedRows.map((row) => productById.get(row.product_id)!);
  const featuredProducts = allLinkedProducts.slice(0, 8);

  const items: OccasionLookbookItemDto[] = linkedRows.slice(0, 8).map((row) => {
    const p = productById.get(row.product_id)!;
    const v0 =
      p.variants.find((v) => !/-v\d+-lookbook/i.test(v.lookbookMainUrl ?? '')) ??
      p.variants[0];
    return {
      productId: p.id,
      slug: p.slug,
      name: p.name,
      minPriceVnd: p.minPriceVnd,
      lookbookMainUrl: v0?.lookbookMainUrl ?? null,
      heroCutoutUrl: v0?.rackFrontUrl ?? v0?.lookbookMainUrl ?? null,
      tryonFlatPreviewUrl:
        v0?.tryonFlatPreviewUrl ?? p.tryonFlatAssetUrl ?? null,
      model3dUrl: p.model3dUrl ?? null,
      macroImageUrl: null,
      isTryonEnabled: p.isTryonEnabled,
      slotLabel: row.slot_label || 'FEATURED',
    };
  });

  const coverImageUrl = occ.cover_image_url ?? occ.hero_image_url ?? null;

  return {
    id: occ.id,
    slug: occ.slug,
    key: occ.slug,
    name: occ.title,
    title: occ.title,
    tagline: occ.subtitle,
    description: occ.description ?? occ.subtitle,
    coverImageUrl,
    heroImageUrl: occ.hero_image_url ?? coverImageUrl,
    themeBg: occ.palette_bg,
    themeInk: occ.palette_ink,
    themeAccent: occ.palette_accent,
    isDark: Boolean(occ.is_dark),
    badgeTag: occ.badge_tag,
    heroCutoutUrl: coverImageUrl ?? items[0]?.heroCutoutUrl ?? null,
    macroImageUrl: items[0]?.macroImageUrl ?? null,
    sortOrder: Number(occ.sort_order),
    isActive: occ.is_active !== false,
    spuIds: allLinkedProducts.map((p) => p.id),
    productSlugs: allLinkedProducts.map((p) => p.slug),
    featuredProducts,
    items,
    seoTitle: occ.seo_title ?? null,
    seoDescription: occ.seo_description ?? null,
    ogImageUrl: occ.og_image_url ?? coverImageUrl ?? null,
    ...(occ.updated_at ? { updatedAt: toIso(occ.updated_at) } : {}),
  };
}

export async function resolveProductRefsInDb(
  db: AtelierDbClient,
  spuIds?: string[],
  productSlugs?: string[],
): Promise<Array<{ id: string; slug: string }>> {
  const validIds = (spuIds ?? []).filter((id) => isValidUuid(id));
  const slugCandidates = [
    ...(productSlugs ?? []),
    ...(spuIds ?? []).filter((id) => !isValidUuid(id)),
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  if (validIds.length === 0 && slugCandidates.length === 0) {
    return [];
  }

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (validIds.length > 0) {
    params.push(validIds);
    clauses.push(`id = ANY($${params.length}::uuid[])`);
  }
  if (slugCandidates.length > 0) {
    params.push(slugCandidates);
    clauses.push(`slug = ANY($${params.length}::text[])`);
  }

  const res = await db.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM products WHERE ${clauses.join(' OR ')}`,
    params,
  );
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  const bySlug = new Map(res.rows.map((r) => [r.slug, r]));
  const ordered: Array<{ id: string; slug: string }> = [];
  const seen = new Set<string>();

  for (const ref of [...(spuIds ?? []), ...(productSlugs ?? [])]) {
    const found = byId.get(ref) ?? bySlug.get(ref);
    if (found && !seen.has(found.id)) {
      seen.add(found.id);
      ordered.push(found);
    }
  }
  return ordered;
}

export async function syncProductJsonTagSlugInDb(
  db: AtelierDbClient,
  column: 'occasion_slugs' | 'season_slugs',
  slug: string,
  linkedProductIds: string[],
): Promise<void> {
  const linkedSet = new Set(linkedProductIds);
  const rowsRes = await db.query<{ id: string; slugs: string[] | string }>(
    `SELECT id, ${column} AS slugs FROM products`,
  );
  const idsToUpdate: string[] = [];
  const slugsToUpdate: string[] = [];
  for (const row of rowsRes.rows) {
    const current = parseJsonField<string[]>(row.slugs, []);
    const hasSlug = current.includes(slug);
    const shouldHave = linkedSet.has(row.id);
    if (shouldHave && !hasSlug) {
      idsToUpdate.push(row.id);
      slugsToUpdate.push(JSON.stringify([...current, slug]));
    } else if (!shouldHave && hasSlug) {
      idsToUpdate.push(row.id);
      slugsToUpdate.push(JSON.stringify(current.filter((s) => s !== slug)));
    }
  }
  if (idsToUpdate.length > 0) {
    await db.query(
      `UPDATE products p
       SET ${column} = u.slugs::jsonb, updated_at = NOW()
       FROM unnest($1::uuid[], $2::text[]) AS u(id, slugs)
       WHERE p.id = u.id`,
      [idsToUpdate, slugsToUpdate],
    );
  }
}

export async function listOccasionsFromDb(params: {
  db: AtelierDbClient;
  activeOnly?: boolean;
  storefrontCopyrightValidSql: string;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  stripSensitiveProductFields: (p: ProductSpuDto) => ProductSpuDto;
}): Promise<OccasionViewDto[]> {
  const isActiveOnly = params.activeOnly === true;
  const whereOcc = isActiveOnly ? 'WHERE COALESCE(is_active, TRUE) = TRUE' : '';
  const productWhere = isActiveOnly
    ? `p.status = $1 AND ${params.storefrontCopyrightValidSql}`
    : `p.status <> 'ARCHIVED'`;
  const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
  const [products, occasionsRes, occItemsRes] = await Promise.all([
    params.loadProductsByWhere(productWhere, productParams, false),
    params.db.query<OccasionDbRow>(
      `SELECT * FROM occasion_lookbooks ${whereOcc} ORDER BY sort_order ASC, title ASC`,
    ),
    params.db.query<{ occasion_id: string; product_id: string; slot_label: string }>(
      'SELECT occasion_id, product_id, slot_label FROM occasion_lookbook_items ORDER BY sort_order ASC',
    ),
  ]);

  const cleanProducts = products.map(params.stripSensitiveProductFields);
  const productById = new Map(cleanProducts.map((p) => [p.id, p]));
  return occasionsRes.rows.map((occ) =>
    mapOccasionRow(occ, occItemsRes.rows, productById),
  );
}

export async function getOccasionByIdOrSlugFromDb(params: {
  db: AtelierDbClient;
  idOrSlug: string;
  activeOnly?: boolean;
  storefrontCopyrightValidSql: string;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  stripSensitiveProductFields: (p: ProductSpuDto) => ProductSpuDto;
}): Promise<OccasionViewDto> {
  const isUuid = isValidUuid(params.idOrSlug);
  const isActiveOnly = params.activeOnly === true;
  const productWhere = isActiveOnly
    ? `p.status = $1 AND ${params.storefrontCopyrightValidSql}`
    : `p.status <> 'ARCHIVED'`;
  const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
  const activeOccFilter = isActiveOnly ? ' AND COALESCE(is_active, TRUE) = TRUE' : '';
  const [products, occRes, occItemsRes] = await Promise.all([
    params.loadProductsByWhere(productWhere, productParams, false),
    params.db.query<OccasionDbRow>(
      `SELECT * FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'}${activeOccFilter} LIMIT 1`,
      [params.idOrSlug],
    ),
    params.db.query<{ occasion_id: string; product_id: string; slot_label: string }>(
      'SELECT occasion_id, product_id, slot_label FROM occasion_lookbook_items ORDER BY sort_order ASC',
    ),
  ]);
  const occ = occRes.rows[0];
  if (!occ) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Occasion "${params.idOrSlug}" not found`,
    });
  }
  const cleanProducts = products.map(params.stripSensitiveProductFields);
  const productById = new Map(cleanProducts.map((p) => [p.id, p]));
  return mapOccasionRow(occ, occItemsRes.rows, productById);
}

export async function createOccasionInDb(
  db: AtelierDbClient,
  input: CreateOccasionInput,
): Promise<string> {
  const slug = (
    input.slug?.trim() ||
    input.key?.trim() ||
    slugifyVietnamese(input.name)
  ).toLowerCase();
  if (!slug) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Occasion slug is required',
    });
  }

  const dup = await db.query<{ id: string }>(
    'SELECT id FROM occasion_lookbooks WHERE LOWER(slug) = LOWER($1)',
    [slug],
  );
  if (dup.rows.length > 0) {
    throw new ConflictException({
      code: ErrorCode.CONFLICT,
      message: `Occasion slug "${slug}" already exists`,
    });
  }

  const id = randomUUID();
  const coverImageUrl =
    input.coverImageUrl ?? input.heroImageUrl ?? input.heroCutoutUrl ?? null;
  const subtitle =
    input.tagline?.trim() || input.description?.trim() || input.name.trim();
  const linkedProducts = await resolveProductRefsInDb(
    db,
    input.spuIds,
    input.productSlugs,
  );

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO occasion_lookbooks (
         id, slug, title, subtitle, description, palette_bg, palette_ink, palette_accent,
         is_dark, badge_tag, hero_image_url, cover_image_url, sort_order, is_active,
         seo_title, seo_description, og_image_url, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14,
         $15, $16, $17, NOW()
       )`,
      [
        id,
        slug,
        input.name.trim(),
        subtitle,
        input.description ?? subtitle,
        input.themeBg ?? '#FBF7EF',
        input.themeInk ?? '#1C1410',
        input.themeAccent ?? '#B08A4A',
        Boolean(input.isDark ?? false),
        input.badgeTag ?? null,
        coverImageUrl,
        coverImageUrl,
        Number(input.sortOrder ?? 0),
        input.isActive ?? true,
        input.seoTitle ?? null,
        input.seoDescription ?? null,
        input.ogImageUrl ?? coverImageUrl,
      ],
    );

    if (linkedProducts.length > 0) {
      await tx.query(
        `INSERT INTO occasion_lookbook_items (id, occasion_id, product_id, slot_label, sort_order)
         SELECT u.id, $1::uuid, u.product_id, 'FEATURED', u.sort_order
         FROM unnest($2::uuid[], $3::uuid[], $4::int[]) AS u(id, product_id, sort_order)
         ON CONFLICT (occasion_id, product_id) DO NOTHING`,
        [
          id,
          linkedProducts.map(() => randomUUID()),
          linkedProducts.map((p) => p.id),
          linkedProducts.map((_, i) => i),
        ],
      );
    }
  });

  if (linkedProducts.length > 0) {
    await syncProductJsonTagSlugInDb(
      db,
      'occasion_slugs',
      slug,
      linkedProducts.map((p) => p.id),
    );
  }
  return id;
}

export async function updateOccasionInDb(
  db: AtelierDbClient,
  idOrSlug: string,
  input: UpdateOccasionInput,
): Promise<string> {
  const isUuid = isValidUuid(idOrSlug);
  const existingRes = await db.query<OccasionDbRow>(
    `SELECT * FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'} LIMIT 1`,
    [idOrSlug],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Occasion "${idOrSlug}" not found`,
    });
  }

  let nextSlug = existing.slug;
  const requestedSlug = (input.slug ?? input.key)?.trim().toLowerCase();
  if (requestedSlug && requestedSlug !== existing.slug.toLowerCase()) {
    const dup = await db.query<{ id: string }>(
      'SELECT id FROM occasion_lookbooks WHERE LOWER(slug) = LOWER($1) AND id <> $2',
      [requestedSlug, existing.id],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Occasion slug "${requestedSlug}" already exists`,
      });
    }
    nextSlug = requestedSlug;
  }

  const nextCover =
    input.coverImageUrl !== undefined
      ? input.coverImageUrl
      : input.heroImageUrl !== undefined
        ? input.heroImageUrl
        : input.heroCutoutUrl !== undefined
          ? input.heroCutoutUrl
          : (existing.cover_image_url ?? existing.hero_image_url);

  const hasLinksUpdate =
    input.spuIds !== undefined || input.productSlugs !== undefined;
  const linkedProducts = hasLinksUpdate
    ? await resolveProductRefsInDb(db, input.spuIds, input.productSlugs)
    : [];

  await db.transaction(async (tx) => {
    await tx.query(
      `UPDATE occasion_lookbooks SET
         slug = $2,
         title = $3,
         subtitle = $4,
         description = $5,
         palette_bg = $6,
         palette_ink = $7,
         palette_accent = $8,
         is_dark = $9,
         badge_tag = $10,
         hero_image_url = $11,
         cover_image_url = $12,
         sort_order = $13,
         is_active = $14,
         seo_title = $15,
         seo_description = $16,
         og_image_url = $17,
         updated_at = NOW()
       WHERE id = $1`,
      [
        existing.id,
        nextSlug,
        input.name !== undefined ? input.name.trim() : existing.title,
        input.tagline !== undefined ? input.tagline.trim() : existing.subtitle,
        input.description !== undefined
          ? input.description
          : (existing.description ?? existing.subtitle),
        input.themeBg ?? existing.palette_bg,
        input.themeInk ?? existing.palette_ink,
        input.themeAccent ?? existing.palette_accent,
        input.isDark !== undefined ? Boolean(input.isDark) : Boolean(existing.is_dark),
        input.badgeTag !== undefined ? input.badgeTag : existing.badge_tag,
        nextCover,
        nextCover,
        input.sortOrder !== undefined
          ? Number(input.sortOrder)
          : Number(existing.sort_order),
        input.isActive !== undefined
          ? Boolean(input.isActive)
          : existing.is_active !== false,
        input.seoTitle !== undefined ? input.seoTitle : (existing.seo_title ?? null),
        input.seoDescription !== undefined
          ? input.seoDescription
          : (existing.seo_description ?? null),
        input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.og_image_url ?? nextCover),
      ],
    );

    if (hasLinksUpdate) {
      await tx.query(
        'DELETE FROM occasion_lookbook_items WHERE occasion_id = $1',
        [existing.id],
      );
      if (linkedProducts.length > 0) {
        await tx.query(
          `INSERT INTO occasion_lookbook_items (id, occasion_id, product_id, slot_label, sort_order)
           SELECT u.id, $1::uuid, u.product_id, 'FEATURED', u.sort_order
           FROM unnest($2::uuid[], $3::uuid[], $4::int[]) AS u(id, product_id, sort_order)
           ON CONFLICT (occasion_id, product_id) DO NOTHING`,
          [
            existing.id,
            linkedProducts.map(() => randomUUID()),
            linkedProducts.map((p) => p.id),
            linkedProducts.map((_, i) => i),
          ],
        );
      }
    }
  });

  if (hasLinksUpdate) {
    await syncProductJsonTagSlugInDb(
      db,
      'occasion_slugs',
      nextSlug,
      linkedProducts.map((p) => p.id),
    );
  }

  return existing.id;
}

export async function deleteOccasionInDb(
  db: AtelierDbClient,
  idOrSlug: string,
): Promise<{ deleted: true; id: string; slug: string }> {
  const isUuid = isValidUuid(idOrSlug);
  const existingRes = await db.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'} LIMIT 1`,
    [idOrSlug],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Occasion "${idOrSlug}" not found`,
    });
  }

  await db.query('DELETE FROM occasion_lookbooks WHERE id = $1', [existing.id]);
  await syncProductJsonTagSlugInDb(db, 'occasion_slugs', existing.slug, []);
  return { deleted: true, id: existing.id, slug: existing.slug };
}

function normalizeInputSwatches(
  swatches?: SeasonSwatchEntry[],
  paletteJsonb?: SeasonSwatchEntry[] | Record<string, unknown>,
): SeasonSwatchEntry[] {
  if (Array.isArray(swatches)) {
    return swatches;
  }
  if (Array.isArray(paletteJsonb)) {
    return paletteJsonb;
  }
  if (paletteJsonb && typeof paletteJsonb === 'object') {
    return Object.entries(paletteJsonb)
      .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
      .map(([k, v]) => ({ name: k, hex: String(v).trim() }));
  }
  return [];
}

export async function listSeasonsFromDb(params: {
  db: AtelierDbClient;
  activeOnly?: boolean;
  storefrontCopyrightValidSql: string;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  stripSensitiveProductFields: (p: ProductSpuDto) => ProductSpuDto;
}): Promise<HydratedSeasonCollectionDto[]> {
  const isActiveOnly = params.activeOnly === true;
  const whereClause = isActiveOnly ? 'WHERE COALESCE(is_active, TRUE) = TRUE' : '';
  const productWhere = isActiveOnly
    ? `p.status = $1 AND ${params.storefrontCopyrightValidSql}`
    : `p.status <> 'ARCHIVED'`;
  const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
  const [products, seasonsRes] = await Promise.all([
    params.loadProductsByWhere(productWhere, productParams, false),
    params.db.query<SeasonDbRow>(
      `SELECT * FROM seasonal_collections ${whereClause} ORDER BY sort_order ASC, title ASC`,
    ),
  ]);

  const cleanProducts = products.map(params.stripSensitiveProductFields);
  return seasonsRes.rows.map((row) => hydrateSeasonCollectionDto(row, cleanProducts));
}

export async function getSeasonByIdOrSlugFromDb(params: {
  db: AtelierDbClient;
  idOrSlug: string;
  activeOnly?: boolean;
  storefrontCopyrightValidSql: string;
  loadProductsByWhere: (
    whereSql: string,
    whereParams: unknown[],
    includeCostFields: boolean,
  ) => Promise<ProductSpuDto[]>;
  stripSensitiveProductFields: (p: ProductSpuDto) => ProductSpuDto;
}): Promise<HydratedSeasonCollectionDto> {
  const isUuid = isValidUuid(params.idOrSlug);
  const isActiveOnly = params.activeOnly === true;
  const productWhere = isActiveOnly
    ? `p.status = $1 AND ${params.storefrontCopyrightValidSql}`
    : `p.status <> 'ARCHIVED'`;
  const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
  const activeSeasonFilter = isActiveOnly ? ' AND COALESCE(is_active, TRUE) = TRUE' : '';
  const [products, seasonsRes] = await Promise.all([
    params.loadProductsByWhere(productWhere, productParams, false),
    params.db.query<SeasonDbRow>(
      `SELECT * FROM seasonal_collections WHERE (${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'})${activeSeasonFilter} LIMIT 1`,
      [params.idOrSlug],
    ),
  ]);
  if (seasonsRes.rows.length === 0) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Season "${params.idOrSlug}" not found`,
    });
  }
  const cleanProducts = products.map(params.stripSensitiveProductFields);
  return hydrateSeasonCollectionDto(seasonsRes.rows[0]!, cleanProducts);
}

export async function createSeasonInDb(
  db: AtelierDbClient,
  input: CreateSeasonInput,
): Promise<string> {
  const slug = (
    input.slug?.trim() ||
    input.code?.trim() ||
    slugifyVietnamese(input.name)
  ).toLowerCase();
  if (!slug) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Season slug/code is required',
    });
  }

  const dup = await db.query<{ id: string }>(
    'SELECT id FROM seasonal_collections WHERE LOWER(slug) = LOWER($1)',
    [slug],
  );
  if (dup.rows.length > 0) {
    throw new ConflictException({
      code: ErrorCode.CONFLICT,
      message: `Season slug "${slug}" already exists`,
    });
  }

  const id = randomUUID();
  const swatches = normalizeInputSwatches(input.swatches, input.paletteJsonb);
  const paletteHex = input.paletteHex?.trim() || swatches[0]?.hex || '#B08A4A';
  const heroImageUrl = input.heroImageUrl ?? input.coverAssetUrl ?? null;
  const sortOrder = Number(input.seasonOrder ?? input.sortOrder ?? 0);
  const subtitle =
    input.subtitle?.trim() ||
    input.note?.trim() ||
    input.materialHeadline?.trim() ||
    input.name.trim();
  const linkedProducts = await resolveProductRefsInDb(
    db,
    input.spuIds,
    input.productSlugs,
  );
  const spuIds = linkedProducts.map((p) => p.id);
  const productSlugs = Array.from(
    new Set([...linkedProducts.map((p) => p.slug), ...(input.productSlugs ?? [])]),
  );

  await db.transaction(async (tx) => {
    if (input.isCurrent === true) {
      await tx.query('UPDATE seasonal_collections SET is_current = FALSE');
    }
    await tx.query(
      `INSERT INTO seasonal_collections (
         id, slug, code, months, title, season_tag, short_name, material_headline,
         subtitle, palette_hex, hero_image_url, swatches_jsonb, palette_jsonb,
         lookbook_meta_jsonb, spu_ids_jsonb, product_slugs_jsonb,
         is_current, is_active, sort_order,
         seo_title, seo_description, og_image_url, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12::jsonb, $13::jsonb,
         $14::jsonb, $15::jsonb, $16::jsonb,
         $17, $18, $19,
         $20, $21, $22, NOW()
       )`,
      [
        id,
        slug,
        input.code?.trim() || slug,
        input.months?.trim() || 'T1–T12',
        input.name.trim(),
        input.seasonTag?.trim() || input.shortName?.trim() || input.name.trim(),
        input.shortName?.trim() || input.name.trim(),
        input.materialHeadline?.trim() || subtitle,
        subtitle,
        paletteHex,
        heroImageUrl,
        JSON.stringify(swatches),
        JSON.stringify(swatches),
        JSON.stringify(input.lookbookMeta ?? {}),
        JSON.stringify(spuIds),
        JSON.stringify(productSlugs),
        Boolean(input.isCurrent ?? false),
        input.isActive ?? true,
        sortOrder,
        input.seoTitle ?? null,
        input.seoDescription ?? null,
        input.ogImageUrl ?? heroImageUrl,
      ],
    );
  });

  if (spuIds.length > 0) {
    await syncProductJsonTagSlugInDb(db, 'season_slugs', slug, spuIds);
  }
  return id;
}

export async function updateSeasonInDb(
  db: AtelierDbClient,
  idOrSlug: string,
  input: UpdateSeasonInput,
): Promise<string> {
  const isUuid = isValidUuid(idOrSlug);
  const existingRes = await db.query<SeasonDbRow>(
    `SELECT * FROM seasonal_collections WHERE ${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'} LIMIT 1`,
    [idOrSlug],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Season "${idOrSlug}" not found`,
    });
  }

  let nextSlug = existing.slug;
  if (input.slug && input.slug.trim().toLowerCase() !== existing.slug.toLowerCase()) {
    const candidate = input.slug.trim().toLowerCase();
    const dup = await db.query<{ id: string }>(
      'SELECT id FROM seasonal_collections WHERE LOWER(slug) = LOWER($1) AND id <> $2',
      [candidate, existing.id],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Season slug "${candidate}" already exists`,
      });
    }
    nextSlug = candidate;
  }

  const hasSwatchUpdate =
    input.swatches !== undefined || input.paletteJsonb !== undefined;
  const nextSwatches = hasSwatchUpdate
    ? normalizeInputSwatches(input.swatches, input.paletteJsonb)
    : parseJsonField<SeasonSwatchEntry[]>(
        existing.swatches_jsonb as SeasonSwatchEntry[] | string | null | undefined,
        [],
      );

  const hasLinksUpdate =
    input.spuIds !== undefined || input.productSlugs !== undefined;
  const linkedProducts = hasLinksUpdate
    ? await resolveProductRefsInDb(db, input.spuIds, input.productSlugs)
    : [];
  const nextSpuIds = hasLinksUpdate
    ? linkedProducts.map((p) => p.id)
    : parseJsonField<string[]>(
        existing.spu_ids_jsonb as string[] | string | null | undefined,
        [],
      );
  const nextProductSlugs = hasLinksUpdate
    ? Array.from(
        new Set([...linkedProducts.map((p) => p.slug), ...(input.productSlugs ?? [])]),
      )
    : parseJsonField<string[]>(
        existing.product_slugs_jsonb as string[] | string | null | undefined,
        [],
      );

  const nextHero =
    input.heroImageUrl !== undefined
      ? input.heroImageUrl
      : input.coverAssetUrl !== undefined
        ? input.coverAssetUrl
        : existing.hero_image_url;
  const nextOrder =
    input.seasonOrder !== undefined
      ? Number(input.seasonOrder)
      : input.sortOrder !== undefined
        ? Number(input.sortOrder)
        : Number(existing.sort_order);
  const nextSubtitle =
    input.subtitle !== undefined
      ? input.subtitle
      : input.note !== undefined
        ? input.note
        : existing.subtitle;
  const nextLookbookMeta =
    input.lookbookMeta !== undefined
      ? (input.lookbookMeta ?? {})
      : parseJsonField<Record<string, unknown>>(
          existing.lookbook_meta_jsonb as Record<string, unknown> | string | null | undefined,
          {},
        );

  await db.transaction(async (tx) => {
    if (input.isCurrent === true) {
      await tx.query(
        'UPDATE seasonal_collections SET is_current = FALSE WHERE id <> $1',
        [existing.id],
      );
    }
    await tx.query(
      `UPDATE seasonal_collections SET
         slug = $2,
         code = $3,
         months = $4,
         title = $5,
         season_tag = $6,
         short_name = $7,
         material_headline = $8,
         subtitle = $9,
         palette_hex = $10,
         hero_image_url = $11,
         swatches_jsonb = $12::jsonb,
         palette_jsonb = $13::jsonb,
         lookbook_meta_jsonb = $14::jsonb,
         spu_ids_jsonb = $15::jsonb,
         product_slugs_jsonb = $16::jsonb,
         is_current = $17,
         is_active = $18,
         sort_order = $19,
         seo_title = $20,
         seo_description = $21,
         og_image_url = $22,
         updated_at = NOW()
       WHERE id = $1`,
      [
        existing.id,
        nextSlug,
        input.code?.trim() || existing.code || nextSlug,
        input.months?.trim() || existing.months,
        input.name?.trim() || existing.title,
        input.seasonTag?.trim() || existing.season_tag || existing.title,
        input.shortName !== undefined
          ? input.shortName.trim()
          : (existing.short_name ?? existing.title),
        input.materialHeadline !== undefined
          ? input.materialHeadline.trim()
          : (existing.material_headline ?? nextSubtitle),
        nextSubtitle,
        input.paletteHex?.trim() ||
          nextSwatches[0]?.hex ||
          existing.palette_hex ||
          '#B08A4A',
        nextHero,
        JSON.stringify(nextSwatches),
        JSON.stringify(nextSwatches),
        JSON.stringify(nextLookbookMeta),
        JSON.stringify(nextSpuIds),
        JSON.stringify(nextProductSlugs),
        input.isCurrent !== undefined
          ? Boolean(input.isCurrent)
          : Boolean(existing.is_current),
        input.isActive !== undefined
          ? Boolean(input.isActive)
          : existing.is_active !== false,
        nextOrder,
        input.seoTitle !== undefined ? input.seoTitle : (existing.seo_title ?? null),
        input.seoDescription !== undefined
          ? input.seoDescription
          : (existing.seo_description ?? null),
        input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.og_image_url ?? nextHero),
      ],
    );
  });

  if (hasLinksUpdate) {
    await syncProductJsonTagSlugInDb(db, 'season_slugs', nextSlug, nextSpuIds);
  }
  return existing.id;
}

export async function deleteSeasonInDb(
  db: AtelierDbClient,
  idOrSlug: string,
): Promise<{ deleted: true; id: string; slug: string }> {
  const isUuid = isValidUuid(idOrSlug);
  const existingRes = await db.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM seasonal_collections WHERE ${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'} LIMIT 1`,
    [idOrSlug],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Season "${idOrSlug}" not found`,
    });
  }

  await db.query('DELETE FROM seasonal_collections WHERE id = $1', [existing.id]);
  await syncProductJsonTagSlugInDb(db, 'season_slugs', existing.slug, []);
  return { deleted: true, id: existing.id, slug: existing.slug };
}

export function mapLookbookSessionRow(
  row: LookbookSessionRow,
  minioBucketPublic: string,
): LookbookStudioSessionView {
  const normalizedStatus: 'GENERATED' | 'ATTACHED' =
    row.status === 'ATTACHED' ? 'ATTACHED' : 'GENERATED';
  const createdAtIso = toIso(row.created_at);
  return {
    id: row.id,
    productId: row.product_id,
    variantId: row.variant_id,
    virtualModelCode: row.virtual_model_code,
    scenePrompt: row.scene_prompt,
    sourceGarmentUrl: row.source_garment_url,
    resultUrl: row.result_url,
    bucket: minioBucketPublic,
    objectKey: row.object_key,
    providerUsed: row.provider_used,
    width: 960,
    height: 1280,
    status: normalizedStatus,
    approvedForGallery: normalizedStatus === 'ATTACHED',
    attachedAt: row.attached_at ? toIso(row.attached_at) : null,
    createdByUserId: row.created_by,
    createdAt: createdAtIso,
    completedAt: createdAtIso,
  };
}

export async function generateLookbookStudioSession(params: {
  db: AtelierDbClient;
  product: ProductSpuDto;
  input: {
    variantId?: string | null;
    virtualModelCode: VirtualModelCode;
    scenePrompt: string;
  };
  aiTryOnServiceUrl: string;
  minioBucketPublic: string;
  createdBy?: string;
  correlationId?: string;
  traceparent?: string;
}): Promise<LookbookStudioSessionView> {
  const { product, input } = params;
  let targetVariant: ProductVariantDto | undefined;
  if (input.variantId) {
    targetVariant = product.variants.find((v) => v.id === input.variantId);
    if (!targetVariant) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Variant "${input.variantId}" does not belong to product "${product.id}"`,
      });
    }
  } else {
    targetVariant = product.variants[0];
  }

  const sourceGarmentUrl =
    targetVariant?.tryonFlatPreviewUrl ??
    product.tryonFlatAssetUrl ??
    targetVariant?.lookbookMainUrl ??
    null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  let generated: {
    lookbookId?: string;
    resultUrl: string;
    objectKey: string;
    providerUsed: string;
    width?: number;
    height?: number;
  };

  try {
    const response = await fetch(
      `${params.aiTryOnServiceUrl}/v1/tryon/lookbook-generate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(params.correlationId ? { 'X-Correlation-Id': params.correlationId } : {}),
          [TRACEPARENT_HEADER]: createChildTraceparent(params.traceparent),
        },
        body: JSON.stringify({
          productId: product.id,
          variantId: targetVariant?.id ?? null,
          garmentImageUrl: sourceGarmentUrl,
          virtualModelCode: input.virtualModelCode,
          scenePrompt: input.scenePrompt,
          productName: product.name,
        }),
        signal: controller.signal,
      },
    );

    const rawJson = (await response.json().catch(() => null)) as
      | {
          success?: boolean;
          data?: Record<string, unknown>;
          error?: { code?: string; message?: string };
        }
      | null;

    if (!response.ok || !rawJson) {
      const errMsg =
        rawJson?.error?.message ??
        `AI Try-On Lookbook generator returned HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500) {
        throw new BadRequestException({
          code: rawJson?.error?.code ?? ErrorCode.VALIDATION_ERROR,
          message: errMsg,
        });
      }
      throw new BadGatewayException({
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
        message: errMsg,
      });
    }

    const payload = (rawJson.data ?? rawJson) as Record<string, unknown>;
    const resultUrl = typeof payload.resultUrl === 'string' ? payload.resultUrl : '';
    const objectKey = typeof payload.objectKey === 'string' ? payload.objectKey : '';
    const providerUsed =
      typeof payload.providerUsed === 'string' ? payload.providerUsed : 'MOCK';

    if (!resultUrl || !objectKey) {
      throw new BadGatewayException({
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
        message: 'AI Lookbook generator returned incomplete asset metadata',
      });
    }

    generated = {
      lookbookId:
        typeof payload.lookbookId === 'string' && isValidUuid(payload.lookbookId)
          ? payload.lookbookId
          : undefined,
      resultUrl,
      objectKey,
      providerUsed,
      width: typeof payload.width === 'number' ? payload.width : 960,
      height: typeof payload.height === 'number' ? payload.height : 1280,
    };
  } catch (error) {
    if (
      error instanceof BadRequestException ||
      error instanceof BadGatewayException ||
      error instanceof NotFoundException
    ) {
      throw error;
    }
    throw new BadGatewayException({
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      message: `Failed to reach AI Lookbook service: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  } finally {
    clearTimeout(timer);
  }

  const sessionId = generated.lookbookId ?? randomUUID();
  const inserted = await params.db.query<LookbookSessionRow>(
    `INSERT INTO lookbook_studio_sessions (
       id, product_id, variant_id, virtual_model_code, scene_prompt,
       source_garment_url, result_url, object_key, provider_used,
       status, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'GENERATED', $10)
     RETURNING id, product_id, variant_id, virtual_model_code, scene_prompt,
               source_garment_url, result_url, object_key, provider_used,
               status, attached_at, created_by, created_at`,
    [
      sessionId,
      product.id,
      targetVariant?.id ?? null,
      input.virtualModelCode,
      input.scenePrompt,
      sourceGarmentUrl,
      generated.resultUrl,
      generated.objectKey,
      generated.providerUsed,
      params.createdBy?.slice(0, 64) ?? null,
    ],
  );

  const mapped = mapLookbookSessionRow(inserted.rows[0]!, params.minioBucketPublic);
  mapped.width = generated.width ?? 960;
  mapped.height = generated.height ?? 1280;
  return mapped;
}

export async function attachLookbookStudioSessionInDb(params: {
  db: AtelierDbClient;
  product: ProductSpuDto;
  sessionId: string;
  minioBucketPublic: string;
}): Promise<{
  session: LookbookStudioSessionView;
  attachedImageUrl: string;
}> {
  if (!isValidUuid(params.sessionId)) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Lookbook session "${params.sessionId}" not found`,
    });
  }

  const existingRes = await params.db.query<LookbookSessionRow>(
    `SELECT id, product_id, variant_id, virtual_model_code, scene_prompt,
            source_garment_url, result_url, object_key, provider_used,
            status, attached_at, created_by, created_at
     FROM lookbook_studio_sessions
     WHERE id = $1 AND product_id = $2`,
    [params.sessionId, params.product.id],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Lookbook session "${params.sessionId}" not found for product "${params.product.id}"`,
    });
  }

  const targetVariantId =
    existing.variant_id ?? params.product.variants[0]?.id ?? null;

  const updatedSessionRes = await params.db.transaction(async (tx) => {
    const updated = await tx.query<LookbookSessionRow>(
      `UPDATE lookbook_studio_sessions
       SET status = 'ATTACHED',
           attached_at = NOW()
       WHERE id = $1
       RETURNING id, product_id, variant_id, virtual_model_code, scene_prompt,
                 source_garment_url, result_url, object_key, provider_used,
                 status, attached_at, created_by, created_at`,
      [existing.id],
    );

    if (targetVariantId) {
      await tx.query(
        `UPDATE product_variants
         SET lookbook_main_url = $2
         WHERE id = $1`,
        [targetVariantId, existing.result_url],
      );
    }

    const existingMedia = await tx.query<{ id: string }>(
      `SELECT id FROM product_media
       WHERE product_id = $1 AND source_session_id = $2
       LIMIT 1`,
      [params.product.id, existing.id],
    );

    if (existingMedia.rows.length > 0) {
      await tx.query(
        `UPDATE product_media
         SET variant_id = $2,
             media_type = 'LOOKBOOK',
             url = $3,
             object_key = $4
         WHERE id = $1`,
        [
          existingMedia.rows[0]!.id,
          targetVariantId,
          existing.result_url,
          existing.object_key,
        ],
      );
    } else {
      await tx.query(
        `INSERT INTO product_media (
           id, product_id, variant_id, media_type, url, object_key,
           source_session_id, sort_order
         ) VALUES ($1, $2, $3, 'LOOKBOOK', $4, $5, $6, 0)`,
        [
          randomUUID(),
          params.product.id,
          targetVariantId,
          existing.result_url,
          existing.object_key,
          existing.id,
        ],
      );
    }

    await tx.query(
      'UPDATE products SET updated_at = NOW() WHERE id = $1',
      [params.product.id],
    );

    return updated;
  });

  return {
    session: mapLookbookSessionRow(
      updatedSessionRes.rows[0]!,
      params.minioBucketPublic,
    ),
    attachedImageUrl: existing.result_url,
  };
}
