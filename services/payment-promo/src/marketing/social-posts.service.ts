import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import { ErrorCode } from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SocialPlatform =
  | 'FACEBOOK_PAGE'
  | 'TIKTOK'
  | 'INSTAGRAM'
  | 'ZALO_OA'
  | 'WEBHOOK_CUSTOM';
export type SocialPublishMode = 'DOWNLOAD_KIT' | 'WEBHOOK_DISPATCH' | 'META_PAGE_DIRECT';
export type SocialPostStatus = 'DRAFT' | 'SCHEDULED' | 'PUBLISHED' | 'KIT_EXPORTED' | 'FAILED';

const SocialPlatformEnum = z.enum([
  'FACEBOOK_PAGE',
  'TIKTOK',
  'INSTAGRAM',
  'ZALO_OA',
  'WEBHOOK_CUSTOM',
]);
const SocialPublishModeEnum = z.enum(['DOWNLOAD_KIT', 'WEBHOOK_DISPATCH', 'META_PAGE_DIRECT']);
const SocialPostStatusEnum = z.enum(['DRAFT', 'SCHEDULED', 'PUBLISHED', 'KIT_EXPORTED', 'FAILED']);

const CreateSocialPostSchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  platform: SocialPlatformEnum.default('FACEBOOK_PAGE'),
  publishMode: SocialPublishModeEnum.default('DOWNLOAD_KIT'),
  status: SocialPostStatusEnum.optional(),
  title: z.string().trim().min(1).max(255),
  captionVi: z.string().max(10_000).default(''),
  hashtags: z.array(z.string().trim().min(1).max(80)).default([]),
  mediaUrls: z.array(z.string().trim().min(1).max(1500)).default([]),
  posterAssetId: z.string().trim().max(128).nullable().optional(),
  posterImageUrl: z.string().max(1500).nullable().optional(),
  targetUrl: z.string().max(1500).nullable().optional(),
  utmUrl: z.string().max(2000).nullable().optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  webhookTargetUrl: z.string().max(1500).nullable().optional(),
  webhookSecret: z.string().max(255).nullable().optional(),
  scheduledAt: z.string().nullable().optional(),
  meta: z.record(z.unknown()).optional(),
});

const UpdateSocialPostSchema = CreateSocialPostSchema.partial();

const GenerateAiCopySchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  campaignSlug: z.string().trim().max(120).optional(),
  campaignName: z.string().trim().max(255).optional(),
  productName: z.string().trim().min(1).max(255),
  originalPriceVnd: z.coerce.number().int().nonnegative().optional(),
  salePriceVnd: z.coerce.number().int().nonnegative().optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  targetUrl: z.string().trim().max(1000).optional(),
  postId: z.string().trim().max(128).optional(),
  tone: z.enum(['QUIET_LUXURY', 'URGENT_FLASH', 'STORYTELLING']).default('QUIET_LUXURY'),
  useOllama: z.boolean().optional(),
});

const PublishSocialPostSchema = z
  .object({
    publishMode: SocialPublishModeEnum.optional(),
    webhookTargetUrl: z.string().max(1500).nullable().optional(),
    webhookSecret: z.string().max(255).nullable().optional(),
  })
  .optional();

const TestWebhookSchema = z.object({
  webhookTargetUrl: z.string().trim().url('webhookTargetUrl phải là URL hợp lệ.'),
  webhookSecret: z.string().max(255).nullable().optional(),
  postId: z.string().regex(UUID_REGEX).nullable().optional(),
});

interface SocialPostRow {
  id: string;
  campaign_id: string | null;
  campaign_slug?: string | null;
  campaign_name?: string | null;
  platform: SocialPlatform;
  publish_mode: SocialPublishMode;
  status: SocialPostStatus;
  title: string;
  caption_vi: string;
  hashtags_jsonb: string[] | string | null;
  media_urls_jsonb: string[] | string | null;
  poster_asset_id: string | null;
  poster_image_url: string | null;
  target_url: string | null;
  utm_url: string | null;
  voucher_code: string | null;
  webhook_target_url: string | null;
  webhook_secret: string | null;
  scheduled_at: Date | string | null;
  published_at: Date | string | null;
  external_post_id: string | null;
  external_post_url: string | null;
  is_sandbox: boolean;
  last_error: string | null;
  meta_jsonb: Record<string, unknown> | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface SocialPostDto {
  id: string;
  campaignId: string | null;
  campaignSlug: string | null;
  campaignName: string | null;
  platform: SocialPlatform;
  publishMode: SocialPublishMode;
  status: SocialPostStatus;
  title: string;
  captionVi: string;
  hashtags: string[];
  mediaUrls: string[];
  posterAssetId: string | null;
  posterImageUrl: string | null;
  targetUrl: string | null;
  utmUrl: string | null;
  voucherCode: string | null;
  webhookTargetUrl: string | null;
  hasWebhookSecret: boolean;
  scheduledAt: string | null;
  publishedAt: string | null;
  externalPostId: string | null;
  externalPostUrl: string | null;
  isSandbox: boolean;
  lastError: string | null;
  meta: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GeneratedCopyVariant {
  platform: 'FACEBOOK_PAGE' | 'TIKTOK' | 'ZALO_OA';
  formatLabel: string;
  title: string;
  captionVi: string;
  hashtags: string[];
  utmUrl: string;
}

export interface GenerateAiCopyResult {
  source: 'ollama' | 'atelier-template';
  campaignSlug: string;
  postId: string;
  utmLinks: {
    facebook: string;
    tiktok: string;
    zalo: string;
  };
  variants: {
    facebook: GeneratedCopyVariant;
    tiktok: GeneratedCopyVariant;
    zalo: GeneratedCopyVariant;
  };
}

export interface PublishSocialPostResult {
  post: SocialPostDto;
  mode: SocialPublishMode;
  ok: boolean;
  isSandbox: boolean;
  externalPostId: string | null;
  externalPostUrl: string | null;
  signatureHeader?: string | null;
  error?: string | null;
  kit?: {
    title: string;
    captionVi: string;
    hashtags: string[];
    utmUrl: string | null;
    voucherCode: string | null;
    posterImageUrl: string | null;
    mediaUrls: string[];
    copyReadyText: string;
  };
}

export interface TestWebhookResult {
  ok: boolean;
  webhookTargetUrl: string;
  statusCode: number | null;
  signatureHeader: string | null;
  deliveredAt: string;
  error: string | null;
}

const BLOCKED_WEBHOOK_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  '0.0.0.0',
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (ipVersion === 6) {
    const noZone = cleaned.split('%')[0] ?? cleaned;
    if (noZone === '::' || noZone === '::1') {
      return true;
    }
    // IPv4-mapped IPv6 dotted form: ::ffff:127.0.0.1
    const v4MappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(noZone);
    if (v4MappedDotted?.[1]) {
      return isBlockedIpv4(v4MappedDotted[1]);
    }
    // IPv4-mapped IPv6 hex form (as normalized by Node URL parser): ::ffff:7f00:1 or ::ffff:a9fe:a9fe
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(noZone);
    if (v4MappedHex?.[1] && v4MappedHex?.[2]) {
      const hi = Number.parseInt(v4MappedHex[1], 16);
      const lo = Number.parseInt(v4MappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(v4);
    }
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast), 100::/64 (discard), 2001:db8::/32 (docs)
    const firstHextetHex = noZone.split(':')[0] || '0';
    const firstHextet = Number.parseInt(firstHextetHex, 16);
    if (Number.isNaN(firstHextet)) {
      return true;
    }
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8
    if (noZone.startsWith('0:') || noZone.startsWith('100::') || noZone.startsWith('2001:db8:')) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeOutboundWebhookUrl(
  rawUrl: string,
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
): Promise<string> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl không phải URL hợp lệ. / Invalid webhookTargetUrl.',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      `Giao thức "${parsed.protocol}" không được phép cho outbound webhook (chỉ chấp nhận http/https). / Disallowed webhook protocol.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl không được chứa thông tin xác thực trong URL. / Embedded credentials in webhook URL are not allowed.',
    );
  }

  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'webhookTargetUrl thiếu tên miền đích. / Missing webhook hostname.',
    );
  }

  if (
    BLOCKED_WEBHOOK_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new PaymentApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không được phép gửi outbound webhook tới địa chỉ nội bộ hoặc loopback (SSRF blocked). / Disallowed internal webhook target.',
    );
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedIpAddress(host)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không được phép gửi outbound webhook tới địa chỉ IP nội bộ/private/link-local (SSRF blocked). / Disallowed private IP webhook target.',
      );
    }
    return parsed.toString();
  }

  // Resolve DNS and verify EVERY returned A/AAAA record is a public routable IP
  try {
    const resolved = await dns.lookup(host, { all: true, verbatim: true });
    if (resolved.length === 0) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không thể phân giải địa chỉ IP công khai cho webhookTargetUrl. / Unable to resolve public IP for webhook target.',
      );
    }
    for (const entry of resolved) {
      if (isBlockedIpAddress(entry.address)) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Tên miền đích phân giải về địa chỉ IP nội bộ/private/link-local (SSRF blocked). / Webhook target resolves to blocked IP.',
        );
      }
    }
  } catch (error: unknown) {
    if (error instanceof PaymentApiException) {
      throw error;
    }
    // Fail-closed outside unit tests when DNS resolution fails; in unit tests allow mocked fetch on synthetic public domains
    if (nodeEnv.trim().toLowerCase() !== 'test') {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không thể phân giải DNS cho webhookTargetUrl. / Failed to resolve webhook hostname.',
      );
    }
  }

  return parsed.toString();
}

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim().length > 0) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }
  return new Date().toISOString();
}

function toIsoNullable(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return toIso(value);
}

function parseStringArray(raw: string[] | string | null | undefined): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v)).filter((s) => s.trim().length > 0);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.map((v) => String(v)).filter((s) => s.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObj(raw: Record<string, unknown> | string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function formatVnd(amount: number): string {
  return `${Math.round(amount).toLocaleString('en-US').replace(/,/g, '.')}₫`;
}

export function signSocialWebhookPayload(rawPayload: string, secret: string): string {
  const hex = createHmac('sha256', secret).update(rawPayload, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

export function buildSocialUtmUrl(params: {
  baseUrl: string;
  platform: string;
  campaignSlug: string;
  postId: string;
}): string {
  const cleanBase = params.baseUrl.trim() || 'http://localhost:3000/khuyen-mai';
  const normalizedSource = params.platform.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  const normalizedCampaign =
    params.campaignSlug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'tryvibe-drop';
  try {
    const u = new URL(cleanBase);
    u.searchParams.set('utm_source', normalizedSource);
    u.searchParams.set('utm_medium', 'social_post');
    u.searchParams.set('utm_campaign', normalizedCampaign);
    u.searchParams.set('post_id', params.postId);
    return u.toString();
  } catch {
    const sep = cleanBase.includes('?') ? '&' : '?';
    return `${cleanBase}${sep}utm_source=${encodeURIComponent(normalizedSource)}&utm_medium=social_post&utm_campaign=${encodeURIComponent(normalizedCampaign)}&post_id=${encodeURIComponent(params.postId)}`;
  }
}

@Injectable()
export class SocialPostsService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:social-posts`);
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private schedulerRunning = false;

  constructor(
    private readonly db: PaymentDbService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  onModuleInit(): void {
    if (this.config?.nodeEnv === 'test') {
      return;
    }
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTickSafe();
    }, 30_000);
    this.schedulerTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopTimer();
  }

  onModuleDestroy(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private async runSchedulerTickSafe(): Promise<void> {
    if (this.schedulerRunning || !this.db.isReady()) {
      return;
    }
    this.schedulerRunning = true;
    try {
      await this.dispatchDueScheduledPosts();
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Non-fatal error in social posts scheduler tick',
      );
    } finally {
      this.schedulerRunning = false;
    }
  }

  private getDefaultWebhookSecret(): string | null {
    const configured =
      this.config?.marketing?.socialWebhookSecret?.trim() ||
      process.env.SOCIAL_WEBHOOK_HMAC_SECRET?.trim() ||
      '';
    if (!configured) {
      return null;
    }
    // Never fall back to or reuse INTERNAL_SERVICE_SECRET for outbound webhook signatures
    const internalSecret =
      this.config?.internalServiceSecret?.trim() ||
      process.env.INTERNAL_SERVICE_SECRET?.trim() ||
      '';
    if (internalSecret && configured === internalSecret) {
      return null;
    }
    return configured;
  }

  private mapRow(row: SocialPostRow): SocialPostDto {
    return {
      id: row.id,
      campaignId: row.campaign_id ?? null,
      campaignSlug: row.campaign_slug ?? null,
      campaignName: row.campaign_name ?? null,
      platform: row.platform,
      publishMode: row.publish_mode,
      status: row.status,
      title: row.title,
      captionVi: row.caption_vi,
      hashtags: parseStringArray(row.hashtags_jsonb),
      mediaUrls: parseStringArray(row.media_urls_jsonb),
      posterAssetId: row.poster_asset_id ?? null,
      posterImageUrl: row.poster_image_url ?? null,
      targetUrl: row.target_url ?? null,
      utmUrl: row.utm_url ?? null,
      voucherCode: row.voucher_code ?? null,
      webhookTargetUrl: row.webhook_target_url ?? null,
      hasWebhookSecret: Boolean(row.webhook_secret && row.webhook_secret.trim().length > 0),
      scheduledAt: toIsoNullable(row.scheduled_at),
      publishedAt: toIsoNullable(row.published_at),
      externalPostId: row.external_post_id ?? null,
      externalPostUrl: row.external_post_url ?? null,
      isSandbox: Boolean(row.is_sandbox),
      lastError: row.last_error ?? null,
      meta: parseJsonObj(row.meta_jsonb),
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  // ==========================================================================
  // 1. CRUD Social Posts
  // ==========================================================================

  async listSocialPosts(rawQuery: Record<string, unknown> = {}): Promise<{
    items: SocialPostDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`sp.campaign_id = $${params.length}::uuid`);
    }

    const platform =
      typeof rawQuery.platform === 'string' ? rawQuery.platform.trim().toUpperCase() : '';
    if (platform && platform !== 'ALL') {
      params.push(platform);
      clauses.push(`sp.platform = $${params.length}`);
    }

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`sp.status = $${params.length}`);
    }

    const page = Math.max(1, Number(rawQuery.page ?? 1) || 1);
    const limit = Math.min(200, Math.max(1, Number(rawQuery.limit ?? 20) || 20));
    const offset = (page - 1) * limit;
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [countRes, rowsRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM social_posts sp ${whereSql}`,
        params,
      ),
      this.db.query<SocialPostRow>(
        `
        SELECT sp.*, c.slug AS campaign_slug, c.name AS campaign_name
        FROM social_posts sp
        LEFT JOIN marketing_campaigns c ON c.id = sp.campaign_id
        ${whereSql}
        ORDER BY sp.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    return {
      items: rowsRes.rows.map((r) => this.mapRow(r)),
      total,
      page,
      limit,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  }

  async getSocialPostById(id: string): Promise<SocialPostDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'socialPostId không hợp lệ.',
      );
    }
    const res = await this.db.query<SocialPostRow>(
      `
      SELECT sp.*, c.slug AS campaign_slug, c.name AS campaign_name
      FROM social_posts sp
      LEFT JOIN marketing_campaigns c ON c.id = sp.campaign_id
      WHERE sp.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy bài đăng MXH "${id}".`,
      );
    }
    return this.mapRow(res.rows[0]);
  }

  async createSocialPost(rawBody: unknown, actor?: string | null): Promise<SocialPostDto> {
    const parsed = CreateSocialPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo bài đăng MXH không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const id = randomUUID();
    let campaignSlug = 'tryvibe-drop';
    if (input.campaignId) {
      const cRes = await this.db.query<{ slug: string }>(
        `SELECT slug FROM marketing_campaigns WHERE id = $1::uuid LIMIT 1`,
        [input.campaignId],
      );
      if (cRes.rows[0]) {
        campaignSlug = cRes.rows[0].slug;
      }
    }

    const storefrontBase = this.config?.storefrontPublicUrl || 'http://localhost:3000';
    const targetUrl =
      input.targetUrl?.trim() || `${storefrontBase}/khuyen-mai/${campaignSlug}`;
    const utmUrl =
      input.utmUrl?.trim() ||
      buildSocialUtmUrl({
        baseUrl: targetUrl,
        platform: input.platform,
        campaignSlug,
        postId: id,
      });

    const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt).toISOString() : null;
    const effectiveStatus: SocialPostStatus =
      input.status ?? (scheduledAt ? 'SCHEDULED' : 'DRAFT');

    await this.db.query(
      `
      INSERT INTO social_posts (
        id, campaign_id, platform, publish_mode, status,
        title, caption_vi, hashtags_jsonb, media_urls_jsonb,
        poster_asset_id, poster_image_url, target_url, utm_url,
        voucher_code, webhook_target_url, webhook_secret,
        scheduled_at, meta_jsonb, created_by
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4, $5,
        $6, $7, $8::jsonb, $9::jsonb,
        $10, $11, $12, $13,
        $14, $15, $16,
        $17::timestamptz, $18::jsonb, $19
      )
      `,
      [
        id,
        input.campaignId ?? null,
        input.platform,
        input.publishMode,
        effectiveStatus,
        input.title,
        input.captionVi,
        JSON.stringify(input.hashtags),
        JSON.stringify(input.mediaUrls),
        input.posterAssetId ?? null,
        input.posterImageUrl ?? null,
        targetUrl,
        utmUrl,
        input.voucherCode?.trim().toUpperCase() || null,
        input.webhookTargetUrl?.trim() || null,
        input.webhookSecret?.trim() || null,
        scheduledAt,
        JSON.stringify(input.meta ?? {}),
        actor ?? null,
      ],
    );

    return this.getSocialPostById(id);
  }

  async updateSocialPost(id: string, rawBody: unknown): Promise<SocialPostDto> {
    const parsed = UpdateSocialPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật bài đăng MXH không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existingRowRes = await this.db.query<SocialPostRow>(
      `SELECT * FROM social_posts WHERE id = $1::uuid LIMIT 1`,
      [id.trim()],
    );
    const existingRow = existingRowRes.rows[0];
    if (!existingRow) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy bài đăng MXH "${id}".`,
      );
    }

    const input = parsed.data;
    await this.db.query(
      `
      UPDATE social_posts
      SET
        campaign_id = $2::uuid,
        platform = $3,
        publish_mode = $4,
        status = $5,
        title = $6,
        caption_vi = $7,
        hashtags_jsonb = $8::jsonb,
        media_urls_jsonb = $9::jsonb,
        poster_asset_id = $10,
        poster_image_url = $11,
        target_url = $12,
        utm_url = $13,
        voucher_code = $14,
        webhook_target_url = $15,
        webhook_secret = $16,
        scheduled_at = $17::timestamptz,
        meta_jsonb = $18::jsonb,
        updated_at = NOW()
      WHERE id = $1::uuid
      `,
      [
        existingRow.id,
        input.campaignId !== undefined ? input.campaignId : existingRow.campaign_id,
        input.platform ?? existingRow.platform,
        input.publishMode ?? existingRow.publish_mode,
        input.status ?? existingRow.status,
        input.title ?? existingRow.title,
        input.captionVi !== undefined ? input.captionVi : existingRow.caption_vi,
        JSON.stringify(input.hashtags ?? parseStringArray(existingRow.hashtags_jsonb)),
        JSON.stringify(input.mediaUrls ?? parseStringArray(existingRow.media_urls_jsonb)),
        input.posterAssetId !== undefined ? input.posterAssetId : existingRow.poster_asset_id,
        input.posterImageUrl !== undefined ? input.posterImageUrl : existingRow.poster_image_url,
        input.targetUrl !== undefined ? input.targetUrl : existingRow.target_url,
        input.utmUrl !== undefined ? input.utmUrl : existingRow.utm_url,
        input.voucherCode !== undefined
          ? input.voucherCode?.trim().toUpperCase() || null
          : existingRow.voucher_code,
        input.webhookTargetUrl !== undefined
          ? input.webhookTargetUrl
          : existingRow.webhook_target_url,
        input.webhookSecret !== undefined ? input.webhookSecret : existingRow.webhook_secret,
        input.scheduledAt !== undefined ? input.scheduledAt : existingRow.scheduled_at,
        JSON.stringify(input.meta ?? parseJsonObj(existingRow.meta_jsonb)),
      ],
    );

    return this.getSocialPostById(existingRow.id);
  }

  async deleteSocialPost(id: string): Promise<{ id: string; deleted: true }> {
    const existing = await this.getSocialPostById(id);
    await this.db.query(`DELETE FROM social_posts WHERE id = $1::uuid`, [existing.id]);
    return { id: existing.id, deleted: true };
  }

  // ==========================================================================
  // 2. AI Copywriter (Ollama 4s timeout + Smart TryVibe Quiet Luxury Fallback)
  // ==========================================================================

  async generateAiCopy(rawBody: unknown): Promise<GenerateAiCopyResult> {
    const parsed = GenerateAiCopySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu sinh nội dung AI Copywriter không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    let campaignSlug = input.campaignSlug?.trim() || 'tryvibe-atelier';
    let campaignName = input.campaignName?.trim() || 'Bộ Sưu Tập TryVibe Fashion Store';

    if (input.campaignId) {
      const cRes = await this.db.query<{ slug: string; name: string }>(
        `SELECT slug, name FROM marketing_campaigns WHERE id = $1::uuid LIMIT 1`,
        [input.campaignId],
      );
      if (cRes.rows[0]) {
        campaignSlug = cRes.rows[0].slug;
        campaignName = input.campaignName?.trim() || cRes.rows[0].name;
      }
    }

    const postId = input.postId?.trim() || `sp_${randomBytes(4).toString('hex')}`;
    const storefrontBase = this.config?.storefrontPublicUrl || 'http://localhost:3000';
    const baseTarget = input.targetUrl?.trim() || `${storefrontBase}/khuyen-mai/${campaignSlug}`;

    const utmFacebook = buildSocialUtmUrl({
      baseUrl: baseTarget,
      platform: 'facebook_page',
      campaignSlug,
      postId,
    });
    const utmTiktok = buildSocialUtmUrl({
      baseUrl: baseTarget,
      platform: 'tiktok',
      campaignSlug,
      postId,
    });
    const utmZalo = buildSocialUtmUrl({
      baseUrl: baseTarget,
      platform: 'zalo_oa',
      campaignSlug,
      postId,
    });

    const voucher = input.voucherCode?.trim().toUpperCase() || null;
    const priceText =
      input.salePriceVnd !== undefined && input.salePriceVnd > 0
        ? input.originalPriceVnd && input.originalPriceVnd > input.salePriceVnd
          ? `Ưu đãi chỉ ${formatVnd(input.salePriceVnd)} (giá gốc ${formatVnd(input.originalPriceVnd)})`
          : `Giá ưu đãi ${formatVnd(input.salePriceVnd)}`
        : 'Ưu đãi đặc quyền mùa lễ hội';

    const voucherLine = voucher ? `Nhập mã ${voucher} tại bước thanh toán để nhận thêm ưu đãi.` : '';

    // Try local Ollama with strict 4s timeout (when not in test mode unless explicitly requested)
    const shouldTryOllama =
      input.useOllama === true ||
      (input.useOllama !== false &&
        this.config?.nodeEnv !== 'test' &&
        Boolean(this.config?.marketing?.ollamaBaseUrl));

    if (shouldTryOllama && this.config?.marketing?.ollamaBaseUrl) {
      const ollamaVariants = await this.tryGenerateCopyViaOllama({
        campaignName,
        productName: input.productName,
        priceText,
        voucher,
        utmFacebook,
        utmTiktok,
        utmZalo,
      });
      if (ollamaVariants) {
        return {
          source: 'ollama',
          campaignSlug,
          postId,
          utmLinks: { facebook: utmFacebook, tiktok: utmTiktok, zalo: utmZalo },
          variants: ollamaVariants,
        };
      }
    }

    // Smart Vietnamese Quiet Luxury template fallback (100% deterministic & offline-safe)
    const fbCaption = [
      `[${campaignName.toUpperCase()}] ${input.productName}`,
      '',
      `Tinh hoa phom dáng thanh lịch từ TryVibe Fashion Store — sẵn kho đầy đủ size XS–XL, chất liệu lụa tơ tằm & linen cao cấp được tuyển chọn kỹ lưỡng.`,
      `• Thiết kế nổi bật: ${input.productName}`,
      `• ${priceText}`,
      ...(voucher ? [`• Đặc quyền mã ưu đãi: ${voucher} — ${voucherLine}`] : []),
      `• Trải nghiệm Phòng Thử Đồ AI riêng tư trước khi chốt đơn.`,
      '',
      `Khám phá & đặt mua ngay tại: ${utmFacebook}`,
    ].join('\n');

    const tiktokCaption = [
      `HOOK 3S: "Mặc thử ${input.productName} bằng AI ngay tại nhà trước khi mua — phom chuẩn từng đường cắt!"`,
      `CẢNH 4-10S: Cận chất vải mềm rủ + xoay dáng 360° — ${priceText}.`,
      `CTA 11-15S: ${voucher ? `Chốt ngay với mã ${voucher} ` : 'Bấm giỏ hàng '}tại link: ${utmTiktok}`,
    ].join('\n');

    const zaloCaption = [
      `TryVibe gửi riêng bạn ưu đãi ${campaignName}: ${input.productName} — ${priceText}.`,
      voucher ? `Dùng ngay mã ${voucher} trước khi hết suất.` : 'Số lượng suất ưu đãi có hạn.',
      `Xem & thử đồ AI ngay: ${utmZalo}`,
    ].join(' ');

    return {
      source: 'atelier-template',
      campaignSlug,
      postId,
      utmLinks: {
        facebook: utmFacebook,
        tiktok: utmTiktok,
        zalo: utmZalo,
      },
      variants: {
        facebook: {
          platform: 'FACEBOOK_PAGE',
          formatLabel: 'Facebook Editorial',
          title: `${campaignName} — ${input.productName}`,
          captionVi: fbCaption,
          hashtags: ['#TryVibe', '#QuietLuxury', '#ThoiTrangCaoCap', '#ThuDoAI', `#${campaignSlug.replace(/[^a-zA-Z0-9]/g, '')}`],
          utmUrl: utmFacebook,
        },
        tiktok: {
          platform: 'TIKTOK',
          formatLabel: 'TikTok Hook 15s',
          title: `Hook 15s: ${input.productName}`,
          captionVi: tiktokCaption,
          hashtags: ['#TryVibeStyle', '#OOTDVietnam', '#VirtualTryOn', '#FashionHaul'],
          utmUrl: utmTiktok,
        },
        zalo: {
          platform: 'ZALO_OA',
          formatLabel: 'Zalo OA Ngắn gọn',
          title: `Ưu đãi VIP: ${input.productName}`,
          captionVi: zaloCaption,
          hashtags: ['#TryVibeVIP', '#UuDaiDocQuyen'],
          utmUrl: utmZalo,
        },
      },
    };
  }

  private async tryGenerateCopyViaOllama(params: {
    campaignName: string;
    productName: string;
    priceText: string;
    voucher: string | null;
    utmFacebook: string;
    utmTiktok: string;
    utmZalo: string;
  }): Promise<GenerateAiCopyResult['variants'] | null> {
    const baseUrl = this.config?.marketing?.ollamaBaseUrl;
    const model = this.config?.marketing?.ollamaModel || 'qwen3.5:4b';
    if (!baseUrl) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    try {
      const prompt = `Viết 3 bài đăng thời trang cao cấp tiếng Việt (JSON thuần với keys facebook, tiktok, zalo) cho chiến dịch "${params.campaignName}", sản phẩm "${params.productName}", ${params.priceText}${params.voucher ? `, mã voucher ${params.voucher}` : ''}. Mỗi bài phải giữ nguyên đúng link UTM tương ứng: facebook=${params.utmFacebook}, tiktok=${params.utmTiktok}, zalo=${params.utmZalo}. Trả về duy nhất JSON: {"facebook":"...","tiktok":"...","zalo":"..."}`;

      const resp = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, stream: false, think: false, format: 'json' }),
        signal: controller.signal,
      });
      if (!resp.ok) return null;
      const body = (await resp.json().catch(() => null)) as { response?: string } | null;
      if (!body?.response) return null;
      const parsed = JSON.parse(body.response) as {
        facebook?: string;
        tiktok?: string;
        zalo?: string;
      };
      if (!parsed.facebook || !parsed.tiktok || !parsed.zalo) return null;

      return {
        facebook: {
          platform: 'FACEBOOK_PAGE',
          formatLabel: 'Facebook Editorial',
          title: `${params.campaignName} — ${params.productName}`,
          captionVi: parsed.facebook.includes(params.utmFacebook)
            ? parsed.facebook
            : `${parsed.facebook}\n${params.utmFacebook}`,
          hashtags: ['#TryVibe', '#QuietLuxury', '#ThuDoAI'],
          utmUrl: params.utmFacebook,
        },
        tiktok: {
          platform: 'TIKTOK',
          formatLabel: 'TikTok Hook 15s',
          title: `Hook 15s: ${params.productName}`,
          captionVi: parsed.tiktok.includes(params.utmTiktok)
            ? parsed.tiktok
            : `${parsed.tiktok}\n${params.utmTiktok}`,
          hashtags: ['#TryVibeStyle', '#OOTD', '#VirtualTryOn'],
          utmUrl: params.utmTiktok,
        },
        zalo: {
          platform: 'ZALO_OA',
          formatLabel: 'Zalo OA Ngắn gọn',
          title: `Ưu đãi: ${params.productName}`,
          captionVi: parsed.zalo.includes(params.utmZalo)
            ? parsed.zalo
            : `${parsed.zalo} ${params.utmZalo}`,
          hashtags: ['#TryVibeVIP'],
          utmUrl: params.utmZalo,
        },
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // ==========================================================================
  // 3. 3 Real Publish Modes + Signed Webhook Test Ping + Scheduler
  // ==========================================================================

  async publishSocialPost(
    id: string,
    rawBody?: unknown,
  ): Promise<PublishSocialPostResult> {
    const parsed = PublishSocialPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu xuất bản bài đăng MXH không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const rowRes = await this.db.query<SocialPostRow>(
      `
      SELECT sp.*, c.slug AS campaign_slug, c.name AS campaign_name
      FROM social_posts sp
      LEFT JOIN marketing_campaigns c ON c.id = sp.campaign_id
      WHERE sp.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    const row = rowRes.rows[0];
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy bài đăng MXH "${id}".`,
      );
    }

    const mode: SocialPublishMode = parsed.data?.publishMode ?? row.publish_mode;
    const hashtags = parseStringArray(row.hashtags_jsonb);
    const mediaUrls = parseStringArray(row.media_urls_jsonb);

    // Mode 1: DOWNLOAD_KIT
    if (mode === 'DOWNLOAD_KIT') {
      await this.db.query(
        `
        UPDATE social_posts
        SET status = 'KIT_EXPORTED', publish_mode = 'DOWNLOAD_KIT', last_error = NULL, updated_at = NOW()
        WHERE id = $1::uuid
        `,
        [row.id],
      );
      const updated = await this.getSocialPostById(row.id);
      const copyReadyText = [
        updated.captionVi,
        hashtags.length > 0 ? hashtags.join(' ') : '',
        updated.utmUrl && !updated.captionVi.includes(updated.utmUrl) ? updated.utmUrl : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      return {
        post: updated,
        mode: 'DOWNLOAD_KIT',
        ok: true,
        isSandbox: false,
        externalPostId: null,
        externalPostUrl: null,
        kit: {
          title: updated.title,
          captionVi: updated.captionVi,
          hashtags: updated.hashtags,
          utmUrl: updated.utmUrl,
          voucherCode: updated.voucherCode,
          posterImageUrl: updated.posterImageUrl,
          mediaUrls: updated.mediaUrls,
          copyReadyText,
        },
      };
    }

    // Mode 2: WEBHOOK_DISPATCH (strict SSRF guard, redirect: 'error', optional explicit HMAC signature)
    if (mode === 'WEBHOOK_DISPATCH') {
      const rawTargetUrl = (parsed.data?.webhookTargetUrl ?? row.webhook_target_url ?? '').trim();
      if (!rawTargetUrl) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Chế độ WEBHOOK_DISPATCH yêu cầu cấu hình webhookTargetUrl.',
        );
      }
      const targetUrl = await assertSafeOutboundWebhookUrl(
        rawTargetUrl,
        this.config?.nodeEnv ?? process.env.NODE_ENV ?? 'development',
      );
      const explicitSecret =
        parsed.data?.webhookSecret?.trim() ||
        row.webhook_secret?.trim() ||
        this.getDefaultWebhookSecret() ||
        '';

      const payloadObj = {
        event: 'marketing.social_post.publish',
        postId: row.id,
        campaignId: row.campaign_id,
        platform: row.platform,
        title: row.title,
        captionVi: row.caption_vi,
        hashtags,
        mediaUrls,
        posterImageUrl: row.poster_image_url,
        utmUrl: row.utm_url,
        voucherCode: row.voucher_code,
        sentAt: new Date().toISOString(),
      };
      const rawJson = JSON.stringify(payloadObj);
      const signatureHeader = explicitSecret
        ? signSocialWebhookPayload(rawJson, explicitSecret)
        : null;

      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-TryVibe-Event': 'marketing.social_post.publish',
      };
      if (signatureHeader) {
        reqHeaders['X-TryVibe-Signature'] = signatureHeader;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const resp = await fetch(targetUrl, {
          method: 'POST',
          headers: reqHeaders,
          body: rawJson,
          redirect: 'error',
          signal: controller.signal,
        });
        if (!resp.ok) {
          // Do NOT reflect raw upstream error bodies (prevents SSRF response oracle / internal leakage)
          const errMsg = `Webhook responded HTTP ${resp.status}`;
          this.logger.warn(
            { postId: row.id, status: resp.status },
            'Social webhook dispatch received non-2xx response',
          );
          await this.db.query(
            `
            UPDATE social_posts
            SET status = 'FAILED', publish_mode = 'WEBHOOK_DISPATCH', last_error = $2, updated_at = NOW()
            WHERE id = $1::uuid
            `,
            [row.id, errMsg],
          );
          const failedPost = await this.getSocialPostById(row.id);
          return {
            post: failedPost,
            mode: 'WEBHOOK_DISPATCH',
            ok: false,
            isSandbox: false,
            externalPostId: null,
            externalPostUrl: null,
            signatureHeader,
            error: errMsg,
          };
        }

        const respJson = (await resp.json().catch(() => null)) as {
          id?: string;
          postId?: string;
          url?: string;
        } | null;
        const extId = respJson?.id || respJson?.postId || `wh_${row.id.slice(0, 12)}`;
        const extUrl = respJson?.url || targetUrl;

        await this.db.query(
          `
          UPDATE social_posts
          SET
            status = 'PUBLISHED',
            publish_mode = 'WEBHOOK_DISPATCH',
            published_at = NOW(),
            external_post_id = $2,
            external_post_url = $3,
            is_sandbox = FALSE,
            last_error = NULL,
            updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [row.id, extId, extUrl],
        );
        const published = await this.getSocialPostById(row.id);
        return {
          post: published,
          mode: 'WEBHOOK_DISPATCH',
          ok: true,
          isSandbox: false,
          externalPostId: extId,
          externalPostUrl: extUrl,
          signatureHeader,
          error: null,
        };
      } catch (error: unknown) {
        const sanitizedErr = 'Webhook delivery failed (network error, timeout, or redirect blocked).';
        this.logger.warn(
          {
            postId: row.id,
            err: error instanceof Error ? error.message : String(error),
          },
          'Social webhook dispatch failed',
        );
        await this.db.query(
          `
          UPDATE social_posts
          SET status = 'FAILED', publish_mode = 'WEBHOOK_DISPATCH', last_error = $2, updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [row.id, sanitizedErr],
        );
        const failedPost = await this.getSocialPostById(row.id);
        return {
          post: failedPost,
          mode: 'WEBHOOK_DISPATCH',
          ok: false,
          isSandbox: false,
          externalPostId: null,
          externalPostUrl: null,
          signatureHeader,
          error: sanitizedErr,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Mode 3: META_PAGE_DIRECT (Real Meta Graph API when configured; else safe SANDBOX_SIMULATOR)
    const metaPageId = this.config?.marketing?.metaPageId?.trim() || '';
    const metaAccessToken = this.config?.marketing?.metaPageAccessToken?.trim() || '';

    if (metaPageId && metaAccessToken) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const endpoint = row.poster_image_url
          ? `https://graph.facebook.com/v20.0/${encodeURIComponent(metaPageId)}/photos`
          : `https://graph.facebook.com/v20.0/${encodeURIComponent(metaPageId)}/feed`;
        const messageText = [
          row.caption_vi,
          hashtags.join(' '),
          row.utm_url && !row.caption_vi.includes(row.utm_url) ? row.utm_url : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        const payload = row.poster_image_url
          ? { url: row.poster_image_url, caption: messageText, access_token: metaAccessToken }
          : { message: messageText, link: row.utm_url || undefined, access_token: metaAccessToken };

        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const body = (await resp.json().catch(() => null)) as {
          id?: string;
          post_id?: string;
          error?: { message?: string };
        } | null;

        if (!resp.ok || (!body?.id && !body?.post_id)) {
          const errMsg = body?.error?.message || `Meta Graph API HTTP ${resp.status}`;
          await this.db.query(
            `
            UPDATE social_posts
            SET status = 'FAILED', publish_mode = 'META_PAGE_DIRECT', last_error = $2, updated_at = NOW()
            WHERE id = $1::uuid
            `,
            [row.id, errMsg.slice(0, 500)],
          );
          const failedPost = await this.getSocialPostById(row.id);
          return {
            post: failedPost,
            mode: 'META_PAGE_DIRECT',
            ok: false,
            isSandbox: false,
            externalPostId: null,
            externalPostUrl: null,
            error: errMsg,
          };
        }

        const extId = body.post_id || body.id!;
        const extUrl = `https://www.facebook.com/${extId}`;
        await this.db.query(
          `
          UPDATE social_posts
          SET
            status = 'PUBLISHED',
            publish_mode = 'META_PAGE_DIRECT',
            published_at = NOW(),
            external_post_id = $2,
            external_post_url = $3,
            is_sandbox = FALSE,
            last_error = NULL,
            updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [row.id, extId, extUrl],
        );
        const published = await this.getSocialPostById(row.id);
        return {
          post: published,
          mode: 'META_PAGE_DIRECT',
          ok: true,
          isSandbox: false,
          externalPostId: extId,
          externalPostUrl: extUrl,
          error: null,
        };
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        await this.db.query(
          `
          UPDATE social_posts
          SET status = 'FAILED', publish_mode = 'META_PAGE_DIRECT', last_error = $2, updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [row.id, errMsg.slice(0, 500)],
        );
        const failedPost = await this.getSocialPostById(row.id);
        return {
          post: failedPost,
          mode: 'META_PAGE_DIRECT',
          ok: false,
          isSandbox: false,
          externalPostId: null,
          externalPostUrl: null,
          error: errMsg,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Safe SANDBOX_SIMULATOR when META_PAGE_ID / META_PAGE_ACCESS_TOKEN are not configured
    const sandboxId = `sandbox_meta_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const sandboxUrl = `https://sandbox.facebook.com/tryvibe-atelier/posts/${sandboxId}`;
    await this.db.query(
      `
      UPDATE social_posts
      SET
        status = 'PUBLISHED',
        publish_mode = 'META_PAGE_DIRECT',
        published_at = NOW(),
        external_post_id = $2,
        external_post_url = $3,
        is_sandbox = TRUE,
        last_error = NULL,
        meta_jsonb = COALESCE(meta_jsonb, '{}'::jsonb) || '{"simulator":"SANDBOX_SIMULATOR"}'::jsonb,
        updated_at = NOW()
      WHERE id = $1::uuid
      `,
      [row.id, sandboxId, sandboxUrl],
    );
    const sandboxPublished = await this.getSocialPostById(row.id);
    return {
      post: sandboxPublished,
      mode: 'META_PAGE_DIRECT',
      ok: true,
      isSandbox: true,
      externalPostId: sandboxId,
      externalPostUrl: sandboxUrl,
      error: null,
    };
  }

  async testWebhook(rawBody: unknown): Promise<TestWebhookResult> {
    const parsed = TestWebhookSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu kiểm tra Webhook không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const safeUrl = await assertSafeOutboundWebhookUrl(
      input.webhookTargetUrl,
      this.config?.nodeEnv ?? process.env.NODE_ENV ?? 'development',
    );
    const explicitSecret = input.webhookSecret?.trim() || this.getDefaultWebhookSecret() || '';
    const deliveredAt = new Date().toISOString();
    const rawJson = JSON.stringify({
      event: 'marketing.social_post.test_ping',
      postId: input.postId ?? null,
      service: SERVICE_NAME,
      message: 'TryVibe Social Webhook connectivity ping',
      deliveredAt,
    });
    const signatureHeader = explicitSecret
      ? signSocialWebhookPayload(rawJson, explicitSecret)
      : null;

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-TryVibe-Event': 'marketing.social_post.test_ping',
    };
    if (signatureHeader) {
      reqHeaders['X-TryVibe-Signature'] = signatureHeader;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const resp = await fetch(safeUrl, {
        method: 'POST',
        headers: reqHeaders,
        body: rawJson,
        redirect: 'error',
        signal: controller.signal,
      });
      return {
        ok: resp.ok,
        webhookTargetUrl: input.webhookTargetUrl,
        statusCode: resp.status,
        signatureHeader,
        deliveredAt,
        error: resp.ok ? null : `Webhook trả về mã HTTP ${resp.status}`,
      };
    } catch (error: unknown) {
      this.logger.warn(
        {
          postId: input.postId ?? null,
          err: error instanceof Error ? error.message : String(error),
        },
        'Social webhook test ping failed',
      );
      return {
        ok: false,
        webhookTargetUrl: input.webhookTargetUrl,
        statusCode: null,
        signatureHeader,
        deliveredAt,
        error: 'Webhook delivery failed (network error, timeout, or redirect blocked).',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async dispatchDueScheduledPosts(nowOverride?: Date | string): Promise<{
    evaluatedCount: number;
    publishedCount: number;
    failedCount: number;
    postIds: string[];
  }> {
    const effective =
      nowOverride instanceof Date
        ? nowOverride
        : typeof nowOverride === 'string' && nowOverride.trim()
          ? new Date(nowOverride)
          : new Date();
    const nowIso = Number.isNaN(effective.getTime())
      ? new Date().toISOString()
      : effective.toISOString();

    const dueRes = await this.db.query<{ id: string }>(
      `
      SELECT id
      FROM social_posts
      WHERE status = 'SCHEDULED'
        AND scheduled_at IS NOT NULL
        AND scheduled_at <= $1::timestamptz
      ORDER BY scheduled_at ASC
      LIMIT 25
      `,
      [nowIso],
    );

    let publishedCount = 0;
    let failedCount = 0;
    const postIds: string[] = [];

    for (const row of dueRes.rows) {
      postIds.push(row.id);
      const res = await this.publishSocialPost(row.id);
      if (res.ok) publishedCount += 1;
      else failedCount += 1;
    }

    return {
      evaluatedCount: dueRes.rows.length,
      publishedCount,
      failedCount,
      postIds,
    };
  }
}
