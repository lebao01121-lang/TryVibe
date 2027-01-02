import { Inject, Injectable } from '@nestjs/common';
import { formatOutboundReplyForPlatform } from '@atelier/ai-harness';
import {
  OmnichannelPlatform,
  normalizeOmnichannelPlatform,
} from '@atelier/contracts';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  BFF_CONFIG_TOKEN,
  DEFAULT_OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER,
  DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
  type BffConfig,
} from '../config/env';

// ============================================================================
// Stage U2 (CHK-10 / BN-03): Omnichannel Livestream Traffic Funnel
// 1. Platform-Scoped Tier-0 / Semantic LRU RAM Cache (< 30 ms, 0% GPU load,
//    max 512 entries, TTL 10 min) for high-frequency deterministic FAQs.
// 2. Active LLM Stream Depth Tracker + Queue Depth Backpressure (100% Local AI 0₫).
// ============================================================================

export const TIER0_FAQ_CACHE_MAX_ENTRIES = 512;
export const TIER0_FAQ_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface Tier0FaqCacheEntry {
  cacheKey: string;
  platform: OmnichannelPlatform;
  intentId: string;
  formattedReplyVi: string;
  createdAtMs: number;
  expiresAtMs: number;
  hitCount: number;
}

export interface EvaluateTier0FaqInput {
  platform: OmnichannelPlatform;
  text: string;
  hasMediaAttachments?: boolean;
  externalOrderSn?: string | null;
  nowMs?: number;
}

export interface EvaluateTier0FaqResult {
  hit: boolean;
  intentId: string | null;
  replyTextVi: string | null;
  cacheKey: string | null;
  latencyMs: number;
}

export interface LlmTurnSlotLease {
  acquired: boolean;
  backpressureTriggered: boolean;
  activeLlmTurns: number;
  maxConcurrentStreams: number;
  zeroCostLocalMode: boolean;
  shouldDispatchToOnlineStaff: boolean;
  holdingReplyVi: string | null;
  release: () => void;
}

export interface OmnichannelFunnelMetrics {
  tier0CacheSize: number;
  tier0CacheMaxEntries: number;
  tier0CacheTtlMs: number;
  tier0Hits: number;
  tier0Misses: number;
  activeLlmTurns: number;
  peakActiveLlmTurns: number;
  maxConcurrentLlmStreams: number;
  allowZeroPiiCloudSpillover: boolean;
  zeroCostLocalMode: boolean;
  backpressureTriggeredCount: number;
}

interface DeterministicFaqRule {
  intentId: string;
  matches: (normalizedUnaccented: string, rawLower: string) => boolean;
  buildBaseAnswerVi: (platform: OmnichannelPlatform) => string;
}

// Excludes any message containing personal order/receipt refs, phone/email PII, or complaints/anger
const PERSONAL_OR_COMPLAINT_EXCLUSION_RE =
  /\b(?:ord|shp|tts|zlo|fbm|bl|rma|tx|inv)[-_]?[a-z0-9]{4,}\b|\b2[4-9]\d{4}[a-z0-9]{6,16}\b|\b57\d{14,20}\b|\b0[235789]\d{8,9}\b|@|\b(?:lua\s*dao|bao\s*cao|khieu\s*nai|1\s*sao|hoan\s*tien\s*ngay|huy\s*don|giao\s*tre|giao\s*sai|hang\s*rach|hang\s*loi|bung\s*chi|vet\s*ban|chua\s*nhan|chua\s*giao|kiem\s*tra\s*don|don\s*cua\s*toi|don\s*minh|ma\s*don)\b/iu;

const HOLDING_BACKPRESSURE_REPLY_VI =
  'Dạ hiện lưu lượng tin nhắn đến TryVibe đang tăng cao trong khung giờ Livestream/Flash Sale. Tin nhắn của anh/chị đã được hệ thống ghi nhận đầy đủ và chuyển ưu tiên đến chuyên viên CSKH trực tuyến để phản hồi ngay trong ít phút tới ạ!';

function stripVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function normalizeQueryForSemanticFaq(raw: string): string {
  return stripVietnameseDiacritics(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const DETERMINISTIC_FAQ_RULES: readonly DeterministicFaqRule[] = [
  {
    intentId: 'FAQ_SHIPPING_FEE_AND_TIME',
    matches: (norm) =>
      /\b(?:phi\s*ship|gia\s*ship|cuoc\s*ship|freeship|mien\s*phi\s*van\s*chuyen|mien\s*phi\s*ship|giao\s*hang\s*bao\s*lau|ship\s*bao\s*lau|may\s*ngay\s*nhan\s*duoc|thoi\s*gian\s*giao\s*hang|ship\s*tinh|ship\s*noi\s*thanh)\b/.test(
        norm,
      ),
    buildBaseAnswerVi: () =>
      'Dạ TryVibe hỗ trợ giao hàng toàn quốc từ 1–2 ngày làm việc tại nội thành TP.HCM/Hà Nội và 2–4 ngày tại các tỉnh thành khác. Đơn hàng từ 999.000₫ được miễn phí vận chuyển tiêu chuẩn (phí ship cơ bản cho đơn dưới 999.000₫ là 30.000₫) ạ.',
  },
  {
    intentId: 'FAQ_SIZE_EXCHANGE_POLICY_7_14_DAYS',
    matches: (norm) =>
      /\b(?:chinh\s*sach\s*doi|doi\s*size|doi\s*tra|doi\s*hang|hoan\s*tra|mac\s*khong\s*vua|chat\s*thi\s*doi|rong\s*thi\s*doi|bao\s*nhieu\s*ngay\s*duoc\s*doi)\b/.test(
        norm,
      ),
    buildBaseAnswerVi: () =>
      'Dạ TryVibe áp dụng chính sách hỗ trợ đổi size/mẫu trong vòng 7 ngày kể từ ngày nhận hàng (và ưu đãi lên đến 14 ngày đối với khách hàng hạng GOLD / DIAMOND VIP), với điều kiện sản phẩm còn nguyên tem mác, chưa qua giặt ủi và không thuộc nhóm phụ kiện/đồ lót hạn chế đổi trả ạ.',
  },
  {
    intentId: 'FAQ_STORE_HOURS_AND_SUPPORT',
    matches: (norm) =>
      /\b(?:gio\s*mo\s*cua|may\s*gio\s*mo\s*cua|may\s*gio\s*dong\s*cua|thoi\s*gian\s*lam\s*viec|gio\s*lam\s*viec|lich\s*lam\s*viec|mo\s*cua\s*den\s*may\s*gio)\b/.test(
        norm,
      ),
    buildBaseAnswerVi: () =>
      'Dạ hệ thống Atelier & đội ngũ CSKH TryVibe hoạt động từ 08:30 đến 22:00 tất cả các ngày trong tuần (kể cả Thứ Bảy và Chủ Nhật). Anh/chị cần tư vấn mẫu hoặc size cứ nhắn cho shop ngay nhé ạ!',
  },
  {
    intentId: 'FAQ_COD_INSPECTION_POLICY',
    matches: (norm) =>
      /\b(?:ship\s*cod|thanh\s*toan\s*khi\s*nhan|nhan\s*hang\s*kiem\s*tra|dong\s*kiem|kiem\s*tra\s*hang\s*truoc)\b/.test(
        norm,
      ),
    buildBaseAnswerVi: () =>
      'Dạ TryVibe có hỗ trợ thanh toán khi nhận hàng (COD) và đồng kiểm ngoại quan cùng bưu tá khi mở kiện (vui lòng giữ nguyên tem niêm phong & quay video mở hộp để được bảo vệ quyền lợi nhanh nhất) ạ.',
  },
  {
    intentId: 'FAQ_GREETING_WELCOME',
    matches: (norm) =>
      /^(?:xin\s*chao|chao\s*shop|hi\s*shop|hello\s*shop|shop\s*oi|alo\s*shop|chao\s*ban|hi|hello)(?:\s+cho\s+minh\s+hoi)?$/.test(
        norm,
      ),
    buildBaseAnswerVi: () =>
      'Dạ TryVibe Fashion Atelier xin chào anh/chị ạ! Shop có thể hỗ trợ tư vấn mẫu thiết kế, chọn size chuẩn số đo hay kiểm tra đơn hàng nào cho mình hôm nay ạ?',
  },
];

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

@Injectable()
export class OmnichannelTrafficFunnelService {
  private readonly lruCache = new Map<string, Tier0FaqCacheEntry>();
  private tier0Hits = 0;
  private tier0Misses = 0;
  private activeLlmTurns = 0;
  private peakActiveLlmTurns = 0;
  private backpressureTriggeredCount = 0;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  /**
   * Evaluates an inbound turn against the Platform-Scoped Tier-0 / Semantic LRU RAM Cache
   * (`< 30 ms`, `0%` GPU load, max `512` entries, TTL `10 min`).
   */
  evaluateTier0FaqCache(input: EvaluateTier0FaqInput): EvaluateTier0FaqResult {
    const startedNs = process.hrtime.bigint();
    const nowMs = input.nowMs ?? Date.now();
    const platform = normalizeOmnichannelPlatform(
      input.platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const rawText = (input.text ?? '').trim();

    if (!rawText || rawText.length > 260 || input.hasMediaAttachments) {
      this.tier0Misses += 1;
      return this.missResult(startedNs);
    }

    const normalizedQuery = normalizeQueryForSemanticFaq(rawText);
    if (
      !normalizedQuery ||
      Boolean(input.externalOrderSn && input.externalOrderSn.trim().length > 0) ||
      PERSONAL_OR_COMPLAINT_EXCLUSION_RE.test(rawText) ||
      PERSONAL_OR_COMPLAINT_EXCLUSION_RE.test(normalizedQuery)
    ) {
      this.tier0Misses += 1;
      return this.missResult(startedNs);
    }

    // 1. Check exact normalized semantic query in platform-scoped LRU cache
    const directSemanticKey = `${platform}::q::${normalizedQuery}`;
    const cachedDirect = this.getFreshLruEntry(directSemanticKey, nowMs);
    if (cachedDirect) {
      this.tier0Hits += 1;
      return {
        hit: true,
        intentId: cachedDirect.intentId,
        replyTextVi: cachedDirect.formattedReplyVi,
        cacheKey: directSemanticKey,
        latencyMs: this.elapsedMs(startedNs),
      };
    }

    // 2. Match high-frequency deterministic marketplace FAQ intent rules
    const rawLower = rawText.toLowerCase();
    const matchedRule = DETERMINISTIC_FAQ_RULES.find((rule) =>
      rule.matches(normalizedQuery, rawLower),
    );
    if (!matchedRule) {
      this.tier0Misses += 1;
      return this.missResult(startedNs);
    }

    const intentCacheKey = `${platform}::intent::${matchedRule.intentId}`;
    const existingIntentEntry = this.getFreshLruEntry(intentCacheKey, nowMs);
    if (existingIntentEntry) {
      // Also populate semantic query alias into bounded LRU so repeated phrasing hits in O(1)
      this.putLruEntry(
        directSemanticKey,
        platform,
        matchedRule.intentId,
        existingIntentEntry.formattedReplyVi,
        nowMs,
      );
      this.tier0Hits += 1;
      return {
        hit: true,
        intentId: existingIntentEntry.intentId,
        replyTextVi: existingIntentEntry.formattedReplyVi,
        cacheKey: intentCacheKey,
        latencyMs: this.elapsedMs(startedNs),
      };
    }

    const formatted = formatOutboundReplyForPlatform({
      platform,
      text: matchedRule.buildBaseAnswerVi(platform),
      visibility: 'PUBLIC',
      storefrontBaseUrl: this.config.storefrontUrl,
    });

    this.putLruEntry(
      intentCacheKey,
      platform,
      matchedRule.intentId,
      formatted.formattedText,
      nowMs,
    );
    this.putLruEntry(
      directSemanticKey,
      platform,
      matchedRule.intentId,
      formatted.formattedText,
      nowMs,
    );

    this.tier0Hits += 1;
    return {
      hit: true,
      intentId: matchedRule.intentId,
      replyTextVi: formatted.formattedText,
      cacheKey: intentCacheKey,
      latencyMs: this.elapsedMs(startedNs),
    };
  }

  /**
   * Acquires a bounded Local AI LLM stream slot. When `activeLlmTurns >= omnichannelMaxConcurrentLlmStreams`
   * (default `6`) and `!omnichannelAllowZeroPiiCloudSpillover` (`false` — `100% Local AI 0₫`),
   * immediately triggers Queue Depth Backpressure with a polite Vietnamese holding reply
   * and flags the session for online `ORDER_STAFF` dispatch (`0` cloud spillover cost!).
   */
  async tryAcquireLlmTurnSlot(options: {
    platform: OmnichannelPlatform;
    checkUpstreamLoad?: boolean;
    correlationId?: string;
  }): Promise<LlmTurnSlotLease> {
    const maxStreams =
      this.config.omnichannelMaxConcurrentLlmStreams ??
      DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS;
    const allowCloudSpillover =
      this.config.omnichannelAllowZeroPiiCloudSpillover ??
      DEFAULT_OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER;

    let upstreamActiveStreams = 0;
    let upstreamBackpressure = false;

    if (options.checkUpstreamLoad) {
      try {
        const loadResp = await this.proxy.request({
          method: 'GET',
          url: `${this.config.mcpCopilotUrl}/internal/chatbot/omnichannel/load-status`,
          correlationId: options.correlationId,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
          timeoutMs: 1_500,
          disableRetry: true,
        });
        if (loadResp.ok) {
          const data =
            asPlainRecord(asPlainRecord(loadResp.body)?.data) ??
            asPlainRecord(loadResp.body);
          if (typeof data?.activeOllamaStreams === 'number') {
            upstreamActiveStreams = Math.max(0, Math.floor(data.activeOllamaStreams));
          }
          if (data?.backpressureRecommended === true) {
            upstreamBackpressure = true;
          }
        }
      } catch {
        // Degrade gracefully to local BFF activeLlmTurns counter
      }
    }

    const effectiveActive = Math.max(this.activeLlmTurns, upstreamActiveStreams);
    if (
      (effectiveActive >= maxStreams || upstreamBackpressure) &&
      !allowCloudSpillover
    ) {
      this.backpressureTriggeredCount += 1;
      const formattedHolding = formatOutboundReplyForPlatform({
        platform: options.platform,
        text: HOLDING_BACKPRESSURE_REPLY_VI,
        visibility: 'PUBLIC',
        storefrontBaseUrl: this.config.storefrontUrl,
      });

      return {
        acquired: false,
        backpressureTriggered: true,
        activeLlmTurns: effectiveActive,
        maxConcurrentStreams: maxStreams,
        zeroCostLocalMode: true,
        shouldDispatchToOnlineStaff: true,
        holdingReplyVi: formattedHolding.formattedText,
        release: () => undefined,
      };
    }

    this.activeLlmTurns += 1;
    if (this.activeLlmTurns > this.peakActiveLlmTurns) {
      this.peakActiveLlmTurns = this.activeLlmTurns;
    }

    let released = false;
    return {
      acquired: true,
      backpressureTriggered: false,
      activeLlmTurns: this.activeLlmTurns,
      maxConcurrentStreams: maxStreams,
      zeroCostLocalMode: !allowCloudSpillover,
      shouldDispatchToOnlineStaff: false,
      holdingReplyVi: null,
      release: () => {
        if (!released) {
          released = true;
          this.activeLlmTurns = Math.max(0, this.activeLlmTurns - 1);
        }
      },
    };
  }

  /** Allows explicit manual caching of verified zero-PII FAQ responses into the 512-entry LRU. */
  putCustomFaqCacheEntry(
    platform: OmnichannelPlatform,
    rawQuery: string,
    replyVi: string,
    intentId = 'FAQ_CUSTOM_SEMANTIC',
    nowMs = Date.now(),
  ): string | null {
    const normalizedQuery = normalizeQueryForSemanticFaq(rawQuery);
    if (!normalizedQuery) {
      return null;
    }
    const formatted = formatOutboundReplyForPlatform({
      platform,
      text: replyVi,
      visibility: 'PUBLIC',
      storefrontBaseUrl: this.config.storefrontUrl,
    });
    const key = `${platform}::q::${normalizedQuery}`;
    this.putLruEntry(key, platform, intentId, formatted.formattedText, nowMs);
    return key;
  }

  getMetrics(): OmnichannelFunnelMetrics {
    const allowCloudSpillover =
      this.config.omnichannelAllowZeroPiiCloudSpillover ??
      DEFAULT_OMNICHANNEL_ALLOW_ZERO_PII_CLOUD_SPILLOVER;
    return {
      tier0CacheSize: this.lruCache.size,
      tier0CacheMaxEntries: TIER0_FAQ_CACHE_MAX_ENTRIES,
      tier0CacheTtlMs: TIER0_FAQ_CACHE_TTL_MS,
      tier0Hits: this.tier0Hits,
      tier0Misses: this.tier0Misses,
      activeLlmTurns: this.activeLlmTurns,
      peakActiveLlmTurns: this.peakActiveLlmTurns,
      maxConcurrentLlmStreams:
        this.config.omnichannelMaxConcurrentLlmStreams ??
        DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
      allowZeroPiiCloudSpillover: allowCloudSpillover,
      zeroCostLocalMode: !allowCloudSpillover,
      backpressureTriggeredCount: this.backpressureTriggeredCount,
    };
  }

  clearCacheForTesting(): void {
    this.lruCache.clear();
    this.tier0Hits = 0;
    this.tier0Misses = 0;
    this.backpressureTriggeredCount = 0;
  }

  private getFreshLruEntry(
    cacheKey: string,
    nowMs: number,
  ): Tier0FaqCacheEntry | null {
    const entry = this.lruCache.get(cacheKey);
    if (!entry) {
      return null;
    }
    if (nowMs > entry.expiresAtMs) {
      this.lruCache.delete(cacheKey);
      return null;
    }
    // Refresh LRU recency by deleting and re-inserting at tail
    this.lruCache.delete(cacheKey);
    entry.hitCount += 1;
    this.lruCache.set(cacheKey, entry);
    return entry;
  }

  private putLruEntry(
    cacheKey: string,
    platform: OmnichannelPlatform,
    intentId: string,
    formattedReplyVi: string,
    nowMs: number,
  ): void {
    if (this.lruCache.has(cacheKey)) {
      this.lruCache.delete(cacheKey);
    }
    this.lruCache.set(cacheKey, {
      cacheKey,
      platform,
      intentId,
      formattedReplyVi,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + TIER0_FAQ_CACHE_TTL_MS,
      hitCount: 0,
    });

    while (this.lruCache.size > TIER0_FAQ_CACHE_MAX_ENTRIES) {
      const oldestKey = this.lruCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.lruCache.delete(oldestKey);
    }
  }

  private elapsedMs(startedNs: bigint): number {
    return Number((Number(process.hrtime.bigint() - startedNs) / 1_000_000).toFixed(3));
  }

  private missResult(startedNs: bigint): EvaluateTier0FaqResult {
    return {
      hit: false,
      intentId: null,
      replyTextVi: null,
      cacheKey: null,
      latencyMs: this.elapsedMs(startedNs),
    };
  }
}
