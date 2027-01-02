import {
  Controller,
  Get,
  HttpStatus,
  Inject,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  asRecord,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  PERSONALIZED_SIGNAL_LABELS_VI,
  PersonalizedRecommendationsQuerySchema,
  PersonalizedRecommendationsResponseSchema,
  PersonalizedSignalTag,
  type JwtAccessPayload,
  type PersonalizedRecommendationItem,
  type PersonalizedRecommendationsResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import { JwtVerifierService } from '../security/jwt-verifier.service';

const PRIVILEGED_SPOOFABLE_HEADERS = [
  'x-user-id',
  'x-user-roles',
  'x-actor-roles',
  'x-actor-id',
  'x-supplier-id',
  'x-internal-secret',
  'x-user-email',
  'x-user-name',
  'x-loyalty-tier',
  'x-mfa-verified',
] as const;

const ACTIVE_PRODUCT_STATUSES: ReadonlySet<string> = new Set([
  'ACTIVE',
  'PUBLISHED',
  'AVAILABLE',
  'LIVE',
]);

const VIP_LOYALTY_OR_RFM_TIERS: ReadonlySet<string> = new Set([
  'GOLD',
  'PLATINUM',
  'DIAMOND',
  'VIP',
  'CHAMPIONS',
  'LOYAL_CUSTOMERS',
  'POTENTIAL_LOYALIST',
]);

const FASHION_INTENT_KEYWORDS: readonly string[] = [
  'áo thun',
  'ao thun',
  'polo',
  'henley',
  'tank top',
  'cool touch',
  'sơ mi',
  'so mi',
  'oxford',
  'áo khoác',
  'ao khoac',
  'blazer',
  'quần jeans',
  'quan jeans',
  'jeans',
  'selvedge',
  'quần dài',
  'quan dai',
  'quần tây',
  'quan tay',
  'chinos',
  'kaki',
  'quần short',
  'quan short',
  'cargo',
  'giày',
  'giay',
  'loafer',
  'sneaker',
  'dép',
  'dep',
  'nước hoa',
  'nuoc hoa',
  'edp',
  'balo',
  'túi đeo',
  'ví da',
  'thắt lưng',
  'nón',
  'tất',
  'vớ',
  'boxer',
  'công sở',
  'cong so',
];


function extractList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rec = asRecord(body);
  if (!rec) return [];
  const root = rec.data !== undefined ? rec.data : rec;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rootObj = asRecord(root);
  if (rootObj) {
    const candidate =
      rootObj.items ??
      rootObj.products ??
      rootObj.sessions ??
      rootObj.signals ??
      rootObj.flashSales ??
      rootObj.events;
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> =>
        Boolean(asRecord(item)),
      );
    }
  }
  return [];
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  if (rec.data !== undefined) {
    return asRecord(rec.data);
  }
  return rec;
}

function toNonNegInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

function extractCookieValue(req: Request, names: readonly string[]): string | null {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return null;
  const wanted = new Set(names);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!wanted.has(name)) continue;
    try {
      const val = decodeURIComponent(part.slice(idx + 1).trim()).trim();
      if (val.length > 0) return val;
    } catch {
      const rawVal = part.slice(idx + 1).trim();
      if (rawVal.length > 0) return rawVal;
    }
  }
  return null;
}

function normalizeSizeToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  return cleaned.length > 0 && cleaned.length <= 16 ? cleaned : null;
}

function isActiveProduct(rec: Record<string, unknown>): boolean {
  if (rec.isActive === false || rec.is_active === false) return false;
  if (rec.deletedAt || rec.deleted_at || rec.archivedAt || rec.archived_at) return false;
  const rawStatus = rec.status ?? rec.productStatus ?? rec.publishStatus;
  if (typeof rawStatus === 'string' && rawStatus.trim().length > 0) {
    return ACTIVE_PRODUCT_STATUSES.has(rawStatus.trim().toUpperCase());
  }
  return true;
}

function extractPrimaryImageUrl(rec: Record<string, unknown>): string | null {
  const direct =
    rec.primaryImageUrl ??
    rec.heroImageUrl ??
    rec.imageUrl ??
    rec.image_url ??
    rec.thumbnailUrl ??
    rec.imageLink ??
    rec.ogImageUrl ??
    rec.tryonFlatAssetUrl;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const media = Array.isArray(rec.media)
    ? rec.media
    : Array.isArray(rec.images)
      ? rec.images
      : Array.isArray(rec.galleryImages)
        ? rec.galleryImages
        : null;
  if (media && media.length > 0) {
    const first = media[0];
    if (typeof first === 'string' && first.trim()) return first.trim();
    const firstObj = asRecord(first);
    const url = firstObj?.url ?? firstObj?.publicUrl ?? firstObj?.imageUrl;
    if (typeof url === 'string' && url.trim()) return url.trim();
  }
  if (Array.isArray(rec.variants)) {
    for (const rawVar of rec.variants) {
      const v = asRecord(rawVar);
      if (!v) continue;
      const variantImg =
        v.lookbookMainUrl ??
        v.rackFrontUrl ??
        v.tryonFlatPreviewUrl ??
        v.imageUrl ??
        v.studioLayerUrl;
      if (typeof variantImg === 'string' && variantImg.trim()) {
        return variantImg.trim();
      }
    }
  }
  return null;
}

function parseExcludeIds(
  excludeProductId: string | undefined,
  excludeProductIds: string | string[] | undefined,
): Set<string> {
  const set = new Set<string>();
  if (excludeProductId) {
    set.add(excludeProductId.trim());
  }
  if (typeof excludeProductIds === 'string') {
    for (const part of excludeProductIds.split(',')) {
      const trimmed = part.trim();
      if (trimmed) set.add(trimmed);
    }
  } else if (Array.isArray(excludeProductIds)) {
    for (const entry of excludeProductIds) {
      for (const part of entry.split(',')) {
        const trimmed = part.trim();
        if (trimmed) set.add(trimmed);
      }
    }
  }
  return set;
}

interface NormalizedCandidateProduct {
  productId: string;
  slug: string;
  name: string;
  searchText: string;
  categorySlug: string | null;
  categoryName: string | null;
  primaryImageUrl: string | null;
  priceVnd: number;
  originalPriceVnd: number | null;
  isTryonEnabled: boolean;
  defaultSkuId: string | null;
  skuIds: string[];
  sizeStockMap: Map<string, { skuId: string; availableQty: number }>;
}

// ============================================================================
// Stage 9B Storefront Multi-Signal Personalized Recommendations (Zero-PII)
//   GET /bff/v1/storefront/recommendations/personalized
//   Signals:
//     (1) Zero-PII tryon_demand_events (ai-tryon) — strictly anonymized signals only (zero private try-on photos)
//     (2) Customer/Guest body profile preferred size (in-stock size match)
//     (3) Storefront chat_sessions intents/products (mcp-copilot)
//     (4) customer_wishlists (auth-customer)
//     (5) customer_rfm_snapshots / loyalty tier (auth-customer)
//     (6) Active catalog products + Flash Sale + seasonal Try-On trending fallback
// ============================================================================

@Controller('bff/v1/storefront/recommendations')
export class StorefrontStage9bRecoController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {}

  @Get('personalized')
  async getPersonalizedRecommendations(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsedQuery = PersonalizedRecommendationsQuerySchema.safeParse(query);
    if (!parsedQuery.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số gợi ý cá nhân hóa không hợp lệ.',
          { issues: parsedQuery.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { surface, excludeProductId, excludeProductIds, preferredSize, limit } =
      parsedQuery.data;
    const excludedIds = parseExcludeIds(excludeProductId, excludeProductIds);

    // Strip any spoofable privileged headers before resolving optional JWT identity
    for (const h of PRIVILEGED_SPOOFABLE_HEADERS) {
      delete req.headers[h];
    }
    const user: JwtAccessPayload | null = await this.jwtVerifier.verifyRequestOptional(req);

    const rawGuestHeader = req.headers['x-guest-session-id'];
    const guestSessionId =
      (Array.isArray(rawGuestHeader) ? rawGuestHeader[0] : rawGuestHeader)?.trim() ||
      extractCookieValue(req, ['atelier_guest_session_id', 'guest_session_id']) ||
      undefined;

    const internalHeaders: Record<string, string | undefined> = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
      ...(user
        ? {
            'x-user-id': user.sub,
            'x-user-email': user.email,
            'x-actor-roles': user.roles.join(','),
            'x-loyalty-tier': user.loyaltyTier,
          }
        : {}),
      ...(guestSessionId ? { 'x-guest-session-id': guestSessionId } : {}),
    };

    const safeGet = async (url: string, forwardReq?: Request, timeoutMs = 3_500) => {
      try {
        const result = await this.proxy.request({
          method: 'GET',
          url,
          req: forwardReq,
          correlationId,
          timeoutMs,
          extraHeaders: internalHeaders,
        });
        return result.ok ? result.body : null;
      } catch {
        return null;
      }
    };

    // Concurrent Zero-PII multi-signal fetch across microservices
    const [
      catalogBody,
      flashSalesBody,
      tryonSignalsBody,
      tryonSummaryBody,
      bodyProfileBody,
      wishlistBody,
      loyaltyBody,
      chatSessionsBody,
    ] = await Promise.all([
      safeGet(`${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products?limit=60`, undefined, 4_500),
      safeGet(`${this.config.paymentPromoServiceUrl}/v1/flash-sales/active`),
      // Strictly Zero-PII tryon_demand_events table ONLY (NEVER private try-on photos!)
      safeGet(`${this.config.aiTryonServiceUrl}/v1/tryon/signals?limit=100`),
      safeGet(`${this.config.aiTryonServiceUrl}/v1/tryon/demand-summary?periodDays=14&limit=30`),
      user
        ? safeGet(`${this.config.upstreams.authCustomerUrl}/v1/customers/me/body-profile`, req)
        : Promise.resolve(null),
      user
        ? safeGet(
            `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/wishlist`,
            req,
          )
        : Promise.resolve(null),
      user
        ? safeGet(
            `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/loyalty`,
            req,
          )
        : Promise.resolve(null),
      user || guestSessionId
        ? safeGet(
            `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions?limit=5${
              user ? `&userId=${encodeURIComponent(user.sub)}` : ''
            }${guestSessionId ? `&guestSessionId=${encodeURIComponent(guestSessionId)}` : ''}`,
          )
        : Promise.resolve(null),
    ]);

    // 1. Resolve effective preferred size (explicit query param -> customer body profile)
    const bodyProfileObj = extractDataObject(bodyProfileBody);
    const resolvedPreferredSize =
      normalizeSizeToken(preferredSize) ??
      normalizeSizeToken(
        bodyProfileObj?.recommendedSize ??
          bodyProfileObj?.preferredSize ??
          bodyProfileObj?.sizeCode,
      );

    // 2. Parse active Flash Sale overlay by productId / skuId (handles both flat rows & event.items[] from payment-promo)
    const flashByProductId = new Map<string, { flashPriceVnd: number; discountPct: number | null }>();
    const registerFlashEntry = (item: Record<string, unknown>): void => {
      const remainingQuota = item.remainingQuota ?? item.remaining_quota;
      if (typeof remainingQuota === 'number' && remainingQuota <= 0) {
        return;
      }
      const pid = String(item.productId ?? item.product_id ?? '').trim();
      const flashPrice = toNonNegInt(
        item.flashPriceVnd ?? item.flash_price_vnd ?? item.salePriceVnd ?? 0,
      );
      if (!pid || flashPrice <= 0) return;
      const rawDiscount = Number(item.discountPct ?? item.discount_pct);
      const origPrice = toNonNegInt(item.originalPriceVnd ?? item.original_price_vnd ?? 0);
      const computedDiscount =
        Number.isFinite(rawDiscount) && rawDiscount >= 0
          ? rawDiscount
          : origPrice > flashPrice
            ? Math.round(((origPrice - flashPrice) / origPrice) * 100)
            : null;
      const existing = flashByProductId.get(pid);
      if (!existing || flashPrice < existing.flashPriceVnd) {
        flashByProductId.set(pid, {
          flashPriceVnd: flashPrice,
          discountPct: computedDiscount,
        });
      }
    };

    for (const fs of extractList(flashSalesBody)) {
      if (Array.isArray(fs.items) && fs.items.length > 0) {
        for (const rawItem of fs.items) {
          const itemRec = asRecord(rawItem);
          if (itemRec) registerFlashEntry(itemRec);
        }
      } else {
        registerFlashEntry(fs);
      }
    }

    // 3. Parse Zero-PII Try-On Demand Signals (personal + global trending)
    const userTryonProductCounts = new Map<string, number>();
    const globalTryonTrendingCounts = new Map<string, number>();

    for (const ev of extractList(tryonSignalsBody)) {
      const pid = String(ev.productId ?? ev.product_id ?? '').trim();
      if (!pid) continue;
      globalTryonTrendingCounts.set(pid, (globalTryonTrendingCounts.get(pid) ?? 0) + 1);

      const evUserId = typeof ev.userId === 'string' ? ev.userId.trim() : '';
      const evSessionId = typeof ev.sessionId === 'string' ? ev.sessionId.trim() : '';
      const matchesCaller =
        (user && evUserId && evUserId === user.sub) ||
        (guestSessionId && evSessionId && evSessionId === guestSessionId);
      if (matchesCaller) {
        userTryonProductCounts.set(pid, (userTryonProductCounts.get(pid) ?? 0) + 1);
      }
    }

    for (const sum of extractList(tryonSummaryBody)) {
      const pid = String(sum.productId ?? sum.product_id ?? '').trim();
      if (!pid) continue;
      const sessions = toNonNegInt(sum.tryOnSessions ?? sum.tryonCount7d ?? 1);
      globalTryonTrendingCounts.set(
        pid,
        Math.max(globalTryonTrendingCounts.get(pid) ?? 0, sessions),
      );
    }

    // 4. Parse Wishlist product IDs
    const wishlistedProductIds = new Set<string>();
    for (const w of extractList(wishlistBody)) {
      const pid = String(w.productId ?? w.product_id ?? '').trim();
      if (pid) wishlistedProductIds.add(pid);
    }

    // 5. Parse RFM Segment & Loyalty Tier
    const loyaltyObj = extractDataObject(loyaltyBody);
    const rfmSegmentRaw =
      typeof loyaltyObj?.rfmSegment === 'string' && loyaltyObj.rfmSegment.trim()
        ? loyaltyObj.rfmSegment.trim().toUpperCase()
        : typeof loyaltyObj?.segment === 'string' && loyaltyObj.segment.trim()
          ? loyaltyObj.segment.trim().toUpperCase()
          : typeof loyaltyObj?.tier === 'string' && loyaltyObj.tier.trim()
            ? loyaltyObj.tier.trim().toUpperCase()
            : user?.loyaltyTier
              ? String(user.loyaltyTier).trim().toUpperCase()
              : null;
    const isVipRfmSegment = Boolean(rfmSegmentRaw && VIP_LOYALTY_OR_RFM_TIERS.has(rfmSegmentRaw));

    // 6. Parse Storefront Chat Session intents & referenced product IDs (Zero-PII)
    const chatIntentTokens = new Set<string>();
    const chatReferencedProductIds = new Set<string>();
    for (const sess of extractList(chatSessionsBody)) {
      const textParts: string[] = [];
      if (typeof sess.title === 'string') textParts.push(sess.title);
      if (typeof sess.lastMessagePreview === 'string') textParts.push(sess.lastMessagePreview);
      if (typeof sess.lastUserMessage === 'string') textParts.push(sess.lastUserMessage);
      const ctx = asRecord(sess.context ?? sess.contextJsonb ?? sess.metadata);
      if (ctx) {
        if (typeof ctx.intent === 'string') textParts.push(ctx.intent);
        if (typeof ctx.categorySlug === 'string') textParts.push(ctx.categorySlug);
        if (typeof ctx.productId === 'string' && ctx.productId.trim()) {
          chatReferencedProductIds.add(ctx.productId.trim());
        }
        if (Array.isArray(ctx.productIds)) {
          for (const pid of ctx.productIds) {
            if (typeof pid === 'string' && pid.trim()) {
              chatReferencedProductIds.add(pid.trim());
            }
          }
        }
      }
      const combinedLower = textParts.join(' ').toLowerCase();
      for (const kw of FASHION_INTENT_KEYWORDS) {
        if (combinedLower.includes(kw)) {
          chatIntentTokens.add(kw);
        }
      }
    }

    // 7. Normalize Live Active Catalog Products (Layer-5 stripped first!)
    const rawCatalogProducts = extractList(catalogBody).map((p) =>
      stripStorefrontSensitiveFields(p),
    );
    const candidates: NormalizedCandidateProduct[] = [];
    const allSkuIdsForStock: string[] = [];

    for (const prod of rawCatalogProducts) {
      if (!isActiveProduct(prod)) continue;
      const productId = String(prod.id ?? prod.productId ?? '').trim();
      const slug = String(prod.slug ?? prod.productSlug ?? productId).trim();
      const name = String(prod.name ?? prod.title ?? '').trim();
      if (!productId || !slug || !name) continue;
      if (excludedIds.has(productId) || excludedIds.has(slug)) continue;

      const categoryObj = asRecord(prod.category);
      const categorySlug =
        typeof prod.categorySlug === 'string'
          ? prod.categorySlug.trim()
          : typeof categoryObj?.slug === 'string'
            ? categoryObj.slug.trim()
            : null;
      const categoryName =
        typeof prod.categoryName === 'string'
          ? prod.categoryName.trim()
          : typeof categoryObj?.name === 'string'
            ? categoryObj.name.trim()
            : null;

      let priceVnd = toNonNegInt(
        prod.salePriceVnd ?? prod.priceVnd ?? prod.basePriceVnd ?? prod.minPriceVnd ?? 0,
      );
      let regularPrice = toNonNegInt(
        prod.originalPriceVnd ?? prod.basePriceVnd ?? prod.priceVnd ?? priceVnd,
      );

      const sizeStockMap = new Map<string, { skuId: string; availableQty: number }>();
      const skuIds: string[] = [];
      let defaultSkuId: string | null =
        typeof prod.defaultSkuId === 'string' ? prod.defaultSkuId.trim() : null;

      const registerSkuEntry = (entry: Record<string, unknown>): void => {
        const sid = String(entry.skuId ?? entry.id ?? '').trim();
        if (sid) {
          skuIds.push(sid);
          allSkuIdsForStock.push(sid);
          if (!defaultSkuId) defaultSkuId = sid;
        }
        const entrySale = toNonNegInt(
          entry.salePriceVnd ?? entry.priceVnd ?? entry.basePriceVnd ?? 0,
        );
        const entryBase = toNonNegInt(
          entry.basePriceVnd ?? entry.originalPriceVnd ?? entrySale,
        );
        if (entrySale > 0 && (priceVnd === 0 || entrySale < priceVnd)) {
          priceVnd = entrySale;
        }
        if (entryBase > regularPrice) {
          regularPrice = entryBase;
        }
        const sz = normalizeSizeToken(entry.sizeCode ?? entry.size);
        const qty = toNonNegInt(
          entry.availableQty ??
            entry.stockQty ??
            entry.quantityAvailable ??
            (entry.inStock === false ? 0 : 1),
          1,
        );
        if (sz) {
          const prev = sizeStockMap.get(sz);
          if (!prev || qty > prev.availableQty) {
            sizeStockMap.set(sz, { skuId: sid || productId, availableQty: qty });
          }
        }
      };

      const rawVariants = Array.isArray(prod.variants)
        ? prod.variants
        : Array.isArray(prod.skus)
          ? prod.skus
          : [];
      for (const rawVar of rawVariants) {
        const v = asRecord(rawVar);
        if (!v) continue;
        // Support canonical ProductSpuDto (variants[].skus[]) as well as flat variant/SKU arrays
        if (Array.isArray(v.skus) && v.skus.length > 0) {
          for (const rawSku of v.skus) {
            const skuObj = asRecord(rawSku);
            if (skuObj) {
              registerSkuEntry(skuObj);
            }
          }
        } else {
          registerSkuEntry(v);
        }
      }

      const originalPriceVnd = regularPrice > priceVnd ? regularPrice : null;

      const description = typeof prod.description === 'string' ? prod.description : '';
      const material = typeof prod.material === 'string' ? prod.material : '';
      const searchText = `${name} ${categoryName ?? ''} ${categorySlug ?? ''} ${material} ${description}`.toLowerCase();

      candidates.push({
        productId,
        slug,
        name,
        searchText,
        categorySlug,
        categoryName,
        primaryImageUrl: extractPrimaryImageUrl(prod),
        priceVnd,
        originalPriceVnd,
        isTryonEnabled:
          prod.isTryonEnabled === true ||
          prod.is_tryon_enabled === true ||
          prod.tryOnEnabled === true,
        defaultSkuId,
        skuIds,
        sizeStockMap,
      });
    }

    // Best-effort live stock overlay from inventory service
    if (allSkuIdsForStock.length > 0) {
      const invBatchRes = await this.proxy
        .request({
          method: 'POST',
          url: `${this.config.inventoryServiceUrl}/v1/inventory/availability/batch`,
          body: { skuIds: Array.from(new Set(allSkuIdsForStock)).slice(0, 200) },
          correlationId,
          timeoutMs: 3_000,
          extraHeaders: internalHeaders,
        })
        .catch(() => null);

      if (invBatchRes?.ok) {
        const liveStockBySku = new Map<string, number>();
        for (const row of extractList(invBatchRes.body)) {
          const sid = String(row.skuId ?? row.sku_id ?? row.id ?? '').trim();
          if (sid) {
            liveStockBySku.set(
              sid,
              toNonNegInt(row.availableQty ?? row.available_qty ?? row.available ?? 0),
            );
          }
        }
        if (liveStockBySku.size > 0) {
          for (const cand of candidates) {
            for (const [sz, entry] of cand.sizeStockMap.entries()) {
              if (liveStockBySku.has(entry.skuId)) {
                cand.sizeStockMap.set(sz, {
                  skuId: entry.skuId,
                  availableQty: liveStockBySku.get(entry.skuId) ?? 0,
                });
              }
            }
          }
        }
      }
    }

    // Collect category affinities from customer's Try-On & Wishlist products
    const affinityCategories = new Set<string>();
    for (const cand of candidates) {
      if (!cand.categorySlug) continue;
      if (userTryonProductCounts.has(cand.productId) || wishlistedProductIds.has(cand.productId)) {
        affinityCategories.add(cand.categorySlug);
      }
    }

    // 8. Multi-Signal Scoring & Ranking
    const maxGlobalTryonHits = Math.max(
      1,
      ...Array.from(globalTryonTrendingCounts.values()),
    );
    const signalsUsedSet = new Set<PersonalizedSignalTag>();
    const scoredItems: PersonalizedRecommendationItem[] = [];

    for (const cand of candidates) {
      let score = 0;
      const tags: PersonalizedSignalTag[] = [];

      const inStockSizes = Array.from(cand.sizeStockMap.entries())
        .filter(([, entry]) => entry.availableQty > 0)
        .map(([sz]) => sz);

      // Signal (1): Personal Zero-PII Try-On demand events
      const personalTryonCount = userTryonProductCounts.get(cand.productId) ?? 0;
      if (personalTryonCount > 0) {
        score += 35 + Math.min(15, personalTryonCount * 5);
        tags.push(PersonalizedSignalTag.TRYON_SIGNAL);
      } else if (
        cand.categorySlug &&
        affinityCategories.has(cand.categorySlug) &&
        userTryonProductCounts.size > 0
      ) {
        score += 14;
        tags.push(PersonalizedSignalTag.TRYON_SIGNAL);
      }

      // Signal (2): Customer Wishlist
      const isWishlisted = wishlistedProductIds.has(cand.productId);
      if (isWishlisted) {
        score += 30;
        tags.push(PersonalizedSignalTag.WISHLIST);
      }

      // Signal (3): Storefront Chat Session Intent
      const matchedChatRef = chatReferencedProductIds.has(cand.productId);
      let matchedChatKeyword = false;
      for (const kw of chatIntentTokens) {
        if (cand.searchText.includes(kw)) {
          matchedChatKeyword = true;
          break;
        }
      }
      if (matchedChatRef || matchedChatKeyword) {
        score += matchedChatRef ? 32 : 24;
        tags.push(PersonalizedSignalTag.CHAT_INTENT);
      }

      // Signal (4): Body Profile Preferred Size (preferring in-stock matching size!)
      let matchedSizeCode: string | null = null;
      let matchedSizeAvailableQty: number | null = null;
      if (resolvedPreferredSize) {
        const sizeEntry = cand.sizeStockMap.get(resolvedPreferredSize);
        if (sizeEntry && sizeEntry.availableQty > 0) {
          score += 22;
          matchedSizeCode = resolvedPreferredSize;
          matchedSizeAvailableQty = sizeEntry.availableQty;
          tags.push(PersonalizedSignalTag.BODY_FIT_MATCH);
        }
      }

      // Signal (5): Customer RFM / VIP Loyalty Segment
      const flashOverlay = flashByProductId.get(cand.productId) ?? null;
      if (isVipRfmSegment) {
        const vipBoost = cand.priceVnd >= 1_500_000 || flashOverlay ? 18 : 10;
        score += vipBoost;
        tags.push(PersonalizedSignalTag.RFM_SEGMENT);
      }

      // Signal (6): Global Seasonal Try-On Trending / High-STR / Flash Sale Fallback
      const trendingHits = globalTryonTrendingCounts.get(cand.productId) ?? 0;
      const trendingScore =
        (trendingHits > 0 ? Math.round((trendingHits / maxGlobalTryonHits) * 28) : 0) +
        (flashOverlay ? 6 : 0) +
        (cand.isTryonEnabled ? 4 : 0) +
        (inStockSizes.length > 0 ? 3 : 0);
      score += Math.max(1, trendingScore);

      if (tags.length === 0) {
        tags.push(PersonalizedSignalTag.TRENDING_SEASON);
      } else if (trendingHits >= 3) {
        tags.push(PersonalizedSignalTag.TRENDING_SEASON);
      }

      const uniqueTags = Array.from(new Set(tags));
      const primarySignalTag = uniqueTags[0]!;
      for (const t of uniqueTags) {
        signalsUsedSet.add(t);
      }

      const effectiveFlashPrice =
        flashOverlay && flashOverlay.flashPriceVnd < cand.priceVnd
          ? flashOverlay.flashPriceVnd
          : null;
      const flashDiscountPct =
        effectiveFlashPrice !== null
          ? flashOverlay?.discountPct ??
            Math.round(((cand.priceVnd - effectiveFlashPrice) / Math.max(1, cand.priceVnd)) * 100)
          : null;

      scoredItems.push({
        productId: cand.productId,
        slug: cand.slug,
        name: cand.name,
        categorySlug: cand.categorySlug,
        categoryName: cand.categoryName,
        primaryImageUrl: cand.primaryImageUrl,
        priceVnd: effectiveFlashPrice ?? cand.priceVnd,
        originalPriceVnd:
          effectiveFlashPrice !== null ? cand.priceVnd : cand.originalPriceVnd,
        flashSalePriceVnd: effectiveFlashPrice,
        flashSaleDiscountPct: flashDiscountPct,
        isFlashSale: effectiveFlashPrice !== null,
        isTryonEnabled: cand.isTryonEnabled,
        inStockSizes,
        matchedSizeCode,
        matchedSizeAvailableQty,
        defaultSkuId: cand.defaultSkuId,
        score: Number(score.toFixed(2)),
        signalTags: uniqueTags,
        primarySignalTag,
        reasonVi: PERSONALIZED_SIGNAL_LABELS_VI[primarySignalTag],
        isWishlisted,
      });
    }

    scoredItems.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const topItems = scoredItems.slice(0, limit);

    const personalSignals = Array.from(signalsUsedSet).filter(
      (tag) => tag !== PersonalizedSignalTag.TRENDING_SEASON,
    );
    const personalized = personalSignals.length > 0;

    const responsePayload: PersonalizedRecommendationsResponse =
      PersonalizedRecommendationsResponseSchema.parse({
        surface,
        personalized,
        fallbackUsed: !personalized,
        preferredSize: resolvedPreferredSize,
        rfmSegment: rfmSegmentRaw,
        signalsUsed:
          signalsUsedSet.size > 0
            ? Array.from(signalsUsedSet)
            : [PersonalizedSignalTag.TRENDING_SEASON],
        items: topItems,
        generatedAt: new Date().toISOString(),
      });

    const envelope = createApiResponse(responsePayload, {
      correlationId,
      service: this.config.serviceName,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(stripStorefrontSensitiveFields(envelope));
  }
}
