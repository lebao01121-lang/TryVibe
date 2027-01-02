import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  CreateKolProductKpiContractInputSchema,
  CreateKolViewRewardRuleInputSchema,
  ErrorCode,
  IssueKolPortalTokenInputSchema,
  KolItemAttributionSource,
  KolKpiContractStatus,
  KolKpiScopeType,
  KolOrderItemEscrowStatus,
  KolVideoPayoutStatus,
  KolVideoPlatformSchema,
  KolVideoVerificationMethod,
  PublicKolPortalSnapshotDtoSchema,
  ReviewKolVideoSubmissionInputSchema,
  SubmitKolPortalVideoInputSchema,
  toIso,
  toIsoNullable,
  UpdateKolProductKpiContractInputSchema,
  UpdateKolViewRewardRuleInputSchema,
  type IssueKolPortalTokenResponseDto,
  type KolCreatorOAuthConnectionDto,
  type KolKpiMilestoneTierDto,
  type KolOrderItemAttributionDto,
  type KolPortalTokenSummaryDto,
  type KolProductKpiContractDto,
  type KolVideoPlatform,
  type KolVideoSubmissionDto,
  type KolViewRewardRuleDto,
  type KolViewRewardTierDto,
  type PublicKolPortalSnapshotDto,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const KOL_PORTAL_TOKEN_RE = /^[a-f0-9]{32,128}$/i;
const DAY_MS = 86_400_000;

export const FRAUD_HOLD_VELOCITY_REASON_VI =
  'Phát hiện cụm đơn lặp bất thường từ cùng một người mua — Tạm khóa mở thưởng chờ quản trị kiểm duyệt';

export const ANOMALY_VIEW_BOT_REASON_VI =
  'Cảnh báo lượt xem tăng đột biến nhưng tương tác và lượt bấm link bằng 0 — Nghi vấn buff view ảo, chờ quản trị duyệt tay';

const ALLOWED_VIDEO_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.watch',
  'instagram.com',
  'www.instagram.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

export function hashKolPortalTokenSha256(rawToken: string): string {
  return createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

export function normalizeHashtag(rawTag: string): string {
  const cleaned = rawTag.trim().replace(/^#+/, '').toLowerCase().normalize('NFC');
  return cleaned ? `#${cleaned}` : '';
}

export function extractNormalizedHashtags(captionText: string): string[] {
  const matches = captionText.normalize('NFC').match(/#[\p{L}\p{N}_]+/gu) ?? [];
  const seen = new Set<string>();
  for (const m of matches) {
    const norm = normalizeHashtag(m);
    if (norm.length >= 2) seen.add(norm);
  }
  return [...seen];
}

export function validateAndExtractVideoTarget(
  rawUrl: string,
  platform: KolVideoPlatform,
  explicitExternalId?: string,
): { canonicalUrl: string; externalVideoId: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Đường dẫn video không đúng định dạng URL hợp lệ.',
    );
  }
  const host = parsed.hostname.trim().toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !ALLOWED_VIDEO_HOSTS.has(host)
  ) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Đường dẫn video bắt buộc dùng HTTPS từ tên miền chính thức của TikTok, Facebook, Instagram hoặc YouTube.',
    );
  }

  if (explicitExternalId && explicitExternalId.trim()) {
    return {
      canonicalUrl: parsed.toString(),
      externalVideoId: explicitExternalId.trim().slice(0, 160),
    };
  }

  const path = parsed.pathname;
  const vParam = parsed.searchParams.get('v')?.trim();
  const patterns = [
    /\/video\/([0-9]{6,32})/i,
    /\/shorts\/([A-Za-z0-9_-]{6,64})/i,
    /\/reel\/([A-Za-z0-9_-]{5,64})/i,
    /\/reels\/([A-Za-z0-9_-]{5,64})/i,
    /\/videos\/([0-9]{5,32})/i,
  ];
  for (const re of patterns) {
    const m = path.match(re);
    if (m?.[1]) {
      return { canonicalUrl: parsed.toString(), externalVideoId: m[1].slice(0, 160) };
    }
  }
  if (host === 'youtu.be' && path.length > 2) {
    return {
      canonicalUrl: parsed.toString(),
      externalVideoId: path.replace(/^\/+/, '').split('/')[0]!.slice(0, 160),
    };
  }
  if (vParam) {
    return { canonicalUrl: parsed.toString(), externalVideoId: vParam.slice(0, 160) };
  }
  const fallbackHash = createHash('sha256')
    .update(`${platform}:${host}${path}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return { canonicalUrl: parsed.toString(), externalVideoId: `vid_${fallbackHash}` };
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function makeShortCode(prefix: string): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${ymd}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

export interface AttributedOrderItemInput {
  orderItemId: string;
  productId?: string | null;
  skuId?: string | null;
  skuCode?: string | null;
  productName?: string | null;
  categorySlug?: string | null;
  qty: number;
  unitPriceVnd?: number;
}

const AdminCreateKolVideoSchema = SubmitKolPortalVideoInputSchema.extend({
  affiliateId: z.string().regex(UUID_RE, 'affiliateId phải là UUID hợp lệ.'),
  isPublic: z.boolean().optional(),
});

interface KpiContractRow {
  id: string;
  contract_code: string;
  affiliate_id: string;
  affiliate_code?: string | null;
  affiliate_name?: string | null;
  campaign_id: string | null;
  campaign_name?: string | null;
  title_vi: string;
  scope_type: 'PRODUCT' | 'CATEGORY' | 'ALL_CATALOG';
  target_product_ids_jsonb: string[] | string;
  target_product_names_jsonb: string[] | string;
  target_category_slug: string | null;
  milestones_jsonb: KolKpiMilestoneTierDto[] | string;
  return_escrow_days: number;
  starts_at: Date | string;
  ends_at: Date | string | null;
  pending_escrow_qty: number;
  cancelled_or_rma_qty: number;
  qualified_net_qty: number;
  unlocked_bonus_vnd: string | number | bigint;
  settled_bonus_vnd: string | number | bigint;
  unlocked_tiers_jsonb: number[] | string;
  fraud_hold: boolean;
  fraud_hold_reason_vi: string | null;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'EXPIRED' | 'CANCELLED';
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ItemAttributionRow {
  id: string;
  affiliate_id: string;
  affiliate_code: string;
  order_id: string;
  order_code: string;
  order_item_id: string;
  order_channel: string;
  attribution_source: 'MARKETPLACE_CREATOR' | 'VOUCHER_CODE' | 'SHORTLINK_UTM';
  product_id: string | null;
  sku_id: string | null;
  sku_code: string | null;
  product_name: string | null;
  ordered_qty: number;
  cancelled_qty: number;
  rma_returned_qty: number;
  unit_price_vnd: string | number | bigint;
  buyer_fingerprint: string | null;
  escrow_status:
    | 'PENDING_DELIVERY'
    | 'ESCROW_HOLD'
    | 'QUALIFIED'
    | 'VOIDED_CANCEL_RMA'
    | 'FLAGGED_SUSPICIOUS';
  delivered_at: Date | string | null;
  qualifies_after_at: Date | string | null;
  qualified_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ViewRewardRuleRow {
  id: string;
  rule_code: string;
  campaign_id: string | null;
  campaign_name?: string | null;
  title_vi: string;
  required_hashtags_jsonb: string[] | string;
  min_public_days: number;
  min_engagement_rate_bps: number;
  min_shortlink_clicks: number;
  min_attributed_orders: number;
  max_reward_cap_per_video_vnd: string | number | bigint;
  view_tiers_jsonb: KolViewRewardTierDto[] | string;
  is_active: boolean;
  starts_at: Date | string;
  ends_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface VideoSubmissionRow {
  id: string;
  affiliate_id: string;
  affiliate_code?: string | null;
  affiliate_name?: string | null;
  rule_id: string | null;
  rule_code?: string | null;
  rule_title_vi?: string | null;
  campaign_id: string | null;
  product_id: string | null;
  platform: KolVideoPlatform;
  video_url: string;
  external_video_id: string;
  verification_method: 'CREATOR_OAUTH' | 'PORTAL_SUBMIT' | 'ADMIN_MANUAL';
  caption_text: string;
  detected_hashtags_jsonb: string[] | string;
  hashtag_matched: boolean;
  is_public: boolean;
  published_at: Date | string;
  public_days_count: number;
  views_count: string | number | bigint;
  likes_count: string | number | bigint;
  comments_count: string | number | bigint;
  shares_count: string | number | bigint;
  engagement_rate_bps: number;
  attributed_clicks_count: number;
  attributed_orders_count: number;
  calculated_view_reward_vnd: string | number | bigint;
  capped_view_reward_vnd: string | number | bigint;
  anomaly_flag: boolean;
  anomaly_reason_vi: string | null;
  payout_status:
    | 'PENDING_HOLD'
    | 'ANOMALY_REVIEW'
    | 'APPROVED_FOR_PAYOUT'
    | 'SETTLED'
    | 'REJECTED';
  reviewed_by_email: string | null;
  review_note_vi: string | null;
  reviewed_at: Date | string | null;
  settlement_id: string | null;
  last_synced_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PortalTokenRow {
  id: string;
  affiliate_id: string;
  token_prefix: string;
  label_vi: string | null;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
  issued_by_email: string | null;
  created_at: Date | string;
}

interface CreatorOAuthRow {
  id: string;
  affiliate_id: string;
  platform: KolVideoPlatform;
  creator_open_id: string | null;
  creator_handle: string | null;
  creator_display_name: string | null;
  token_expires_at: Date | string | null;
  scopes_text: string | null;
  status: 'CONNECTED' | 'EXPIRED' | 'REVOKED';
  connected_at: Date | string;
  updated_at: Date | string;
}

const serviceInstances = new WeakMap<PaymentDbService, KolPortalAndViewsService>();

export function getOrCreateKolPortalAndViewsService(
  db: PaymentDbService,
  config?: PaymentPromoConfig,
): KolPortalAndViewsService {
  let inst = serviceInstances.get(db);
  if (!inst) {
    inst = new KolPortalAndViewsService(db, config);
    serviceInstances.set(db, inst);
  }
  return inst;
}

@Injectable()
export class KolPortalAndViewsService {
  // shortcut: in-memory 10-min OAuth state nonce cache; upgrade to Redis SET NX when horizontally scaling payment-promo
  private readonly consumedOAuthNonces = new Map<string, number>();

  constructor(
    private readonly db: PaymentDbService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {
    serviceInstances.set(db, this);
  }

  private get vaultSecret(): string {
    const envVaultKey = (process.env.AGENCY_VAULT_ENCRYPTION_KEY ?? '').trim();
    if (isProductionRuntime(this.config?.nodeEnv)) {
      if (
        Buffer.byteLength(envVaultKey, 'utf8') < 32 ||
        /^atelier_.*2026!?$/i.test(envVaultKey)
      ) {
        throw new PaymentApiException(
          HttpStatus.INTERNAL_SERVER_ERROR,
          ErrorCode.INTERNAL_ERROR,
          'AGENCY_VAULT_ENCRYPTION_KEY (>= 32 bytes) là bắt buộc trong môi trường production.',
        );
      }
      return envVaultKey;
    }
    return (
      envVaultKey ||
      this.config?.internalServiceSecret ||
      'tryvibe-kol-creator-oauth-fallback-secret-2026'
    );
  }

  private deriveAesKey(saltHex: string): Buffer {
    return Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(this.vaultSecret, 'utf8'),
        Buffer.from(saltHex, 'utf8'),
        Buffer.from('tryvibe:kol-creator-oauth:v1', 'utf8'),
        32,
      ),
    );
  }

  encryptCreatorTokens(tokens: Record<string, unknown>, affiliateId: string): {
    ciphertextB64: string;
    ivB64: string;
    authTagB64: string;
  } {
    const iv = randomBytes(12);
    const key = this.deriveAesKey(affiliateId);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`kol-oauth:${affiliateId}`, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(tokens), 'utf8'),
      cipher.final(),
    ]);
    return {
      ciphertextB64: encrypted.toString('base64'),
      ivB64: iv.toString('base64'),
      authTagB64: cipher.getAuthTag().toString('base64'),
    };
  }

  decryptCreatorTokens(
    row: {
      affiliate_id: string;
      encrypted_tokens_payload: string | null;
      payload_iv: string | null;
      payload_auth_tag: string | null;
    },
  ): Record<string, unknown> | null {
    if (!row.encrypted_tokens_payload || !row.payload_iv || !row.payload_auth_tag) {
      return null;
    }
    try {
      const key = this.deriveAesKey(row.affiliate_id);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(row.payload_iv, 'base64'),
      );
      decipher.setAAD(Buffer.from(`kol-oauth:${row.affiliate_id}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(row.payload_auth_tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(row.encrypted_tokens_payload, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      return JSON.parse(plain) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  // ==========================================================================
  // Mappers
  // ==========================================================================

  private mapKpiContractRow(row: KpiContractRow): KolProductKpiContractDto {
    const milestones = parseJsonArray<KolKpiMilestoneTierDto>(row.milestones_jsonb)
      .map((m) => ({
        tierOrder: Number(m.tierOrder ?? 1),
        targetSoldQty: Number(m.targetSoldQty ?? 1),
        bonusVnd: Number(m.bonusVnd ?? 0),
        labelVi: String(m.labelVi ?? ''),
      }))
      .sort((a, b) => a.tierOrder - b.tierOrder || a.targetSoldQty - b.targetSoldQty);

    return {
      id: row.id,
      contractCode: row.contract_code,
      affiliateId: row.affiliate_id,
      ...(row.affiliate_code ? { affiliateCode: row.affiliate_code } : {}),
      ...(row.affiliate_name ? { affiliateName: row.affiliate_name } : {}),
      campaignId: row.campaign_id ?? null,
      campaignName: row.campaign_name ?? null,
      titleVi: row.title_vi,
      scopeType: row.scope_type,
      targetProductIds: parseJsonArray<string>(row.target_product_ids_jsonb).map(String),
      targetProductNames: parseJsonArray<string>(row.target_product_names_jsonb).map(String),
      targetCategorySlug: row.target_category_slug ?? null,
      milestones,
      returnEscrowDays: Number(row.return_escrow_days ?? 14),
      startsAt: toIso(row.starts_at),
      endsAt: toIsoNullable(row.ends_at),
      pendingEscrowQty: Number(row.pending_escrow_qty ?? 0),
      cancelledOrRmaQty: Number(row.cancelled_or_rma_qty ?? 0),
      qualifiedNetQty: Number(row.qualified_net_qty ?? 0),
      unlockedBonusVnd: Number(row.unlocked_bonus_vnd ?? 0),
      settledBonusVnd: Number(row.settled_bonus_vnd ?? 0),
      unlockedTiers: parseJsonArray<number>(row.unlocked_tiers_jsonb).map((n) => Number(n)),
      fraudHold: Boolean(row.fraud_hold),
      fraudHoldReasonVi: row.fraud_hold_reason_vi ?? null,
      status: row.status,
      notes: row.notes ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapItemAttributionRow(row: ItemAttributionRow): KolOrderItemAttributionDto {
    const ordered = Number(row.ordered_qty ?? 0);
    const cancelled = Number(row.cancelled_qty ?? 0);
    const rma = Number(row.rma_returned_qty ?? 0);
    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code,
      orderId: row.order_id,
      orderCode: row.order_code,
      orderItemId: row.order_item_id,
      orderChannel: row.order_channel,
      attributionSource: row.attribution_source,
      productId: row.product_id ?? null,
      skuId: row.sku_id ?? null,
      skuCode: row.sku_code ?? null,
      productName: row.product_name ?? null,
      orderedQty: ordered,
      cancelledQty: cancelled,
      rmaReturnedQty: rma,
      netEligibleQty: Math.max(0, ordered - cancelled - rma),
      unitPriceVnd: Number(row.unit_price_vnd ?? 0),
      buyerFingerprint: row.buyer_fingerprint ?? null,
      escrowStatus: row.escrow_status,
      deliveredAt: toIsoNullable(row.delivered_at),
      qualifiesAfterAt: toIsoNullable(row.qualifies_after_at),
      qualifiedAt: toIsoNullable(row.qualified_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapViewRuleRow(row: ViewRewardRuleRow): KolViewRewardRuleDto {
    const tiers = parseJsonArray<KolViewRewardTierDto>(row.view_tiers_jsonb)
      .map((t) => ({
        minViews: Number(t.minViews ?? 1),
        rewardVnd: Number(t.rewardVnd ?? 0),
        labelVi: String(t.labelVi ?? ''),
      }))
      .sort((a, b) => a.minViews - b.minViews);

    return {
      id: row.id,
      ruleCode: row.rule_code,
      campaignId: row.campaign_id ?? null,
      campaignName: row.campaign_name ?? null,
      titleVi: row.title_vi,
      requiredHashtags: parseJsonArray<string>(row.required_hashtags_jsonb)
        .map(normalizeHashtag)
        .filter(Boolean),
      minPublicDays: Number(row.min_public_days ?? 7),
      minEngagementRateBps: Number(row.min_engagement_rate_bps ?? 100),
      minShortlinkClicks: Number(row.min_shortlink_clicks ?? 5),
      minAttributedOrders: Number(row.min_attributed_orders ?? 0),
      maxRewardCapPerVideoVnd: Number(row.max_reward_cap_per_video_vnd ?? 5_000_000),
      viewTiers: tiers,
      isActive: Boolean(row.is_active),
      startsAt: toIso(row.starts_at),
      endsAt: toIsoNullable(row.ends_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapVideoSubmissionRow(row: VideoSubmissionRow): KolVideoSubmissionDto {
    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      ...(row.affiliate_code ? { affiliateCode: row.affiliate_code } : {}),
      ...(row.affiliate_name ? { affiliateName: row.affiliate_name } : {}),
      ruleId: row.rule_id ?? null,
      ruleCode: row.rule_code ?? null,
      ruleTitleVi: row.rule_title_vi ?? null,
      campaignId: row.campaign_id ?? null,
      productId: row.product_id ?? null,
      platform: row.platform,
      videoUrl: row.video_url,
      externalVideoId: row.external_video_id,
      verificationMethod: row.verification_method,
      captionText: row.caption_text ?? '',
      detectedHashtags: parseJsonArray<string>(row.detected_hashtags_jsonb).map(String),
      hashtagMatched: Boolean(row.hashtag_matched),
      isPublic: Boolean(row.is_public),
      publishedAt: toIso(row.published_at),
      publicDaysCount: Number(row.public_days_count ?? 0),
      viewsCount: Number(row.views_count ?? 0),
      likesCount: Number(row.likes_count ?? 0),
      commentsCount: Number(row.comments_count ?? 0),
      sharesCount: Number(row.shares_count ?? 0),
      engagementRateBps: Number(row.engagement_rate_bps ?? 0),
      attributedClicksCount: Number(row.attributed_clicks_count ?? 0),
      attributedOrdersCount: Number(row.attributed_orders_count ?? 0),
      calculatedViewRewardVnd: Number(row.calculated_view_reward_vnd ?? 0),
      cappedViewRewardVnd: Number(row.capped_view_reward_vnd ?? 0),
      anomalyFlag: Boolean(row.anomaly_flag),
      anomalyReasonVi: row.anomaly_reason_vi ?? null,
      payoutStatus: row.payout_status,
      reviewedByEmail: row.reviewed_by_email ?? null,
      reviewNoteVi: row.review_note_vi ?? null,
      reviewedAt: toIsoNullable(row.reviewed_at),
      settlementId: row.settlement_id ?? null,
      lastSyncedAt: toIso(row.last_synced_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapPortalTokenRow(row: PortalTokenRow): KolPortalTokenSummaryDto {
    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      tokenPrefix: row.token_prefix,
      labelVi: row.label_vi ?? null,
      expiresAt: toIso(row.expires_at),
      revokedAt: toIsoNullable(row.revoked_at),
      lastUsedAt: toIsoNullable(row.last_used_at),
      issuedByEmail: row.issued_by_email ?? null,
      createdAt: toIso(row.created_at),
    };
  }

  private mapOAuthRow(row: CreatorOAuthRow): KolCreatorOAuthConnectionDto {
    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      platform: row.platform,
      creatorOpenId: row.creator_open_id ?? null,
      creatorHandle: row.creator_handle ?? null,
      creatorDisplayName: row.creator_display_name ?? null,
      tokenExpiresAt: toIsoNullable(row.token_expires_at),
      scopesText: row.scopes_text ?? null,
      status: row.status,
      connectedAt: toIso(row.connected_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  // ==========================================================================
  // Stage 2: Per-Item Attribution, Anti-Fake-Order Velocity Guard & 14d Escrow
  // ==========================================================================

  mapLedgerSourceToItemSource(
    rawSource: string | null | undefined,
  ): 'MARKETPLACE_CREATOR' | 'VOUCHER_CODE' | 'SHORTLINK_UTM' {
    const up = (rawSource ?? '').trim().toUpperCase();
    if (
      up === 'MARKETPLACE_CREATOR' ||
      up === 'TIKTOK_CREATOR' ||
      up === 'SHOPEE_AFFILIATE'
    ) {
      return KolItemAttributionSource.MARKETPLACE_CREATOR;
    }
    if (up === 'VOUCHER' || up === 'VOUCHER_CODE') {
      return KolItemAttributionSource.VOUCHER_CODE;
    }
    return KolItemAttributionSource.SHORTLINK_UTM;
  }

  async recordAttributedOrderItems(
    params: {
      affiliateId: string;
      affiliateCode: string;
      orderId: string;
      orderCode: string;
      orderChannel?: string | null;
      attributionSource: string;
      buyerFingerprint?: string | null;
      items: readonly AttributedOrderItemInput[];
    },
    executor: AtelierDbExecutor = this.db,
  ): Promise<{ recordedItems: number; fraudHoldTriggered: boolean }> {
    if (!params.items || params.items.length === 0) {
      return { recordedItems: 0, fraudHoldTriggered: false };
    }
    const itemSource = this.mapLedgerSourceToItemSource(params.attributionSource);
    const channel = (params.orderChannel ?? 'STOREFRONT').trim().toUpperCase().slice(0, 32);
    const fp = params.buyerFingerprint?.trim().slice(0, 128) || null;

    let recordedItems = 0;
    for (const item of params.items) {
      const qty = Math.max(0, Math.trunc(Number(item.qty ?? 0)));
      const itemId = (item.orderItemId ?? '').trim().slice(0, 80);
      if (qty <= 0 || !itemId) continue;

      const productUuid =
        item.productId && UUID_RE.test(item.productId.trim()) ? item.productId.trim() : null;
      const skuUuid =
        item.skuId && UUID_RE.test(item.skuId.trim()) ? item.skuId.trim() : null;

      await executor.query(
        `
        INSERT INTO kol_order_item_attributions (
          id, affiliate_id, affiliate_code, order_id, order_code, order_item_id,
          order_channel, attribution_source, product_id, sku_id, sku_code, product_name,
          ordered_qty, unit_price_vnd, buyer_fingerprint, escrow_status
        )
        VALUES (
          $1::uuid, $2::uuid, $3, $4::uuid, $5, $6,
          $7, $8, $9::uuid, $10::uuid, $11, $12,
          $13::int, $14::bigint, $15, 'PENDING_DELIVERY'
        )
        ON CONFLICT (affiliate_id, order_id, order_item_id) DO UPDATE SET
          ordered_qty = EXCLUDED.ordered_qty,
          unit_price_vnd = EXCLUDED.unit_price_vnd,
          product_id = COALESCE(EXCLUDED.product_id, kol_order_item_attributions.product_id),
          sku_id = COALESCE(EXCLUDED.sku_id, kol_order_item_attributions.sku_id),
          sku_code = COALESCE(EXCLUDED.sku_code, kol_order_item_attributions.sku_code),
          product_name = COALESCE(EXCLUDED.product_name, kol_order_item_attributions.product_name),
          buyer_fingerprint = COALESCE(EXCLUDED.buyer_fingerprint, kol_order_item_attributions.buyer_fingerprint),
          updated_at = NOW()
        `,
        [
          randomUUID(),
          params.affiliateId,
          params.affiliateCode,
          params.orderId,
          params.orderCode.slice(0, 48),
          itemId,
          channel,
          itemSource,
          productUuid,
          skuUuid,
          item.skuCode?.trim().slice(0, 64) || null,
          item.productName?.trim().slice(0, 255) || null,
          qty,
          Math.max(0, Math.round(Number(item.unitPriceVnd ?? 0))),
          fp,
        ],
      );
      recordedItems += 1;
    }

    let fraudHoldTriggered = false;
    if (fp && recordedItems > 0) {
      const velRes = await executor.query<{
        distinct_orders_48h: string | number;
        qty_24h: string | number;
      }>(
        `
        SELECT
          COUNT(DISTINCT order_id) FILTER (
            WHERE created_at >= NOW() - INTERVAL '48 hours'
          )::int AS distinct_orders_48h,
          COALESCE(SUM(GREATEST(0, ordered_qty - cancelled_qty - rma_returned_qty)) FILTER (
            WHERE created_at >= NOW() - INTERVAL '24 hours'
          ), 0)::int AS qty_24h
        FROM kol_order_item_attributions
        WHERE affiliate_id = $1::uuid
          AND buyer_fingerprint = $2
          AND escrow_status <> 'VOIDED_CANCEL_RMA'
        `,
        [params.affiliateId, fp],
      );
      const distinctOrders48h = Number(velRes.rows[0]?.distinct_orders_48h ?? 0);
      const qty24h = Number(velRes.rows[0]?.qty_24h ?? 0);

      if (distinctOrders48h >= 4 || qty24h >= 25) {
        fraudHoldTriggered = true;
        await executor.query(
          `
          UPDATE kol_product_kpi_contracts
          SET fraud_hold = TRUE,
              fraud_hold_reason_vi = $2,
              updated_at = NOW()
          WHERE affiliate_id = $1::uuid
            AND status = 'ACTIVE'
          `,
          [params.affiliateId, FRAUD_HOLD_VELOCITY_REASON_VI],
        );
      }
    }

    return { recordedItems, fraudHoldTriggered };
  }

  async onOrderDeliveredItems(params: {
    orderId?: string;
    orderCode?: string;
    deliveredAt: string;
  }): Promise<{ updatedItems: number }> {
    const itemsRes = params.orderId
      ? await this.db.query<ItemAttributionRow>(
          `SELECT * FROM kol_order_item_attributions WHERE order_id = $1::uuid AND escrow_status <> 'VOIDED_CANCEL_RMA'`,
          [params.orderId],
        )
      : params.orderCode
        ? await this.db.query<ItemAttributionRow>(
            `SELECT * FROM kol_order_item_attributions WHERE order_code = $1 AND escrow_status <> 'VOIDED_CANCEL_RMA'`,
            [params.orderCode],
          )
        : { rows: [] as ItemAttributionRow[] };

    if (itemsRes.rows.length === 0) {
      return { updatedItems: 0 };
    }

    const affiliateIds = [...new Set(itemsRes.rows.map((r) => r.affiliate_id))];
    const contractsRes = await this.db.query<{
      affiliate_id: string;
      max_escrow_days: string | number | null;
    }>(
      `
      SELECT affiliate_id, MAX(return_escrow_days)::int AS max_escrow_days
      FROM kol_product_kpi_contracts
      WHERE affiliate_id = ANY($1::uuid[])
        AND status = 'ACTIVE'
      GROUP BY affiliate_id
      `,
      [affiliateIds],
    );
    const escrowDaysByAffiliate = new Map<string, number>();
    for (const row of contractsRes.rows) {
      if (row.max_escrow_days !== null && row.max_escrow_days !== undefined) {
        escrowDaysByAffiliate.set(row.affiliate_id, Math.max(0, Number(row.max_escrow_days)));
      }
    }

    const deliveredMs = new Date(params.deliveredAt).getTime();
    const safeDeliveredMs = Number.isNaN(deliveredMs) ? Date.now() : deliveredMs;
    const deliveredIso = new Date(safeDeliveredMs).toISOString();
    const nowMs = Date.now();

    let updatedItems = 0;
    for (const affiliateId of affiliateIds) {
      const escrowDays = escrowDaysByAffiliate.get(affiliateId) ?? 14;
      const qualifiesAfterMs = safeDeliveredMs + escrowDays * DAY_MS;
      const qualifiesAfterIso = new Date(qualifiesAfterMs).toISOString();
      const immediateQualified = escrowDays === 0 && qualifiesAfterMs <= nowMs;
      const nextStatus = immediateQualified
        ? KolOrderItemEscrowStatus.QUALIFIED
        : KolOrderItemEscrowStatus.ESCROW_HOLD;

      const upd = params.orderId
        ? await this.db.query<{ id: string }>(
            `
            UPDATE kol_order_item_attributions
            SET delivered_at = COALESCE(delivered_at, $3::timestamptz),
                qualifies_after_at = $4::timestamptz,
                qualified_at = CASE WHEN $5::boolean THEN COALESCE(qualified_at, $3::timestamptz) ELSE qualified_at END,
                escrow_status = CASE WHEN escrow_status = 'QUALIFIED' THEN 'QUALIFIED' ELSE $6 END,
                updated_at = NOW()
            WHERE affiliate_id = $1::uuid
              AND order_id = $2::uuid
              AND escrow_status <> 'VOIDED_CANCEL_RMA'
            RETURNING id
            `,
            [
              affiliateId,
              params.orderId,
              deliveredIso,
              qualifiesAfterIso,
              immediateQualified,
              nextStatus,
            ],
          )
        : await this.db.query<{ id: string }>(
            `
            UPDATE kol_order_item_attributions
            SET delivered_at = COALESCE(delivered_at, $3::timestamptz),
                qualifies_after_at = $4::timestamptz,
                qualified_at = CASE WHEN $5::boolean THEN COALESCE(qualified_at, $3::timestamptz) ELSE qualified_at END,
                escrow_status = CASE WHEN escrow_status = 'QUALIFIED' THEN 'QUALIFIED' ELSE $6 END,
                updated_at = NOW()
            WHERE affiliate_id = $1::uuid
              AND order_code = $2
              AND escrow_status <> 'VOIDED_CANCEL_RMA'
            RETURNING id
            `,
            [
              affiliateId,
              params.orderCode,
              deliveredIso,
              qualifiesAfterIso,
              immediateQualified,
              nextStatus,
            ],
          );
      updatedItems += upd.rows.length;
    }

    for (const affiliateId of affiliateIds) {
      await this.reconcileKolKpiContracts({ affiliateId });
    }
    return { updatedItems };
  }

  async onOrderCancelledItems(params: {
    orderId?: string;
    orderCode?: string;
  }): Promise<{ cancelledItems: number }> {
    const upd = params.orderId
      ? await this.db.query<{ affiliate_id: string }>(
          `
          UPDATE kol_order_item_attributions
          SET cancelled_qty = ordered_qty,
              escrow_status = 'VOIDED_CANCEL_RMA',
              updated_at = NOW()
          WHERE order_id = $1::uuid
            AND escrow_status <> 'VOIDED_CANCEL_RMA'
          RETURNING affiliate_id
          `,
          [params.orderId],
        )
      : params.orderCode
        ? await this.db.query<{ affiliate_id: string }>(
            `
            UPDATE kol_order_item_attributions
            SET cancelled_qty = ordered_qty,
                escrow_status = 'VOIDED_CANCEL_RMA',
                updated_at = NOW()
            WHERE order_code = $1
              AND escrow_status <> 'VOIDED_CANCEL_RMA'
            RETURNING affiliate_id
            `,
            [params.orderCode],
          )
        : { rows: [] as Array<{ affiliate_id: string }> };

    const affiliateIds = [...new Set(upd.rows.map((r) => r.affiliate_id))];
    for (const affiliateId of affiliateIds) {
      await this.reconcileKolKpiContracts({ affiliateId });
    }
    return { cancelledItems: upd.rows.length };
  }

  async onOrderRmaClawbackItems(params: {
    orderId?: string;
    orderCode?: string;
    isFullRefund?: boolean;
    items?: ReadonlyArray<{
      orderItemId?: string;
      productId?: string | null;
      skuId?: string | null;
      skuCode?: string | null;
      returnedQty: number;
    }>;
  }): Promise<{ updatedItems: number }> {
    const rowsRes = params.orderId
      ? await this.db.query<ItemAttributionRow>(
          `SELECT * FROM kol_order_item_attributions WHERE order_id = $1::uuid`,
          [params.orderId],
        )
      : params.orderCode
        ? await this.db.query<ItemAttributionRow>(
            `SELECT * FROM kol_order_item_attributions WHERE order_code = $1`,
            [params.orderCode],
          )
        : { rows: [] as ItemAttributionRow[] };

    if (rowsRes.rows.length === 0) {
      return { updatedItems: 0 };
    }

    let updatedItems = 0;
    const affiliateIds = new Set<string>();

    if (params.items && params.items.length > 0) {
      for (const reqItem of params.items) {
        const retQty = Math.max(0, Math.trunc(Number(reqItem.returnedQty ?? 0)));
        if (retQty <= 0) continue;

        const target = rowsRes.rows.find(
          (r) =>
            (reqItem.orderItemId && r.order_item_id === reqItem.orderItemId) ||
            (reqItem.skuId && r.sku_id && r.sku_id.toLowerCase() === reqItem.skuId.toLowerCase()) ||
            (reqItem.skuCode &&
              r.sku_code &&
              r.sku_code.toUpperCase() === reqItem.skuCode.toUpperCase()) ||
            (reqItem.productId &&
              r.product_id &&
              r.product_id.toLowerCase() === reqItem.productId.toLowerCase()),
        );
        if (!target) continue;

        const maxReturnable = Math.max(0, target.ordered_qty - target.cancelled_qty);
        const nextRmaQty = Math.min(maxReturnable, target.rma_returned_qty + retQty);
        const netLeft = target.ordered_qty - target.cancelled_qty - nextRmaQty;
        const nextStatus =
          netLeft <= 0 ? KolOrderItemEscrowStatus.VOIDED_CANCEL_RMA : target.escrow_status;

        await this.db.query(
          `
          UPDATE kol_order_item_attributions
          SET rma_returned_qty = $2::int,
              escrow_status = $3,
              updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [target.id, nextRmaQty, nextStatus],
        );
        target.rma_returned_qty = nextRmaQty;
        target.escrow_status = nextStatus;
        affiliateIds.add(target.affiliate_id);
        updatedItems += 1;
      }
    } else if (params.isFullRefund) {
      for (const row of rowsRes.rows) {
        const fullRet = Math.max(0, row.ordered_qty - row.cancelled_qty);
        await this.db.query(
          `
          UPDATE kol_order_item_attributions
          SET rma_returned_qty = $2::int,
              escrow_status = 'VOIDED_CANCEL_RMA',
              updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [row.id, fullRet],
        );
        affiliateIds.add(row.affiliate_id);
        updatedItems += 1;
      }
    }

    for (const affiliateId of affiliateIds) {
      await this.reconcileKolKpiContracts({ affiliateId });
    }
    return { updatedItems };
  }

  private itemMatchesContractScope(
    item: ItemAttributionRow,
    contract: KpiContractRow,
    targetProductIdSet: Set<string>,
    targetProductNameSet: Set<string>,
  ): boolean {
    const itemCreatedMs = new Date(item.created_at).getTime();
    const startsMs = new Date(contract.starts_at).getTime();
    const endsMs = contract.ends_at ? new Date(contract.ends_at).getTime() : null;
    if (!Number.isNaN(startsMs) && !Number.isNaN(itemCreatedMs) && itemCreatedMs < startsMs - 60_000) {
      return false;
    }
    if (endsMs !== null && !Number.isNaN(endsMs) && !Number.isNaN(itemCreatedMs) && itemCreatedMs > endsMs) {
      return false;
    }

    if (contract.scope_type === KolKpiScopeType.ALL_CATALOG) {
      return true;
    }
    if (contract.scope_type === KolKpiScopeType.PRODUCT) {
      if (item.product_id && targetProductIdSet.has(item.product_id.toLowerCase())) {
        return true;
      }
      if (item.sku_id && targetProductIdSet.has(item.sku_id.toLowerCase())) {
        return true;
      }
      if (item.sku_code && targetProductIdSet.has(item.sku_code.toLowerCase())) {
        return true;
      }
      if (
        item.product_name &&
        targetProductNameSet.size > 0 &&
        targetProductNameSet.has(item.product_name.trim().toLowerCase())
      ) {
        return true;
      }
      return false;
    }
    // CATEGORY scope
    if (item.product_id && targetProductIdSet.has(item.product_id.toLowerCase())) {
      return true;
    }
    const catSlug = (contract.target_category_slug ?? '').trim().toLowerCase();
    if (!catSlug) return targetProductIdSet.size === 0;
    const prodNameNorm = (item.product_name ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-');
    return prodNameNorm.includes(catSlug);
  }

  async reconcileKolKpiContracts(
    opts: { nowIso?: string; affiliateId?: string } = {},
  ): Promise<{
    promotedItemCount: number;
    reconciledContractsCount: number;
    contracts: KolProductKpiContractDto[];
  }> {
    const effectiveDate = opts.nowIso ? new Date(opts.nowIso) : new Date();
    const effectiveIso = Number.isNaN(effectiveDate.getTime())
      ? new Date().toISOString()
      : effectiveDate.toISOString();

    const promoteParams: unknown[] = [effectiveIso];
    const promoteAffiliateClause =
      opts.affiliateId && UUID_RE.test(opts.affiliateId)
        ? `AND affiliate_id = $${promoteParams.push(opts.affiliateId)}::uuid`
        : '';

    const promotedRes = await this.db.query<{ id: string }>(
      `
      UPDATE kol_order_item_attributions
      SET escrow_status = 'QUALIFIED',
          qualified_at = COALESCE(qualified_at, $1::timestamptz),
          updated_at = NOW()
      WHERE escrow_status = 'ESCROW_HOLD'
        AND qualifies_after_at IS NOT NULL
        AND qualifies_after_at <= $1::timestamptz
        AND (ordered_qty - cancelled_qty - rma_returned_qty) > 0
        ${promoteAffiliateClause}
      RETURNING id
      `,
      promoteParams,
    );

    const contractParams: unknown[] = [];
    const contractClauses = [`c.status IN ('ACTIVE', 'COMPLETED')`];
    if (opts.affiliateId && UUID_RE.test(opts.affiliateId)) {
      contractParams.push(opts.affiliateId);
      contractClauses.push(`c.affiliate_id = $${contractParams.length}::uuid`);
    }

    const contractsRes = await this.db.query<KpiContractRow>(
      `
      SELECT c.*, a.code AS affiliate_code, a.display_name AS affiliate_name,
             mc.name AS campaign_name
      FROM kol_product_kpi_contracts c
      JOIN kol_affiliates a ON a.id = c.affiliate_id
      LEFT JOIN marketing_campaigns mc ON mc.id = c.campaign_id
      WHERE ${contractClauses.join(' AND ')}
      ORDER BY c.created_at DESC
      `,
      contractParams,
    );

    const updatedContracts: KolProductKpiContractDto[] = [];
    for (const contract of contractsRes.rows) {
      const itemsRes = await this.db.query<ItemAttributionRow>(
        `SELECT * FROM kol_order_item_attributions WHERE affiliate_id = $1::uuid`,
        [contract.affiliate_id],
      );

      const targetIdSet = new Set(
        parseJsonArray<string>(contract.target_product_ids_jsonb).map((v) =>
          String(v).trim().toLowerCase(),
        ),
      );
      const targetNameSet = new Set(
        parseJsonArray<string>(contract.target_product_names_jsonb).map((v) =>
          String(v).trim().toLowerCase(),
        ),
      );

      let pendingEscrowQty = 0;
      let cancelledOrRmaQty = 0;
      let qualifiedNetQty = 0;

      for (const item of itemsRes.rows) {
        if (!this.itemMatchesContractScope(item, contract, targetIdSet, targetNameSet)) {
          continue;
        }
        const cancelledAndRma = Number(item.cancelled_qty ?? 0) + Number(item.rma_returned_qty ?? 0);
        const netQty = Math.max(0, Number(item.ordered_qty ?? 0) - cancelledAndRma);
        cancelledOrRmaQty += cancelledAndRma;

        if (
          item.escrow_status === KolOrderItemEscrowStatus.PENDING_DELIVERY ||
          item.escrow_status === KolOrderItemEscrowStatus.ESCROW_HOLD
        ) {
          pendingEscrowQty += netQty;
        } else if (item.escrow_status === KolOrderItemEscrowStatus.QUALIFIED) {
          qualifiedNetQty += netQty;
        }
      }

      const milestones = parseJsonArray<KolKpiMilestoneTierDto>(contract.milestones_jsonb)
        .map((m) => ({
          tierOrder: Number(m.tierOrder ?? 1),
          targetSoldQty: Number(m.targetSoldQty ?? 1),
          bonusVnd: Number(m.bonusVnd ?? 0),
          labelVi: String(m.labelVi ?? ''),
        }))
        .sort((a, b) => a.tierOrder - b.tierOrder || a.targetSoldQty - b.targetSoldQty);

      const settledBonusVnd = Number(contract.settled_bonus_vnd ?? 0);
      let unlockedTiers: number[] = parseJsonArray<number>(contract.unlocked_tiers_jsonb).map(Number);
      let unlockedBonusVnd = Number(contract.unlocked_bonus_vnd ?? 0);

      // CRITICAL FINANCIAL LOCK: never unlock bonus tiers while fraud_hold is true!
      if (!contract.fraud_hold) {
        const eligibleTiers = milestones.filter((m) => qualifiedNetQty >= m.targetSoldQty);
        unlockedTiers = eligibleTiers.map((m) => m.tierOrder);
        const calculatedBonus = eligibleTiers.reduce((sum, m) => sum + m.bonusVnd, 0);
        unlockedBonusVnd = Math.max(settledBonusVnd, calculatedBonus);
      } else {
        // Hold any unsettled bonus while fraud_hold is active
        unlockedBonusVnd = settledBonusVnd;
      }

      const updRes = await this.db.query<KpiContractRow>(
        `
        UPDATE kol_product_kpi_contracts
        SET pending_escrow_qty = $2::int,
            cancelled_or_rma_qty = $3::int,
            qualified_net_qty = $4::int,
            unlocked_bonus_vnd = $5::bigint,
            unlocked_tiers_jsonb = $6::jsonb,
            updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [
          contract.id,
          pendingEscrowQty,
          cancelledOrRmaQty,
          qualifiedNetQty,
          unlockedBonusVnd,
          JSON.stringify(unlockedTiers),
        ],
      );

      updatedContracts.push(
        this.mapKpiContractRow({
          ...updRes.rows[0]!,
          affiliate_code: contract.affiliate_code,
          affiliate_name: contract.affiliate_name,
          campaign_name: contract.campaign_name,
        }),
      );
    }

    return {
      promotedItemCount: promotedRes.rows.length,
      reconciledContractsCount: updatedContracts.length,
      contracts: updatedContracts,
    };
  }

  // ==========================================================================
  // KPI Contracts CRUD
  // ==========================================================================

  async listKpiContracts(rawQuery: Record<string, unknown> = {}): Promise<{
    items: KolProductKpiContractDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (typeof rawQuery.affiliateId === 'string' && UUID_RE.test(rawQuery.affiliateId.trim())) {
      params.push(rawQuery.affiliateId.trim());
      clauses.push(`c.affiliate_id = $${params.length}::uuid`);
    }
    if (typeof rawQuery.campaignId === 'string' && UUID_RE.test(rawQuery.campaignId.trim())) {
      params.push(rawQuery.campaignId.trim());
      clauses.push(`c.campaign_id = $${params.length}::uuid`);
    }
    if (typeof rawQuery.status === 'string' && rawQuery.status.trim()) {
      params.push(rawQuery.status.trim().toUpperCase());
      clauses.push(`c.status = $${params.length}`);
    }
    if (rawQuery.fraudHold === 'true' || rawQuery.fraudHold === true) {
      clauses.push(`c.fraud_hold = TRUE`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<KpiContractRow>(
      `
      SELECT c.*, a.code AS affiliate_code, a.display_name AS affiliate_name,
             mc.name AS campaign_name
      FROM kol_product_kpi_contracts c
      JOIN kol_affiliates a ON a.id = c.affiliate_id
      LEFT JOIN marketing_campaigns mc ON mc.id = c.campaign_id
      ${whereSql}
      ORDER BY c.created_at DESC
      `,
      params,
    );
    const items = res.rows.map((r) => this.mapKpiContractRow(r));
    return { items, total: items.length };
  }

  async createKpiContract(rawBody: unknown): Promise<KolProductKpiContractDto> {
    const parsed = CreateKolProductKpiContractInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo hợp đồng KPI sản lượng KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    if (!UUID_RE.test(input.affiliateId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh KOL (affiliateId) không phải UUID hợp lệ.',
      );
    }

    const affRes = await this.db.query<{ id: string; code: string; display_name: string }>(
      `SELECT id, code, display_name FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
      [input.affiliateId],
    );
    if (!affRes.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy hồ sơ KOL để gán hợp đồng KPI.',
      );
    }

    const contractCode = (input.contractCode?.trim() || makeShortCode('KPI-KOL')).toUpperCase();
    const campaignId =
      input.campaignId && UUID_RE.test(input.campaignId) ? input.campaignId : null;
    const startsAt = input.startsAt ? new Date(input.startsAt).toISOString() : new Date().toISOString();
    const endsAt = input.endsAt ? new Date(input.endsAt).toISOString() : null;
    const sortedMilestones = [...input.milestones].sort(
      (a, b) => a.tierOrder - b.tierOrder || a.targetSoldQty - b.targetSoldQty,
    );

    const insRes = await this.db.query<KpiContractRow>(
      `
      INSERT INTO kol_product_kpi_contracts (
        id, contract_code, affiliate_id, campaign_id, title_vi, scope_type,
        target_product_ids_jsonb, target_product_names_jsonb, target_category_slug,
        milestones_jsonb, return_escrow_days, starts_at, ends_at, status, notes
      )
      VALUES (
        $1::uuid, $2, $3::uuid, $4::uuid, $5, $6,
        $7::jsonb, $8::jsonb, $9,
        $10::jsonb, $11::int, $12::timestamptz, $13::timestamptz, $14, $15
      )
      RETURNING *
      `,
      [
        randomUUID(),
        contractCode,
        input.affiliateId,
        campaignId,
        input.titleVi,
        input.scopeType,
        JSON.stringify(input.targetProductIds),
        JSON.stringify(input.targetProductNames),
        input.targetCategorySlug ?? null,
        JSON.stringify(sortedMilestones),
        input.returnEscrowDays,
        startsAt,
        endsAt,
        input.status ?? KolKpiContractStatus.ACTIVE,
        input.notes ?? null,
      ],
    );

    const reconciled = await this.reconcileKolKpiContracts({ affiliateId: input.affiliateId });
    return (
      reconciled.contracts.find((c) => c.id === insRes.rows[0]!.id) ??
      this.mapKpiContractRow({
        ...insRes.rows[0]!,
        affiliate_code: affRes.rows[0].code,
        affiliate_name: affRes.rows[0].display_name,
      })
    );
  }

  async updateKpiContract(id: string, rawBody: unknown): Promise<KolProductKpiContractDto> {
    if (!UUID_RE.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã hợp đồng KPI không hợp lệ.',
      );
    }
    const parsed = UpdateKolProductKpiContractInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật hợp đồng KPI sản lượng không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existingRes = await this.db.query<KpiContractRow>(
      `
      SELECT c.*, a.code AS affiliate_code, a.display_name AS affiliate_name
      FROM kol_product_kpi_contracts c
      JOIN kol_affiliates a ON a.id = c.affiliate_id
      WHERE c.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy hợp đồng KPI sản lượng cần cập nhật.',
      );
    }

    const input = parsed.data;
    const nextFraudHold = input.fraudHold !== undefined ? input.fraudHold : existing.fraud_hold;
    const nextFraudReason =
      input.fraudHold === false && input.fraudHoldReasonVi === undefined
        ? null
        : input.fraudHoldReasonVi !== undefined
          ? input.fraudHoldReasonVi
          : existing.fraud_hold_reason_vi;

    const updRes = await this.db.query<KpiContractRow>(
      `
      UPDATE kol_product_kpi_contracts
      SET title_vi = COALESCE($2, title_vi),
          scope_type = COALESCE($3, scope_type),
          target_product_ids_jsonb = COALESCE($4::jsonb, target_product_ids_jsonb),
          target_product_names_jsonb = COALESCE($5::jsonb, target_product_names_jsonb),
          target_category_slug = CASE WHEN $6::boolean THEN $7 ELSE target_category_slug END,
          milestones_jsonb = COALESCE($8::jsonb, milestones_jsonb),
          return_escrow_days = COALESCE($9::int, return_escrow_days),
          ends_at = CASE WHEN $10::boolean THEN $11::timestamptz ELSE ends_at END,
          status = COALESCE($12, status),
          fraud_hold = $13::boolean,
          fraud_hold_reason_vi = $14,
          notes = CASE WHEN $15::boolean THEN $16 ELSE notes END,
          updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        input.titleVi ?? null,
        input.scopeType ?? null,
        input.targetProductIds ? JSON.stringify(input.targetProductIds) : null,
        input.targetProductNames ? JSON.stringify(input.targetProductNames) : null,
        input.targetCategorySlug !== undefined,
        input.targetCategorySlug ?? null,
        input.milestones ? JSON.stringify(input.milestones) : null,
        input.returnEscrowDays ?? null,
        input.endsAt !== undefined,
        input.endsAt ? new Date(input.endsAt).toISOString() : null,
        input.status ?? null,
        nextFraudHold,
        nextFraudReason,
        input.notes !== undefined,
        input.notes ?? null,
      ],
    );

    const reconciled = await this.reconcileKolKpiContracts({ affiliateId: existing.affiliate_id });
    return (
      reconciled.contracts.find((c) => c.id === existing.id) ??
      this.mapKpiContractRow({
        ...updRes.rows[0]!,
        affiliate_code: existing.affiliate_code,
        affiliate_name: existing.affiliate_name,
      })
    );
  }

  // ==========================================================================
  // Stage 3: SHA-256 Magic-Link Tokens (kol_portal_tokens)
  // ==========================================================================

  async listKolPortalTokens(affiliateId: string): Promise<{
    items: KolPortalTokenSummaryDto[];
    activeToken: KolPortalTokenSummaryDto | null;
  }> {
    if (!UUID_RE.test(affiliateId.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh KOL không hợp lệ.',
      );
    }
    const res = await this.db.query<PortalTokenRow>(
      `
      SELECT id, affiliate_id, token_prefix, label_vi, expires_at, revoked_at, last_used_at, issued_by_email, created_at
      FROM kol_portal_tokens
      WHERE affiliate_id = $1::uuid
      ORDER BY created_at DESC
      LIMIT 20
      `,
      [affiliateId.trim()],
    );
    const items = res.rows.map((r) => this.mapPortalTokenRow(r));
    const nowMs = Date.now();
    const activeToken =
      items.find((t) => !t.revokedAt && new Date(t.expiresAt).getTime() > nowMs) ?? null;
    return { items, activeToken };
  }

  async issueKolPortalToken(
    affiliateId: string,
    rawBody: unknown,
    actor?: { userId?: string | null; email?: string | null },
  ): Promise<IssueKolPortalTokenResponseDto> {
    if (!UUID_RE.test(affiliateId.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh KOL không hợp lệ.',
      );
    }
    const parsed = IssueKolPortalTokenInputSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Tham số cấp liên kết cổng KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const affRes = await this.db.query<{ id: string; code: string; status: string }>(
      `SELECT id, code, status FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
      [affiliateId.trim()],
    );
    const affiliate = affRes.rows[0];
    if (!affiliate) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy hồ sơ KOL cần cấp liên kết.',
      );
    }

    const rawToken = randomBytes(24).toString('hex');
    const tokenHash = hashKolPortalTokenSha256(rawToken);
    const tokenPrefix = rawToken.slice(0, 10);
    const expiresAt = new Date(Date.now() + parsed.data.expiresInDays * DAY_MS).toISOString();
    const issuedByUserId =
      actor?.userId && UUID_RE.test(actor.userId) ? actor.userId : null;
    const tokenId = randomUUID();

    const created = await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE kol_portal_tokens SET revoked_at = NOW() WHERE affiliate_id = $1::uuid AND revoked_at IS NULL`,
        [affiliate.id],
      );
      const ins = await tx.query<PortalTokenRow>(
        `
        INSERT INTO kol_portal_tokens (
          id, affiliate_id, token_hash, token_prefix, label_vi, expires_at, issued_by_user_id, issued_by_email
        )
        VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::timestamptz, $7::uuid, $8)
        RETURNING id, affiliate_id, token_prefix, label_vi, expires_at, revoked_at, last_used_at, issued_by_email, created_at
        `,
        [
          tokenId,
          affiliate.id,
          tokenHash,
          tokenPrefix,
          parsed.data.labelVi ?? `Cổng đối tác KOL ${affiliate.code}`,
          expiresAt,
          issuedByUserId,
          actor?.email?.trim() || null,
        ],
      );
      return ins.rows[0]!;
    });

    return {
      tokenId: created.id,
      affiliateId: affiliate.id,
      affiliateCode: affiliate.code,
      rawToken,
      tokenPrefix,
      portalPath: `/kol-portal/${rawToken}`,
      labelVi: created.label_vi ?? null,
      expiresAt: toIso(created.expires_at),
      createdAt: toIso(created.created_at),
    };
  }

  async revokeKolPortalToken(
    affiliateId: string,
    tokenId?: string | null,
    hardDelete = false,
  ): Promise<{ revokedCount: number; hardDeleted: boolean }> {
    if (!UUID_RE.test(affiliateId.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh KOL không hợp lệ.',
      );
    }
    const specificToken =
      tokenId && tokenId !== 'active' && UUID_RE.test(tokenId.trim()) ? tokenId.trim() : null;

    if (hardDelete) {
      const del = specificToken
        ? await this.db.query<{ id: string }>(
            `DELETE FROM kol_portal_tokens WHERE affiliate_id = $1::uuid AND id = $2::uuid RETURNING id`,
            [affiliateId.trim(), specificToken],
          )
        : await this.db.query<{ id: string }>(
            `DELETE FROM kol_portal_tokens WHERE affiliate_id = $1::uuid RETURNING id`,
            [affiliateId.trim()],
          );
      return { revokedCount: del.rows.length, hardDeleted: true };
    }

    const upd = specificToken
      ? await this.db.query<{ id: string }>(
          `
          UPDATE kol_portal_tokens
          SET revoked_at = COALESCE(revoked_at, NOW())
          WHERE affiliate_id = $1::uuid AND id = $2::uuid
          RETURNING id
          `,
          [affiliateId.trim(), specificToken],
        )
      : await this.db.query<{ id: string }>(
          `
          UPDATE kol_portal_tokens
          SET revoked_at = NOW()
          WHERE affiliate_id = $1::uuid AND revoked_at IS NULL
          RETURNING id
          `,
          [affiliateId.trim()],
        );
    return { revokedCount: upd.rows.length, hardDeleted: false };
  }

  private async resolveActiveTokenAffiliate(rawToken: string): Promise<{
    tokenId: string;
    tokenExpiresAt: string;
    affiliate: {
      id: string;
      code: string;
      display_name: string;
      channel_type: 'TIKTOK' | 'INSTAGRAM' | 'YOUTUBE' | 'FACEBOOK' | 'CUSTOMER_REFERRAL';
      social_handle: string | null;
      tier_level: 'NANO' | 'MICRO' | 'MACRO' | 'AMBASSADOR';
      commission_rate_bps: number;
    };
  }> {
    const clean = (rawToken ?? '').trim();
    if (!KOL_PORTAL_TOKEN_RE.test(clean)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Liên kết cổng đối tác KOL không đúng định dạng bảo mật.',
      );
    }
    const tokenHash = hashKolPortalTokenSha256(clean);
    const res = await this.db.query<{
      token_id: string;
      expires_at: Date | string;
      revoked_at: Date | string | null;
      id: string;
      code: string;
      display_name: string;
      channel_type: 'TIKTOK' | 'INSTAGRAM' | 'YOUTUBE' | 'FACEBOOK' | 'CUSTOMER_REFERRAL';
      social_handle: string | null;
      tier_level: 'NANO' | 'MICRO' | 'MACRO' | 'AMBASSADOR' | null;
      commission_rate_bps: number;
      status: string;
    }>(
      `
      SELECT
        t.id AS token_id,
        t.expires_at,
        t.revoked_at,
        a.id,
        a.code,
        a.display_name,
        a.channel_type,
        a.social_handle,
        a.tier_level,
        a.commission_rate_bps,
        a.status
      FROM kol_portal_tokens t
      JOIN kol_affiliates a ON a.id = t.affiliate_id
      WHERE t.token_hash = $1
      LIMIT 1
      `,
      [tokenHash],
    );
    const row = res.rows[0];
    if (
      !row ||
      row.revoked_at !== null ||
      new Date(row.expires_at).getTime() <= Date.now() ||
      row.status !== 'ACTIVE'
    ) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Liên kết cổng đối tác KOL không hợp lệ, đã hết hạn hoặc đã bị thu hồi.',
      );
    }

    await this.db.query(`UPDATE kol_portal_tokens SET last_used_at = NOW() WHERE id = $1::uuid`, [
      row.token_id,
    ]);

    return {
      tokenId: row.token_id,
      tokenExpiresAt: toIso(row.expires_at),
      affiliate: {
        id: row.id,
        code: row.code,
        display_name: row.display_name,
        channel_type: row.channel_type,
        social_handle: row.social_handle,
        tier_level: row.tier_level ?? 'MICRO',
        commission_rate_bps: Number(row.commission_rate_bps ?? 800),
      },
    };
  }

  // ==========================================================================
  // Stage 3: View/Hashtag Reward Rules & 3-Gate Anti-View-Bot Video Engine
  // ==========================================================================

  async listViewRewardRules(rawQuery: Record<string, unknown> = {}): Promise<{
    items: KolViewRewardRuleDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (typeof rawQuery.campaignId === 'string' && UUID_RE.test(rawQuery.campaignId.trim())) {
      params.push(rawQuery.campaignId.trim());
      clauses.push(`r.campaign_id = $${params.length}::uuid`);
    }
    if (rawQuery.isActive === 'true' || rawQuery.isActive === true) {
      clauses.push(`r.is_active = TRUE`);
    } else if (rawQuery.isActive === 'false' || rawQuery.isActive === false) {
      clauses.push(`r.is_active = FALSE`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<ViewRewardRuleRow>(
      `
      SELECT r.*, mc.name AS campaign_name
      FROM kol_view_reward_rules r
      LEFT JOIN marketing_campaigns mc ON mc.id = r.campaign_id
      ${whereSql}
      ORDER BY r.is_active DESC, r.created_at DESC
      `,
      params,
    );
    const items = res.rows.map((r) => this.mapViewRuleRow(r));
    return { items, total: items.length };
  }

  async createViewRewardRule(rawBody: unknown): Promise<KolViewRewardRuleDto> {
    const parsed = CreateKolViewRewardRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo quy tắc thưởng lượt xem & hashtag không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const ruleCode = (input.ruleCode?.trim() || makeShortCode('VWR-KOL')).toUpperCase();
    const campaignId =
      input.campaignId && UUID_RE.test(input.campaignId) ? input.campaignId : null;
    const hashtags = [...new Set(input.requiredHashtags.map(normalizeHashtag).filter(Boolean))];
    if (hashtags.length === 0) hashtags.push('#tryvibe');
    const sortedTiers = [...input.viewTiers].sort((a, b) => a.minViews - b.minViews);
    const startsAt = input.startsAt ? new Date(input.startsAt).toISOString() : new Date().toISOString();
    const endsAt = input.endsAt ? new Date(input.endsAt).toISOString() : null;

    const ins = await this.db.query<ViewRewardRuleRow>(
      `
      INSERT INTO kol_view_reward_rules (
        id, rule_code, campaign_id, title_vi, required_hashtags_jsonb,
        min_public_days, min_engagement_rate_bps, min_shortlink_clicks, min_attributed_orders,
        max_reward_cap_per_video_vnd, view_tiers_jsonb, is_active, starts_at, ends_at
      )
      VALUES (
        $1::uuid, $2, $3::uuid, $4, $5::jsonb,
        $6::int, $7::int, $8::int, $9::int,
        $10::bigint, $11::jsonb, $12::boolean, $13::timestamptz, $14::timestamptz
      )
      RETURNING *
      `,
      [
        randomUUID(),
        ruleCode,
        campaignId,
        input.titleVi,
        JSON.stringify(hashtags),
        input.minPublicDays,
        input.minEngagementRateBps,
        input.minShortlinkClicks,
        input.minAttributedOrders,
        input.maxRewardCapPerVideoVnd,
        JSON.stringify(sortedTiers),
        input.isActive,
        startsAt,
        endsAt,
      ],
    );
    return this.mapViewRuleRow(ins.rows[0]!);
  }

  async updateViewRewardRule(id: string, rawBody: unknown): Promise<KolViewRewardRuleDto> {
    if (!UUID_RE.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã quy tắc thưởng lượt xem không hợp lệ.',
      );
    }
    const parsed = UpdateKolViewRewardRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật quy tắc thưởng lượt xem không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const hashtags = input.requiredHashtags
      ? [...new Set(input.requiredHashtags.map(normalizeHashtag).filter(Boolean))]
      : null;
    const sortedTiers = input.viewTiers
      ? [...input.viewTiers].sort((a, b) => a.minViews - b.minViews)
      : null;

    const upd = await this.db.query<ViewRewardRuleRow>(
      `
      UPDATE kol_view_reward_rules
      SET title_vi = COALESCE($2, title_vi),
          required_hashtags_jsonb = COALESCE($3::jsonb, required_hashtags_jsonb),
          min_public_days = COALESCE($4::int, min_public_days),
          min_engagement_rate_bps = COALESCE($5::int, min_engagement_rate_bps),
          min_shortlink_clicks = COALESCE($6::int, min_shortlink_clicks),
          min_attributed_orders = COALESCE($7::int, min_attributed_orders),
          max_reward_cap_per_video_vnd = COALESCE($8::bigint, max_reward_cap_per_video_vnd),
          view_tiers_jsonb = COALESCE($9::jsonb, view_tiers_jsonb),
          is_active = COALESCE($10::boolean, is_active),
          ends_at = CASE WHEN $11::boolean THEN $12::timestamptz ELSE ends_at END,
          updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        id.trim(),
        input.titleVi ?? null,
        hashtags ? JSON.stringify(hashtags) : null,
        input.minPublicDays ?? null,
        input.minEngagementRateBps ?? null,
        input.minShortlinkClicks ?? null,
        input.minAttributedOrders ?? null,
        input.maxRewardCapPerVideoVnd ?? null,
        sortedTiers ? JSON.stringify(sortedTiers) : null,
        input.isActive ?? null,
        input.endsAt !== undefined,
        input.endsAt ? new Date(input.endsAt).toISOString() : null,
      ],
    );
    if (!upd.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy quy tắc thưởng lượt xem cần cập nhật.',
      );
    }

    // Re-evaluate open video submissions using this rule
    const vids = await this.db.query<{ id: string }>(
      `SELECT id FROM kol_video_submissions WHERE rule_id = $1::uuid AND payout_status NOT IN ('SETTLED', 'REJECTED')`,
      [id.trim()],
    );
    for (const v of vids.rows) {
      await this.syncVideoMetrics(v.id);
    }

    return this.mapViewRuleRow(upd.rows[0]);
  }

  private evaluateVideo3Gates(params: {
    captionText: string;
    isPublic: boolean;
    publishedAtIso: string;
    viewsCount: number;
    likesCount: number;
    commentsCount: number;
    sharesCount: number;
    attributedClicksCount: number;
    attributedOrdersCount: number;
    rule: KolViewRewardRuleDto | null;
  }): {
    detectedHashtags: string[];
    hashtagMatched: boolean;
    publicDaysCount: number;
    engagementRateBps: number;
    calculatedViewRewardVnd: number;
    cappedViewRewardVnd: number;
    anomalyFlag: boolean;
    anomalyReasonVi: string | null;
    payoutStatus: 'PENDING_HOLD' | 'ANOMALY_REVIEW' | 'APPROVED_FOR_PAYOUT';
    holdExplanationVi: string | null;
  } {
    const detectedHashtags = extractNormalizedHashtags(params.captionText);
    const detectedSet = new Set(detectedHashtags);
    const requiredHashtags =
      params.rule && params.rule.requiredHashtags.length > 0
        ? params.rule.requiredHashtags.map(normalizeHashtag).filter(Boolean)
        : ['#tryvibe'];
    const hashtagMatched = requiredHashtags.every((req) => detectedSet.has(req));

    const publishedMs = new Date(params.publishedAtIso).getTime();
    const safePublishedMs = Number.isNaN(publishedMs) ? Date.now() : publishedMs;
    const publicDaysCount = Math.max(0, Math.floor((Date.now() - safePublishedMs) / DAY_MS));

    const views = Math.max(0, Math.round(params.viewsCount));
    const likes = Math.max(0, Math.round(params.likesCount));
    const comments = Math.max(0, Math.round(params.commentsCount));
    const shares = Math.max(0, Math.round(params.sharesCount));
    const engagementRateBps =
      views > 0 ? Math.round(((likes + comments + shares) * 10_000) / views) : 0;

    let calculatedViewRewardVnd = 0;
    if (params.rule) {
      for (const tier of params.rule.viewTiers) {
        if (views >= tier.minViews) {
          calculatedViewRewardVnd = Math.max(calculatedViewRewardVnd, tier.rewardVnd);
        }
      }
    }
    const maxCap = params.rule?.maxRewardCapPerVideoVnd ?? 5_000_000;
    const cappedViewRewardVnd = Math.min(calculatedViewRewardVnd, maxCap);

    const minPublicDays = params.rule?.minPublicDays ?? 7;
    const minEngagementRateBps = params.rule?.minEngagementRateBps ?? 100;
    const minShortlinkClicks = params.rule?.minShortlinkClicks ?? 5;
    const minAttributedOrders = params.rule?.minAttributedOrders ?? 0;

    // Red-Alert Anti-View-Bot Anomaly Detector
    const isZeroEngagementSpike =
      views >= 10_000 &&
      (likes + comments === 0 ||
        (engagementRateBps < Math.min(30, minEngagementRateBps) &&
          params.attributedClicksCount === 0 &&
          params.attributedOrdersCount === 0));

    if (isZeroEngagementSpike) {
      return {
        detectedHashtags,
        hashtagMatched,
        publicDaysCount,
        engagementRateBps,
        calculatedViewRewardVnd,
        cappedViewRewardVnd,
        anomalyFlag: true,
        anomalyReasonVi: ANOMALY_VIEW_BOT_REASON_VI,
        payoutStatus: KolVideoPayoutStatus.ANOMALY_REVIEW,
        holdExplanationVi: null,
      };
    }

    const gate1Hashtag = hashtagMatched;
    const gate2PublicDays = params.isPublic && publicDaysCount >= minPublicDays;
    const gate3TrafficOrEngagement =
      engagementRateBps >= minEngagementRateBps ||
      params.attributedClicksCount >= minShortlinkClicks ||
      (minAttributedOrders > 0 && params.attributedOrdersCount >= minAttributedOrders);

    if (
      params.rule &&
      gate1Hashtag &&
      gate2PublicDays &&
      gate3TrafficOrEngagement &&
      cappedViewRewardVnd > 0
    ) {
      return {
        detectedHashtags,
        hashtagMatched,
        publicDaysCount,
        engagementRateBps,
        calculatedViewRewardVnd,
        cappedViewRewardVnd,
        anomalyFlag: false,
        anomalyReasonVi: null,
        payoutStatus: KolVideoPayoutStatus.APPROVED_FOR_PAYOUT,
        holdExplanationVi: null,
      };
    }

    const holdReasons: string[] = [];
    if (!params.rule) {
      holdReasons.push('chưa gắn quy tắc bậc thưởng lượt xem đang hoạt động');
    } else {
      if (!gate1Hashtag) {
        holdReasons.push(`thiếu hashtag bắt buộc (${requiredHashtags.join(', ')})`);
      }
      if (!params.isPublic) {
        holdReasons.push('video đang ở trạng thái ẩn/riêng tư');
      } else if (!gate2PublicDays) {
        holdReasons.push(`cần duy trì công khai tối thiểu ${minPublicDays} ngày (hiện ${publicDaysCount} ngày)`);
      }
      if (!gate3TrafficOrEngagement) {
        holdReasons.push(
          `chưa đạt ngưỡng tương tác (${(minEngagementRateBps / 100).toFixed(1)}%) hoặc tối thiểu ${minShortlinkClicks} lượt nhấp link thật`,
        );
      }
      if (cappedViewRewardVnd <= 0) {
        holdReasons.push('lượt xem chưa chạm mốc thưởng đầu tiên');
      }
    }

    return {
      detectedHashtags,
      hashtagMatched,
      publicDaysCount,
      engagementRateBps,
      calculatedViewRewardVnd,
      cappedViewRewardVnd,
      anomalyFlag: false,
      anomalyReasonVi: null,
      payoutStatus: KolVideoPayoutStatus.PENDING_HOLD,
      holdExplanationVi: `Tạm giữ đối soát: ${holdReasons.join('; ')}.`,
    };
  }

  private async loadAffiliateTrafficCounts(
    affiliateId: string,
    affiliateCode: string,
  ): Promise<{ clicksCount: number; ordersCount: number }> {
    const [clicksRes, ordersRes] = await Promise.all([
      this.db.query<{ cnt: string | number }>(
        `
        SELECT COUNT(*)::int AS cnt
        FROM referral_clicks
        WHERE affiliate_id = $1::uuid OR UPPER(affiliate_code) = UPPER($2)
        `,
        [affiliateId, affiliateCode],
      ),
      this.db.query<{ cnt: string | number }>(
        `
        SELECT COUNT(DISTINCT order_id)::int AS cnt
        FROM (
          SELECT order_id FROM affiliate_commission_ledger
          WHERE affiliate_id = $1::uuid AND status IN ('PENDING', 'APPROVED', 'PAID')
          UNION
          SELECT order_id FROM kol_order_item_attributions
          WHERE affiliate_id = $1::uuid AND escrow_status IN ('ESCROW_HOLD', 'QUALIFIED')
        ) q
        `,
        [affiliateId],
      ),
    ]);
    return {
      clicksCount: Number(clicksRes.rows[0]?.cnt ?? 0),
      ordersCount: Number(ordersRes.rows[0]?.cnt ?? 0),
    };
  }

  private async tryFetchPublicOEmbedCaption(
    canonicalUrl: string,
    platform: KolVideoPlatform,
  ): Promise<string | null> {
    if (this.config?.nodeEnv === 'test') return null;
    let oembedUrl: string | null = null;
    if (platform === 'TIKTOK') {
      oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    } else if (platform === 'YOUTUBE_SHORTS') {
      oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    }
    if (!oembedUrl) return null;
    try {
      const resp = await fetch(oembedUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as Record<string, unknown>;
      return typeof json.title === 'string' && json.title.trim() ? json.title.trim() : null;
    } catch {
      return null;
    }
  }

  private async resolveApplicableViewRule(
    ruleId?: string | null,
    campaignId?: string | null,
  ): Promise<KolViewRewardRuleDto | null> {
    if (ruleId && UUID_RE.test(ruleId.trim())) {
      const res = await this.db.query<ViewRewardRuleRow>(
        `SELECT * FROM kol_view_reward_rules WHERE id = $1::uuid LIMIT 1`,
        [ruleId.trim()],
      );
      if (res.rows[0]) return this.mapViewRuleRow(res.rows[0]);
    }
    if (campaignId && UUID_RE.test(campaignId.trim())) {
      const res = await this.db.query<ViewRewardRuleRow>(
        `
        SELECT * FROM kol_view_reward_rules
        WHERE campaign_id = $1::uuid AND is_active = TRUE
        ORDER BY created_at DESC LIMIT 1
        `,
        [campaignId.trim()],
      );
      if (res.rows[0]) return this.mapViewRuleRow(res.rows[0]);
    }
    const fallback = await this.db.query<ViewRewardRuleRow>(
      `
      SELECT * FROM kol_view_reward_rules
      WHERE is_active = TRUE
        AND (ends_at IS NULL OR ends_at >= NOW())
      ORDER BY created_at DESC LIMIT 1
      `,
    );
    return fallback.rows[0] ? this.mapViewRuleRow(fallback.rows[0]) : null;
  }

  private async upsertAndEvaluateVideoSubmission(params: {
    affiliateId: string;
    affiliateCode: string;
    affiliateName: string;
    input: z.infer<typeof SubmitKolPortalVideoInputSchema>;
    verificationMethod: 'CREATOR_OAUTH' | 'PORTAL_SUBMIT' | 'ADMIN_MANUAL';
    isPublic?: boolean;
    portalSelfSubmit?: boolean;
  }): Promise<KolVideoSubmissionDto> {
    const { canonicalUrl, externalVideoId } = validateAndExtractVideoTarget(
      params.input.videoUrl,
      params.input.platform,
      params.input.externalVideoId,
    );

    const existingRes = await this.db.query<VideoSubmissionRow>(
      `SELECT * FROM kol_video_submissions WHERE platform = $1 AND external_video_id = $2 LIMIT 1`,
      [params.input.platform, externalVideoId],
    );
    const existing = existingRes.rows[0];
    if (existing && existing.affiliate_id !== params.affiliateId) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Video này đã được đăng ký bởi một KOL khác trên hệ thống TryVibe.',
      );
    }
    if (existing && existing.payout_status === KolVideoPayoutStatus.SETTLED) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Video này đã được quyết toán chi trả nên không thể ghi đè.',
      );
    }

    // Never trust self-reported caption/metrics/publishedAt from unverified public KOL portal submissions
    let captionText = params.portalSelfSubmit
      ? (existing?.caption_text ?? '')
      : (params.input.captionText ?? '').trim();
    if (!captionText && !existing?.caption_text) {
      captionText = (await this.tryFetchPublicOEmbedCaption(canonicalUrl, params.input.platform)) ?? '';
    } else if (!captionText && existing?.caption_text) {
      captionText = existing.caption_text;
    }

    const campaignId =
      params.input.campaignId && UUID_RE.test(params.input.campaignId)
        ? params.input.campaignId
        : existing?.campaign_id ?? null;
    const productId =
      params.input.productId && UUID_RE.test(params.input.productId)
        ? params.input.productId
        : existing?.product_id ?? null;

    const rule = await this.resolveApplicableViewRule(
      params.portalSelfSubmit ? existing?.rule_id : (params.input.ruleId ?? existing?.rule_id),
      campaignId,
    );
    const traffic = await this.loadAffiliateTrafficCounts(params.affiliateId, params.affiliateCode);

    const publishedAtIso = params.portalSelfSubmit
      ? existing
        ? toIso(existing.published_at)
        : new Date().toISOString()
      : params.input.publishedAt
        ? new Date(params.input.publishedAt).toISOString()
        : existing
          ? toIso(existing.published_at)
          : new Date().toISOString();

    const viewsCount = params.portalSelfSubmit
      ? Number(existing?.views_count ?? 0)
      : params.input.viewsCount !== undefined
        ? params.input.viewsCount
        : Number(existing?.views_count ?? 0);
    const likesCount = params.portalSelfSubmit
      ? Number(existing?.likes_count ?? 0)
      : params.input.likesCount !== undefined
        ? params.input.likesCount
        : Number(existing?.likes_count ?? 0);
    const commentsCount = params.portalSelfSubmit
      ? Number(existing?.comments_count ?? 0)
      : params.input.commentsCount !== undefined
        ? params.input.commentsCount
        : Number(existing?.comments_count ?? 0);
    const sharesCount = params.portalSelfSubmit
      ? Number(existing?.shares_count ?? 0)
      : params.input.sharesCount !== undefined
        ? params.input.sharesCount
        : Number(existing?.shares_count ?? 0);
    const isPublic = params.isPublic ?? existing?.is_public ?? true;

    const rawEvalResult = this.evaluateVideo3Gates({
      captionText,
      isPublic,
      publishedAtIso,
      viewsCount,
      likesCount,
      commentsCount,
      sharesCount,
      attributedClicksCount: traffic.clicksCount,
      attributedOrdersCount: traffic.ordersCount,
      rule,
    });
    const evalResult = params.portalSelfSubmit
      ? {
          ...rawEvalResult,
          payoutStatus:
            rawEvalResult.payoutStatus === KolVideoPayoutStatus.ANOMALY_REVIEW
              ? KolVideoPayoutStatus.ANOMALY_REVIEW
              : KolVideoPayoutStatus.PENDING_HOLD,
          holdExplanationVi:
            rawEvalResult.holdExplanationVi ||
            'Video gửi từ KOL Portal đang tạm giữ (PENDING_HOLD) chờ đồng bộ số liệu chính thức qua Creator OAuth API hoặc Quản trị viên phê duyệt.',
        }
      : rawEvalResult;

    const upserted = await this.db.query<VideoSubmissionRow>(
      `
      INSERT INTO kol_video_submissions (
        id, affiliate_id, rule_id, campaign_id, product_id, platform,
        video_url, external_video_id, verification_method, caption_text,
        detected_hashtags_jsonb, hashtag_matched, is_public, published_at,
        public_days_count, views_count, likes_count, comments_count, shares_count,
        engagement_rate_bps, attributed_clicks_count, attributed_orders_count,
        calculated_view_reward_vnd, capped_view_reward_vnd,
        anomaly_flag, anomaly_reason_vi, payout_status, review_note_vi, last_synced_at
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6,
        $7, $8, $9, $10,
        $11::jsonb, $12::boolean, $13::boolean, $14::timestamptz,
        $15::int, $16::bigint, $17::bigint, $18::bigint, $19::bigint,
        $20::int, $21::int, $22::int,
        $23::bigint, $24::bigint,
        $25::boolean, $26, $27, $28, NOW()
      )
      ON CONFLICT (platform, external_video_id) DO UPDATE SET
        rule_id = EXCLUDED.rule_id,
        campaign_id = COALESCE(EXCLUDED.campaign_id, kol_video_submissions.campaign_id),
        product_id = COALESCE(EXCLUDED.product_id, kol_video_submissions.product_id),
        video_url = EXCLUDED.video_url,
        verification_method = EXCLUDED.verification_method,
        caption_text = EXCLUDED.caption_text,
        detected_hashtags_jsonb = EXCLUDED.detected_hashtags_jsonb,
        hashtag_matched = EXCLUDED.hashtag_matched,
        is_public = EXCLUDED.is_public,
        published_at = EXCLUDED.published_at,
        public_days_count = EXCLUDED.public_days_count,
        views_count = EXCLUDED.views_count,
        likes_count = EXCLUDED.likes_count,
        comments_count = EXCLUDED.comments_count,
        shares_count = EXCLUDED.shares_count,
        engagement_rate_bps = EXCLUDED.engagement_rate_bps,
        attributed_clicks_count = EXCLUDED.attributed_clicks_count,
        attributed_orders_count = EXCLUDED.attributed_orders_count,
        calculated_view_reward_vnd = EXCLUDED.calculated_view_reward_vnd,
        capped_view_reward_vnd = EXCLUDED.capped_view_reward_vnd,
        anomaly_flag = EXCLUDED.anomaly_flag,
        anomaly_reason_vi = EXCLUDED.anomaly_reason_vi,
        payout_status = CASE
          WHEN kol_video_submissions.payout_status = 'REJECTED' THEN 'REJECTED'
          ELSE EXCLUDED.payout_status
        END,
        review_note_vi = CASE
          WHEN kol_video_submissions.reviewed_at IS NOT NULL THEN kol_video_submissions.review_note_vi
          ELSE EXCLUDED.review_note_vi
        END,
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING *
      `,
      [
        randomUUID(),
        params.affiliateId,
        rule?.id ?? null,
        campaignId,
        productId,
        params.input.platform,
        canonicalUrl,
        externalVideoId,
        params.verificationMethod,
        captionText,
        JSON.stringify(evalResult.detectedHashtags),
        evalResult.hashtagMatched,
        isPublic,
        publishedAtIso,
        evalResult.publicDaysCount,
        viewsCount,
        likesCount,
        commentsCount,
        sharesCount,
        evalResult.engagementRateBps,
        traffic.clicksCount,
        traffic.ordersCount,
        evalResult.calculatedViewRewardVnd,
        evalResult.cappedViewRewardVnd,
        evalResult.anomalyFlag,
        evalResult.anomalyReasonVi,
        evalResult.payoutStatus,
        evalResult.holdExplanationVi,
      ],
    );

    return this.mapVideoSubmissionRow({
      ...upserted.rows[0]!,
      affiliate_code: params.affiliateCode,
      affiliate_name: params.affiliateName,
      rule_code: rule?.ruleCode ?? null,
      rule_title_vi: rule?.titleVi ?? null,
    });
  }

  async listVideoSubmissions(rawQuery: Record<string, unknown> = {}): Promise<{
    items: KolVideoSubmissionDto[];
    total: number;
    anomalyCount: number;
    approvedUnsettledVnd: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (typeof rawQuery.affiliateId === 'string' && UUID_RE.test(rawQuery.affiliateId.trim())) {
      params.push(rawQuery.affiliateId.trim());
      clauses.push(`v.affiliate_id = $${params.length}::uuid`);
    }
    if (typeof rawQuery.payoutStatus === 'string' && rawQuery.payoutStatus.trim()) {
      params.push(rawQuery.payoutStatus.trim().toUpperCase());
      clauses.push(`v.payout_status = $${params.length}`);
    }
    if (typeof rawQuery.platform === 'string' && rawQuery.platform.trim()) {
      params.push(rawQuery.platform.trim().toUpperCase());
      clauses.push(`v.platform = $${params.length}`);
    }
    if (rawQuery.anomalyOnly === 'true' || rawQuery.anomalyOnly === true) {
      clauses.push(`v.anomaly_flag = TRUE`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<VideoSubmissionRow>(
      `
      SELECT v.*, a.code AS affiliate_code, a.display_name AS affiliate_name,
             r.rule_code, r.title_vi AS rule_title_vi
      FROM kol_video_submissions v
      JOIN kol_affiliates a ON a.id = v.affiliate_id
      LEFT JOIN kol_view_reward_rules r ON r.id = v.rule_id
      ${whereSql}
      ORDER BY v.anomaly_flag DESC, v.created_at DESC
      `,
      params,
    );
    const items = res.rows.map((r) => this.mapVideoSubmissionRow(r));
    const anomalyCount = items.filter((i) => i.anomalyFlag || i.payoutStatus === 'ANOMALY_REVIEW').length;
    const approvedUnsettledVnd = items
      .filter((i) => i.payoutStatus === 'APPROVED_FOR_PAYOUT' && !i.settlementId)
      .reduce((s, i) => s + i.cappedViewRewardVnd, 0);

    return { items, total: items.length, anomalyCount, approvedUnsettledVnd };
  }

  async submitVideoAsAdmin(rawBody: unknown): Promise<KolVideoSubmissionDto> {
    const parsed = AdminCreateKolVideoSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu ghi nhận video KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const affRes = await this.db.query<{ id: string; code: string; display_name: string }>(
      `SELECT id, code, display_name FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
      [parsed.data.affiliateId],
    );
    if (!affRes.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy hồ sơ KOL.',
      );
    }

    return this.upsertAndEvaluateVideoSubmission({
      affiliateId: affRes.rows[0].id,
      affiliateCode: affRes.rows[0].code,
      affiliateName: affRes.rows[0].display_name,
      input: parsed.data,
      verificationMethod: KolVideoVerificationMethod.ADMIN_MANUAL,
      isPublic: parsed.data.isPublic,
    });
  }

  async submitVideoFromPortal(
    rawToken: string,
    rawBody: unknown,
  ): Promise<KolVideoSubmissionDto> {
    const { affiliate } = await this.resolveActiveTokenAffiliate(rawToken);
    const parsed = SubmitKolPortalVideoInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thông tin gửi video không hợp lệ. Vui lòng dán đúng đường dẫn HTTPS chính thức.',
        { issues: parsed.error.issues },
      );
    }

    return this.upsertAndEvaluateVideoSubmission({
      affiliateId: affiliate.id,
      affiliateCode: affiliate.code,
      affiliateName: affiliate.display_name,
      input: {
        platform: parsed.data.platform,
        videoUrl: parsed.data.videoUrl,
        captionText: '',
        ...(parsed.data.campaignId ? { campaignId: parsed.data.campaignId } : {}),
        ...(parsed.data.productId ? { productId: parsed.data.productId } : {}),
      },
      verificationMethod: KolVideoVerificationMethod.PORTAL_SUBMIT,
      portalSelfSubmit: true,
    });
  }

  async syncVideoMetrics(
    videoId: string,
    overrideMetrics?: Partial<{
      viewsCount: number;
      likesCount: number;
      commentsCount: number;
      sharesCount: number;
      isPublic: boolean;
      captionText: string;
    }>,
  ): Promise<KolVideoSubmissionDto> {
    if (!UUID_RE.test(videoId.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh video không hợp lệ.',
      );
    }
    const res = await this.db.query<VideoSubmissionRow>(
      `
      SELECT v.*, a.code AS affiliate_code, a.display_name AS affiliate_name
      FROM kol_video_submissions v
      JOIN kol_affiliates a ON a.id = v.affiliate_id
      WHERE v.id = $1::uuid
      LIMIT 1
      `,
      [videoId.trim()],
    );
    const row = res.rows[0];
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy bản ghi video KOL.',
      );
    }
    if (row.payout_status === KolVideoPayoutStatus.SETTLED) {
      return this.mapVideoSubmissionRow(row);
    }

    return this.upsertAndEvaluateVideoSubmission({
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code ?? '',
      affiliateName: row.affiliate_name ?? '',
      input: {
        platform: row.platform,
        videoUrl: row.video_url,
        externalVideoId: row.external_video_id,
        ruleId: row.rule_id,
        campaignId: row.campaign_id,
        productId: row.product_id,
        captionText: overrideMetrics?.captionText ?? row.caption_text,
        publishedAt: toIso(row.published_at),
        viewsCount:
          overrideMetrics?.viewsCount !== undefined
            ? overrideMetrics.viewsCount
            : Number(row.views_count ?? 0),
        likesCount:
          overrideMetrics?.likesCount !== undefined
            ? overrideMetrics.likesCount
            : Number(row.likes_count ?? 0),
        commentsCount:
          overrideMetrics?.commentsCount !== undefined
            ? overrideMetrics.commentsCount
            : Number(row.comments_count ?? 0),
        sharesCount:
          overrideMetrics?.sharesCount !== undefined
            ? overrideMetrics.sharesCount
            : Number(row.shares_count ?? 0),
      },
      verificationMethod: row.verification_method,
      isPublic: overrideMetrics?.isPublic ?? row.is_public,
    });
  }

  async reviewVideoSubmission(
    videoId: string,
    rawBody: unknown,
    reviewerEmail?: string | null,
  ): Promise<KolVideoSubmissionDto> {
    if (!UUID_RE.test(videoId.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã định danh video không hợp lệ.',
      );
    }

    // Support both `{ action: 'APPROVE' | 'REJECT', note }` and canonical `ReviewKolVideoSubmissionInput`
    const rawObj =
      rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
    const normalizedBody: Record<string, unknown> = { ...rawObj };
    if (!normalizedBody.payoutStatus && typeof normalizedBody.action === 'string') {
      const act = normalizedBody.action.trim().toUpperCase();
      if (act === 'APPROVE' || act === 'APPROVED') {
        normalizedBody.payoutStatus = KolVideoPayoutStatus.APPROVED_FOR_PAYOUT;
      } else if (act === 'REJECT' || act === 'REJECTED') {
        normalizedBody.payoutStatus = KolVideoPayoutStatus.REJECTED;
      } else if (act === 'FLAG' || act === 'ANOMALY_REVIEW') {
        normalizedBody.payoutStatus = KolVideoPayoutStatus.ANOMALY_REVIEW;
      }
    }
    if (normalizedBody.reviewNoteVi === undefined && typeof normalizedBody.note === 'string') {
      normalizedBody.reviewNoteVi = normalizedBody.note;
    }

    const parsed = ReviewKolVideoSubmissionInputSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu phê duyệt kiểm định video KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existingRes = await this.db.query<VideoSubmissionRow>(
      `
      SELECT v.*, a.code AS affiliate_code, a.display_name AS affiliate_name
      FROM kol_video_submissions v
      JOIN kol_affiliates a ON a.id = v.affiliate_id
      WHERE v.id = $1::uuid
      LIMIT 1
      `,
      [videoId.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy bản ghi video KOL cần duyệt.',
      );
    }
    if (existing.payout_status === KolVideoPayoutStatus.SETTLED) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Video này đã nằm trong phiếu quyết toán chi trả nên không thể thay đổi trạng thái duyệt.',
      );
    }

    const input = parsed.data;
    const rule = await this.resolveApplicableViewRule(existing.rule_id, existing.campaign_id);
    const views =
      input.viewsCount !== undefined ? input.viewsCount : Number(existing.views_count ?? 0);
    const likes =
      input.likesCount !== undefined ? input.likesCount : Number(existing.likes_count ?? 0);
    const comments =
      input.commentsCount !== undefined
        ? input.commentsCount
        : Number(existing.comments_count ?? 0);
    const shares =
      input.sharesCount !== undefined ? input.sharesCount : Number(existing.shares_count ?? 0);
    const isPublic = input.isPublic ?? existing.is_public;
    const engagementRateBps =
      views > 0 ? Math.round(((likes + comments + shares) * 10_000) / views) : 0;

    let calculatedViewRewardVnd = Number(existing.calculated_view_reward_vnd ?? 0);
    let cappedViewRewardVnd = Number(existing.capped_view_reward_vnd ?? 0);
    if (rule) {
      calculatedViewRewardVnd = 0;
      for (const tier of rule.viewTiers) {
        if (views >= tier.minViews) {
          calculatedViewRewardVnd = Math.max(calculatedViewRewardVnd, tier.rewardVnd);
        }
      }
      cappedViewRewardVnd = Math.min(calculatedViewRewardVnd, rule.maxRewardCapPerVideoVnd);
    }

    const nextAnomalyFlag =
      input.payoutStatus === KolVideoPayoutStatus.APPROVED_FOR_PAYOUT
        ? false
        : input.anomalyFlag !== undefined
          ? input.anomalyFlag
          : input.payoutStatus === KolVideoPayoutStatus.ANOMALY_REVIEW;

    const nextAnomalyReason =
      input.payoutStatus === KolVideoPayoutStatus.APPROVED_FOR_PAYOUT
        ? null
        : input.anomalyReasonVi !== undefined
          ? input.anomalyReasonVi
          : existing.anomaly_reason_vi;

    const upd = await this.db.query<VideoSubmissionRow>(
      `
      UPDATE kol_video_submissions
      SET views_count = $2::bigint,
          likes_count = $3::bigint,
          comments_count = $4::bigint,
          shares_count = $5::bigint,
          engagement_rate_bps = $6::int,
          is_public = $7::boolean,
          calculated_view_reward_vnd = $8::bigint,
          capped_view_reward_vnd = $9::bigint,
          anomaly_flag = $10::boolean,
          anomaly_reason_vi = $11,
          payout_status = $12,
          reviewed_by_email = $13,
          review_note_vi = $14,
          reviewed_at = NOW(),
          updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        views,
        likes,
        comments,
        shares,
        engagementRateBps,
        isPublic,
        calculatedViewRewardVnd,
        cappedViewRewardVnd,
        nextAnomalyFlag,
        nextAnomalyReason,
        input.payoutStatus,
        reviewerEmail?.trim() || 'admin@tryvibe.vn',
        input.reviewNoteVi ?? null,
      ],
    );

    return this.mapVideoSubmissionRow({
      ...upd.rows[0]!,
      affiliate_code: existing.affiliate_code,
      affiliate_name: existing.affiliate_name,
      rule_code: rule?.ruleCode ?? null,
      rule_title_vi: rule?.titleVi ?? null,
    });
  }

  // ==========================================================================
  // Public /kol-portal/[token] Snapshot & Creator OAuth (Zero PII / Zero COGS)
  // ==========================================================================

  async getPublicKolPortalSnapshotByToken(rawToken: string): Promise<PublicKolPortalSnapshotDto> {
    const { tokenExpiresAt, affiliate } = await this.resolveActiveTokenAffiliate(rawToken);
    await this.reconcileKolKpiContracts({ affiliateId: affiliate.id });

    const [
      assignRes,
      promoRes,
      clicksRes,
      commSumRes,
      paidSumRes,
      contractsList,
      itemsRes,
      rulesList,
      videosList,
      oauthRes,
    ] = await Promise.all([
      this.db.query<{ tracking_url: string; voucher_code: string | null }>(
        `
        SELECT tracking_url, voucher_code
        FROM kol_campaign_assignments
        WHERE affiliate_id = $1::uuid
        ORDER BY created_at DESC LIMIT 1
        `,
        [affiliate.id],
      ),
      this.db.query<{ code: string }>(
        `
        SELECT code FROM promotions
        WHERE (linked_affiliate_id = $1::uuid OR UPPER(affiliate_code) = UPPER($2))
          AND status = 'ACTIVE'
        ORDER BY created_at DESC LIMIT 1
        `,
        [affiliate.id, affiliate.code],
      ),
      this.db.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM referral_clicks WHERE affiliate_id = $1::uuid OR UPPER(affiliate_code) = UPPER($2)`,
        [affiliate.id, affiliate.code],
      ),
      this.db.query<{
        pending_vnd: string | number | bigint;
        approved_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PENDING'), 0)::bigint AS pending_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'APPROVED' AND settlement_id IS NULL), 0)::bigint AS approved_vnd
        FROM affiliate_commission_ledger
        WHERE affiliate_id = $1::uuid
        `,
        [affiliate.id],
      ),
      this.db.query<{ paid_vnd: string | number | bigint }>(
        `
        SELECT COALESCE(SUM(net_payout_vnd), 0)::bigint AS paid_vnd
        FROM kol_payout_settlements
        WHERE affiliate_id = $1::uuid AND status = 'PAID'
        `,
        [affiliate.id],
      ),
      this.listKpiContracts({ affiliateId: affiliate.id }),
      this.db.query<ItemAttributionRow>(
        `
        SELECT * FROM kol_order_item_attributions
        WHERE affiliate_id = $1::uuid
        ORDER BY created_at DESC
        LIMIT 50
        `,
        [affiliate.id],
      ),
      this.listViewRewardRules({ isActive: true }),
      this.listVideoSubmissions({ affiliateId: affiliate.id }),
      this.db.query<CreatorOAuthRow>(
        `
        SELECT id, affiliate_id, platform, creator_open_id, creator_handle, creator_display_name,
               token_expires_at, scopes_text, status, connected_at, updated_at
        FROM kol_creator_oauth_connections
        WHERE affiliate_id = $1::uuid
        ORDER BY updated_at DESC
        `,
        [affiliate.id],
      ),
    ]);

    const baseStorefront = (
      this.config?.storefrontPublicUrl || 'http://localhost:3000'
    ).replace(/\/+$/, '');
    const trackingShortUrl =
      assignRes.rows[0]?.tracking_url ||
      `${baseStorefront}/?ref=${encodeURIComponent(affiliate.code)}`;
    const linkedVoucherCode =
      assignRes.rows[0]?.voucher_code || promoRes.rows[0]?.code || null;

    let pendingEscrowUnits = 0;
    let qualifiedSoldUnits = 0;
    for (const r of itemsRes.rows) {
      const net = Math.max(0, r.ordered_qty - r.cancelled_qty - r.rma_returned_qty);
      if (r.escrow_status === 'PENDING_DELIVERY' || r.escrow_status === 'ESCROW_HOLD') {
        pendingEscrowUnits += net;
      } else if (r.escrow_status === 'QUALIFIED') {
        qualifiedSoldUnits += net;
      }
    }

    const unlockedKpiBonusVnd = contractsList.items
      .filter((c) => !c.fraudHold && (c.status === 'ACTIVE' || c.status === 'COMPLETED'))
      .reduce((s, c) => s + Math.max(0, c.unlockedBonusVnd - c.settledBonusVnd), 0);

    const recentItemAttributions = itemsRes.rows.map((r) => {
      const mapped = this.mapItemAttributionRow(r);
      const { buyerFingerprint: _omitFp, ...publicView } = mapped;
      void _omitFp;
      return publicView;
    });

    const snapshot: PublicKolPortalSnapshotDto = {
      profile: {
        affiliateId: affiliate.id,
        code: affiliate.code,
        displayName: affiliate.display_name,
        channelType: affiliate.channel_type,
        socialHandle: affiliate.social_handle ?? null,
        tierLevel: affiliate.tier_level,
        commissionRateBps: affiliate.commission_rate_bps,
        linkedVoucherCode,
        trackingShortUrl,
      },
      summary: {
        totalClicks: Number(clicksRes.rows[0]?.cnt ?? 0),
        pendingEscrowUnits,
        qualifiedSoldUnits,
        pendingCommissionVnd: Number(commSumRes.rows[0]?.pending_vnd ?? 0),
        approvedCommissionVnd: Number(commSumRes.rows[0]?.approved_vnd ?? 0),
        unlockedKpiBonusVnd,
        approvedViewBonusVnd: videosList.approvedUnsettledVnd,
        paidTotalVnd: Number(paidSumRes.rows[0]?.paid_vnd ?? 0),
      },
      kpiContracts: contractsList.items,
      recentItemAttributions,
      activeViewRules: rulesList.items,
      videoSubmissions: videosList.items,
      oauthConnections: oauthRes.rows.map((r) => this.mapOAuthRow(r)),
      tokenExpiresAt,
      generatedAt: new Date().toISOString(),
    };

    return PublicKolPortalSnapshotDtoSchema.parse(snapshot);
  }

  private normalizeCreatorOAuthPlatform(rawPlatform: string): KolVideoPlatform {
    const clean = rawPlatform.trim().toUpperCase().replace(/-/g, '_');
    const mapped =
      clean === 'FACEBOOK'
        ? 'FACEBOOK_REELS'
        : clean === 'INSTAGRAM'
          ? 'INSTAGRAM_REELS'
          : clean === 'YOUTUBE'
            ? 'YOUTUBE_SHORTS'
            : clean;
    const parsed = KolVideoPlatformSchema.safeParse(mapped);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Nền tảng kết nối OAuth nhà sáng tạo không hợp lệ (hỗ trợ TIKTOK, FACEBOOK_REELS, INSTAGRAM_REELS).',
      );
    }
    return parsed.data;
  }

  private signCreatorOAuthState(payload: {
    affiliateId: string;
    platform: KolVideoPlatform;
    callbackUrl: string;
    portalOrigin: string;
    nonce: string;
    expMs: number;
  }): string {
    const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.vaultSecret).update(bodyB64, 'utf8').digest('base64url');
    return `${bodyB64}.${sig}`;
  }

  private verifyCreatorOAuthState(rawState: string): {
    affiliateId: string;
    platform: KolVideoPlatform;
    callbackUrl: string;
    portalOrigin: string;
    nonce: string;
    expMs: number;
  } {
    const parts = (rawState ?? '').trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã phiên xác thực OAuth (state) không hợp lệ.',
      );
    }
    const expectedSig = createHmac('sha256', this.vaultSecret)
      .update(parts[0], 'utf8')
      .digest('base64url');
    const a = Buffer.from(parts[1], 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Chữ ký bảo mật OAuth không khớp.',
      );
    }
    const decoded = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      affiliateId: string;
      platform: KolVideoPlatform;
      callbackUrl: string;
      portalOrigin: string;
      nonce?: string;
      expMs: number;
    };
    if (!decoded.expMs || decoded.expMs < Date.now()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phiên kết nối OAuth đã quá hạn 10 phút. Vui lòng bấm kết nối lại.',
      );
    }
    if (!decoded.nonce || typeof decoded.nonce !== 'string' || decoded.nonce.length < 16) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Mã phiên xác thực OAuth thiếu nonce chống phát lại.',
      );
    }
    return { ...decoded, nonce: decoded.nonce };
  }

  private consumeOAuthStateNonce(nonce: string, expMs: number): void {
    const now = Date.now();
    for (const [key, expiresAt] of this.consumedOAuthNonces.entries()) {
      if (expiresAt <= now) {
        this.consumedOAuthNonces.delete(key);
      }
    }
    if (this.consumedOAuthNonces.has(nonce)) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Mã phiên OAuth (state) đã được sử dụng. Vui lòng khởi tạo kết nối mới.',
      );
    }
    if (this.consumedOAuthNonces.size >= 5_000) {
      const oldestKey = this.consumedOAuthNonces.keys().next().value;
      if (oldestKey) this.consumedOAuthNonces.delete(oldestKey);
    }
    this.consumedOAuthNonces.set(nonce, expMs);
  }

  async startCreatorOAuth(
    rawToken: string,
    rawPlatform: string,
    opts: { callbackBaseUrl: string; portalOrigin: string },
  ): Promise<{
    configured: boolean;
    platform: KolVideoPlatform;
    authorizeUrl: string | null;
    callbackUrl: string;
    messageVi: string;
  }> {
    const { affiliate } = await this.resolveActiveTokenAffiliate(rawToken);
    const platform = this.normalizeCreatorOAuthPlatform(rawPlatform);
    const base = opts.callbackBaseUrl.replace(/\/+$/, '');
    const callbackUrl = `${base}/api/v1/public/kol-portal/oauth/${platform.toLowerCase()}/callback`;

    const tiktokClientKey = (process.env.TIKTOK_CREATOR_CLIENT_KEY ?? '').trim();
    const metaAppId = (process.env.META_CREATOR_APP_ID ?? '').trim();

    if (platform === 'TIKTOK' && !tiktokClientKey) {
      return {
        configured: false,
        platform,
        authorizeUrl: null,
        callbackUrl,
        messageVi:
          'Cổng đồng bộ tự động TikTok Display API đang chờ quản trị viên kích hoạt khóa ứng dụng. Bạn vẫn có thể dán trực tiếp đường dẫn HTTPS video TikTok bên dưới để hệ thống kiểm tra hashtag và đối soát lượt xem.',
      };
    }
    if ((platform === 'FACEBOOK_REELS' || platform === 'INSTAGRAM_REELS') && !metaAppId) {
      return {
        configured: false,
        platform,
        authorizeUrl: null,
        callbackUrl,
        messageVi:
          'Cổng đồng bộ tự động Meta Reels API đang chờ quản trị viên kích hoạt khóa ứng dụng. Bạn vẫn có thể dán trực tiếp đường dẫn HTTPS video Reels bên dưới để ghi nhận thưởng lượt xem.',
      };
    }
    if (platform === 'YOUTUBE_SHORTS') {
      return {
        configured: false,
        platform,
        authorizeUrl: null,
        callbackUrl,
        messageVi:
          'YouTube Shorts hỗ trợ dán trực tiếp đường dẫn HTTPS video công khai bên dưới để đối soát hashtag và lượt xem.',
      };
    }

    const state = this.signCreatorOAuthState({
      affiliateId: affiliate.id,
      platform,
      callbackUrl,
      portalOrigin: opts.portalOrigin,
      nonce: randomBytes(16).toString('hex'),
      expMs: Date.now() + 10 * 60_000,
    });

    if (platform === 'TIKTOK') {
      const qs = new URLSearchParams({
        client_key: tiktokClientKey,
        response_type: 'code',
        scope: 'user.info.basic,video.list',
        redirect_uri: callbackUrl,
        state,
      });
      return {
        configured: true,
        platform,
        authorizeUrl: `https://www.tiktok.com/v2/auth/authorize/?${qs.toString()}`,
        callbackUrl,
        messageVi: 'Đang mở cửa sổ kết nối tài khoản nhà sáng tạo TikTok chính thức.',
      };
    }

    const qs = new URLSearchParams({
      client_id: metaAppId,
      response_type: 'code',
      scope: 'public_profile,instagram_basic',
      redirect_uri: callbackUrl,
      state,
    });
    return {
      configured: true,
      platform,
      authorizeUrl: `https://www.facebook.com/v19.0/dialog/oauth?${qs.toString()}`,
      callbackUrl,
      messageVi: 'Đang mở cửa sổ kết nối tài khoản Meta Reels chính thức.',
    };
  }

  async completeCreatorOAuthCallback(
    rawPlatform: string,
    query: { code?: string; state?: string; error?: string },
  ): Promise<{
    ok: boolean;
    platform: KolVideoPlatform;
    portalOrigin: string;
    messageVi: string;
    connection: KolCreatorOAuthConnectionDto | null;
  }> {
    const platform = this.normalizeCreatorOAuthPlatform(rawPlatform);
    const verified = this.verifyCreatorOAuthState(query.state ?? '');
    if (verified.platform !== platform) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Nền tảng OAuth callback không khớp với mã phiên xác thực (state).',
      );
    }
    this.consumeOAuthStateNonce(verified.nonce, verified.expMs);

    if (query.error || !query.code?.trim()) {
      return {
        ok: false,
        platform,
        portalOrigin: verified.portalOrigin,
        messageVi: 'Bạn đã hủy hoặc từ chối cấp quyền kết nối tài khoản nhà sáng tạo.',
        connection: null,
      };
    }

    const code = query.code.trim();
    let accessToken = '';
    let refreshToken: string | null = null;
    let openId: string | null = null;
    let expiresInSec = 86_400;
    let scopesText = 'user.info.basic,video.list';

    if (platform === 'TIKTOK') {
      const clientKey = (process.env.TIKTOK_CREATOR_CLIENT_KEY ?? '').trim();
      const clientSecret = (process.env.TIKTOK_CREATOR_CLIENT_SECRET ?? '').trim();
      const tokenResp = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_key: clientKey,
          client_secret: clientSecret,
          code,
          grant_type: 'authorization_code',
          redirect_uri: verified.callbackUrl,
        }).toString(),
      });
      const json = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || typeof json.access_token !== 'string') {
        throw new PaymentApiException(
          HttpStatus.BAD_GATEWAY,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể đổi mã ủy quyền OAuth từ TikTok Display API.',
        );
      }
      accessToken = json.access_token;
      refreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : null;
      openId = typeof json.open_id === 'string' ? json.open_id : null;
      expiresInSec = Number(json.expires_in ?? 86_400);
      scopesText = typeof json.scope === 'string' ? json.scope : scopesText;
    } else {
      const appId = (process.env.META_CREATOR_APP_ID ?? '').trim();
      const appSecret = (process.env.META_CREATOR_APP_SECRET ?? '').trim();
      const qs = new URLSearchParams({
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: verified.callbackUrl,
        code,
      });
      const tokenResp = await fetch(
        `https://graph.facebook.com/v19.0/oauth/access_token?${qs.toString()}`,
        { method: 'GET', signal: AbortSignal.timeout(8000) },
      );
      const json = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || typeof json.access_token !== 'string') {
        throw new PaymentApiException(
          HttpStatus.BAD_GATEWAY,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể đổi mã ủy quyền OAuth từ Meta Graph API.',
        );
      }
      accessToken = json.access_token;
      expiresInSec = Number(json.expires_in ?? 5_184_000);
      scopesText = 'public_profile,instagram_basic';
    }

    const encrypted = this.encryptCreatorTokens(
      { accessToken, refreshToken },
      verified.affiliateId,
    );
    const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();

    const upserted = await this.db.query<CreatorOAuthRow>(
      `
      INSERT INTO kol_creator_oauth_connections (
        id, affiliate_id, platform, creator_open_id,
        encrypted_tokens_payload, payload_iv, payload_auth_tag,
        token_expires_at, scopes_text, status, connected_at, updated_at
      )
      VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::timestamptz, $9, 'CONNECTED', NOW(), NOW())
      ON CONFLICT (affiliate_id, platform) DO UPDATE SET
        creator_open_id = COALESCE(EXCLUDED.creator_open_id, kol_creator_oauth_connections.creator_open_id),
        encrypted_tokens_payload = EXCLUDED.encrypted_tokens_payload,
        payload_iv = EXCLUDED.payload_iv,
        payload_auth_tag = EXCLUDED.payload_auth_tag,
        token_expires_at = EXCLUDED.token_expires_at,
        scopes_text = EXCLUDED.scopes_text,
        status = 'CONNECTED',
        updated_at = NOW()
      RETURNING id, affiliate_id, platform, creator_open_id, creator_handle, creator_display_name,
                token_expires_at, scopes_text, status, connected_at, updated_at
      `,
      [
        randomUUID(),
        verified.affiliateId,
        platform,
        openId,
        encrypted.ciphertextB64,
        encrypted.ivB64,
        encrypted.authTagB64,
        expiresAtIso,
        scopesText,
      ],
    );

    return {
      ok: true,
      platform,
      portalOrigin: verified.portalOrigin,
      messageVi: 'Đã liên kết bảo mật tài khoản nhà sáng tạo thành công.',
      connection: this.mapOAuthRow(upserted.rows[0]!),
    };
  }
}
