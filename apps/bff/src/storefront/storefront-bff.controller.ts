import { createHash } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  ADMIN_PORTAL_ROLES,
  asRecord,
  boundedMapSet,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  isMfaRequiredForRoles,
  Role,
  SeasonAiRestyleRequestSchema,
  type HomepageCampaignDto,
  type JwtAccessPayload,
  type SeasonAiRestyleResponse,
  type StorefrontBootstrapDto,
  type StorefrontOccasionSummary,
  type StorefrontSeasonSummary,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  hasValidInternalSecret,
  type HeaderBag,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  STOREFRONT_BOOTSTRAP_CACHE_KEY,
  STOREFRONT_BOOTSTRAP_COMPACT_CACHE_KEY,
  STOREFRONT_CATEGORIES_CACHE_KEY,
  STOREFRONT_OCCASIONS_CACHE_KEY,
  STOREFRONT_RACK_CACHE_KEY,
  STOREFRONT_SEASONS_CACHE_KEY,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  isPaymentSimulationEnabled,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';
import {
  extractCookieValue,
  GUEST_SESSION_COOKIE_NAME,
  mintSignedGuestSession,
  setSignedGuestSessionCookie,
  signGuestSessionId,
  verifySignedGuestSessionCookie,
} from './storefront-chat-guest.helper';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { isLoadTestBypassAllowed } from '../security/client-ip';
import { CustomerAuthGuard, JwtAuthGuard } from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import { resolveLiveCustomerLoyaltyTier } from '../realtime/order-realtime-broadcaster.helper';

export { STOREFRONT_BOOTSTRAP_CACHE_KEY, STOREFRONT_BOOTSTRAP_COMPACT_CACHE_KEY };

const BOOTSTRAP_TTL_SECONDS = 300;
const BOOTSTRAP_COMPACT_MEMORY_TTL_MS = 15_000;
const BOOTSTRAP_COMPACT_FEATURED_LIMIT = 8;
const RACK_TTL_SECONDS = 120;
const OCCASIONS_TTL_SECONDS = 300;
const SEASONS_TTL_SECONDS = 300;
const PRODUCTS_TTL_SECONDS = 60;
const SEASON_RESTYLE_TTL_SECONDS = 604_800; // 7 days
const SAFE_SEASON_SLUG_RE = /^[a-z0-9-]+$/i;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOREFRONT_CHAT_RATE_LIMIT = 20;
const STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT = 30;
const STOREFRONT_CHAT_RATE_WINDOW_SECONDS = 60;

// Extra non-cost internal procurement/secret keys beyond stripStorefrontSensitiveFields (normalized without `_`)
const STOREFRONT_CHAT_EXTRA_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'supplieremail',
  'purchaseorder',
  'purchaseorders',
  'pocode',
  'ponumber',
  'poid',
  'draftpo',
  'grncode',
  'grnid',
  'payables',
  'payableid',
  'internalsecret',
]);

const STOREFRONT_BLOCKED_ACTION_CARD_TYPES: ReadonlySet<string> = new Set([
  'PO_DRAFT_CREATED',
  'CLEARANCE_DRAFT_CREATED',
  'GARMENT_IMAGE_PROCESSED',
]);

function stripExtraChatInternalFields(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripExtraChatInternalFields(item, seen));
    }
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (STOREFRONT_CHAT_EXTRA_SENSITIVE_KEYS.has(key.toLowerCase().replace(/_/g, ''))) {
        continue;
      }
      if (key === 'actionCards' && Array.isArray(entry)) {
        cleaned[key] = entry
          .filter((card) => {
            const rec = asRecord(card);
            return Boolean(rec && !STOREFRONT_BLOCKED_ACTION_CARD_TYPES.has(String(rec.type ?? '').toUpperCase()));
          })
          .map((card) => stripExtraChatInternalFields(card, seen));
        continue;
      }
      cleaned[key] = stripExtraChatInternalFields(entry, seen);
    }
    return cleaned;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeStorefrontChatPayload<T>(payload: T): T {
  const step1 = stripStorefrontSensitiveFields(payload);
  const step2 = redactRestrictedFields(step1, [Role.CUSTOMER]);
  return stripExtraChatInternalFields(step2) as T;
}

type SentimentLabelValue = 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';

export interface ReviewSentimentSummary {
  positiveCount: number;
  neutralCount: number;
  negativeCount: number;
  positivePct: number;
  neutralPct: number;
  negativePct: number;
  averageSentimentScore: number;
  totalScored: number;
}

function deriveSentimentLabel(rawLabel: unknown, rawScore: unknown): SentimentLabelValue {
  if (typeof rawLabel === 'string') {
    const upper = rawLabel.trim().toUpperCase();
    if (upper === 'POSITIVE' || upper === 'NEUTRAL' || upper === 'NEGATIVE') {
      return upper;
    }
  }
  const score = Number(rawScore);
  if (Number.isFinite(score)) {
    if (score >= 0.2) return 'POSITIVE';
    if (score <= -0.2) return 'NEGATIVE';
  }
  return 'NEUTRAL';
}

function normalizeReviewsWithSentiment(
  rawReviews: unknown[],
): {
  reviews: unknown[];
  computedSummary: ReviewSentimentSummary;
} {
  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;
  let scoreSum = 0;
  let totalScored = 0;

  const reviews = rawReviews.map((entry) => {
    const rec = asRecord(entry);
    if (!rec) return entry;

    const rawScore = rec.sentimentScore ?? rec.diemCamXucNlp;
    const numericScore =
      rawScore !== null && rawScore !== undefined && Number.isFinite(Number(rawScore))
        ? Number(rawScore)
        : null;
    const sentimentLabel = deriveSentimentLabel(rec.sentimentLabel, numericScore);

    if (sentimentLabel === 'POSITIVE') positiveCount += 1;
    else if (sentimentLabel === 'NEGATIVE') negativeCount += 1;
    else neutralCount += 1;

    if (numericScore !== null) {
      scoreSum += numericScore;
      totalScored += 1;
    }

    return {
      ...rec,
      sentimentScore: numericScore,
      diemCamXucNlp: numericScore,
      sentimentLabel,
    };
  });

  const total = reviews.length;
  const positivePct = total > 0 ? Math.round((positiveCount / total) * 100) : 0;
  const negativePct = total > 0 ? Math.round((negativeCount / total) * 100) : 0;
  const neutralPct = total > 0 ? Math.max(0, 100 - positivePct - negativePct) : 0;
  const averageSentimentScore =
    totalScored > 0 ? Math.round((scoreSum / totalScored) * 1000) / 1000 : 0;

  return {
    reviews,
    computedSummary: {
      positiveCount,
      neutralCount,
      negativeCount,
      positivePct,
      neutralPct,
      negativePct,
      averageSentimentScore,
      totalScored,
    },
  };
}

function enrichReviewEnvelopeWithSentiment(payload: unknown): unknown {
  const sanitized = stripStorefrontSensitiveFields(payload);
  const root = asRecord(sanitized);
  if (!root) return sanitized;

  const dataRec = asRecord(root.data);
  const target = dataRec ?? root;
  if (!Array.isArray(target.reviews)) {
    return sanitized;
  }

  const { reviews, computedSummary } = normalizeReviewsWithSentiment(target.reviews);
  const existingSummary = asRecord(target.sentimentSummary);
  const sentimentSummary = existingSummary
    ? {
        ...computedSummary,
        ...existingSummary,
      }
    : computedSummary;

  if (dataRec) {
    return {
      ...root,
      data: {
        ...dataRec,
        reviews,
        sentimentSummary,
      },
    };
  }

  return {
    ...root,
    reviews,
    sentimentSummary,
  };
}

const HERO_EYEBROW_CANONICAL =
  'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI';

interface StorefrontHomepageCampaignHero {
  eyebrow: string;
  title: string;
  lead: string;
  primaryCtaLabel: string;
  serviceNote: string;
  posterUrl: string | null;
  videoWebmUrl: string | null;
  videoMp4Url: string | null;
}

type StorefrontHomepageCampaign = Omit<HomepageCampaignDto, 'hero'> & {
  hero: StorefrontHomepageCampaignHero;
};

function sanitizeHeroMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  return null;
}

function sanitizeHeroVideoUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/media/')
  ) {
    return trimmed;
  }
  return null;
}

function createNeutralBrandCampaign(): StorefrontHomepageCampaign {
  return {
    id: 'neutral-brand-shell',
    code: 'TRYVIBE_STOREFRONT',
    slug: 'tryvibe-storefront',
    eyebrow: HERO_EYEBROW_CANONICAL,
    title: 'TryVibe',
    subtitle: '',
    heroTitle: 'TryVibe',
    heroSubtitle: '',
    atelierManifesto: '',
    privacyGuaranteeMinutes: 15,
    heroImageUrl: null,
    heroVideoUrl: null,
    heroPosterUrl: null,
    ctaLabel: 'Khám phá cửa hàng',
    serviceNote: '',
    isActive: false,
    updatedAt: new Date(0).toISOString(),
    intro: {
      monogramLeft: 'T',
      monogramAmp: '&',
      monogramRight: 'V',
      tagline: 'TryVibe · Fashion Store',
      brandName: 'TryVibe',
      brandSub: 'Fashion Store',
    },
    hero: {
      eyebrow: HERO_EYEBROW_CANONICAL,
      title: 'TryVibe',
      lead: '',
      primaryCtaLabel: 'Khám phá cửa hàng',
      serviceNote: '',
      posterUrl: null,
      videoWebmUrl: null,
      videoMp4Url: null,
    },
    atelierSteps: [],
    finale: {
      eyebrow: 'TryVibe · Fashion Store',
      leadMain: 'TryVibe',
      leadEmphasis: 'Fashion Store',
      ctaLabel: 'Khám phá cửa hàng',
      showroomInfo: '',
      wordmark: 'TryVibe',
      featuredVoices: [],
    },
  };
}

function unwrapDataPayload(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) {
    return null;
  }
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

function mergeHomepageCampaign(
  rawCampaign: Record<string, unknown> | null,
): StorefrontHomepageCampaign {
  const neutral = createNeutralBrandCampaign();
  if (!rawCampaign) {
    return neutral;
  }

  const rawIntro = asRecord(rawCampaign.intro);
  const rawHero = asRecord(rawCampaign.hero);
  const rawFinale = asRecord(rawCampaign.finale);
  const rawSteps = Array.isArray(rawCampaign.atelierSteps)
    ? rawCampaign.atelierSteps
    : [];

  const mergedIntro = {
    ...neutral.intro!,
    ...(rawIntro ?? {}),
  };
  const resolvedPosterUrl = sanitizeHeroMediaUrl(
    rawHero?.posterUrl ?? rawCampaign.heroPosterUrl ?? rawCampaign.heroImageUrl,
  );
  const mergedHero: StorefrontHomepageCampaignHero = {
    ...neutral.hero,
    ...(rawHero ? (rawHero as Partial<StorefrontHomepageCampaignHero>) : {}),
    posterUrl: resolvedPosterUrl,
    videoWebmUrl: sanitizeHeroVideoUrl(rawHero?.videoWebmUrl),
    videoMp4Url: sanitizeHeroVideoUrl(rawHero?.videoMp4Url),
  };
  const mergedFinale = {
    ...neutral.finale!,
    ...(rawFinale ?? {}),
    featuredVoices:
      rawFinale && Array.isArray(rawFinale.featuredVoices)
        ? rawFinale.featuredVoices
        : [],
  };

  return {
    ...neutral,
    ...(rawCampaign as Partial<StorefrontHomepageCampaign>),
    id: String(rawCampaign.id ?? neutral.id),
    code: String(rawCampaign.code ?? rawCampaign.slug ?? neutral.code),
    eyebrow: String(rawCampaign.eyebrow ?? mergedHero.eyebrow),
    title: String(rawCampaign.title ?? rawCampaign.heroTitle ?? mergedHero.title),
    subtitle: String(rawCampaign.subtitle ?? rawCampaign.heroSubtitle ?? mergedHero.lead),
    ctaLabel: String(rawCampaign.ctaLabel ?? mergedHero.primaryCtaLabel),
    serviceNote: String(rawCampaign.serviceNote ?? mergedHero.serviceNote),
    heroImageUrl: sanitizeHeroMediaUrl(
      rawCampaign.heroImageUrl ?? rawCampaign.heroPosterUrl ?? mergedHero.posterUrl,
    ),
    heroPosterUrl: sanitizeHeroMediaUrl(
      rawCampaign.heroPosterUrl ?? mergedHero.posterUrl ?? rawCampaign.heroImageUrl,
    ),
    heroVideoUrl: sanitizeHeroVideoUrl(rawCampaign.heroVideoUrl ?? mergedHero.videoWebmUrl),
    isActive: typeof rawCampaign.isActive === 'boolean' ? rawCampaign.isActive : true,
    updatedAt: String(rawCampaign.updatedAt ?? new Date().toISOString()),
    intro: mergedIntro as HomepageCampaignDto['intro'],
    hero: mergedHero,
    atelierSteps: rawSteps as HomepageCampaignDto['atelierSteps'],
    finale: mergedFinale as HomepageCampaignDto['finale'],
  };
}

@Injectable()
export class StorefrontBffService {
  private readonly chatRateWindows = new Map<string, number[]>();
  private compactBootstrapMemoryCache: {
    json: string;
    expiresAt: number;
    allowPaymentSimulation: boolean;
  } | null = null;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {
    this.cacheInvalidation?.registerLocalInvalidator?.(() => {
      this.compactBootstrapMemoryCache = null;
    });
  }

  private async isAuthorizedBootstrapTopologyCaller(req: Request): Promise<boolean> {
    if (
      hasValidInternalSecret(req.headers as HeaderBag, this.config.internalServiceSecret)
    ) {
      return true;
    }

    const user = await this.jwtVerifier.verifyRequestOptional(req as AuthenticatedRequest);
    if (
      user &&
      ((!isMfaRequiredForRoles(user.roles) && user.mfaRequired !== true) ||
        user.mfaVerified === true) &&
      user.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role))
    ) {
      return true;
    }

    return false;
  }

  async handleBootstrap(req: Request, res: Response): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const includeInternalTopology = await this.isAuthorizedBootstrapTopologyCaller(req);
    const allowPaymentSimulation = isPaymentSimulationEnabled(this.config);
    const rawCompact = (req.query as Record<string, unknown> | undefined)?.compact;
    const compactParam = Array.isArray(rawCompact) ? rawCompact[0] : rawCompact;
    const isCompact =
      compactParam === '1' ||
      compactParam === 'true' ||
      compactParam === true ||
      compactParam === 1;
    const cacheKey = isCompact
      ? STOREFRONT_BOOTSTRAP_COMPACT_CACHE_KEY
      : STOREFRONT_BOOTSTRAP_CACHE_KEY;

    // Fast path 1: in-process 15s short-TTL SWR memory cache for compact bootstrap (< 5ms hits).
    if (!includeInternalTopology && isCompact && this.compactBootstrapMemoryCache) {
      if (
        Date.now() < this.compactBootstrapMemoryCache.expiresAt &&
        this.compactBootstrapMemoryCache.allowPaymentSimulation === allowPaymentSimulation
      ) {
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Cache-Key', cacheKey);
        res.status(200).type('application/json').send(this.compactBootstrapMemoryCache.json);
        return;
      }
      this.compactBootstrapMemoryCache = null;
    }

    // Fast path 2: serve pre-serialized public JSON envelope straight from Redis (< 5ms, p95 << 80ms),
    // ensuring cached allowPaymentSimulation flag matches current runtime environment (fail-closed).
    if (!includeInternalTopology) {
      const cachedEnvelopeJson = await this.redis.getSafe(cacheKey);
      if (
        cachedEnvelopeJson &&
        cachedEnvelopeJson.includes(`"allowPaymentSimulation":${allowPaymentSimulation}`)
      ) {
        if (isCompact) {
          this.compactBootstrapMemoryCache = {
            json: cachedEnvelopeJson,
            expiresAt: Date.now() + BOOTSTRAP_COMPACT_MEMORY_TTL_MS,
            allowPaymentSimulation,
          };
        }
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Cache-Key', cacheKey);
        res.status(200).type('application/json').send(cachedEnvelopeJson);
        return;
      }
    }

    const catalogPromise = this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/bootstrap`,
      correlationId,
      timeoutMs: 4000,
    });

    let catalogRes: PromiseSettledResult<Awaited<typeof catalogPromise>>;
    let servicesStatus: Record<string, 'ok' | 'degraded' | 'down'> | undefined;

    if (includeInternalTopology) {
      const [
        settledCatalog,
        authHealth,
        catalogHealth,
        mediaHealth,
        notifyHealth,
        tryOnHealth,
      ] = await Promise.allSettled([
        catalogPromise,
        this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.authCustomerUrl}/health`,
          correlationId,
          timeoutMs: 1500,
        }),
        this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/health`,
          correlationId,
          timeoutMs: 1500,
        }),
        this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.mediaPipelineUrl}/health`,
          correlationId,
          timeoutMs: 1500,
        }),
        this.proxy.request({
          method: 'GET',
          url: `${this.config.notifyReviewServiceUrl}/health`,
          correlationId,
          timeoutMs: 1500,
        }),
        this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.aiTryOnUrl}/health`,
          correlationId,
          timeoutMs: 1500,
        }),
      ]);
      catalogRes = settledCatalog;
      servicesStatus = {
        bff: 'ok',
        authCustomer:
          authHealth.status === 'fulfilled' && authHealth.value.ok ? 'ok' : 'degraded',
        catalogLookbook:
          catalogHealth.status === 'fulfilled' && catalogHealth.value.ok ? 'ok' : 'degraded',
        mediaPipeline:
          mediaHealth.status === 'fulfilled' && mediaHealth.value.ok ? 'ok' : 'degraded',
        notifyReview:
          notifyHealth.status === 'fulfilled' && notifyHealth.value.ok ? 'ok' : 'degraded',
        aiTryOn:
          tryOnHealth.status === 'fulfilled' && tryOnHealth.value.ok ? 'ok' : 'degraded',
      };
    } else {
      const [settledCatalog] = await Promise.allSettled([catalogPromise]);
      catalogRes = settledCatalog;
    }

    const catalogValue = catalogRes.status === 'fulfilled' ? catalogRes.value : null;
    const catalogOk = Boolean(catalogValue && catalogValue.ok);
    const catalogData = catalogOk && catalogValue ? unwrapDataPayload(catalogValue.body) : null;

    const rawFeatured = Array.isArray(catalogData?.featuredProducts)
      ? catalogData.featuredProducts
      : [];
    const rawCategories = Array.isArray(catalogData?.categories)
      ? catalogData.categories
      : [];
    const rawOccasions =
      Array.isArray(catalogData?.occasionLookbooks) &&
      catalogData.occasionLookbooks.length > 0
        ? catalogData.occasionLookbooks
        : Array.isArray(catalogData?.occasions)
          ? catalogData.occasions
          : [];
    const rawSeasons = Array.isArray(catalogData?.seasons)
      ? catalogData.seasons
      : Array.isArray(catalogData?.seasonalCollections)
        ? catalogData.seasonalCollections
        : [];
    const rawPackaging = Array.isArray(catalogData?.packagingOptions)
      ? catalogData.packagingOptions
      : [];
    const rawCampaign = asRecord(catalogData?.homepageCampaign ?? catalogData?.campaign);
    const mergedCampaign = mergeHomepageCampaign(rawCampaign);

    const mappedOccasions: StorefrontOccasionSummary[] = [];
    for (const item of rawOccasions) {
      const o = asRecord(item);
      if (!o) continue;
      const slug = String(o.slug ?? o.key ?? '').trim();
      const name = String(o.name ?? o.title ?? '').trim();
      if (!slug && !name) continue;
      const productSlugs = Array.isArray(o.productSlugs) ? o.productSlugs : [];
      const itemsArr = Array.isArray(o.items) ? o.items : [];
      mappedOccasions.push({
        key: String(o.key ?? slug),
        slug: slug || String(o.key ?? ''),
        name: name || slug,
        tagline: String(o.tagline ?? o.subtitle ?? ''),
        themeBg: String(o.themeBg ?? o.paletteBg ?? '#FBF7EF'),
        themeInk: String(o.themeInk ?? o.paletteInk ?? '#1C1410'),
        themeAccent: String(o.themeAccent ?? o.paletteAccent ?? '#B08A4A'),
        isDark: Boolean(o.isDark ?? false),
        itemCount:
          typeof o.itemCount === 'number'
            ? o.itemCount
            : Math.max(productSlugs.length, itemsArr.length),
      });
    }

    const mappedSeasons: StorefrontSeasonSummary[] = [];
    for (const item of rawSeasons) {
      const s = asRecord(item);
      if (!s) continue;
      const slug = String(s.slug ?? '').trim();
      const name = String(s.name ?? s.title ?? '').trim();
      if (!slug && !name) continue;
      const isCurrent = Boolean(s.isCurrent ?? s.isCurrentSeason ?? s.isNow ?? false);
      mappedSeasons.push({
        slug: slug || name,
        months: String(s.months ?? s.seasonTag ?? ''),
        name: name || slug,
        shortName:
          typeof s.shortName === 'string' && s.shortName.trim()
            ? s.shortName.trim()
            : undefined,
        materialHeadline:
          typeof s.materialHeadline === 'string' && s.materialHeadline.trim()
            ? s.materialHeadline.trim()
            : undefined,
        note: String(s.note ?? s.subtitle ?? ''),
        isCurrent,
        isCurrentSeason: isCurrent,
        coverAssetUrl:
          typeof s.coverAssetUrl === 'string'
            ? s.coverAssetUrl
            : typeof s.heroImageUrl === 'string'
              ? s.heroImageUrl
              : null,
        productCount:
          typeof s.productCount === 'number'
            ? s.productCount
            : Array.isArray(s.productSlugs)
              ? s.productSlugs.length
              : undefined,
        interactiveLookbook:
          (s.interactiveLookbook as StorefrontSeasonSummary['interactiveLookbook']) ??
          null,
        heroProducts: Array.isArray(s.heroProducts)
          ? (s.heroProducts as StorefrontSeasonSummary['heroProducts'])
          : undefined,
      });
    }

    const hero = mergedCampaign.hero;
    const isEmpty =
      !catalogOk ||
      (rawFeatured.length === 0 &&
        mappedOccasions.length === 0 &&
        mappedSeasons.length === 0 &&
        !rawCampaign);

    type PublicStorefrontBootstrapPayload = Omit<
      StorefrontBootstrapDto,
      | 'serviceStatus'
      | 'servicesStatus'
      | 'homepageCampaign'
      | 'seasonalCollections'
      | 'occasionLookbooks'
      | 'seasons'
    > & {
      degraded: boolean;
      isEmpty: boolean;
      allowPaymentSimulation: boolean;
      homepageCampaign: StorefrontHomepageCampaign | null;
      seasonalCollections?: StorefrontSeasonSummary[];
      occasionLookbooks?: StorefrontBootstrapDto['occasionLookbooks'];
      seasons?: StorefrontBootstrapDto['seasons'] | StorefrontSeasonSummary[];
      serviceStatus: {
        bff: 'ok' | 'degraded';
        status: 'ok' | 'unavailable';
        phase: string;
        aiTryOnMode?: StorefrontBootstrapDto['serviceStatus']['aiTryOnMode'];
      };
      servicesStatus?: Record<string, 'ok' | 'degraded' | 'down'>;
    };

    const compactSeasons: StorefrontSeasonSummary[] = mappedSeasons.map((season) => ({
      slug: season.slug,
      months: season.months,
      name: season.name,
      ...(season.shortName ? { shortName: season.shortName } : {}),
      ...(season.materialHeadline ? { materialHeadline: season.materialHeadline } : {}),
      note: season.note,
      isCurrent: season.isCurrent,
      isCurrentSeason: season.isCurrentSeason,
      coverAssetUrl: season.coverAssetUrl,
      ...(season.productCount !== undefined ? { productCount: season.productCount } : {}),
    }));

    const payload: PublicStorefrontBootstrapPayload = stripStorefrontSensitiveFields({
      brand: mergedCampaign.intro?.brandName
        ? `${mergedCampaign.intro.brandName} · ${mergedCampaign.intro.brandSub}`
        : 'TryVibe · Fashion Store',
      platformVersion: '3.0.0',
      degraded: !catalogOk,
      isEmpty,
      allowPaymentSimulation,
      campaign: {
        code: mergedCampaign.code,
        title: hero.title || mergedCampaign.title,
        subtitle: hero.lead || mergedCampaign.subtitle,
        eyebrow: hero.eyebrow || mergedCampaign.eyebrow,
        heroVideoUrl:
          sanitizeHeroVideoUrl(hero.videoWebmUrl ?? mergedCampaign.heroVideoUrl) ??
          undefined,
        heroPosterUrl:
          hero.posterUrl ?? mergedCampaign.heroPosterUrl ?? undefined,
        ctaLabel: hero.primaryCtaLabel || mergedCampaign.ctaLabel,
        serviceNote: hero.serviceNote || mergedCampaign.serviceNote,
      },
      rackPreviewCount: rawFeatured.length,
      occasions: mappedOccasions,
      ...(isCompact ? {} : { seasonalCollections: mappedSeasons }),
      serviceStatus: {
        bff: catalogOk ? 'ok' : 'degraded',
        status: catalogOk ? 'ok' : 'unavailable',
        ...(includeInternalTopology ? { aiTryOnMode: this.config.vtonProvider } : {}),
        phase: 'phase-3',
      },
      generatedAt: new Date().toISOString(),
      featuredProducts: (isCompact
        ? rawFeatured.slice(0, BOOTSTRAP_COMPACT_FEATURED_LIMIT)
        : rawFeatured) as StorefrontBootstrapDto['featuredProducts'],
      categories: rawCategories as StorefrontBootstrapDto['categories'],
      ...(isCompact
        ? { seasons: compactSeasons }
        : {
            occasionLookbooks:
              rawOccasions as StorefrontBootstrapDto['occasionLookbooks'],
            seasons: rawSeasons as StorefrontBootstrapDto['seasons'],
          }),
      packagingOptions: rawPackaging as StorefrontBootstrapDto['packagingOptions'],
      homepageCampaign: mergedCampaign,
      ...(includeInternalTopology && servicesStatus ? { servicesStatus } : {}),
    });

    const responseEnvelope = createApiResponse(payload, {
      correlationId,
      service: this.config.serviceName,
    });
    const serializedEnvelope = JSON.stringify(responseEnvelope);

    if (catalogOk && !includeInternalTopology) {
      await this.redis.setSafe(
        cacheKey,
        serializedEnvelope,
        BOOTSTRAP_TTL_SECONDS,
      );
      if (isCompact) {
        this.compactBootstrapMemoryCache = {
          json: serializedEnvelope,
          expiresAt: Date.now() + BOOTSTRAP_COMPACT_MEMORY_TTL_MS,
          allowPaymentSimulation,
        };
      }
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.setHeader('X-Cache', includeInternalTopology ? 'BYPASS' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.status(200).type('application/json').send(serializedEnvelope);
  }

  async handleRackCollection(req: Request, res: Response): Promise<void> {
    await this.handleCachedCatalogProxy({
      cacheKey: STOREFRONT_RACK_CACHE_KEY,
      ttlSeconds: RACK_TTL_SECONDS,
      downstreamPath: '/v1/catalog/rack-showcase',
      req,
      res,
    });
  }

  async handleOccasions(req: Request, res: Response): Promise<void> {
    await this.handleCachedCatalogProxy({
      cacheKey: STOREFRONT_OCCASIONS_CACHE_KEY,
      ttlSeconds: OCCASIONS_TTL_SECONDS,
      downstreamPath: '/v1/catalog/occasions?activeOnly=true',
      req,
      res,
    });
  }

  async handleSeasons(req: Request, res: Response): Promise<void> {
    await this.handleCachedCatalogProxy({
      cacheKey: STOREFRONT_SEASONS_CACHE_KEY,
      ttlSeconds: SEASONS_TTL_SECONDS,
      downstreamPath: '/v1/catalog/seasons?activeOnly=true',
      req,
      res,
    });
  }

  async handleSeasonAiRestyle(
    seasonSlug: string,
    body: unknown,
    req: Request,
    res: Response,
  ): Promise<void> {
    const startedAt = performance.now();
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const normalizedSlug = (seasonSlug || '').trim().toLowerCase();

    if (!normalizedSlug || !SAFE_SEASON_SLUG_RE.test(normalizedSlug)) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Invalid seasonSlug "${seasonSlug}".`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = SeasonAiRestyleRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid AI seasonal restyle request payload.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const sortedSelections = [...parsed.data.selections].sort((a, b) => {
      const slotCmp = a.slotKey.localeCompare(b.slotKey);
      if (slotCmp !== 0) {
        return slotCmp;
      }
      return a.productId.localeCompare(b.productId);
    });

    const comboKey = sortedSelections
      .map((sel) => {
        const keyToken = sel.colorKey?.trim()
          ? sel.colorKey.trim().toLowerCase()
          : `${sel.variantId.trim()}:${sel.colorHex.trim().replace(/^#/, '').toLowerCase()}`;
        return `${sel.slotKey}:${keyToken}`;
      })
      .join('|');

    const hash = createHash('sha256')
      .update(`${normalizedSlug}|${comboKey}`)
      .digest('hex');
    const cacheKey = `season:restyle:${hash}`;

    const cachedSceneUrl = await this.redis.getSafe(cacheKey);
    if (cachedSceneUrl && cachedSceneUrl.trim().length > 0) {
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      const payload: SeasonAiRestyleResponse = {
        status: 'COMPLETED',
        seasonSlug: normalizedSlug,
        comboKey,
        cacheHit: true,
        sceneImageUrl: cachedSceneUrl.trim(),
        latencyMs,
      };
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Key', cacheKey);
      res.status(200).json(
        createApiResponse(payload, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/seasons/${encodeURIComponent(normalizedSlug)}/restyle`,
      req,
      body: {
        selections: sortedSelections,
        comboKey,
        hash,
      },
      correlationId,
      timeoutMs: 12_000,
    });

    if (!upstream.ok) {
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const upstreamData = unwrapDataPayload(upstream.body);
    const sceneImageUrl =
      typeof upstreamData?.sceneImageUrl === 'string'
        ? upstreamData.sceneImageUrl.trim()
        : '';

    if (!sceneImageUrl) {
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      const failedPayload: SeasonAiRestyleResponse = {
        status: 'FAILED',
        seasonSlug: normalizedSlug,
        comboKey,
        cacheHit: false,
        sceneImageUrl: '',
        latencyMs,
      };
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      res.status(502).json(
        createApiResponse(failedPayload, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstreamCacheHit =
      upstreamData?.cacheHit === true || upstreamData?.cached === true;
    const cacheTtlSeconds = sceneImageUrl.startsWith('data:')
      ? 300
      : SEASON_RESTYLE_TTL_SECONDS;
    await this.redis.setSafe(cacheKey, sceneImageUrl, cacheTtlSeconds);

    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
    const payload: SeasonAiRestyleResponse = {
      status: 'COMPLETED',
      seasonSlug: normalizedSlug,
      comboKey,
      cacheHit: upstreamCacheHit,
      sceneImageUrl,
      latencyMs,
    };
    res.setHeader('X-Cache', upstreamCacheHit ? 'HIT' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.status(200).json(
      createApiResponse(payload, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  async handleListProducts(
    query: Record<string, unknown>,
    req: Request,
    res: Response,
  ): Promise<void> {
    const normalizedQuery: Record<string, unknown> = { ...query };
    const queryAliases: ReadonlyArray<[string, string]> = [
      ['color_family', 'colorFamily'],
      ['category_slug', 'categorySlug'],
      ['category_id', 'categoryId'],
      ['sub_category', 'subCategory'],
      ['sub_category_slug', 'subCategorySlug'],
      ['sub_type', 'subType'],
      ['product_line_slug', 'productLineSlug'],
      ['product_line_id', 'productLineId'],
      ['line_slug', 'productLineSlug'],
      ['fit_type', 'fitType'],
      ['fit_code', 'fitCode'],
      ['price_bucket', 'priceBucket'],
      ['min_price', 'minPrice'],
      ['min_price_vnd', 'minPrice'],
      ['max_price', 'maxPrice'],
      ['max_price_vnd', 'maxPrice'],
      ['in_stock', 'inStock'],
      ['in_stock_only', 'inStock'],
      ['page_size', 'pageSize'],
      ['limit', 'pageSize'],
      ['size_code', 'size'],
      ['sizeCode', 'size'],
      ['sale_mode', 'saleMode'],
    ];
    for (const [aliasKey, canonicalKey] of queryAliases) {
      if (
        normalizedQuery[canonicalKey] === undefined &&
        normalizedQuery[aliasKey] !== undefined
      ) {
        normalizedQuery[canonicalKey] = normalizedQuery[aliasKey];
      }
      delete normalizedQuery[aliasKey];
    }

    if (normalizedQuery.pageSize !== undefined && normalizedQuery.pageSize !== null) {
      const parsedPs = Number(normalizedQuery.pageSize);
      if (Number.isFinite(parsedPs)) {
        normalizedQuery.pageSize = String(Math.min(200, Math.max(1, Math.trunc(parsedPs))));
      }
    }

    const rawSale =
      typeof normalizedQuery.sale === 'string'
        ? normalizedQuery.sale.trim().toLowerCase()
        : normalizedQuery.sale === true || normalizedQuery.sale === 1
          ? '1'
          : '';
    if (
      rawSale &&
      normalizedQuery.saleMode === undefined &&
      (rawSale === 'launch_20' ||
        rawSale === 'flash_sale' ||
        rawSale === 'outlet' ||
        rawSale === 'combo')
    ) {
      normalizedQuery.saleMode = rawSale;
    }
    const filterGenericSale =
      (rawSale === '1' || rawSale === 'true' || rawSale === 'all') &&
      normalizedQuery.saleMode === undefined;

    const canonical = buildCanonicalQueryString(normalizedQuery);
    const cacheKey = `bff:storefront:products:${canonical || 'all'}`;
    const querySuffix = canonical ? `?${canonical}` : '';

    await this.handleCachedCatalogProxy({
      cacheKey,
      ttlSeconds: PRODUCTS_TTL_SECONDS,
      downstreamPath: `/v1/catalog/products${querySuffix}`,
      req,
      res,
      transform: filterGenericSale
        ? (body) => {
            const root = asRecord(body);
            const data = asRecord(root?.data);
            if (!root || !data || !Array.isArray(data.items)) return body;
            const filtered = data.items.filter((entry) => {
              const p = asRecord(entry);
              if (!p) return false;
              const variants = Array.isArray(p.variants) ? p.variants : [];
              const hasSkus = variants.some(
                (v) =>
                  Array.isArray(asRecord(v)?.skus) &&
                  (asRecord(v)!.skus as unknown[]).length > 0,
              );
              if (!hasSkus) return true;
              if (p.isNewLaunchTrial === true || p.flashSale != null) return true;
              for (const v of variants) {
                const skus = Array.isArray(asRecord(v)?.skus) ? (asRecord(v)!.skus as unknown[]) : [];
                for (const s of skus) {
                  const sr = asRecord(s);
                  if (Number(sr?.basePriceVnd ?? 0) > Number(sr?.salePriceVnd ?? 0)) return true;
                }
              }
              return false;
            });
            const ps = Math.max(1, Number(data.pageSize ?? 20) || 20);
            const total = filtered.length;
            const totalPages = total === 0 ? 0 : Math.ceil(total / ps);
            return {
              ...root,
              data: {
                ...data,
                items: filtered,
                total,
                totalPages,
                ...(asRecord(data.pagination)
                  ? { pagination: { ...(data.pagination as Record<string, unknown>), total, totalPages } }
                  : {}),
              },
            };
          }
        : undefined,
    });
  }

  async handleProductCompositeBySlug(
    slug: string,
    req: Request,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const cacheKey = `bff:storefront:product:${slug}`;

    const cachedRaw = await this.redis.getSafe(cacheKey);
    if (cachedRaw) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Key', cacheKey);
      res.status(200).type('application/json').send(cachedRaw);
      return;
    }

    const productRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(slug)}`,
      req,
      correlationId,
      timeoutMs: 4000,
    });

    if (!productRes.ok) {
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      this.proxy.sendProxyResponse(res, productRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const rawProduct = unwrapDataPayload(productRes.body);
    if (!rawProduct) {
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      this.proxy.sendProxyResponse(res, productRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const sanitizedProduct = stripStorefrontSensitiveFields(rawProduct);
    const productId = typeof sanitizedProduct.id === 'string' ? sanitizedProduct.id : '';

    let fitStats: unknown = sanitizedProduct.fitStats ?? null;
    let reviews: unknown[] = [];
    let sentimentSummary: ReviewSentimentSummary | Record<string, unknown> | null = null;
    let reviewsDegraded = false;

    if (productId) {
      const [reviewsSettled] = await Promise.allSettled([
        this.proxy.request({
          method: 'GET',
          url: `${this.config.notifyReviewServiceUrl}/v1/reviews/products/${encodeURIComponent(productId)}`,
          correlationId,
          timeoutMs: 2000,
        }),
      ]);

      if (reviewsSettled.status === 'fulfilled' && reviewsSettled.value.ok) {
        const reviewsPayload = unwrapDataPayload(reviewsSettled.value.body);
        if (reviewsPayload) {
          if (reviewsPayload.fitStats !== undefined && reviewsPayload.fitStats !== null) {
            fitStats = reviewsPayload.fitStats;
          }
          if (Array.isArray(reviewsPayload.reviews)) {
            const normalized = normalizeReviewsWithSentiment(reviewsPayload.reviews);
            reviews = normalized.reviews;
            const upstreamSummary = asRecord(reviewsPayload.sentimentSummary);
            sentimentSummary = upstreamSummary
              ? { ...normalized.computedSummary, ...upstreamSummary }
              : normalized.computedSummary;
          }
        }
      } else {
        reviewsDegraded = true;
      }
    }

    // Backward-compatible composite: top-level ProductSpuDto fields + product + fitStats + reviews + sentimentSummary + reviewsDegraded
    const compositeData = stripStorefrontSensitiveFields({
      ...sanitizedProduct,
      product: sanitizedProduct,
      fitStats,
      reviews,
      sentimentSummary,
      reviewsDegraded,
    });

    const responseEnvelope = createApiResponse(compositeData, {
      correlationId,
      service: this.config.serviceName,
    });
    const serialized = JSON.stringify(responseEnvelope);

    if (!reviewsDegraded) {
      await this.redis.setSafe(cacheKey, serialized, PRODUCTS_TTL_SECONDS);
    }

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.status(200).type('application/json').send(serialized);
  }

  async handleListCategories(
    req: Request,
    res: Response,
    query: Record<string, unknown> = {},
  ): Promise<void> {
    const canonical = buildCanonicalQueryString(query);
    await this.handleCachedCatalogProxy({
      cacheKey: canonical
        ? `${STOREFRONT_CATEGORIES_CACHE_KEY}:${canonical}`
        : STOREFRONT_CATEGORIES_CACHE_KEY,
      ttlSeconds: BOOTSTRAP_TTL_SECONDS,
      downstreamPath: `/v1/catalog/categories${canonical ? `?${canonical}` : ''}`,
      req,
      res,
    });
  }

  async handleSizeRecommend(body: unknown, req: Request, res: Response): Promise<void> {
    let forwardedBody = body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const rec = { ...(body as Record<string, unknown>) };
      if (!rec.productSlug && typeof rec.slug === 'string' && rec.slug.trim()) {
        rec.productSlug = rec.slug.trim();
      }
      if (rec.fitPreference === 'SNUG') {
        rec.fitPreference = 'SLIM';
      } else if (rec.fitPreference === 'TRUE_TO_SIZE') {
        rec.fitPreference = 'REGULAR';
      }
      forwardedBody = rec;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/size-recommend`,
      req,
      body: forwardedBody,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  async handleRagQuery(
    body: unknown,
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    // Strip any client-spoofed privileged headers before optional JWT verification
    delete req.headers['x-user-id'];
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-user-email'];
    delete req.headers['x-user-name'];
    delete req.headers['x-loyalty-tier'];

    const rawUser = await this.jwtVerifier.verifyRequestOptional(req);
    const user: JwtAccessPayload | null = rawUser
      ? {
          ...rawUser,
          loyaltyTier: await resolveLiveCustomerLoyaltyTier({
            user: rawUser,
            redis: this.redis,
            proxy: this.proxy,
            authCustomerUrl: this.config.upstreams.authCustomerUrl,
            internalServiceSecret: this.config.internalServiceSecret,
          }),
        }
      : null;
    const bodyObj = asRecord(body) ?? {};
    const rawQuery =
      typeof bodyObj.query === 'string'
        ? bodyObj.query.trim()
        : typeof bodyObj.question === 'string'
          ? bodyObj.question.trim()
          : typeof bodyObj.q === 'string'
            ? bodyObj.q.trim()
            : '';

    if (!rawQuery || rawQuery.length > 2000) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Trường "query" (hoặc "question") phải là chuỗi từ 1 đến 2000 ký tự.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const limitCandidate = Number(bodyObj.limit ?? bodyObj.topK ?? 5);
    const limit =
      Number.isInteger(limitCandidate) && limitCandidate >= 1 && limitCandidate <= 20
        ? limitCandidate
        : 5;

    const headerGuestRaw = req.headers['x-guest-session-id'];
    const headerGuest = Array.isArray(headerGuestRaw) ? headerGuestRaw[0] : headerGuestRaw;
    const guestSessionId =
      typeof headerGuest === 'string' && headerGuest.trim().length > 0
        ? headerGuest.trim().slice(0, 128)
        : typeof bodyObj.guestSessionId === 'string' && bodyObj.guestSessionId.trim().length > 0
          ? bodyObj.guestSessionId.trim().slice(0, 128)
          : `guest-${createHash('sha256').update(clientIp).digest('hex').slice(0, 16)}`;

    // Stage 9A Fix B14: Route /bff/v1/storefront/rag/query through mcp-copilot:4010
    // so every Storefront RAG query passes through 8-Layer AI Guardrails & Telemetry
    // instead of bypassing directly to catalog-lookbook:4002.
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/rag-query`,
      req: user ? req : undefined,
      body: {
        query: rawQuery,
        portal: 'STOREFRONT',
        limit,
        topK: limit,
        guestSessionId,
        ...(user ? { userId: user.sub } : {}),
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
        ...(user
          ? {
              'x-user-id': user.sub,
              'x-user-email': user.email,
              'x-user-roles': Role.CUSTOMER,
              'x-actor-roles': Role.CUSTOMER,
              'x-loyalty-tier': user.loyaltyTier,
            }
          : {
              'x-user-roles': 'GUEST_CUSTOMER',
              'x-actor-roles': 'GUEST_CUSTOMER',
            }),
        'x-guest-session-id': guestSessionId,
        'x-client-ip': clientIp,
        'X-Forwarded-For': clientIp,
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(payload),
    );
  }

  async handleStorefrontChat(
    body: unknown,
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    // Strip any client-spoofed privileged headers before optional JWT verification
    delete req.headers['x-user-id'];
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-user-email'];
    delete req.headers['x-user-name'];
    delete req.headers['x-loyalty-tier'];

    const rawUser = await this.jwtVerifier.verifyRequestOptional(req);
    const user: JwtAccessPayload | null = rawUser
      ? {
          ...rawUser,
          loyaltyTier: await resolveLiveCustomerLoyaltyTier({
            user: rawUser,
            redis: this.redis,
            proxy: this.proxy,
            authCustomerUrl: this.config.upstreams.authCustomerUrl,
            internalServiceSecret: this.config.internalServiceSecret,
          }),
        }
      : null;

    const bodyObj = asRecord(body) ?? {};
    const signingSecret =
      this.config.guestOrderTokenSecret?.trim() || this.config.internalServiceSecret;
    const cookieGuest = extractCookieValue(req, [
      GUEST_SESSION_COOKIE_NAME,
      'atelier_guest_session_id',
    ]);
    const verifiedCookieGuestId = verifySignedGuestSessionCookie(
      cookieGuest,
      signingSecret,
    );
    const headerGuestRaw = req.headers['x-guest-session-id'];
    const headerGuest = Array.isArray(headerGuestRaw) ? headerGuestRaw[0] : headerGuestRaw;
    const bodyGuest =
      typeof bodyObj.guestSessionId === 'string' && bodyObj.guestSessionId.trim().length > 0
        ? bodyObj.guestSessionId.trim()
        : undefined;
    const explicitSignedGuest =
      verifySignedGuestSessionCookie(
        typeof headerGuest === 'string' ? headerGuest : undefined,
        signingSecret,
      ) ?? verifySignedGuestSessionCookie(bodyGuest, signingSecret);

    // Never trust raw unsigned guestSessionId header/body; require verified HMAC token or mint fresh ID.
    const resolvedGuestId = verifiedCookieGuestId ?? explicitSignedGuest;
    const guestSessionId = (
      resolvedGuestId ?? mintSignedGuestSession(signingSecret).guestSessionId
    ).slice(0, 128);
    if (!user && !verifiedCookieGuestId && typeof res.setHeader === 'function') {
      setSignedGuestSessionCookie(
        req,
        res,
        signGuestSessionId(guestSessionId, signingSecret),
        isProductionRuntime(this.config.nodeEnv),
      );
    }

    // Dedicated sliding-window rate limiter (20 req/min) keyed by userId OR guestSessionId + clientIp
    const bypassHeader = req.headers['x-load-test-bypass'];
    const isRateLimitBypassed =
      isLoadTestBypassAllowed(this.config) && bypassHeader === '1';

    if (isRateLimitBypassed) {
      res.setHeader('X-RateLimit-Limit', String(STOREFRONT_CHAT_RATE_LIMIT));
      res.setHeader('X-RateLimit-Remaining', String(STOREFRONT_CHAT_RATE_LIMIT));
    } else {
      const rateKey = user
        ? `user:${user.sub}`
        : `guest:${guestSessionId}:${clientIp}`;
      const [primaryWindow, guestIpWindow] = await Promise.all([
        this.incrementChatRateWindow(rateKey, STOREFRONT_CHAT_RATE_WINDOW_SECONDS),
        user
          ? Promise.resolve(null)
          : this.incrementChatRateWindow(
              `guest-ip:${clientIp}`,
              STOREFRONT_CHAT_RATE_WINDOW_SECONDS,
            ),
      ]);
      const primaryExceeded = primaryWindow.count > STOREFRONT_CHAT_RATE_LIMIT;
      const guestIpExceeded =
        guestIpWindow !== null && guestIpWindow.count > STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT;
      const remaining = Math.max(0, STOREFRONT_CHAT_RATE_LIMIT - primaryWindow.count);
      res.setHeader('X-RateLimit-Limit', String(STOREFRONT_CHAT_RATE_LIMIT));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (primaryExceeded || guestIpExceeded) {
        const retryAfter = Math.max(
          1,
          primaryExceeded
            ? primaryWindow.retryAfterSeconds
            : (guestIpWindow?.retryAfterSeconds ?? 1),
        );
        const appliedLimit = primaryExceeded
          ? STOREFRONT_CHAT_RATE_LIMIT
          : STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT;
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json(
          createApiErrorResponse(
            ErrorCode.RATE_LIMITED,
            `Bạn đang gửi tin nhắn quá nhanh (giới hạn ${appliedLimit} lượt/phút). Vui lòng thử lại sau ${retryAfter} giây.`,
            {
              bucket: primaryExceeded ? 'storefront_chat' : 'storefront_chat_ip',
              limit: appliedLimit,
              windowSeconds: STOREFRONT_CHAT_RATE_WINDOW_SECONDS,
              retryAfterSeconds: retryAfter,
            },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    }

    const rawMessage =
      typeof bodyObj.message === 'string'
        ? bodyObj.message.trim()
        : typeof bodyObj.prompt === 'string'
          ? bodyObj.prompt.trim()
          : '';
    if (!rawMessage || rawMessage.length > 2000) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tin nhắn tư vấn cần có từ 1 đến 2000 ký tự.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const existingContext = { ...(asRecord(bodyObj.context) ?? {}) };
    delete existingContext.userId;
    delete existingContext.roles;
    delete existingContext.channel;
    delete existingContext.isSuperAdmin;
    const safeSessionId =
      typeof bodyObj.sessionId === 'string' && bodyObj.sessionId.trim().length > 0
        ? bodyObj.sessionId.trim().slice(0, 128)
        : undefined;
    const safeHistory = Array.isArray(bodyObj.history)
      ? bodyObj.history.slice(-12)
      : undefined;
    const safeBodyProfile = asRecord(bodyObj.bodyProfile) ?? undefined;
    const safeBypassCache =
      typeof bodyObj.bypassCache === 'boolean' ? bodyObj.bypassCache : undefined;

    // HARD-FORCE portal = 'STOREFRONT' and allowlist ONLY safe storefront fields
    // (explicitly ignoring any client-supplied portal, caller, roles, or scope!)
    const forwardedBody: Record<string, unknown> = {
      message: rawMessage,
      portal: 'STOREFRONT',
      guestSessionId,
      ...(safeSessionId ? { sessionId: safeSessionId } : {}),
      ...(safeBypassCache !== undefined ? { bypassCache: safeBypassCache } : {}),
      ...(safeHistory ? { history: safeHistory } : {}),
      ...(safeBodyProfile ? { bodyProfile: safeBodyProfile } : {}),
      context: {
        ...existingContext,
        ...(safeBodyProfile ? { bodyProfile: safeBodyProfile } : {}),
        ...(safeHistory ? { history: safeHistory } : {}),
        portal: 'STOREFRONT',
        actorType: user ? 'CUSTOMER' : 'GUEST_CUSTOMER',
        guestSessionId,
        ...(user ? { userId: user.sub, loyaltyTier: user.loyaltyTier } : {}),
      },
    };

    const upstream = user
      ? await this.proxy.request({
          method: 'POST',
          url: `${this.config.upstreams.mcpCopilotUrl}/v1/copilot/chat`,
          req,
          body: forwardedBody,
          correlationId,
          timeoutMs: 65_000,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-user-id': user.sub,
            'x-user-roles': Role.CUSTOMER,
            'x-actor-roles': Role.CUSTOMER,
            'x-user-email': user.email,
            'x-loyalty-tier': user.loyaltyTier,
            'x-guest-session-id': guestSessionId,
            'x-client-ip': clientIp,
          },
        })
      : await this.proxy.request({
          method: 'POST',
          url: `${this.config.upstreams.mcpCopilotUrl}/v1/copilot/chat`,
          body: forwardedBody,
          correlationId,
          timeoutMs: 65_000,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-user-roles': 'GUEST_CUSTOMER',
            'x-actor-roles': 'GUEST_CUSTOMER',
            'x-guest-session-id': guestSessionId,
            'x-client-ip': clientIp,
            'X-Forwarded-For': clientIp,
          },
        });

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(payload),
    );
  }

  private async incrementChatRateWindow(
    rateKey: string,
    windowSeconds: number,
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const currentSlot = Math.floor(nowMs / windowMs);
    const prevSlot = currentSlot - 1;
    const elapsedRatio = (nowMs % windowMs) / windowMs;
    const prevWeight = 1 - elapsedRatio;

    const hashedKey = createHash('sha256').update(rateKey).digest('hex').slice(0, 24);
    const currentKey = `rl:bff:storefront_chat:${hashedKey}:${currentSlot}`;
    const prevKey = `rl:bff:storefront_chat:${hashedKey}:${prevSlot}`;

    const currentRes = await this.redis.incrWithTtlSafe(currentKey, windowSeconds * 2);
    if (currentRes !== null) {
      const prevRaw = await this.redis.getSafe(prevKey);
      const prevCount = prevRaw ? Number.parseInt(prevRaw, 10) || 0 : 0;
      const weightedCount = Math.ceil(prevCount * prevWeight) + currentRes.count;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (nowMs % windowMs)) / 1000),
      );
      return { count: weightedCount, retryAfterSeconds };
    }

    const cutoff = nowMs - windowMs;
    const existing = this.chatRateWindows.get(rateKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    active.push(nowMs);
    boundedMapSet(
      this.chatRateWindows,
      rateKey,
      active,
      1_500,
      (timestamps) => timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff,
    );

    const oldest = active[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { count: active.length, retryAfterSeconds };
  }

  async handleListProductReviewsBySlugOrId(
    slugOrId: string,
    query: Record<string, unknown>,
    req: Request,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmed = (slugOrId || '').trim();
    if (!trimmed) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã hoặc slug sản phẩm.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    let resolvedProductId = trimmed;
    if (!UUID_REGEX.test(trimmed)) {
      const cachedRaw = await this.redis.getSafe(`bff:storefront:product:${trimmed}`);
      let foundId: string | null = null;
      if (cachedRaw) {
        try {
          const parsed = JSON.parse(cachedRaw) as unknown;
          const dataObj = unwrapDataPayload(parsed);
          if (typeof dataObj?.id === 'string' && UUID_REGEX.test(dataObj.id)) {
            foundId = dataObj.id;
          }
        } catch {
          foundId = null;
        }
      }

      if (!foundId) {
        const productRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(trimmed)}`,
          req,
          correlationId,
          timeoutMs: 3000,
        });
        if (!productRes.ok) {
          this.proxy.sendProxyResponse(res, productRes, (payload) =>
            stripStorefrontSensitiveFields(payload),
          );
          return;
        }
        const productData = unwrapDataPayload(productRes.body);
        if (typeof productData?.id === 'string' && UUID_REGEX.test(productData.id)) {
          foundId = productData.id;
        }
      }

      if (!foundId) {
        res.status(404).json(
          createApiErrorResponse(
            ErrorCode.NOT_FOUND,
            `Không tìm thấy sản phẩm "${trimmed}".`,
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      resolvedProductId = foundId;
    }

    await this.handleListProductReviews(resolvedProductId, query, req, res);
  }

  async handleListProductReviews(
    productId: string,
    query: Record<string, unknown>,
    req: Request,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews/products/${encodeURIComponent(productId)}${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 2500,
    });

    if (!upstream.ok && upstream.status === 503) {
      res.status(200).json(
        createApiResponse(
          {
            productId,
            fitStats: null,
            reviews: [],
            sentimentSummary: {
              positiveCount: 0,
              neutralCount: 0,
              negativeCount: 0,
              positivePct: 0,
              neutralPct: 0,
              negativePct: 0,
              averageSentimentScore: 0,
              totalScored: 0,
            },
            total: 0,
            reviewsDegraded: true,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      enrichReviewEnvelopeWithSentiment(payload),
    );
  }

  async handleCreateReview(
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyRec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? { ...(body as Record<string, unknown>) }
        : {};
    const derivedUserName =
      typeof bodyRec.reviewerName === 'string' && bodyRec.reviewerName.trim().length > 0
        ? bodyRec.reviewerName.trim()
        : user.email.split('@')[0] || 'Khách hàng TryVibe';

    // Validate & sanitize optional Stage 8 review photoUrls (max 5 safe URLs)
    const rawPhotoUrls = bodyRec.photoUrls ?? bodyRec.photo_urls;
    if (rawPhotoUrls !== undefined) {
      if (!Array.isArray(rawPhotoUrls) || rawPhotoUrls.length > 5) {
        res.status(400).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Danh sách ảnh đánh giá (photoUrls) phải là mảng tối đa 5 đường dẫn hợp lệ.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      const sanitizedUrls: string[] = [];
      for (const entry of rawPhotoUrls) {
        if (typeof entry !== 'string') {
          res.status(400).json(
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Đường dẫn ảnh đánh giá không hợp lệ.',
              undefined,
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }
        const trimmedUrl = entry.trim();
        const isSafeUrl =
          trimmedUrl.startsWith('https://') ||
          trimmedUrl.startsWith('http://') ||
          trimmedUrl.startsWith('/media/');
        if (!isSafeUrl || trimmedUrl.length > 1000) {
          res.status(400).json(
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Ảnh đánh giá chỉ chấp nhận URL ảnh hợp lệ (https://, http:// hoặc /media/).',
              undefined,
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }
        sanitizedUrls.push(trimmedUrl);
      }
      bodyRec.photoUrls = sanitizedUrls;
      delete bodyRec.photo_urls;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/reviews`,
      req,
      body: bodyRec,
      correlationId,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-user-email': user.email,
        'x-user-name': derivedUserName,
      },
    });

    if (upstream.ok) {
      await this.cacheInvalidation.invalidateAndRevalidate(
        ['storefront', 'products', 'rack'],
        ['/', '/bo-suu-tap'],
        correlationId,
      );
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  private async handleCachedCatalogProxy(opts: {
    cacheKey: string;
    ttlSeconds: number;
    downstreamPath: string;
    req: Request;
    res: Response;
    transform?: (sanitized: unknown) => unknown;
  }): Promise<void> {
    const correlationId = getOrCreateCorrelationId(opts.req.headers as HeaderBag);

    const cachedRaw = await this.redis.getSafe(opts.cacheKey);
    if (cachedRaw) {
      opts.res.setHeader('X-Cache', 'HIT');
      opts.res.setHeader('X-Cache-Key', opts.cacheKey);
      opts.res.status(200).type('application/json').send(cachedRaw);
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}${opts.downstreamPath}`,
      req: opts.req,
      correlationId,
    });

    const baseSanitized = stripStorefrontSensitiveFields(upstream.body);
    const sanitizedBody =
      upstream.ok && opts.transform ? opts.transform(baseSanitized) : baseSanitized;
    if (upstream.ok) {
      const serialized = JSON.stringify(sanitizedBody);
      await this.redis.setSafe(opts.cacheKey, serialized, opts.ttlSeconds);
      opts.res.setHeader('X-Cache', 'MISS');
      opts.res.setHeader('X-Cache-Key', opts.cacheKey);
      opts.res.status(upstream.status).type('application/json').send(serialized);
      return;
    }

    opts.res.setHeader('X-Cache', 'MISS');
    opts.res.setHeader('X-Cache-Key', opts.cacheKey);
    this.proxy.sendProxyResponse(opts.res, upstream, () => sanitizedBody);
  }
}

@Controller('bff/v1')
export class StorefrontBffController {
  constructor(
    @Inject(StorefrontBffService) private readonly storefront: StorefrontBffService,
  ) {}

  @Get('storefront/bootstrap')
  async getBootstrap(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.storefront.handleBootstrap(req, res);
  }

  @Get(['storefront/rack-collection', 'rack-collection'])
  async getRackCollection(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.storefront.handleRackCollection(req, res);
  }

  @Get(['storefront/occasions', 'occasions'])
  async getOccasions(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.storefront.handleOccasions(req, res);
  }

  @Get(['storefront/seasons', 'seasons'])
  async getSeasons(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.storefront.handleSeasons(req, res);
  }

  @Post(['storefront/seasons/:seasonSlug/ai-restyle', 'seasons/:seasonSlug/ai-restyle'])
  async restyleSeason(
    @Param('seasonSlug') seasonSlug: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleSeasonAiRestyle(seasonSlug, body, req, res);
  }

  @Get('storefront/products')
  async listProducts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleListProducts(query, req, res);
  }

  @Get('storefront/products/:slugOrId/reviews')
  async listProductReviewsBySlugOrId(
    @Param('slugOrId') slugOrId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleListProductReviewsBySlugOrId(slugOrId, query, req, res);
  }

  @Get(['storefront/products/:slug', 'products/:slug'])
  async getProductBySlug(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleProductCompositeBySlug(slug, req, res);
  }

  @Post('storefront/chat')
  @UseGuards(CustomerAuthGuard)
  async chatStorefront(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleStorefrontChat(body, req, res);
  }

  @Get('storefront/categories')
  async listCategories(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query?: Record<string, unknown>,
  ): Promise<void> {
    await this.storefront.handleListCategories(req, res, query ?? {});
  }

  @Post('storefront/size-recommend')
  async recommendSize(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleSizeRecommend(body, req, res);
  }

  @Post('storefront/rag/query')
  @UseGuards(CustomerAuthGuard)
  async queryRag(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleRagQuery(body, req, res);
  }

  @Get('storefront/reviews/products/:productId')
  async listProductReviews(
    @Param('productId') productId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.storefront.handleListProductReviews(productId, query, req, res);
  }

  @Post('storefront/reviews')
  @UseGuards(JwtAuthGuard)
  async createReview(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.storefront.handleCreateReview(body, req, res, user);
  }
}
