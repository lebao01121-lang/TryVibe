import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ErrorCode, formatVnd, HTTP_HEADERS, isValidUuid, toIso } from '@atelier/contracts';
import { createChildTraceparent, createLogger, TRACEPARENT_HEADER } from '@atelier/observability';
import {
  assertValidMarketingCtaUrl,
  sanitizeMarketingHtml,
  sanitizeMarketingImageUrl,
  sanitizeSafeHttpUrl,
} from '../common/html-sanitize';
import { NOTIFY_CONFIG_TOKEN, SERVICE_NAME, type NotifyReviewConfig } from '../config/env';
import { NotifyDbService } from '../db/notify-db.service';
import { NotificationService } from '../notifications/notification.service';
import {
  MarketingPolicyGuard,
  type CustomerChannelPreferencesRecord,
  type MarketingChannel,
} from './marketing-policy.guard';

export const AUTOMATION_FLOW_CODES = [
  'ABANDONED_CART',
  'TRYON_SCARCITY_2H',
  'BACK_IN_STOCK',
  'WISHLIST_PRICE_DROP',
  'POST_DELIVERY_REVIEW',
  'VIP_WINBACK',
] as const;

export type AutomationFlowCodeValue = (typeof AUTOMATION_FLOW_CODES)[number];
export type AutomationChannelPriorityValue = 'EMAIL_THEN_ZNS' | 'EMAIL_ONLY' | 'ZNS_ONLY';
export type AutomationEnrollmentStatusValue =
  | 'SCHEDULED'
  | 'SENT'
  | 'CONVERTED'
  | 'SUPPRESSED'
  | 'FAILED';

export interface AutomationFlowFunnelStats {
  scheduledCount: number;
  sentCount: number;
  convertedCount: number;
  suppressedCount: number;
  failedCount: number;
  totalEnrollments: number;
  suppressionBreakdown: Record<string, number>;
}

export interface AutomationFlowViewDto {
  flowCode: AutomationFlowCodeValue;
  name: string;
  description: string | null;
  isEnabled: boolean;
  delayMinutes: number;
  channelPriority: AutomationChannelPriorityValue;
  templateCode: string;
  configJsonb: Record<string, unknown>;
  updatedBy: string | null;
  updatedAt: string;
  stats: {
    scheduled: number;
    sent: number;
    converted: number;
    suppressed: number;
    failed: number;
  };
  metrics: AutomationFlowFunnelStats;
}

export interface AutomationEnrollmentViewDto {
  id: string;
  flowCode: AutomationFlowCodeValue;
  campaignId: string | null;
  dedupeKey: string;
  userId: string | null;
  email: string | null;
  phone: string | null;
  recipientEmail: string | null;
  recipientPhone: string | null;
  recipientName: string | null;
  channel: MarketingChannel;
  status: AutomationEnrollmentStatusValue;
  suppressionReason: string | null;
  scheduledFor: string;
  sentAt: string | null;
  convertedAt: string | null;
  conversionOrderCode: string | null;
  payloadJsonb: Record<string, unknown>;
  payload: Record<string, unknown>;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AbandonedCartSignalInput {
  cartId: string;
  userId?: string | null;
  email?: string | null;
  phone?: string | null;
  customerName?: string | null;
  updatedAt: string;
  ordered?: boolean;
  subtotalVnd?: number;
  items?: Array<{
    productId?: string;
    productName?: string;
    productSlug?: string;
    imageUrl?: string | null;
    unitPriceVnd?: number;
    sizeCode?: string;
    qty?: number;
  }>;
}

export interface TryonDemandSignalInput {
  id?: string;
  userId: string;
  productId: string;
  skuId: string;
  skuCode?: string | null;
  productName?: string | null;
  sizeCode?: string | null;
  recipientEmail?: string | null;
  recipientPhone?: string | null;
  recipientName?: string | null;
  triedAt: string;
  purchased?: boolean;
}

export interface StockLevelSignalInput {
  skuId: string;
  availableQty: number;
}

export interface VipWinbackCandidateInput {
  userId: string;
  email?: string | null;
  phone?: string | null;
  customerName?: string | null;
  rfmSegment: 'AT_RISK' | 'HIBERNATING' | string;
  recencyDays: number;
  loyaltyTier?: string | null;
  lifetimeSpendVnd?: number;
}

export interface ActiveCampaignPromoInfo {
  campaignId?: string | null;
  campaignName?: string | null;
  voucherCode?: string | null;
  discountLabel?: string | null;
}

export interface RunAutomationTickOptions {
  now?: Date | string;
  flowCodes?: AutomationFlowCodeValue[];
  abandonedCarts?: AbandonedCartSignalInput[];
  activeCampaignPromo?: ActiveCampaignPromoInfo | null;
  tryonDemandEvents?: TryonDemandSignalInput[];
  stockLevels?: StockLevelSignalInput[] | Record<string, number>;
  vipCandidates?: VipWinbackCandidateInput[];
  correlationId?: string;
  traceparent?: string;
}

export interface RunAutomationTickResult {
  executedAt: string;
  enrolledCount: number;
  deduplicatedCount: number;
  dispatchedCount: number;
  suppressedCount: number;
  rescheduledQuietCount: number;
  failedCount: number;
  byFlow: Record<
    string,
    {
      enrolled: number;
      deduplicated: number;
      sent: number;
      suppressed: number;
      rescheduledQuiet: number;
      failed: number;
    }
  >;
}

export interface StockReplenishedSignalInput {
  skuId?: string;
  productId?: string;
  skuCode?: string;
  sizeCode?: string;
  availableQty?: number;
  warehouseCode?: string;
  source?: string;
  productName?: string;
  productSlug?: string;
  imageUrl?: string | null;
  items?: Array<{
    skuId?: string;
    productId?: string;
    skuCode?: string;
    sizeCode?: string;
    availableQty?: number;
    receivedQty?: number;
    productName?: string;
    productSlug?: string;
    imageUrl?: string | null;
  }>;
  now?: Date | string;
  dispatchImmediately?: boolean;
}

export interface PriceDropSignalInput {
  source?: 'PRICE_DROP' | 'FLASH_SALE';
  campaignId?: string | null;
  flashSaleId?: string;
  flashSaleTitle?: string;
  productId?: string;
  skuId?: string;
  productSlug?: string;
  productName?: string;
  previousPriceVnd?: number;
  newPriceVnd?: number;
  imageUrl?: string | null;
  items?: Array<{
    productId?: string;
    skuId?: string;
    productSlug?: string;
    productName?: string;
    previousPriceVnd?: number;
    regularPriceVnd?: number;
    newPriceVnd?: number;
    flashPriceVnd?: number;
    imageUrl?: string | null;
  }>;
  now?: Date | string;
  dispatchImmediately?: boolean;
}

export interface OrderDeliveredSignalInput {
  orderId?: string;
  orderCode: string;
  userId?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
  deliveredAt?: string;
  productName?: string | null;
  productSlug?: string | null;
  imageUrl?: string | null;
}

export type BroadcastChannelValue = 'EMAIL' | 'ZALO_ZNS' | 'EMAIL_AND_ZNS';

export interface MarketingBroadcastViewDto {
  id: string;
  campaignId: string | null;
  title: string;
  subject: string;
  body: string;
  bodyHtml: string;
  bodyText: string | null;
  channel: BroadcastChannelValue;
  targetRfmSegments: string[];
  voucherCode: string | null;
  ctaUrl: string | null;
  ctaLabel: string | null;
  status: 'DRAFT' | 'SCHEDULED' | 'SENDING' | 'SENT' | 'COMPLETED' | 'CANCELLED';
  scheduledFor: string | null;
  sentAt: string | null;
  totalTargeted: number;
  totalSent: number;
  totalSuppressed: number;
  sentCount: number;
  suppressedCount: number;
  scheduledQuietCount: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BroadcastRecipientInput {
  userId?: string | null;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  rfmSegment?: string | null;
}

interface FlowRow {
  flow_code: string;
  name: string;
  description: string | null;
  is_enabled: boolean;
  delay_minutes: number | string;
  channel_priority: string;
  template_code: string;
  config_jsonb: unknown;
  updated_by: string | null;
  updated_at: Date | string;
}

interface EnrollmentRow {
  id: string;
  flow_code: string;
  campaign_id?: string | null;
  dedupe_key: string;
  user_id: string | null;
  recipient_email: string | null;
  recipient_phone: string | null;
  recipient_name: string | null;
  channel: string;
  status: string;
  suppression_reason: string | null;
  scheduled_for: Date | string;
  sent_at: Date | string | null;
  converted_at: Date | string | null;
  conversion_order_code: string | null;
  payload_jsonb: unknown;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface BroadcastRow {
  id: string;
  campaign_id?: string | null;
  title: string;
  subject: string;
  body_html: string;
  body_text: string | null;
  channel: string;
  target_rfm_segments_jsonb: unknown;
  voucher_code?: string | null;
  cta_url: string | null;
  cta_label: string | null;
  status: string;
  scheduled_for: Date | string | null;
  sent_at: Date | string | null;
  total_targeted: number | string;
  sent_count: number | string;
  suppressed_count: number | string;
  scheduled_quiet_count: number | string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface BackInStockSubRow {
  id: string;
  sku_id: string;
  product_id: string | null;
  sku_code: string | null;
  product_name: string | null;
  size_code: string | null;
  user_id: string | null;
  email: string;
  phone: string | null;
  customer_name: string | null;
  status: string;
  notified_at: Date | string | null;
  created_at: Date | string;
}

interface PriceDropSubRow {
  id: string;
  user_id: string;
  product_id: string;
  product_slug: string | null;
  product_name: string | null;
  email: string | null;
  phone: string | null;
  customer_name: string | null;
  target_price_vnd: number | string | null;
  baseline_price_vnd: number | string | null;
  status: string;
  last_notified_price_vnd: number | string | null;
  notified_at: Date | string | null;
  created_at: Date | string;
}

interface TryonDemandEventRow {
  id: string;
  user_id: string;
  product_id: string;
  sku_id: string;
  sku_code: string | null;
  product_name: string | null;
  size_code: string | null;
  recipient_email: string | null;
  recipient_phone: string | null;
  recipient_name: string | null;
  purchased: boolean;
  tried_at: Date | string;
}

function parseDateOrNow(raw: Date | string | undefined): Date {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = new Date(raw.trim());
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

function parseJsonObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDayKey(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}

function formatMonthKey(dt: Date): string {
  return dt.toISOString().slice(0, 7);
}

@Injectable()
export class RemarketingAutomationService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:marketing`);
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private tickInFlight = false;
  private stopped = false;

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly db: NotifyDbService,
    private readonly policyGuard: MarketingPolicyGuard,
    private readonly notificationService: NotificationService,
  ) {}

  onModuleInit(): void {
    if (this.config.nodeEnv === 'test') {
      return;
    }
    this.stopped = false;
    const intervalMs = Math.max(15_000, this.config.infra.marketingTickIntervalMs ?? 60_000);
    this.tickTimer = setInterval(() => {
      if (this.stopped || this.tickInFlight) {
        return;
      }
      void this.runTick({ correlationId: `mkt-cron-${Date.now()}` }).catch((err: unknown) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'In-process remarketing automation tick warning (non-fatal)',
        );
      });
    }, intervalMs);
    this.tickTimer.unref?.();
    this.logger.info(
      { intervalMs },
      'In-process NestJS 6-Flow Remarketing Scheduler initialized',
    );
  }

  onApplicationShutdown(): void {
    this.stopScheduler();
  }

  onModuleDestroy(): void {
    this.stopScheduler();
  }

  public stopScheduler(): void {
    this.stopped = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  // ============================================================================
  // Automation Flows Management & Funnel Metrics
  // ============================================================================

  public async listAutomationFlows(): Promise<AutomationFlowViewDto[]> {
    const [flowsRes, statsRes, suppRes] = await Promise.all([
      this.db.query<FlowRow>(
        `SELECT flow_code, name, description, is_enabled, delay_minutes,
                channel_priority, template_code, config_jsonb, updated_by, updated_at
         FROM automation_flows
         ORDER BY CASE flow_code
           WHEN 'ABANDONED_CART' THEN 1
           WHEN 'TRYON_SCARCITY_2H' THEN 2
           WHEN 'BACK_IN_STOCK' THEN 3
           WHEN 'WISHLIST_PRICE_DROP' THEN 4
           WHEN 'POST_DELIVERY_REVIEW' THEN 5
           WHEN 'VIP_WINBACK' THEN 6
           ELSE 99
         END ASC`,
      ),
      this.db.query<{
        flow_code: string;
        scheduled_cnt: number | string;
        sent_cnt: number | string;
        converted_cnt: number | string;
        suppressed_cnt: number | string;
        failed_cnt: number | string;
        total_cnt: number | string;
      }>(
        `SELECT flow_code,
                COUNT(*) FILTER (WHERE status = 'SCHEDULED')::int AS scheduled_cnt,
                COUNT(*) FILTER (WHERE status = 'SENT')::int AS sent_cnt,
                COUNT(*) FILTER (WHERE status = 'CONVERTED')::int AS converted_cnt,
                COUNT(*) FILTER (WHERE status = 'SUPPRESSED')::int AS suppressed_cnt,
                COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_cnt,
                COUNT(*)::int AS total_cnt
         FROM automation_enrollments
         GROUP BY flow_code`,
      ),
      this.db.query<{ flow_code: string; suppression_reason: string; cnt: number | string }>(
        `SELECT flow_code, COALESCE(suppression_reason, 'OTHER') AS suppression_reason, COUNT(*)::int AS cnt
         FROM automation_enrollments
         WHERE suppression_reason IS NOT NULL
         GROUP BY flow_code, suppression_reason`,
      ),
    ]);

    const statsByFlow = new Map(statsRes.rows.map((r) => [r.flow_code, r]));
    const suppByFlow = new Map<string, Record<string, number>>();
    for (const row of suppRes.rows) {
      const bucket = suppByFlow.get(row.flow_code) ?? {};
      bucket[row.suppression_reason] = Number(row.cnt ?? 0);
      suppByFlow.set(row.flow_code, bucket);
    }

    return flowsRes.rows.map((row) => {
      const st = statsByFlow.get(row.flow_code);
      const scheduledCount = Number(st?.scheduled_cnt ?? 0);
      const sentCount = Number(st?.sent_cnt ?? 0);
      const convertedCount = Number(st?.converted_cnt ?? 0);
      const suppressedCount = Number(st?.suppressed_cnt ?? 0);
      const failedCount = Number(st?.failed_cnt ?? 0);
      return {
        flowCode: row.flow_code as AutomationFlowCodeValue,
        name: row.name,
        description: row.description ?? null,
        isEnabled: Boolean(row.is_enabled),
        delayMinutes: Number(row.delay_minutes ?? 0),
        channelPriority: row.channel_priority as AutomationChannelPriorityValue,
        templateCode: row.template_code,
        configJsonb: parseJsonObj(row.config_jsonb),
        updatedBy: row.updated_by ?? null,
        updatedAt: toIso(row.updated_at),
        stats: {
          scheduled: scheduledCount,
          sent: sentCount,
          converted: convertedCount,
          suppressed: suppressedCount,
          failed: failedCount,
        },
        metrics: {
          scheduledCount,
          sentCount,
          convertedCount,
          suppressedCount,
          failedCount,
          totalEnrollments: Number(st?.total_cnt ?? 0),
          suppressionBreakdown: suppByFlow.get(row.flow_code) ?? {},
        },
      };
    });
  }

  public async updateAutomationFlow(
    flowCodeRaw: string,
    input: {
      isEnabled?: boolean;
      delayMinutes?: number;
      channelPriority?: AutomationChannelPriorityValue;
      name?: string;
      description?: string | null;
      configJsonb?: Record<string, unknown>;
    },
    updatedBy?: string | null,
  ): Promise<AutomationFlowViewDto> {
    const flowCode = flowCodeRaw.trim().toUpperCase();
    const existingRes = await this.db.query<FlowRow>(
      `SELECT flow_code, name, description, is_enabled, delay_minutes,
              channel_priority, template_code, config_jsonb, updated_by, updated_at
       FROM automation_flows
       WHERE flow_code = $1`,
      [flowCode],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Automation flow "${flowCodeRaw}" not found.`,
      });
    }

    const nextEnabled =
      input.isEnabled !== undefined ? Boolean(input.isEnabled) : Boolean(existing.is_enabled);
    const nextDelay =
      input.delayMinutes !== undefined
        ? Math.max(0, Math.trunc(input.delayMinutes))
        : Number(existing.delay_minutes ?? 0);
    const nextChannelPriority =
      input.channelPriority ?? (existing.channel_priority as AutomationChannelPriorityValue);
    const nextName = input.name?.trim() || existing.name;
    const nextDescription =
      input.description !== undefined ? input.description : existing.description;
    const nextConfig =
      input.configJsonb !== undefined
        ? { ...parseJsonObj(existing.config_jsonb), ...input.configJsonb }
        : parseJsonObj(existing.config_jsonb);

    await this.db.query(
      `UPDATE automation_flows
       SET is_enabled = $2,
           delay_minutes = $3,
           channel_priority = $4,
           name = $5,
           description = $6,
           config_jsonb = $7::jsonb,
           updated_by = $8,
           updated_at = NOW()
       WHERE flow_code = $1`,
      [
        flowCode,
        nextEnabled,
        nextDelay,
        nextChannelPriority,
        nextName,
        nextDescription,
        JSON.stringify(nextConfig),
        updatedBy ?? existing.updated_by ?? null,
      ],
    );

    const all = await this.listAutomationFlows();
    return all.find((f) => f.flowCode === flowCode)!;
  }

  public async listEnrollments(filters: {
    flowCode?: string;
    status?: string;
    userId?: string;
    campaignId?: string;
    page?: number;
    limit?: number;
  }): Promise<{
    items: AutomationEnrollmentViewDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.flowCode && filters.flowCode.trim()) {
      params.push(filters.flowCode.trim().toUpperCase());
      conditions.push(`flow_code = $${params.length}`);
    }
    if (filters.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`status = $${params.length}`);
    }
    if (filters.userId && isValidUuid(filters.userId)) {
      params.push(filters.userId.trim());
      conditions.push(`user_id = $${params.length}::uuid`);
    }
    if (filters.campaignId && isValidUuid(filters.campaignId)) {
      params.push(filters.campaignId.trim());
      conditions.push(`campaign_id = $${params.length}::uuid`);
    }

    const page = Math.max(1, Math.trunc(filters.page ?? 1));
    const limit = Math.min(200, Math.max(1, Math.trunc(filters.limit ?? 50)));
    const offset = (page - 1) * limit;
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [countRes, rowsRes] = await Promise.all([
      this.db.query<{ total: number | string }>(
        `SELECT COUNT(*)::int AS total FROM automation_enrollments ${whereClause}`,
        params,
      ),
      this.db.query<EnrollmentRow>(
        `SELECT id, flow_code, campaign_id, dedupe_key, user_id, recipient_email, recipient_phone,
                recipient_name, channel, status, suppression_reason, scheduled_for,
                sent_at, converted_at, conversion_order_code, payload_jsonb, last_error,
                created_at, updated_at
         FROM automation_enrollments
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return {
      items: rowsRes.rows.map((r) => this.mapEnrollmentRow(r)),
      total,
      page,
      limit,
      totalPages,
    };
  }

  private mapEnrollmentRow(row: EnrollmentRow): AutomationEnrollmentViewDto {
    const payload = parseJsonObj(row.payload_jsonb);
    return {
      id: row.id,
      flowCode: row.flow_code as AutomationFlowCodeValue,
      campaignId: row.campaign_id ?? null,
      dedupeKey: row.dedupe_key,
      userId: row.user_id ?? null,
      email: row.recipient_email ?? null,
      phone: row.recipient_phone ?? null,
      recipientEmail: row.recipient_email ?? null,
      recipientPhone: row.recipient_phone ?? null,
      recipientName: row.recipient_name ?? null,
      channel: row.channel as MarketingChannel,
      status: row.status as AutomationEnrollmentStatusValue,
      suppressionReason: row.suppression_reason ?? null,
      scheduledFor: toIso(row.scheduled_for),
      sentAt: row.sent_at ? toIso(row.sent_at) : null,
      convertedAt: row.converted_at ? toIso(row.converted_at) : null,
      conversionOrderCode: row.conversion_order_code ?? null,
      payloadJsonb: payload,
      payload,
      lastError: row.last_error ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async getFlowMap(): Promise<Map<string, FlowRow>> {
    const res = await this.db.query<FlowRow>(
      `SELECT flow_code, name, description, is_enabled, delay_minutes,
              channel_priority, template_code, config_jsonb, updated_by, updated_at
       FROM automation_flows`,
    );
    return new Map(res.rows.map((r) => [r.flow_code, r]));
  }

  private async resolvePreferredChannel(
    priority: AutomationChannelPriorityValue,
    userId: string | null,
    email: string | null,
    phone: string | null,
  ): Promise<MarketingChannel> {
    if (priority === 'EMAIL_ONLY') {
      return 'EMAIL';
    }
    if (priority === 'ZNS_ONLY') {
      return 'ZALO_ZNS';
    }
    // EMAIL_THEN_ZNS: default EMAIL; fallback to ZALO_ZNS only if no email or email opted-out while ZNS opted-in
    const prefs = await this.policyGuard.getPreferences(userId, email, phone);
    if (email && prefs.marketingEmailOptIn) {
      return 'EMAIL';
    }
    if (phone && prefs.marketingZnsOptIn) {
      return 'ZALO_ZNS';
    }
    return email ? 'EMAIL' : phone ? 'ZALO_ZNS' : 'EMAIL';
  }

  /**
   * Idempotently inserts an enrollment protected by `UNIQUE(flow_code, dedupe_key)`.
   * Returns `{ inserted: true, id }` if newly created, or `{ inserted: false, id: null }` on duplicate.
   */
  public async enrollIdempotently(params: {
    flowCode: AutomationFlowCodeValue;
    campaignId?: string | null;
    dedupeKey: string;
    userId?: string | null;
    recipientEmail?: string | null;
    recipientPhone?: string | null;
    recipientName?: string | null;
    channel: MarketingChannel;
    scheduledFor: Date;
    payload: Record<string, unknown>;
  }): Promise<{ inserted: boolean; id: string | null }> {
    const id = randomUUID();
    const cleanCampaignId = isValidUuid(params.campaignId) ? params.campaignId.trim() : null;
    const cleanUserId = isValidUuid(params.userId) ? params.userId.trim() : null;
    const cleanEmail = params.recipientEmail?.trim().toLowerCase() || null;
    const cleanPhone = params.recipientPhone?.trim() || null;
    const cleanName = params.recipientName?.trim() || null;

    const res = await this.db.query<{ id: string }>(
      `INSERT INTO automation_enrollments (
         id, flow_code, campaign_id, dedupe_key, user_id, recipient_email, recipient_phone,
         recipient_name, channel, status, scheduled_for, payload_jsonb, created_at, updated_at
       ) VALUES (
         $1::uuid, $2, $3::uuid, $4, $5::uuid, $6, $7,
         $8, $9, 'SCHEDULED', $10::timestamptz, $11::jsonb, NOW(), NOW()
       )
       ON CONFLICT (flow_code, dedupe_key) DO NOTHING
       RETURNING id`,
      [
        id,
        params.flowCode,
        cleanCampaignId,
        params.dedupeKey.slice(0, 200),
        cleanUserId,
        cleanEmail,
        cleanPhone,
        cleanName,
        params.channel,
        params.scheduledFor.toISOString(),
        JSON.stringify(params.payload),
      ],
    );

    if (res.rows.length === 0) {
      return { inserted: false, id: null };
    }
    return { inserted: true, id: res.rows[0].id };
  }

  // ============================================================================
  // Subscriptions, Preferences, Newsletter & Zero-PII Signal Ingestion
  // ============================================================================

  public async subscribeBackInStock(input: {
    skuId: string;
    productId?: string | null;
    skuCode?: string | null;
    productName?: string | null;
    sizeCode?: string | null;
    userId?: string | null;
    email: string;
    phone?: string | null;
    customerName?: string | null;
  }): Promise<{
    id: string;
    skuId: string;
    productId: string | null;
    email: string;
    status: string;
    createdAt: string;
  }> {
    if (!isValidUuid(input.skuId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'skuId must be a valid UUID.',
      });
    }
    const cleanEmail = input.email.trim().toLowerCase();
    const cleanUserId = isValidUuid(input.userId) ? input.userId.trim() : null;
    const cleanProductId = isValidUuid(input.productId) ? input.productId.trim() : null;
    const id = randomUUID();

    const res = await this.db.query<BackInStockSubRow>(
      `INSERT INTO back_in_stock_subscriptions (
         id, sku_id, product_id, sku_code, product_name, size_code,
         user_id, email, phone, customer_name, status, created_at, updated_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
         $7::uuid, $8, $9, $10, 'ACTIVE', NOW(), NOW()
       )
       ON CONFLICT (sku_id, email) DO UPDATE SET
         product_id = COALESCE(EXCLUDED.product_id, back_in_stock_subscriptions.product_id),
         sku_code = COALESCE(EXCLUDED.sku_code, back_in_stock_subscriptions.sku_code),
         product_name = COALESCE(EXCLUDED.product_name, back_in_stock_subscriptions.product_name),
         size_code = COALESCE(EXCLUDED.size_code, back_in_stock_subscriptions.size_code),
         user_id = COALESCE(EXCLUDED.user_id, back_in_stock_subscriptions.user_id),
         phone = COALESCE(EXCLUDED.phone, back_in_stock_subscriptions.phone),
         customer_name = COALESCE(EXCLUDED.customer_name, back_in_stock_subscriptions.customer_name),
         status = 'ACTIVE',
         notified_at = NULL,
         updated_at = NOW()
       RETURNING id, sku_id, product_id, sku_code, product_name, size_code,
                 user_id, email, phone, customer_name, status, notified_at, created_at`,
      [
        id,
        input.skuId.trim(),
        cleanProductId,
        input.skuCode?.trim() || null,
        input.productName?.trim() || null,
        input.sizeCode?.trim().toUpperCase() || null,
        cleanUserId,
        cleanEmail,
        input.phone?.trim() || null,
        input.customerName?.trim() || null,
      ],
    );

    const row = res.rows[0];
    return {
      id: row.id,
      skuId: row.sku_id,
      productId: row.product_id,
      email: row.email,
      status: row.status,
      createdAt: toIso(row.created_at),
    };
  }

  public async subscribePriceDrop(input: {
    userId: string;
    productId: string;
    productSlug?: string | null;
    productName?: string | null;
    email?: string | null;
    phone?: string | null;
    customerName?: string | null;
    targetPriceVnd?: number | null;
    baselinePriceVnd?: number | null;
  }): Promise<{
    id: string;
    userId: string;
    productId: string;
    targetPriceVnd: number | null;
    baselinePriceVnd: number | null;
    status: string;
    createdAt: string;
  }> {
    if (!isValidUuid(input.userId) || !isValidUuid(input.productId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'userId and productId must be valid UUIDs.',
      });
    }
    const id = randomUUID();
    const res = await this.db.query<PriceDropSubRow>(
      `INSERT INTO price_drop_subscriptions (
         id, user_id, product_id, product_slug, product_name, email, phone,
         customer_name, target_price_vnd, baseline_price_vnd, status, created_at, updated_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
         $8, $9, $10, 'ACTIVE', NOW(), NOW()
       )
       ON CONFLICT (user_id, product_id) DO UPDATE SET
         product_slug = COALESCE(EXCLUDED.product_slug, price_drop_subscriptions.product_slug),
         product_name = COALESCE(EXCLUDED.product_name, price_drop_subscriptions.product_name),
         email = COALESCE(EXCLUDED.email, price_drop_subscriptions.email),
         phone = COALESCE(EXCLUDED.phone, price_drop_subscriptions.phone),
         customer_name = COALESCE(EXCLUDED.customer_name, price_drop_subscriptions.customer_name),
         target_price_vnd = COALESCE(EXCLUDED.target_price_vnd, price_drop_subscriptions.target_price_vnd),
         baseline_price_vnd = COALESCE(EXCLUDED.baseline_price_vnd, price_drop_subscriptions.baseline_price_vnd),
         status = 'ACTIVE',
         updated_at = NOW()
       RETURNING id, user_id, product_id, product_slug, product_name, email, phone,
                 customer_name, target_price_vnd, baseline_price_vnd, status,
                 last_notified_price_vnd, notified_at, created_at`,
      [
        id,
        input.userId.trim(),
        input.productId.trim(),
        input.productSlug?.trim() || null,
        input.productName?.trim() || null,
        input.email?.trim().toLowerCase() || null,
        input.phone?.trim() || null,
        input.customerName?.trim() || null,
        input.targetPriceVnd !== undefined && input.targetPriceVnd !== null
          ? Math.round(input.targetPriceVnd)
          : null,
        input.baselinePriceVnd !== undefined && input.baselinePriceVnd !== null
          ? Math.round(input.baselinePriceVnd)
          : null,
      ],
    );

    const row = res.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      productId: row.product_id,
      targetPriceVnd:
        row.target_price_vnd !== null && row.target_price_vnd !== undefined
          ? Number(row.target_price_vnd)
          : null,
      baselinePriceVnd:
        row.baseline_price_vnd !== null && row.baseline_price_vnd !== undefined
          ? Number(row.baseline_price_vnd)
          : null,
      status: row.status,
      createdAt: toIso(row.created_at),
    };
  }

  public async getCustomerPreferences(userId: string): Promise<CustomerChannelPreferencesRecord> {
    if (!isValidUuid(userId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'userId must be a valid UUID.',
      });
    }
    return this.policyGuard.getPreferences(userId);
  }

  public async updateCustomerPreferences(
    userId: string,
    input: {
      email?: string | null;
      phone?: string | null;
      marketingEmailOptIn?: boolean;
      marketingZnsOptIn?: boolean;
      maxMktPerWeek?: number;
      quietHoursStart?: string | number;
      quietHoursEnd?: string | number;
      timezone?: string;
    },
  ): Promise<CustomerChannelPreferencesRecord> {
    if (!isValidUuid(userId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'userId must be a valid UUID.',
      });
    }
    return this.policyGuard.upsertPreferences(userId, input);
  }

  public async subscribeNewsletter(input: {
    email: string;
    fullName?: string | null;
    source?: string | null;
  }): Promise<{
    id: string;
    email: string;
    fullName: string | null;
    source: string;
    status: string;
    subscribedAt: string;
  }> {
    const cleanEmail = input.email.trim().toLowerCase();
    const id = randomUUID();
    const source = input.source?.trim() || 'STOREFRONT_FOOTER';

    const res = await this.db.query<{
      id: string;
      email: string;
      full_name: string | null;
      source: string;
      status: string;
      subscribed_at: Date | string;
    }>(
      `INSERT INTO newsletter_subscribers (
         id, email, full_name, source, status, subscribed_at, unsubscribed_at
       ) VALUES ($1::uuid, $2, $3, $4, 'SUBSCRIBED', NOW(), NULL)
       ON CONFLICT (email) DO UPDATE SET
         full_name = COALESCE(EXCLUDED.full_name, newsletter_subscribers.full_name),
         source = EXCLUDED.source,
         status = 'SUBSCRIBED',
         unsubscribed_at = NULL
       RETURNING id, email, full_name, source, status, subscribed_at`,
      [id, cleanEmail, input.fullName?.trim() || null, source],
    );

    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      fullName: row.full_name ?? null,
      source: row.source,
      status: row.status,
      subscribedAt: toIso(row.subscribed_at),
    };
  }

  /**
   * Zero-PII demand signal ingestion for Flow 2 (`TRYON_SCARCITY_2H`).
   * Accepts ONLY non-media IDs and timestamps (`userId`, `productId`, `skuId`, `sizeCode`, `triedAt`).
   */
  public async recordTryonDemandSignal(
    input: TryonDemandSignalInput,
  ): Promise<{ id: string; userId: string; productId: string; skuId: string; triedAt: string }> {
    const rawRec = input as unknown as Record<string, unknown>;
    const forbiddenPiiValues = Object.values(rawRec).filter(
      (v) =>
        typeof v === 'string' &&
        (v.toLowerCase().includes('atelier-private-tryon') ||
          v.toLowerCase().includes('temp_user_images')),
    );
    if (
      forbiddenPiiValues.length > 0 ||
      'userPhotoUrl' in rawRec ||
      'tryonPhotoUrl' in rawRec ||
      'privateMediaKey' in rawRec ||
      'tempUserImageKey' in rawRec
    ) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Zero-PII violation: try-on demand signals must not reference private try-on media or temp_user_images.',
      });
    }
    if (!isValidUuid(input.userId) || !isValidUuid(input.productId) || !isValidUuid(input.skuId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'userId, productId, and skuId must be valid UUIDs for try-on demand signals.',
      });
    }
    const id = input.id && isValidUuid(input.id) ? input.id : randomUUID();
    const triedAt = parseDateOrNow(input.triedAt);

    await this.db.query(
      `INSERT INTO tryon_demand_events (
         id, user_id, product_id, sku_id, sku_code, product_name, size_code,
         recipient_email, recipient_phone, recipient_name, purchased, tried_at, created_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
         $8, $9, $10, $11, $12::timestamptz, NOW()
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        input.userId.trim(),
        input.productId.trim(),
        input.skuId.trim(),
        input.skuCode?.trim() || null,
        input.productName?.trim() || null,
        input.sizeCode?.trim().toUpperCase() || null,
        input.recipientEmail?.trim().toLowerCase() || null,
        input.recipientPhone?.trim() || null,
        input.recipientName?.trim() || null,
        Boolean(input.purchased ?? false),
        triedAt.toISOString(),
      ],
    );

    return {
      id,
      userId: input.userId.trim(),
      productId: input.productId.trim(),
      skuId: input.skuId.trim(),
      triedAt: triedAt.toISOString(),
    };
  }

  // ============================================================================
  // Event-Driven Flow Triggers (Flows 1 Conversion, 3, 4, 5)
  // ============================================================================

  /**
   * Flow 1 Conversion & Flow 2 Purchase Exclusion:
   * Called on `order.confirmed`, `order.created`, or `payment.succeeded`.
   */
  public async handleOrderConversion(input: {
    orderCode: string;
    userId?: string | null;
    customerEmail?: string | null;
    skuIds?: string[];
    now?: Date | string;
  }): Promise<{ convertedEnrollments: number; markedTryonPurchased: number }> {
    const cleanUserId = isValidUuid(input.userId) ? input.userId.trim() : null;
    const cleanEmail = input.customerEmail?.trim().toLowerCase() || null;
    const now = parseDateOrNow(input.now);

    let convertedEnrollments = 0;
    if (cleanUserId || cleanEmail) {
      const clauses: string[] = [];
      const params: unknown[] = [input.orderCode, now.toISOString()];
      if (cleanUserId) {
        params.push(cleanUserId);
        clauses.push(`user_id = $${params.length}::uuid`);
      }
      if (cleanEmail) {
        params.push(cleanEmail);
        clauses.push(`LOWER(recipient_email) = $${params.length}`);
      }

      const convRes = await this.db.query<{ id: string }>(
        `UPDATE automation_enrollments
         SET status = 'CONVERTED',
             converted_at = $2::timestamptz,
             conversion_order_code = $1,
             updated_at = NOW()
         WHERE flow_code IN ('ABANDONED_CART', 'TRYON_SCARCITY_2H')
           AND status IN ('SCHEDULED', 'SENT')
           AND (${clauses.join(' OR ')})
         RETURNING id`,
        params,
      );
      convertedEnrollments = convRes.rows.length;
    }

    let markedTryonPurchased = 0;
    if (cleanUserId) {
      const validSkuIds = (input.skuIds ?? []).filter((id) => isValidUuid(id));
      const tryonRes =
        validSkuIds.length > 0
          ? await this.db.query<{ id: string }>(
              `UPDATE tryon_demand_events
               SET purchased = TRUE
               WHERE user_id = $1::uuid AND sku_id = ANY($2::uuid[]) AND purchased = FALSE
               RETURNING id`,
              [cleanUserId, validSkuIds],
            )
          : await this.db.query<{ id: string }>(
              `UPDATE tryon_demand_events
               SET purchased = TRUE
               WHERE user_id = $1::uuid AND purchased = FALSE
               RETURNING id`,
              [cleanUserId],
            );
      markedTryonPurchased = tryonRes.rows.length;
    }

    return { convertedEnrollments, markedTryonPurchased };
  }

  /**
   * Flow 3 (`BACK_IN_STOCK`): consumes `inventory.stock.replenished` event/hook,
   * enrolls all `ACTIVE` rows in `back_in_stock_subscriptions`, and optionally dispatches immediately.
   */
  public async handleStockReplenished(
    input: StockReplenishedSignalInput,
    correlationId = `bis-${Date.now()}`,
    traceparent?: string,
  ): Promise<{
    enrolled: number;
    deduplicated: number;
    dispatched: number;
    suppressed: number;
    rescheduledQuiet: number;
  }> {
    const flowMap = await this.getFlowMap();
    const flow = flowMap.get('BACK_IN_STOCK');
    if (!flow || !flow.is_enabled) {
      return { enrolled: 0, deduplicated: 0, dispatched: 0, suppressed: 0, rescheduledQuiet: 0 };
    }

    const now = parseDateOrNow(input.now);
    const delayMs = Math.max(0, Number(flow.delay_minutes ?? 0)) * 60_000;
    const scheduledFor = new Date(now.getTime() + delayMs);
    const dayKey = formatDayKey(now);

    const normalizedItems: Array<{
      skuId?: string;
      productId?: string;
      skuCode?: string;
      sizeCode?: string;
      availableQty: number;
      productName?: string;
      productSlug?: string;
      imageUrl?: string | null;
    }> = [];

    if (Array.isArray(input.items) && input.items.length > 0) {
      for (const item of input.items) {
        const qty = Number(item.availableQty ?? item.receivedQty ?? 1);
        if (qty > 0) {
          normalizedItems.push({
            skuId: item.skuId,
            productId: item.productId,
            skuCode: item.skuCode,
            sizeCode: item.sizeCode,
            availableQty: qty,
            productName: item.productName,
            productSlug: item.productSlug,
            imageUrl: item.imageUrl ?? null,
          });
        }
      }
    } else if (input.skuId || input.skuCode) {
      const qty = Number(input.availableQty ?? 1);
      if (qty > 0) {
        normalizedItems.push({
          skuId: input.skuId,
          productId: input.productId,
          skuCode: input.skuCode,
          sizeCode: input.sizeCode,
          availableQty: qty,
          productName: input.productName,
          productSlug: input.productSlug,
          imageUrl: input.imageUrl ?? null,
        });
      }
    }

    let enrolled = 0;
    let deduplicated = 0;

    for (const item of normalizedItems) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (isValidUuid(item.skuId)) {
        params.push(item.skuId.trim());
        clauses.push(`sku_id = $${params.length}::uuid`);
      }
      if (item.skuCode && item.skuCode.trim()) {
        params.push(item.skuCode.trim().toUpperCase());
        clauses.push(`UPPER(sku_code) = $${params.length}`);
      }
      if (clauses.length === 0) {
        continue;
      }

      const subsRes = await this.db.query<BackInStockSubRow>(
        `SELECT id, sku_id, product_id, sku_code, product_name, size_code,
                user_id, email, phone, customer_name, status, notified_at, created_at
         FROM back_in_stock_subscriptions
         WHERE status = 'ACTIVE'
           AND (${clauses.join(' OR ')})`,
        params,
      );

      for (const sub of subsRes.rows) {
        const channel = await this.resolvePreferredChannel(
          flow.channel_priority as AutomationChannelPriorityValue,
          sub.user_id,
          sub.email,
          sub.phone,
        );
        const dedupeKey = `back-in-stock:${sub.id}:${dayKey}`;
        const outcome = await this.enrollIdempotently({
          flowCode: 'BACK_IN_STOCK',
          dedupeKey,
          userId: sub.user_id,
          recipientEmail: sub.email,
          recipientPhone: sub.phone,
          recipientName: sub.customer_name,
          channel,
          scheduledFor,
          payload: {
            subscriptionId: sub.id,
            skuId: sub.sku_id,
            productId: item.productId ?? sub.product_id,
            skuCode: item.skuCode ?? sub.sku_code,
            sizeCode: item.sizeCode ?? sub.size_code ?? 'M',
            productName: item.productName ?? sub.product_name ?? 'Thiết kế TryVibe Fashion Store',
            productSlug: item.productSlug ?? null,
            imageUrl: item.imageUrl ?? null,
            availableQty: item.availableQty,
            warehouseCode: input.warehouseCode ?? null,
            source: input.source ?? 'REPLENISHED',
          },
        });
        if (outcome.inserted) {
          enrolled += 1;
        } else {
          deduplicated += 1;
        }
      }
    }

    if (input.dispatchImmediately !== false && delayMs === 0) {
      const dispatch = await this.dispatchDueEnrollments(
        now,
        ['BACK_IN_STOCK'],
        correlationId,
        traceparent,
      );
      return {
        enrolled,
        deduplicated,
        dispatched: dispatch.sent,
        suppressed: dispatch.suppressed,
        rescheduledQuiet: dispatch.rescheduledQuiet,
      };
    }

    return { enrolled, deduplicated, dispatched: 0, suppressed: 0, rescheduledQuiet: 0 };
  }

  /**
   * Flow 4 (`WISHLIST_PRICE_DROP`): consumes `catalog.price.dropped` and `flash_sale.activated`,
   * enrolls matching `ACTIVE` rows in `price_drop_subscriptions`, and optionally dispatches immediately.
   */
  public async handlePriceDropOrFlashSale(
    input: PriceDropSignalInput,
    correlationId = `pd-${Date.now()}`,
    traceparent?: string,
  ): Promise<{
    enrolled: number;
    deduplicated: number;
    dispatched: number;
    suppressed: number;
    rescheduledQuiet: number;
  }> {
    const flowMap = await this.getFlowMap();
    const flow = flowMap.get('WISHLIST_PRICE_DROP');
    if (!flow || !flow.is_enabled) {
      return { enrolled: 0, deduplicated: 0, dispatched: 0, suppressed: 0, rescheduledQuiet: 0 };
    }

    const now = parseDateOrNow(input.now);
    const delayMs = Math.max(0, Number(flow.delay_minutes ?? 0)) * 60_000;
    const scheduledFor = new Date(now.getTime() + delayMs);
    const source = input.source ?? (input.flashSaleId ? 'FLASH_SALE' : 'PRICE_DROP');

    const normalizedItems: Array<{
      productId: string;
      skuId?: string;
      productSlug?: string;
      productName?: string;
      previousPriceVnd?: number;
      newPriceVnd: number;
      imageUrl?: string | null;
    }> = [];

    if (Array.isArray(input.items) && input.items.length > 0) {
      for (const item of input.items) {
        const nextPrice = Number(item.newPriceVnd ?? item.flashPriceVnd ?? 0);
        if (isValidUuid(item.productId) && nextPrice > 0) {
          normalizedItems.push({
            productId: item.productId.trim(),
            skuId: item.skuId,
            productSlug: item.productSlug,
            productName: item.productName,
            previousPriceVnd: item.previousPriceVnd ?? item.regularPriceVnd,
            newPriceVnd: Math.round(nextPrice),
            imageUrl: item.imageUrl ?? null,
          });
        }
      }
    } else if (isValidUuid(input.productId) && typeof input.newPriceVnd === 'number' && input.newPriceVnd > 0) {
      normalizedItems.push({
        productId: input.productId.trim(),
        skuId: input.skuId,
        productSlug: input.productSlug,
        productName: input.productName,
        previousPriceVnd: input.previousPriceVnd,
        newPriceVnd: Math.round(input.newPriceVnd),
        imageUrl: input.imageUrl ?? null,
      });
    }

    let enrolled = 0;
    let deduplicated = 0;

    for (const item of normalizedItems) {
      const subsRes = await this.db.query<PriceDropSubRow>(
        `SELECT id, user_id, product_id, product_slug, product_name, email, phone,
                customer_name, target_price_vnd, baseline_price_vnd, status,
                last_notified_price_vnd, notified_at, created_at
         FROM price_drop_subscriptions
         WHERE status = 'ACTIVE'
           AND product_id = $1::uuid`,
        [item.productId],
      );

      for (const sub of subsRes.rows) {
        const targetPrice =
          sub.target_price_vnd !== null && sub.target_price_vnd !== undefined
            ? Number(sub.target_price_vnd)
            : null;
        const baselinePrice =
          sub.baseline_price_vnd !== null && sub.baseline_price_vnd !== undefined
            ? Number(sub.baseline_price_vnd)
            : null;

        if (targetPrice !== null && item.newPriceVnd > targetPrice) {
          continue;
        }
        if (
          source === 'PRICE_DROP' &&
          baselinePrice !== null &&
          item.newPriceVnd >= baselinePrice
        ) {
          continue;
        }

        const prefs = await this.policyGuard.getPreferences(sub.user_id, sub.email, sub.phone);
        const recipientEmail = sub.email ?? prefs.email;
        const recipientPhone = sub.phone ?? prefs.phone;

        const channel = await this.resolvePreferredChannel(
          flow.channel_priority as AutomationChannelPriorityValue,
          sub.user_id,
          recipientEmail,
          recipientPhone,
        );
        const dedupeKey = `price-drop:${sub.id}:${item.newPriceVnd}:${source}`;
        const outcome = await this.enrollIdempotently({
          flowCode: 'WISHLIST_PRICE_DROP',
          campaignId: input.campaignId ?? null,
          dedupeKey,
          userId: sub.user_id,
          recipientEmail,
          recipientPhone,
          recipientName: sub.customer_name,
          channel,
          scheduledFor,
          payload: {
            priceDropSubscriptionId: sub.id,
            campaignId: input.campaignId ?? null,
            productId: item.productId,
            skuId: item.skuId ?? null,
            productSlug: item.productSlug ?? sub.product_slug,
            productName: item.productName ?? sub.product_name ?? 'Thiết kế yêu thích tại TryVibe',
            previousPriceVnd: item.previousPriceVnd ?? baselinePrice ?? null,
            newPriceVnd: item.newPriceVnd,
            imageUrl: item.imageUrl ?? null,
            source,
            flashSaleId: input.flashSaleId ?? null,
            flashSaleTitle: input.flashSaleTitle ?? null,
          },
        });
        if (outcome.inserted) {
          enrolled += 1;
        } else {
          deduplicated += 1;
        }
      }
    }

    if (input.dispatchImmediately !== false && delayMs === 0) {
      const dispatch = await this.dispatchDueEnrollments(
        now,
        ['WISHLIST_PRICE_DROP'],
        correlationId,
        traceparent,
      );
      return {
        enrolled,
        deduplicated,
        dispatched: dispatch.sent,
        suppressed: dispatch.suppressed,
        rescheduledQuiet: dispatch.rescheduledQuiet,
      };
    }

    return { enrolled, deduplicated, dispatched: 0, suppressed: 0, rescheduledQuiet: 0 };
  }

  /**
   * Flow 5 (`POST_DELIVERY_REVIEW`): consumes `order.delivered`,
   * schedules a review invitation with Loyalty bonus CTA at `deliveredAt + 3 days` (4320m).
   */
  public async handleOrderDelivered(input: OrderDeliveredSignalInput): Promise<{
    enrolled: boolean;
    deduplicated: boolean;
    enrollmentId: string | null;
    scheduledFor: string | null;
  }> {
    const flowMap = await this.getFlowMap();
    const flow = flowMap.get('POST_DELIVERY_REVIEW');
    if (!flow || !flow.is_enabled) {
      return { enrolled: false, deduplicated: false, enrollmentId: null, scheduledFor: null };
    }

    const deliveredAt = parseDateOrNow(input.deliveredAt);
    const delayMin = Math.max(0, Number(flow.delay_minutes ?? 4320));
    const scheduledFor = new Date(deliveredAt.getTime() + delayMin * 60_000);

    const prefs = await this.policyGuard.getPreferences(
      input.userId,
      input.customerEmail,
      input.customerPhone,
    );
    const recipientEmail = input.customerEmail?.trim().toLowerCase() || prefs.email;
    const recipientPhone = input.customerPhone?.trim() || prefs.phone;
    const channel = await this.resolvePreferredChannel(
      flow.channel_priority as AutomationChannelPriorityValue,
      input.userId ?? null,
      recipientEmail,
      recipientPhone,
    );

    const dedupeKey = `post-delivery-review:${input.orderCode.trim()}`;
    const outcome = await this.enrollIdempotently({
      flowCode: 'POST_DELIVERY_REVIEW',
      dedupeKey,
      userId: input.userId,
      recipientEmail,
      recipientPhone,
      recipientName: input.customerName,
      channel,
      scheduledFor,
      payload: {
        orderId: input.orderId ?? null,
        orderCode: input.orderCode.trim(),
        deliveredAt: deliveredAt.toISOString(),
        productName: input.productName ?? 'Thiết kế TryVibe Fashion Store',
        productSlug: input.productSlug ?? null,
        imageUrl: input.imageUrl ?? null,
        loyaltyBonusPoints: Number(parseJsonObj(flow.config_jsonb).loyaltyBonusPoints ?? 50),
      },
    });

    return {
      enrolled: outcome.inserted,
      deduplicated: !outcome.inserted,
      enrollmentId: outcome.id,
      scheduledFor: scheduledFor.toISOString(),
    };
  }

  // ============================================================================
  // Deterministic Tick Execution (All 6 Flows + Due Enrollment Dispatch)
  // ============================================================================

  public async runTick(options: RunAutomationTickOptions = {}): Promise<RunAutomationTickResult> {
    this.tickInFlight = true;
    const now = parseDateOrNow(options.now);
    const correlationId = options.correlationId?.trim() || `mkt-tick-${randomUUID().slice(0, 8)}`;
    const traceparent = options.traceparent;

    const byFlow: RunAutomationTickResult['byFlow'] = {};
    const ensureFlowCounter = (code: string) => {
      if (!byFlow[code]) {
        byFlow[code] = {
          enrolled: 0,
          deduplicated: 0,
          sent: 0,
          suppressed: 0,
          rescheduledQuiet: 0,
          failed: 0,
        };
      }
      return byFlow[code];
    };

    try {
      const flowMap = await this.getFlowMap();
      const targetFlowSet =
        options.flowCodes && options.flowCodes.length > 0
          ? new Set<string>(options.flowCodes)
          : new Set<string>(AUTOMATION_FLOW_CODES);

      let enrolledCount = 0;
      let deduplicatedCount = 0;

      // ------------------------------------------------------------------
      // Flow 1: ABANDONED_CART (>1h Email w/ thumbnail + active campaign promo; >24h ZNS if opt-in)
      // ------------------------------------------------------------------
      const cartFlow = flowMap.get('ABANDONED_CART');
      if (targetFlowSet.has('ABANDONED_CART') && cartFlow?.is_enabled) {
        const carts = options.abandonedCarts ?? [];
        const delayMinutes = Math.max(1, Number(cartFlow.delay_minutes ?? 60));
        const znsFollowupHours = Number(
          parseJsonObj(cartFlow.config_jsonb).znsFollowupHours ?? 24,
        );
        const counter = ensureFlowCounter('ABANDONED_CART');
        const activePromo =
          options.activeCampaignPromo !== undefined
            ? options.activeCampaignPromo
            : carts.length > 0
              ? await this.fetchActiveCampaignPromoNonFatal(correlationId, traceparent)
              : null;
        const promoCampaignId =
          activePromo?.campaignId && isValidUuid(activePromo.campaignId)
            ? activePromo.campaignId.trim()
            : null;
        const promoVoucherCode = activePromo?.voucherCode?.trim().toUpperCase() || null;
        const promoCampaignName = activePromo?.campaignName?.trim() || null;

        for (const cart of carts) {
          if (cart.ordered) {
            continue;
          }
          const updatedAt = parseDateOrNow(cart.updatedAt);
          const ageMinutes = (now.getTime() - updatedAt.getTime()) / 60_000;
          if (ageMinutes < delayMinutes) {
            continue;
          }

          const firstItem = cart.items?.[0];
          const prefs = await this.policyGuard.getPreferences(cart.userId, cart.email, cart.phone);
          const email = cart.email?.trim().toLowerCase() || prefs.email;
          const phone = cart.phone?.trim() || prefs.phone;

          // Stage 1: Email (> 1h)
          if (cartFlow.channel_priority !== 'ZNS_ONLY' && email) {
            const res = await this.enrollIdempotently({
              flowCode: 'ABANDONED_CART',
              campaignId: promoCampaignId,
              dedupeKey: `abandoned-cart:${cart.cartId}:email:1h`,
              userId: cart.userId,
              recipientEmail: email,
              recipientPhone: phone,
              recipientName: cart.customerName,
              channel: 'EMAIL',
              scheduledFor: now,
              payload: {
                cartId: cart.cartId,
                stage: '1H_EMAIL',
                productName: firstItem?.productName ?? 'Thiết kế trong giỏ hàng của bạn',
                productSlug: firstItem?.productSlug ?? null,
                imageUrl: firstItem?.imageUrl ?? null,
                subtotalVnd: cart.subtotalVnd ?? firstItem?.unitPriceVnd ?? 0,
                itemCount: cart.items?.length ?? 1,
                ...(promoCampaignId ? { campaignId: promoCampaignId } : {}),
                ...(promoCampaignName ? { campaignName: promoCampaignName } : {}),
                ...(promoVoucherCode ? { voucherCode: promoVoucherCode } : {}),
                ...(activePromo?.discountLabel ? { discountLabel: activePromo.discountLabel } : {}),
              },
            });
            if (res.inserted) {
              enrolledCount += 1;
              counter.enrolled += 1;
            } else {
              deduplicatedCount += 1;
              counter.deduplicated += 1;
            }
          }

          // Stage 2: Zalo ZNS (> 24h still unordered + ZNS opt-in)
          if (
            ageMinutes >= znsFollowupHours * 60 &&
            cartFlow.channel_priority !== 'EMAIL_ONLY' &&
            phone &&
            prefs.marketingZnsOptIn
          ) {
            const res = await this.enrollIdempotently({
              flowCode: 'ABANDONED_CART',
              campaignId: promoCampaignId,
              dedupeKey: `abandoned-cart:${cart.cartId}:zns:24h`,
              userId: cart.userId,
              recipientEmail: email,
              recipientPhone: phone,
              recipientName: cart.customerName,
              channel: 'ZALO_ZNS',
              scheduledFor: now,
              payload: {
                cartId: cart.cartId,
                stage: '24H_ZNS',
                productName: firstItem?.productName ?? 'Thiết kế TryVibe Fashion Store',
                subtotalVnd: cart.subtotalVnd ?? firstItem?.unitPriceVnd ?? 0,
                ...(promoCampaignId ? { campaignId: promoCampaignId } : {}),
                ...(promoCampaignName ? { campaignName: promoCampaignName } : {}),
                ...(promoVoucherCode ? { voucherCode: promoVoucherCode } : {}),
              },
            });
            if (res.inserted) {
              enrolledCount += 1;
              counter.enrolled += 1;
            } else {
              deduplicatedCount += 1;
              counter.deduplicated += 1;
            }
          }
        }
      }

      // ------------------------------------------------------------------
      // Flow 2: TRYON_SCARCITY_2H (ZERO-PII: only tryon_demand_events + stock_levels 1..3)
      // ------------------------------------------------------------------
      const scarcityFlow = flowMap.get('TRYON_SCARCITY_2H');
      if (targetFlowSet.has('TRYON_SCARCITY_2H') && scarcityFlow?.is_enabled) {
        const counter = ensureFlowCounter('TRYON_SCARCITY_2H');
        const delayMinutes = Math.max(0, Number(scarcityFlow.delay_minutes ?? 120));
        const cfg = parseJsonObj(scarcityFlow.config_jsonb);
        const minAvail = Number(cfg.minAvailableQty ?? 1);
        const maxAvail = Number(cfg.maxAvailableQty ?? 3);

        // Persist any externally supplied Zero-PII demand events first
        if (options.tryonDemandEvents && options.tryonDemandEvents.length > 0) {
          for (const ev of options.tryonDemandEvents) {
            await this.recordTryonDemandSignal(ev);
          }
        }

        const cutoffIso = new Date(now.getTime() - delayMinutes * 60_000).toISOString();
        const demandRes = await this.db.query<TryonDemandEventRow>(
          `SELECT id, user_id, product_id, sku_id, sku_code, product_name, size_code,
                  recipient_email, recipient_phone, recipient_name, purchased, tried_at
           FROM tryon_demand_events
           WHERE purchased = FALSE
             AND tried_at <= $1::timestamptz
           ORDER BY tried_at ASC
           LIMIT 200`,
          [cutoffIso],
        );

        if (demandRes.rows.length > 0) {
          const skuIds = Array.from(new Set(demandRes.rows.map((r) => r.sku_id)));
          const stockMap = await this.resolveStockLevels(
            skuIds,
            options.stockLevels,
            correlationId,
            traceparent,
          );
          const dayKey = formatDayKey(now);

          for (const ev of demandRes.rows) {
            const availableQty = stockMap.get(ev.sku_id);
            if (
              availableQty === undefined ||
              availableQty < minAvail ||
              availableQty > maxAvail
            ) {
              continue;
            }

            const prefs = await this.policyGuard.getPreferences(
              ev.user_id,
              ev.recipient_email,
              ev.recipient_phone,
            );
            const email = ev.recipient_email ?? prefs.email;
            const phone = ev.recipient_phone ?? prefs.phone;
            const channel = await this.resolvePreferredChannel(
              scarcityFlow.channel_priority as AutomationChannelPriorityValue,
              ev.user_id,
              email,
              phone,
            );

            const sizeLabel = ev.size_code?.trim().toUpperCase() || 'M';
            const scarcityMessage = `Thiết kế bạn vừa thử tại Phòng Thử Đồ AI hiện chỉ còn ${availableQty} chiếc size ${sizeLabel}`;

            const res = await this.enrollIdempotently({
              flowCode: 'TRYON_SCARCITY_2H',
              dedupeKey: `tryon-scarcity:${ev.user_id}:${ev.sku_id}:${dayKey}`,
              userId: ev.user_id,
              recipientEmail: email,
              recipientPhone: phone,
              recipientName: ev.recipient_name,
              channel,
              scheduledFor: now,
              payload: {
                demandEventId: ev.id,
                productId: ev.product_id,
                skuId: ev.sku_id,
                skuCode: ev.sku_code,
                productName: ev.product_name ?? 'Thiết kế TryVibe Fashion Store',
                sizeCode: sizeLabel,
                availableQty,
                scarcityMessage,
                zeroPiiVerified: true,
              },
            });

            if (res.inserted) {
              enrolledCount += 1;
              counter.enrolled += 1;
            } else {
              deduplicatedCount += 1;
              counter.deduplicated += 1;
            }
          }
        }
      }

      // ------------------------------------------------------------------
      // Flow 6: VIP_WINBACK (AT_RISK / HIBERNATING at 45 / 60 / 90 days)
      // ------------------------------------------------------------------
      const winbackFlow = flowMap.get('VIP_WINBACK');
      if (targetFlowSet.has('VIP_WINBACK') && winbackFlow?.is_enabled) {
        const counter = ensureFlowCounter('VIP_WINBACK');
        const candidates =
          options.vipCandidates ??
          (await this.fetchRfmWinbackCandidates(correlationId, traceparent));
        const monthKey = formatMonthKey(now);

        for (const cand of candidates) {
          const seg = cand.rfmSegment.trim().toUpperCase();
          if (seg !== 'AT_RISK' && seg !== 'HIBERNATING') {
            continue;
          }
          const recencyDays = Math.trunc(cand.recencyDays);
          if (recencyDays < 45) {
            continue;
          }
          const bucketDays = recencyDays >= 90 ? 90 : recencyDays >= 60 ? 60 : 45;
          const prefs = await this.policyGuard.getPreferences(
            cand.userId,
            cand.email,
            cand.phone,
          );
          const email = cand.email?.trim().toLowerCase() || prefs.email;
          const phone = cand.phone?.trim() || prefs.phone;
          const channel = await this.resolvePreferredChannel(
            winbackFlow.channel_priority as AutomationChannelPriorityValue,
            cand.userId,
            email,
            phone,
          );

          const res = await this.enrollIdempotently({
            flowCode: 'VIP_WINBACK',
            dedupeKey: `vip-winback:${cand.userId}:${bucketDays}d:${monthKey}`,
            userId: cand.userId,
            recipientEmail: email,
            recipientPhone: phone,
            recipientName: cand.customerName,
            channel,
            scheduledFor: now,
            payload: {
              rfmSegment: seg,
              recencyDays,
              inactivityBucketDays: bucketDays,
              loyaltyTier: cand.loyaltyTier ?? 'VIP',
              lifetimeSpendVnd: cand.lifetimeSpendVnd ?? 0,
              offerTitle: `Đặc quyền quay lại dành riêng cho Khách hàng ${cand.loyaltyTier ?? 'VIP'}`,
            },
          });

          if (res.inserted) {
            enrolledCount += 1;
            counter.enrolled += 1;
          } else {
            deduplicatedCount += 1;
            counter.deduplicated += 1;
          }
        }
      }

      // ------------------------------------------------------------------
      // Dispatch ALL due SCHEDULED enrollments across selected flows
      // ------------------------------------------------------------------
      const dueRes = await this.dispatchDueEnrollments(
        now,
        Array.from(targetFlowSet) as AutomationFlowCodeValue[],
        correlationId,
        traceparent,
        byFlow,
      );

      return {
        executedAt: now.toISOString(),
        enrolledCount,
        deduplicatedCount,
        dispatchedCount: dueRes.sent,
        suppressedCount: dueRes.suppressed,
        rescheduledQuietCount: dueRes.rescheduledQuiet,
        failedCount: dueRes.failed,
        byFlow,
      };
    } finally {
      this.tickInFlight = false;
    }
  }

  private async fetchActiveCampaignPromoNonFatal(
    correlationId: string,
    traceparent?: string,
  ): Promise<ActiveCampaignPromoInfo | null> {
    const promoBaseUrl = this.config.infra.paymentPromoServiceUrl?.trim();
    if (!promoBaseUrl || this.config.nodeEnv === 'test') {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(`${promoBaseUrl}/v1/campaigns/public`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          [HTTP_HEADERS.CORRELATION_ID]: correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const json = (await response.json().catch(() => null)) as {
        data?: unknown;
      } | null;
      const raw = json?.data ?? json;
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
          ? (raw as { items: unknown[] }).items
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const status = String(rec.status ?? '').toUpperCase();
        if (status && status !== 'ACTIVE') continue;
        const voucherCode =
          typeof rec.voucherCode === 'string' && rec.voucherCode.trim()
            ? rec.voucherCode.trim().toUpperCase()
            : typeof rec.defaultVoucherCode === 'string' && rec.defaultVoucherCode.trim()
              ? rec.defaultVoucherCode.trim().toUpperCase()
              : null;
        if (!voucherCode) continue;
        return {
          campaignId: typeof rec.id === 'string' ? rec.id : null,
          campaignName: typeof rec.name === 'string' ? rec.name : null,
          voucherCode,
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveStockLevels(
    skuIds: readonly string[],
    supplied: StockLevelSignalInput[] | Record<string, number> | undefined,
    correlationId: string,
    traceparent?: string,
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (supplied) {
      if (Array.isArray(supplied)) {
        for (const item of supplied) {
          if (item.skuId && Number.isFinite(item.availableQty)) {
            map.set(item.skuId.trim(), Math.max(0, Math.trunc(item.availableQty)));
          }
        }
      } else {
        for (const [skuId, qty] of Object.entries(supplied)) {
          if (Number.isFinite(qty)) {
            map.set(skuId.trim(), Math.max(0, Math.trunc(qty)));
          }
        }
      }
      return map;
    }

    const invBaseUrl = this.config.infra.inventoryServiceUrl?.trim();
    if (!invBaseUrl || skuIds.length === 0) {
      return map;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(`${invBaseUrl}/v1/inventory/availability/batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': this.config.internalServiceSecret,
          [HTTP_HEADERS.CORRELATION_ID]: correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        body: JSON.stringify({ skuIds }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return map;
      }
      const json = (await response.json().catch(() => null)) as {
        data?: {
          items?: Array<{ skuId?: string; totalAvailable?: number; availableQty?: number }>;
        };
        items?: Array<{ skuId?: string; totalAvailable?: number; availableQty?: number }>;
      } | null;
      const items = json?.data?.items ?? json?.items ?? [];
      for (const row of items) {
        if (row.skuId) {
          const qty = Number(row.totalAvailable ?? row.availableQty ?? 0);
          if (Number.isFinite(qty)) {
            map.set(row.skuId, Math.max(0, Math.trunc(qty)));
          }
        }
      }
    } catch {
      // Non-fatal when inventory service is offline
    } finally {
      clearTimeout(timer);
    }

    return map;
  }

  private async fetchRfmWinbackCandidates(
    correlationId: string,
    traceparent?: string,
  ): Promise<VipWinbackCandidateInput[]> {
    const authBaseUrl = this.config.infra.authCustomerServiceUrl?.trim();
    if (!authBaseUrl) {
      return [];
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(`${authBaseUrl}/v1/admin/crm/rfm-segments`, {
        method: 'GET',
        headers: {
          'x-internal-secret': this.config.internalServiceSecret,
          [HTTP_HEADERS.CORRELATION_ID]: correlationId,
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        return [];
      }
      const json = (await response.json().catch(() => null)) as {
        data?: {
          customers?: Array<{
            userId?: string;
            email?: string;
            phone?: string;
            fullName?: string;
            rfmSegment?: string;
            recencyDays?: number;
            loyaltyTier?: string;
            monetaryVnd?: number;
          }>;
          items?: Array<{
            userId?: string;
            email?: string;
            phone?: string;
            fullName?: string;
            rfmSegment?: string;
            recencyDays?: number;
            loyaltyTier?: string;
            monetaryVnd?: number;
          }>;
        };
      } | null;

      const list = json?.data?.customers ?? json?.data?.items ?? [];
      return list
        .filter(
          (c) =>
            isValidUuid(c.userId) &&
            (c.rfmSegment === 'AT_RISK' || c.rfmSegment === 'HIBERNATING') &&
            Number(c.recencyDays ?? 0) >= 45,
        )
        .map((c) => ({
          userId: c.userId!,
          email: c.email ?? null,
          phone: c.phone ?? null,
          customerName: c.fullName ?? null,
          rfmSegment: c.rfmSegment!,
          recencyDays: Number(c.recencyDays ?? 45),
          loyaltyTier: c.loyaltyTier ?? null,
          lifetimeSpendVnd: Number(c.monetaryVnd ?? 0),
        }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private async dispatchDueEnrollments(
    now: Date,
    flowCodes: readonly AutomationFlowCodeValue[],
    correlationId: string,
    traceparent?: string,
    flowCounters?: RunAutomationTickResult['byFlow'],
  ): Promise<{
    sent: number;
    suppressed: number;
    rescheduledQuiet: number;
    failed: number;
  }> {
    if (flowCodes.length === 0) {
      return { sent: 0, suppressed: 0, rescheduledQuiet: 0, failed: 0 };
    }

    const flowMap = await this.getFlowMap();
    const dueRes = await this.db.query<EnrollmentRow>(
      `SELECT id, flow_code, campaign_id, dedupe_key, user_id, recipient_email, recipient_phone,
              recipient_name, channel, status, suppression_reason, scheduled_for,
              sent_at, converted_at, conversion_order_code, payload_jsonb, last_error,
              created_at, updated_at
       FROM automation_enrollments
       WHERE status = 'SCHEDULED'
         AND scheduled_for <= $1::timestamptz
         AND flow_code = ANY($2::text[])
       ORDER BY scheduled_for ASC, created_at ASC
       LIMIT 200`,
      [now.toISOString(), flowCodes],
    );

    let sent = 0;
    let suppressed = 0;
    let rescheduledQuiet = 0;
    let failed = 0;

    for (const enrollment of dueRes.rows) {
      const flowCounter = flowCounters
        ? (flowCounters[enrollment.flow_code] ??
          (flowCounters[enrollment.flow_code] = {
            enrolled: 0,
            deduplicated: 0,
            sent: 0,
            suppressed: 0,
            rescheduledQuiet: 0,
            failed: 0,
          }))
        : null;

      const flow = flowMap.get(enrollment.flow_code);
      if (!flow || !flow.is_enabled) {
        await this.db.query(
          `UPDATE automation_enrollments
           SET status = 'SUPPRESSED',
               suppression_reason = 'FLOW_DISABLED',
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [enrollment.id],
        );
        suppressed += 1;
        if (flowCounter) flowCounter.suppressed += 1;
        continue;
      }

      const channel = enrollment.channel as MarketingChannel;
      const policy = await this.policyGuard.evaluateSendPolicy({
        userId: enrollment.user_id,
        recipientEmail: enrollment.recipient_email,
        recipientPhone: enrollment.recipient_phone,
        channel,
        now,
      });

      if (policy.decision === 'SUPPRESS') {
        await this.db.query(
          `UPDATE automation_enrollments
           SET status = 'SUPPRESSED',
               suppression_reason = $2,
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [enrollment.id, policy.suppressionReason ?? 'OPTED_OUT'],
        );
        suppressed += 1;
        if (flowCounter) flowCounter.suppressed += 1;
        continue;
      }

      if (policy.decision === 'RESCHEDULE' && policy.rescheduledFor) {
        await this.db.query(
          `UPDATE automation_enrollments
           SET scheduled_for = $2::timestamptz,
               suppression_reason = 'QUIET_HOURS_DEFERRED',
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [enrollment.id, policy.rescheduledFor.toISOString()],
        );
        rescheduledQuiet += 1;
        if (flowCounter) flowCounter.rescheduledQuiet += 1;
        continue;
      }

      // Allowed -> dispatch via NotificationService (Email or Zalo ZNS)
      try {
        const payload = parseJsonObj(enrollment.payload_jsonb);
        const effectiveEmail = enrollment.recipient_email ?? policy.preferences.email ?? null;
        const message = this.renderFlowMessage(
          enrollment.flow_code as AutomationFlowCodeValue,
          enrollment.recipient_name,
          payload,
          flow.template_code,
          effectiveEmail,
        );
        const eventId = `mkt:${enrollment.flow_code}:${enrollment.dedupe_key}`;

        if (channel === 'ZALO_ZNS') {
          const phone = enrollment.recipient_phone ?? policy.preferences.phone;
          if (!phone) {
            throw new Error('Missing phone number for Zalo ZNS dispatch');
          }
          await this.notificationService.sendDirectZns(
            {
              eventId,
              phone,
              templateCode: flow.template_code,
              subject: message.subject,
              templateData: {
                customer_name: enrollment.recipient_name ?? 'Quý khách',
                flow_code: enrollment.flow_code,
                headline: message.title,
                message: message.znsSummary,
              },
            },
            correlationId,
            traceparent,
          );
        } else {
          const email = enrollment.recipient_email ?? policy.preferences.email;
          if (!email) {
            throw new Error('Missing email address for Email dispatch');
          }
          await this.notificationService.sendMarketingEmail(
            {
              eventId,
              recipientEmail: email,
              recipientName: enrollment.recipient_name,
              eyebrow: message.eyebrow,
              title: message.title,
              lead: message.lead,
              bodyHtml: message.bodyHtml,
              text: message.text,
              subject: message.subject,
              templateCode: flow.template_code,
              ctaUrl: message.ctaUrl,
              ctaLabel: message.ctaLabel,
              productImageUrl: message.productImageUrl,
              payload: {
                enrollmentId: enrollment.id,
                flowCode: enrollment.flow_code,
                ...payload,
              },
            },
            correlationId,
            traceparent,
          );
        }

        await this.db.query(
          `UPDATE automation_enrollments
           SET status = 'SENT',
               suppression_reason = NULL,
               sent_at = $2::timestamptz,
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [enrollment.id, now.toISOString()],
        );

        // Post-send side effects: mark Back-in-Stock / Price-Drop subscriptions NOTIFIED
        if (
          enrollment.flow_code === 'BACK_IN_STOCK' &&
          typeof payload.subscriptionId === 'string' &&
          isValidUuid(payload.subscriptionId)
        ) {
          await this.db.query(
            `UPDATE back_in_stock_subscriptions
             SET status = 'NOTIFIED', notified_at = $2::timestamptz, updated_at = NOW()
             WHERE id = $1::uuid`,
            [payload.subscriptionId, now.toISOString()],
          );
        } else if (
          enrollment.flow_code === 'WISHLIST_PRICE_DROP' &&
          typeof payload.priceDropSubscriptionId === 'string' &&
          isValidUuid(payload.priceDropSubscriptionId)
        ) {
          const notifiedPrice =
            typeof payload.newPriceVnd === 'number' ? Math.round(payload.newPriceVnd) : null;
          await this.db.query(
            `UPDATE price_drop_subscriptions
             SET status = 'NOTIFIED',
                 last_notified_price_vnd = COALESCE($3, last_notified_price_vnd),
                 notified_at = $2::timestamptz,
                 updated_at = NOW()
             WHERE id = $1::uuid`,
            [payload.priceDropSubscriptionId, now.toISOString(), notifiedPrice],
          );
        }

        sent += 1;
        if (flowCounter) flowCounter.sent += 1;
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        await this.db.query(
          `UPDATE automation_enrollments
           SET status = 'FAILED', last_error = $2, updated_at = NOW()
           WHERE id = $1::uuid`,
          [enrollment.id, errMsg.slice(0, 500)],
        );
        failed += 1;
        if (flowCounter) flowCounter.failed += 1;
      }
    }

    return { sent, suppressed, rescheduledQuiet, failed };
  }

  private renderFlowMessage(
    flowCode: AutomationFlowCodeValue,
    recipientName: string | null,
    payload: Record<string, unknown>,
    _templateCode: string,
    recipientEmail?: string | null,
  ): {
    eyebrow: string;
    title: string;
    lead: string;
    subject: string;
    bodyHtml: string;
    text: string;
    znsSummary: string;
    ctaUrl: string;
    ctaLabel: string;
    productImageUrl: string | null;
  } {
    const storefrontBase = this.notificationService.resolveStorefrontBaseUrl();
    const greeting = recipientName?.trim() || 'Quý khách';
    const productName =
      typeof payload.productName === 'string' && payload.productName.trim()
        ? payload.productName.trim()
        : 'Thiết kế TryVibe Fashion Store';
    const productSlug =
      typeof payload.productSlug === 'string' && payload.productSlug.trim()
        ? payload.productSlug.trim()
        : null;
    const imageUrl =
      typeof payload.imageUrl === 'string' && payload.imageUrl.trim()
        ? payload.imageUrl.trim()
        : null;
    const productUrl = productSlug
      ? `${storefrontBase}/san-pham/${encodeURIComponent(productSlug)}`
      : `${storefrontBase}/bo-suu-tap`;

    switch (flowCode) {
      case 'ABANDONED_CART': {
        const subtotal = typeof payload.subtotalVnd === 'number' ? payload.subtotalVnd : 0;
        const voucherCode =
          typeof payload.voucherCode === 'string' && payload.voucherCode.trim()
            ? payload.voucherCode.trim().toUpperCase()
            : null;
        const campaignName =
          typeof payload.campaignName === 'string' && payload.campaignName.trim()
            ? payload.campaignName.trim()
            : null;
        const subject = voucherCode
          ? `TryVibe Fashion Store · Giỏ hàng của bạn đang chờ + Mã ưu đãi ${voucherCode} (${productName})`
          : `TryVibe Fashion Store · Giỏ hàng của bạn đang chờ hoàn tất (${productName})`;
        const lead = `Xin chào ${greeting}, thiết kế bạn vừa chọn vẫn đang được giữ sẵn tại TryVibe Fashion Store.`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:14px;color:#1C1410;"><strong>${escapeHtml(productName)}</strong></p>`,
          subtotal > 0
            ? `<p style="margin:6px 0 0;font-size:14px;color:#8D6E3B;"><strong>${escapeHtml(formatVnd(subtotal))}</strong></p>`
            : '',
          voucherCode
            ? `<p style="margin:10px 0 0;font-size:13px;color:#1C1410;">Ưu đãi chiến dịch${campaignName ? ` <strong>${escapeHtml(campaignName)}</strong>` : ''}: Nhập mã <strong style="color:#8A672C;background:#FFF9EE;border:1px dashed #B08A4A;padding:2px 8px;border-radius:4px;">${escapeHtml(voucherCode)}</strong> khi thanh toán.</p>`
            : '',
          '</div>',
          '<p style="margin:0;font-size:13px;color:#5A493B;line-height:1.6;">Hoàn tất đơn hàng ngay hôm nay để nhận quyền lợi đổi hàng 14 ngày toàn hệ thống, bảo hành 365 ngày và Freeship 100% đơn từ 50.000₫.</p>',
        ].join('');
        const text = voucherCode
          ? `Xin chào ${greeting}, giỏ hàng TryVibe Fashion Store của bạn (${productName}) đang chờ hoàn tất. Nhập mã ưu đãi ${voucherCode} tại ${storefrontBase}/thanh-toan.`
          : `Xin chào ${greeting}, giỏ hàng TryVibe Fashion Store của bạn (${productName}) đang chờ hoàn tất tại ${storefrontBase}/thanh-toan.`;
        return {
          eyebrow: 'TryVibe Fashion Store · Giỏ hàng của bạn',
          title: 'Thiết kế bạn chọn vẫn đang chờ đợi',
          lead,
          subject,
          bodyHtml,
          text,
          znsSummary: voucherCode
            ? `Giỏ hàng TryVibe (${productName}) đang chờ bạn hoàn tất. Tặng mã ${voucherCode}.`
            : `Giỏ hàng TryVibe (${productName}) đang chờ bạn hoàn tất.`,
          ctaUrl: voucherCode
            ? `${storefrontBase}/thanh-toan?voucher=${encodeURIComponent(voucherCode)}`
            : `${storefrontBase}/thanh-toan`,
          ctaLabel: 'Quay lại Hoàn tất Đơn hàng',
          productImageUrl: imageUrl,
        };
      }

      case 'TRYON_SCARCITY_2H': {
        const availQty = typeof payload.availableQty === 'number' ? payload.availableQty : 1;
        const sizeCode = typeof payload.sizeCode === 'string' ? payload.sizeCode : 'M';
        const scarcityCopy =
          typeof payload.scarcityMessage === 'string'
            ? payload.scarcityMessage
            : `Thiết kế bạn vừa thử tại Phòng Thử Đồ AI hiện chỉ còn ${availQty} chiếc size ${sizeCode}`;
        const subject = `TryVibe Fashion Store · Chỉ còn ${availQty} chiếc size ${sizeCode} cho thiết kế bạn vừa thử`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:15px;font-weight:600;color:#8B2E2E;">${escapeHtml(scarcityCopy)}</p>`,
          `<p style="margin:8px 0 0;font-size:13px;color:#5A493B;">Thiết kế: <strong style="color:#1C1410;">${escapeHtml(productName)}</strong> · Size <strong>${escapeHtml(sizeCode)}</strong></p>`,
          '</div>',
          '<p style="margin:0;font-size:13px;color:#5A493B;line-height:1.6;">Mỗi bộ sưu tập tại TryVibe đều tuyển chọn số lượng giới hạn theo từng size. Hãy đặt mua sớm trước khi hết size của bạn.</p>',
        ].join('');
        return {
          eyebrow: 'TryVibe Fashion Store · Phòng Thử Đồ AI',
          title: `Chỉ còn ${availQty} chiếc size ${sizeCode}`,
          lead: `Xin chào ${greeting}, ${scarcityCopy}.`,
          subject,
          bodyHtml,
          text: `Xin chào ${greeting}, ${scarcityCopy}. Xem ngay tại ${productUrl}`,
          znsSummary: scarcityCopy,
          ctaUrl: productUrl,
          ctaLabel: `Đặt ngay Size ${sizeCode}`,
          productImageUrl: imageUrl,
        };
      }

      case 'BACK_IN_STOCK': {
        const sizeCode = typeof payload.sizeCode === 'string' ? payload.sizeCode : 'M';
        const availQty = typeof payload.availableQty === 'number' ? payload.availableQty : 1;
        const subject = `TryVibe Fashion Store · ${productName} (Size ${sizeCode}) đã có hàng trở lại`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:14px;color:#1C1410;"><strong>${escapeHtml(productName)}</strong> · Size <strong>${escapeHtml(sizeCode)}</strong></p>`,
          `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Kho TryVibe vừa hoàn thiện nhập thêm <strong>${availQty}</strong> sản phẩm sẵn sàng giao ngay.</p>`,
          '</div>',
        ].join('');
        return {
          eyebrow: 'TryVibe Fashion Store · Hàng mới về lại',
          title: `${productName} đã có hàng lại`,
          lead: `Tin vui cho ${greeting}! Thiết kế size ${sizeCode} bạn đăng ký theo dõi đã sẵn sàng giao ngay.`,
          subject,
          bodyHtml,
          text: `Xin chào ${greeting}, ${productName} size ${sizeCode} đã có hàng lại (${availQty} chiếc). Xem tại ${productUrl}`,
          znsSummary: `${productName} size ${sizeCode} đã có hàng lại tại TryVibe.`,
          ctaUrl: productUrl,
          ctaLabel: 'Sở hữu Ngay',
          productImageUrl: imageUrl,
        };
      }

      case 'WISHLIST_PRICE_DROP': {
        const newPrice = typeof payload.newPriceVnd === 'number' ? payload.newPriceVnd : 0;
        const prevPrice =
          typeof payload.previousPriceVnd === 'number' ? payload.previousPriceVnd : null;
        const isFlash = payload.source === 'FLASH_SALE';
        const subject = isFlash
          ? `TryVibe Fashion Store · Flash Sale đang mở cho ${productName} (${formatVnd(newPrice)})`
          : `TryVibe Fashion Store · Thiết kế yêu thích ${productName} vừa giảm giá còn ${formatVnd(newPrice)}`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:14px;color:#1C1410;"><strong>${escapeHtml(productName)}</strong></p>`,
          `<p style="margin:8px 0 0;font-size:16px;color:#8D6E3B;"><strong>${escapeHtml(formatVnd(newPrice))}</strong>${prevPrice ? ` <span style="text-decoration:line-through;color:#8A796B;font-size:13px;">${escapeHtml(formatVnd(prevPrice))}</span>` : ''}</p>`,
          '</div>',
        ].join('');
        return {
          eyebrow: isFlash ? 'TryVibe Fashion Store · Sự kiện Flash Sale' : 'TryVibe Fashion Store · Ưu đãi giảm giá',
          title: isFlash ? 'Ưu đãi Flash Sale cho mục Yêu thích' : 'Thiết kế yêu thích vừa giảm giá',
          lead: `Xin chào ${greeting}, sản phẩm trong danh sách yêu thích của bạn hiện có mức giá đặc biệt ${formatVnd(newPrice)}.`,
          subject,
          bodyHtml,
          text: `Xin chào ${greeting}, ${productName} hiện có giá ưu đãi ${formatVnd(newPrice)}. Xem ngay: ${productUrl}`,
          znsSummary: `${productName} vừa giảm còn ${formatVnd(newPrice)}.`,
          ctaUrl: productUrl,
          ctaLabel: 'Xem Giá Ưu đãi',
          productImageUrl: imageUrl,
        };
      }

      case 'POST_DELIVERY_REVIEW': {
        const orderCode = typeof payload.orderCode === 'string' ? payload.orderCode : '';
        const bonusPoints =
          typeof payload.loyaltyBonusPoints === 'number' ? payload.loyaltyBonusPoints : 50;
        const subject = `TryVibe Fashion Store · Chia sẻ cảm nhận đơn ${orderCode} & nhận +${bonusPoints} điểm Loyalty`;
        const reviewUrl =
          orderCode.trim() && recipientEmail?.trim()
            ? this.notificationService.buildCustomerOrderEmailUrl(
                orderCode.trim(),
                recipientEmail.trim(),
                { action: 'review' },
              )
            : `${storefrontBase}/tai-khoan?tab=orders`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:14px;color:#1C1410;">Đơn hàng <strong>${escapeHtml(orderCode)}</strong> đã được giao thành công 3 ngày trước.</p>`,
          `<p style="margin:8px 0 0;font-size:13px;color:#8D6E3B;"><strong>Quà tặng Loyalty: +${bonusPoints} điểm thưởng (${formatVnd(bonusPoints * 1000)})</strong> khi gửi đánh giá độ vừa kèm ảnh thực tế.</p>`,
          '</div>',
        ].join('');
        return {
          eyebrow: 'TryVibe Fashion Store · Đánh giá trải nghiệm sản phẩm',
          title: `Gửi đánh giá nhận +${bonusPoints} điểm thưởng`,
          lead: `Xin chào ${greeting}, hy vọng bạn hài lòng với thiết kế từ đơn hàng ${orderCode}.`,
          subject,
          bodyHtml,
          text: `Xin chào ${greeting}, hãy chia sẻ đánh giá độ vừa kèm ảnh cho đơn ${orderCode} để nhận +${bonusPoints} điểm Loyalty tại ${reviewUrl}`,
          znsSummary: `Đánh giá đơn ${orderCode} kèm ảnh để nhận +${bonusPoints} điểm thưởng.`,
          ctaUrl: reviewUrl,
          ctaLabel: 'Xem Đơn hàng & Đánh giá Nhận Điểm',
          productImageUrl: imageUrl,
        };
      }

      case 'VIP_WINBACK':
      default: {
        const bucketDays =
          typeof payload.inactivityBucketDays === 'number' ? payload.inactivityBucketDays : 45;
        const tier = typeof payload.loyaltyTier === 'string' ? payload.loyaltyTier : 'VIP';
        const subject = `TryVibe Fashion Store · Đặc quyền Tri ân Thành viên ${tier} dành riêng cho bạn`;
        const bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
          `<p style="margin:0;font-size:14px;color:#1C1410;">Đã ${bucketDays} ngày từ lần ghé thăm gần nhất — TryVibe Fashion Store trân trọng mời bạn khám phá bộ sưu tập mới cùng đặc quyền dành riêng cho hạng <strong>${escapeHtml(tier)}</strong>.</p>`,
          '</div>',
        ].join('');
        return {
          eyebrow: 'TryVibe Fashion Store · Đặc quyền thành viên VIP',
          title: `Đặc quyền quay lại cho Thành viên ${tier}`,
          lead: `Xin chào ${greeting}, TryVibe luôn trân quý sự đồng hành của bạn.`,
          subject,
          bodyHtml,
          text: `Xin chào ${greeting}, khám phá đặc quyền quay lại dành riêng cho Thành viên ${tier} tại ${storefrontBase}/khuyen-mai`,
          znsSummary: `Đặc quyền VIP quay lại dành riêng cho bạn tại TryVibe Fashion Store.`,
          ctaUrl: `${storefrontBase}/khuyen-mai`,
          ctaLabel: 'Khám phá Đặc quyền VIP',
          productImageUrl: imageUrl,
        };
      }
    }
  }

  // ============================================================================
  // Marketing Broadcasts (Respecting MarketingPolicyGuard)
  // ============================================================================

  public async listBroadcasts(filters?: {
    campaignId?: string;
    status?: string;
  }): Promise<MarketingBroadcastViewDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters?.campaignId && isValidUuid(filters.campaignId)) {
      params.push(filters.campaignId.trim());
      conditions.push(`campaign_id = $${params.length}::uuid`);
    }
    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`status = $${params.length}`);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<BroadcastRow>(
      `SELECT id, campaign_id, title, subject, body_html, body_text, channel, target_rfm_segments_jsonb,
              voucher_code, cta_url, cta_label, status, scheduled_for, sent_at, total_targeted,
              sent_count, suppressed_count, scheduled_quiet_count, created_by,
              created_at, updated_at
       FROM marketing_broadcasts
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT 100`,
      params,
    );
    return res.rows.map((r) => this.mapBroadcastRow(r));
  }

  public async createBroadcast(
    input: {
      campaignId?: string | null;
      title: string;
      subject: string;
      body?: string;
      bodyHtml?: string;
      bodyText?: string | null;
      channel?: BroadcastChannelValue;
      targetRfmSegments?: string[];
      voucherCode?: string | null;
      ctaUrl?: string | null;
      ctaLabel?: string | null;
      scheduledFor?: string | null;
    },
    createdBy?: string | null,
  ): Promise<MarketingBroadcastViewDto> {
    const id = randomUUID();
    const cleanCampaignId = isValidUuid(input.campaignId) ? input.campaignId.trim() : null;
    const channel: BroadcastChannelValue = input.channel ?? 'EMAIL';
    const rawBodyHtml = (input.bodyHtml ?? input.body ?? '').trim();
    const bodyHtml = sanitizeMarketingHtml(rawBodyHtml);
    const bodyText = input.bodyText ?? input.body ?? null;
    const safeCtaUrl = assertValidMarketingCtaUrl(input.ctaUrl);
    const segments = (input.targetRfmSegments ?? []).map((s) => s.trim().toUpperCase()).filter(Boolean);
    const scheduledFor = input.scheduledFor ? parseDateOrNow(input.scheduledFor).toISOString() : null;
    const status = scheduledFor ? 'SCHEDULED' : 'DRAFT';

    const res = await this.db.query<BroadcastRow>(
      `INSERT INTO marketing_broadcasts (
         id, campaign_id, title, subject, body_html, body_text, channel, target_rfm_segments_jsonb,
         voucher_code, cta_url, cta_label, status, scheduled_for, created_by, created_at, updated_at
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb,
         $9, $10, $11, $12, $13::timestamptz, $14, NOW(), NOW()
       )
       RETURNING id, campaign_id, title, subject, body_html, body_text, channel, target_rfm_segments_jsonb,
                 voucher_code, cta_url, cta_label, status, scheduled_for, sent_at, total_targeted,
                 sent_count, suppressed_count, scheduled_quiet_count, created_by,
                 created_at, updated_at`,
      [
        id,
        cleanCampaignId,
        input.title.trim(),
        input.subject.trim(),
        bodyHtml,
        bodyText,
        channel,
        JSON.stringify(segments),
        input.voucherCode?.trim() || null,
        safeCtaUrl,
        input.ctaLabel?.trim() || null,
        status,
        scheduledFor,
        createdBy ?? null,
      ],
    );

    return this.mapBroadcastRow(res.rows[0]);
  }

  public async sendBroadcast(
    broadcastId: string,
    options: {
      recipients?: BroadcastRecipientInput[];
      now?: Date | string;
      correlationId?: string;
      traceparent?: string;
    } = {},
  ): Promise<{
    broadcast: MarketingBroadcastViewDto;
    sentCount: number;
    suppressedCount: number;
    scheduledQuietCount: number;
    details: Array<{
      recipient: string;
      channel?: MarketingChannel;
      outcome: 'SENT' | 'SUPPRESSED' | 'RESCHEDULED_QUIET' | 'FAILED';
      reason?: string;
      rescheduledFor?: string;
    }>;
  }> {
    if (!isValidUuid(broadcastId)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Broadcast "${broadcastId}" not found.`,
      });
    }

    const existingRes = await this.db.query<BroadcastRow>(
      `SELECT id, campaign_id, title, subject, body_html, body_text, channel, target_rfm_segments_jsonb,
              voucher_code, cta_url, cta_label, status, scheduled_for, sent_at, total_targeted,
              sent_count, suppressed_count, scheduled_quiet_count, created_by,
              created_at, updated_at
       FROM marketing_broadcasts
       WHERE id = $1::uuid`,
      [broadcastId.trim()],
    );
    const broadcastRow = existingRes.rows[0];
    if (!broadcastRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Broadcast "${broadcastId}" not found.`,
      });
    }

    const now = parseDateOrNow(options.now);
    const correlationId = options.correlationId ?? `bcast-${broadcastRow.id.slice(0, 8)}`;
    const broadcastChannels: MarketingChannel[] =
      broadcastRow.channel === 'EMAIL_AND_ZNS'
        ? ['EMAIL', 'ZALO_ZNS']
        : broadcastRow.channel === 'ZALO_ZNS'
          ? ['ZALO_ZNS']
          : ['EMAIL'];
    const targetSegments = parseStringArray(broadcastRow.target_rfm_segments_jsonb);

    let recipients: BroadcastRecipientInput[] = options.recipients ?? [];
    if (recipients.length === 0) {
      recipients = await this.resolveBroadcastRecipients(targetSegments, correlationId, options.traceparent);
    } else if (targetSegments.length > 0) {
      const targetSegSet = new Set(targetSegments.map((s) => s.toUpperCase()));
      recipients = recipients.filter(
        (rec) => !rec.rfmSegment || targetSegSet.has(rec.rfmSegment.trim().toUpperCase()),
      );
    }

    let sentCount = 0;
    let suppressedCount = 0;
    let scheduledQuietCount = 0;
    let earliestRescheduledFor: Date | null = null;
    const details: Array<{
      recipient: string;
      channel?: MarketingChannel;
      outcome: 'SENT' | 'SUPPRESSED' | 'RESCHEDULED_QUIET' | 'FAILED';
      reason?: string;
      rescheduledFor?: string;
    }> = [];

    for (const rec of recipients) {
      const targetLabel = rec.email ?? rec.phone ?? rec.userId ?? 'unknown';
      for (const channel of broadcastChannels) {
        if (broadcastChannels.length > 1) {
          if (channel === 'EMAIL' && !rec.email) continue;
          if (channel === 'ZALO_ZNS' && !rec.phone) continue;
        }
        const policy = await this.policyGuard.evaluateSendPolicy({
          userId: rec.userId,
          recipientEmail: rec.email,
          recipientPhone: rec.phone,
          channel,
          now,
        });

        if (policy.decision === 'SUPPRESS') {
          suppressedCount += 1;
          details.push({
            recipient: targetLabel,
            channel,
            outcome: 'SUPPRESSED',
            reason: policy.suppressionReason,
          });
          continue;
        }

        if (policy.decision === 'RESCHEDULE' && policy.rescheduledFor) {
          scheduledQuietCount += 1;
          if (
            !earliestRescheduledFor ||
            policy.rescheduledFor.getTime() < earliestRescheduledFor.getTime()
          ) {
            earliestRescheduledFor = policy.rescheduledFor;
          }
          details.push({
            recipient: targetLabel,
            channel,
            outcome: 'RESCHEDULED_QUIET',
            reason: 'QUIET_HOURS_DEFERRED',
            rescheduledFor: policy.rescheduledFor.toISOString(),
          });
          continue;
        }

        try {
          const eventId = `mkt-broadcast:${broadcastRow.id}:${channel.toLowerCase()}:${(rec.email ?? rec.phone ?? rec.userId ?? randomUUID()).toLowerCase()}`;
          if (channel === 'ZALO_ZNS') {
            const phone = rec.phone ?? policy.preferences.phone!;
            await this.notificationService.sendDirectZns(
              {
                eventId,
                phone,
                templateCode: 'MKT_BROADCAST_VI',
                subject: broadcastRow.subject,
                templateData: {
                  title: broadcastRow.title,
                  customer_name: rec.name ?? 'Quý khách',
                  message: broadcastRow.body_text ?? broadcastRow.subject,
                },
              },
              correlationId,
              options.traceparent,
            );
          } else {
            const email = rec.email ?? policy.preferences.email!;
            await this.notificationService.sendMarketingEmail(
              {
                eventId,
                recipientEmail: email,
                recipientName: rec.name ?? null,
                eyebrow: 'TryVibe Fashion Store · Bản tin ưu đãi thành viên',
                title: broadcastRow.title,
                lead: `Xin chào ${rec.name?.trim() || 'Quý khách'},`,
                bodyHtml: sanitizeMarketingHtml(broadcastRow.body_html),
                text: broadcastRow.body_text ?? broadcastRow.subject,
                subject: broadcastRow.subject,
                templateCode: 'MKT_BROADCAST_VI',
                ctaUrl: sanitizeSafeHttpUrl(broadcastRow.cta_url),
                ctaLabel: broadcastRow.cta_label,
                payload: {
                  broadcastId: broadcastRow.id,
                  campaignId: broadcastRow.campaign_id ?? null,
                  targetSegments,
                  voucherCode: broadcastRow.voucher_code ?? null,
                },
              },
              correlationId,
              options.traceparent,
            );
          }
          sentCount += 1;
          details.push({ recipient: targetLabel, channel, outcome: 'SENT' });
        } catch (err: unknown) {
          details.push({
            recipient: targetLabel,
            channel,
            outcome: 'FAILED',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const nextStatus =
      sentCount > 0 || scheduledQuietCount === 0 ? 'SENT' : 'SCHEDULED';

    const updatedRes = await this.db.query<BroadcastRow>(
      `UPDATE marketing_broadcasts
       SET status = $2,
           scheduled_for = COALESCE($3::timestamptz, scheduled_for),
           sent_at = COALESCE($4::timestamptz, sent_at),
           total_targeted = $5,
           sent_count = $6,
           suppressed_count = $7,
           scheduled_quiet_count = $8,
           updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING id, campaign_id, title, subject, body_html, body_text, channel, target_rfm_segments_jsonb,
                 voucher_code, cta_url, cta_label, status, scheduled_for, sent_at, total_targeted,
                 sent_count, suppressed_count, scheduled_quiet_count, created_by,
                 created_at, updated_at`,
      [
        broadcastRow.id,
        nextStatus,
        earliestRescheduledFor ? earliestRescheduledFor.toISOString() : null,
        nextStatus === 'SENT' ? now.toISOString() : null,
        recipients.length,
        sentCount,
        suppressedCount,
        scheduledQuietCount,
      ],
    );

    return {
      broadcast: this.mapBroadcastRow(updatedRes.rows[0]),
      sentCount,
      suppressedCount,
      scheduledQuietCount,
      details,
    };
  }

  private async resolveBroadcastRecipients(
    targetSegments: readonly string[],
    correlationId: string,
    traceparent?: string,
    options?: { minLoyaltyTier?: string | null },
  ): Promise<BroadcastRecipientInput[]> {
    const out: BroadcastRecipientInput[] = [];
    const seenEmails = new Set<string>();
    const loyaltyTierNames = new Set([
      'SLEEPING',
      'MEMBER',
      'BRONZE',
      'SILVER',
      'GOLD',
      'PLATINUM',
      'DIAMOND',
    ]);
    const cleanSegments = targetSegments.map((s) => s.trim().toUpperCase()).filter(Boolean);
    const tierSegments = cleanSegments.filter((s) => loyaltyTierNames.has(s));
    const rfmSegments = cleanSegments.filter((s) => !loyaltyTierNames.has(s));
    const rawMinTier = options?.minLoyaltyTier?.trim().toUpperCase() || null;
    const minLoyaltyTier = rawMinTier && rawMinTier !== 'ALL' ? rawMinTier : null;

    let fetchedFromAuth = false;

    // 1. Primary source of truth: active opt-in customers from auth-customer (:4001)
    if (this.config.infra.authCustomerServiceUrl && rfmSegments.length === 0) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const qs = minLoyaltyTier
          ? `?minLoyaltyTier=${encodeURIComponent(minLoyaltyTier)}`
          : '';
        const res = await fetch(
          `${this.config.infra.authCustomerServiceUrl}/internal/customers/marketing-recipients${qs}`,
          {
            method: 'GET',
            headers: {
              'x-internal-secret': this.config.internalServiceSecret,
              [HTTP_HEADERS.CORRELATION_ID]: correlationId,
              [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
            },
            signal: controller.signal,
          },
        );
        if (res.ok) {
          fetchedFromAuth = true;
          const json = (await res.json().catch(() => null)) as {
            data?: Array<{
              userId?: string;
              email?: string;
              phone?: string | null;
              fullName?: string;
              loyaltyTier?: string;
            }>;
          } | null;
          const list = Array.isArray(json?.data)
            ? json.data
            : Array.isArray(json)
              ? (json as Array<{
                  userId?: string;
                  email?: string;
                  phone?: string | null;
                  fullName?: string;
                  loyaltyTier?: string;
                }>)
              : [];
          const tierSegSet = tierSegments.length > 0 ? new Set(tierSegments) : null;
          for (const c of list) {
            const tier = (c.loyaltyTier ?? 'MEMBER').trim().toUpperCase();
            if (tierSegSet && !tierSegSet.has(tier)) continue;
            const email = c.email?.trim().toLowerCase() ?? null;
            if (!email || seenEmails.has(email)) continue;
            seenEmails.add(email);
            out.push({
              userId: c.userId ?? null,
              email,
              phone: c.phone ?? null,
              name: c.fullName ?? null,
              rfmSegment: tier,
            });
          }
        }
      } catch {
        // Fallback to local preferences / newsletter when :4001 is offline (e.g. unit test harness)
      } finally {
        clearTimeout(timer);
      }
    }

    // 2. RFM segments from auth-customer when targeting RFM segments specifically
    if (rfmSegments.length > 0 && this.config.infra.authCustomerServiceUrl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(
          `${this.config.infra.authCustomerServiceUrl}/v1/admin/crm/rfm-segments`,
          {
            method: 'GET',
            headers: {
              'x-internal-secret': this.config.internalServiceSecret,
              [HTTP_HEADERS.CORRELATION_ID]: correlationId,
              [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
            },
            signal: controller.signal,
          },
        );
        if (res.ok) {
          fetchedFromAuth = true;
          const json = (await res.json().catch(() => null)) as {
            data?: {
              customers?: Array<{
                userId?: string;
                email?: string;
                phone?: string;
                fullName?: string;
                rfmSegment?: string;
              }>;
              items?: Array<{
                userId?: string;
                email?: string;
                phone?: string;
                fullName?: string;
                rfmSegment?: string;
              }>;
            };
          } | null;
          const segSet = new Set(rfmSegments);
          const list = json?.data?.customers ?? json?.data?.items ?? [];
          for (const c of list) {
            if (c.rfmSegment && segSet.has(c.rfmSegment.toUpperCase())) {
              const email = c.email?.trim().toLowerCase() ?? null;
              if (email && seenEmails.has(email)) continue;
              if (email) seenEmails.add(email);
              out.push({
                userId: c.userId ?? null,
                email,
                phone: c.phone ?? null,
                name: c.fullName ?? null,
                rfmSegment: c.rfmSegment,
              });
            }
          }
        }
      } catch {
        // Fallback below if offline
      } finally {
        clearTimeout(timer);
      }
    }

    // 3. Merge subscribed newsletter emails for shop-wide broadcasts (no tier/RFM restriction),
    // and fall back to local customer_channel_preferences only when auth-customer was unreachable
    const isUnfilteredBroadcast = !minLoyaltyTier && cleanSegments.length === 0;
    if (!fetchedFromAuth || isUnfilteredBroadcast) {
      const [prefsRes, newsRes] = await Promise.all([
        !fetchedFromAuth
          ? this.db.query<{ user_id: string; email: string | null; phone: string | null }>(
              `SELECT user_id, email, phone
               FROM customer_channel_preferences
               WHERE marketing_email_opt_in = TRUE AND (email IS NOT NULL OR phone IS NOT NULL)
               LIMIT 500`,
            )
          : Promise.resolve({ rows: [] as Array<{ user_id: string; email: string | null; phone: string | null }> }),
        isUnfilteredBroadcast
          ? this.db.query<{ email: string; full_name: string | null }>(
              `SELECT email, full_name
               FROM newsletter_subscribers
               WHERE status = 'SUBSCRIBED'
               LIMIT 500`,
            )
          : Promise.resolve({ rows: [] as Array<{ email: string; full_name: string | null }> }),
      ]);

      for (const p of prefsRes.rows) {
        const email = p.email?.trim().toLowerCase() ?? null;
        if (email && seenEmails.has(email)) continue;
        if (email) seenEmails.add(email);
        out.push({ userId: p.user_id, email, phone: p.phone });
      }
      for (const n of newsRes.rows) {
        const email = n.email.trim().toLowerCase();
        if (!seenEmails.has(email)) {
          seenEmails.add(email);
          out.push({ email, name: n.full_name });
        }
      }
    }

    return out;
  }

  private normalizeBroadcastAssetUrl(rawUrl: string | null | undefined): string | null {
    if (!rawUrl || !rawUrl.trim()) return null;
    const trimmed = rawUrl.trim();
    const storefrontBase = this.notificationService.resolveStorefrontBaseUrl().replace(
      /\/+$/,
      '',
    );
    if (trimmed.startsWith('/storage/') || trimmed.startsWith('/media/')) {
      return `${storefrontBase}${trimmed}`;
    }
    const minioMatch = trimmed.match(/^https?:\/\/[^/]+:9000\/(atelier-[^?#]+)$/i);
    if (minioMatch) {
      return `${storefrontBase}/storage/${minioMatch[1]}`;
    }
    return sanitizeMarketingImageUrl(trimmed);
  }

  public async dispatchFlashSaleBroadcast(
    input: {
      flashSaleId: string;
      code: string;
      name: string;
      description?: string | null;
      startsAt: string;
      endsAt: string;
      bypassQuietHours?: boolean;
      dryRunCountOnly?: boolean;
      now?: Date | string;
      items: Array<{
        productName: string;
        skuCode?: string | null;
        imageUrl?: string | null;
        regularPriceVnd: number;
        flashPriceVnd: number;
      }>;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<{
    flashSaleId: string;
    totalTargeted: number;
    sentCount: number;
    suppressedCount: number;
    scheduledQuietCount: number;
  }> {
    const now = parseDateOrNow(input.now);
    const recipients = await this.resolveBroadcastRecipients([], correlationId, traceparent);
    const storefrontBase = this.notificationService.resolveStorefrontBaseUrl().replace(
      /\/+$/,
      '',
    );

    let eligibleTargeted = 0;
    let sentCount = 0;
    let suppressedCount = 0;
    let scheduledQuietCount = 0;

    const startsVi = new Date(input.startsAt).toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const endsVi = new Date(input.endsAt).toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const heroImage =
      input.items
        .map((it) => this.normalizeBroadcastAssetUrl(it.imageUrl))
        .find((u): u is string => Boolean(u)) ?? null;

    const itemsRowsHtml = input.items
      .slice(0, 8)
      .map((it) => {
        const discountPct =
          it.regularPriceVnd > it.flashPriceVnd && it.regularPriceVnd > 0
            ? Math.round((1 - it.flashPriceVnd / it.regularPriceVnd) * 100)
            : 0;
        return [
          '<tr>',
          `<td style="padding:10px 0;border-bottom:1px solid #EADFD0;font-size:13px;color:#1C1410;"><strong>${escapeHtml(it.productName)}</strong>${it.skuCode ? ` <span style="color:#6F5D4E;font-size:11px;">(${escapeHtml(it.skuCode)})</span>` : ''}</td>`,
          `<td style="padding:10px 0;border-bottom:1px solid #EADFD0;text-align:right;font-size:13px;white-space:nowrap;"><strong style="color:#8B2E2E;font-size:14px;">${escapeHtml(formatVnd(it.flashPriceVnd))}</strong>${it.regularPriceVnd > it.flashPriceVnd ? ` <span style="text-decoration:line-through;color:#8A796B;font-size:12px;">${escapeHtml(formatVnd(it.regularPriceVnd))}</span>` : ''}${discountPct > 0 ? ` <span style="background:#8B2E2E;color:#FBF7EF;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;">-${discountPct}%</span>` : ''}</td>`,
          '</tr>',
        ].join('');
      })
      .join('');

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:16px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã sự kiện: <strong style="color:#1C1410;">${escapeHtml(input.code)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Khung giờ ưu đãi: <strong style="color:#1C1410;">${escapeHtml(startsVi)} — ${escapeHtml(endsVi)}</strong></p>`,
      input.description?.trim()
        ? `<p style="margin:8px 0 0;font-size:13px;color:#3A2D25;line-height:1.55;">${escapeHtml(input.description.trim())}</p>`
        : '',
      '</div>',
      itemsRowsHtml
        ? `<table style="width:100%;border-collapse:collapse;margin-bottom:12px;">${itemsRowsHtml}</table>`
        : '',
    ].join('');

    for (const rec of recipients) {
      const email = rec.email?.trim().toLowerCase();
      if (!email) continue;

      const policy = await this.policyGuard.evaluateSendPolicy({
        userId: rec.userId,
        recipientEmail: email,
        recipientPhone: rec.phone,
        channel: 'EMAIL',
        now,
        bypassQuietHours: Boolean(input.bypassQuietHours),
      });

      if (policy.decision === 'SUPPRESS') {
        suppressedCount += 1;
        if (policy.suppressionReason !== 'OPTED_OUT') {
          eligibleTargeted += 1;
        }
        continue;
      }

      eligibleTargeted += 1;

      if (policy.decision === 'RESCHEDULE') {
        scheduledQuietCount += 1;
        continue;
      }

      if (input.dryRunCountOnly) {
        continue;
      }

      const eventId = `flash-sale-announce:${input.flashSaleId.trim()}:${email}`;
      const greeting = rec.name?.trim() || 'Quý khách';
      const dispatchRes = await this.notificationService.sendMarketingEmail(
        {
          eventId,
          recipientEmail: email,
          recipientName: rec.name ?? null,
          eyebrow: 'TryVibe Fashion Store · Sự kiện Flash Sale',
          title: input.name,
          lead: `Xin chào ${greeting}, sự kiện Flash Sale "${input.name}" đang mở bán giới hạn tại TryVibe Fashion Store.`,
          bodyHtml,
          text: [
            `Xin chào ${greeting},`,
            `Sự kiện Flash Sale ${input.name} (${input.code}) đang diễn ra từ ${startsVi} đến ${endsVi}.`,
            ...input.items
              .slice(0, 8)
              .map(
                (it) =>
                  `- ${it.productName}: ${formatVnd(it.flashPriceVnd)} (giá gốc ${formatVnd(it.regularPriceVnd)})`,
              ),
            `Săn ưu đãi ngay tại: ${storefrontBase}/khuyen-mai`,
          ].join('\n'),
          subject: `[TryVibe Fashion Store] Flash Sale ${input.name} — Ưu đãi số lượng giới hạn`,
          templateCode: 'FLASH_SALE_BROADCAST_VI',
          ctaUrl: `${storefrontBase}/khuyen-mai`,
          ctaLabel: 'Săn Flash Sale Ngay',
          productImageUrl: heroImage,
          payload: {
            flashSaleId: input.flashSaleId,
            code: input.code,
            itemCount: input.items.length,
          },
        },
        correlationId,
        traceparent,
      );

      if (dispatchRes.emailStatus === 'SENT') {
        sentCount += 1;
      } else {
        suppressedCount += 1;
      }
    }

    return {
      flashSaleId: input.flashSaleId,
      totalTargeted: eligibleTargeted,
      sentCount,
      suppressedCount,
      scheduledQuietCount,
    };
  }

  public async dispatchPromotionBroadcast(
    input: {
      promotionId: string;
      code: string;
      name: string;
      description?: string | null;
      discountLabelVi: string;
      minOrderVnd?: number | null;
      minLoyaltyTier?: string | null;
      startsAt?: string | null;
      endsAt?: string | null;
      bypassQuietHours?: boolean;
      dryRunCountOnly?: boolean;
      now?: Date | string;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<{
    promotionId: string;
    totalTargeted: number;
    sentCount: number;
    suppressedCount: number;
    scheduledQuietCount: number;
  }> {
    const now = parseDateOrNow(input.now);
    const rawTier = input.minLoyaltyTier?.trim().toUpperCase() || null;
    const minLoyaltyTier = rawTier && rawTier !== 'ALL' ? rawTier : null;
    const recipients = await this.resolveBroadcastRecipients([], correlationId, traceparent, {
      minLoyaltyTier,
    });
    const storefrontBase = this.notificationService.resolveStorefrontBaseUrl().replace(
      /\/+$/,
      '',
    );

    const tierLabelMapVi: Record<string, string> = {
      SLEEPING: 'Thành viên',
      MEMBER: 'Tất cả Thành viên',
      BRONZE: 'Thành viên Đồng trở lên',
      SILVER: 'Thành viên VIP Bạc trở lên',
      GOLD: 'Thành viên VIP Vàng trở lên',
      PLATINUM: 'Thành viên VIP Bạch Kim trở lên',
      DIAMOND: 'Thành viên VIP Kim Cương',
    };
    const tierDisplayVi = minLoyaltyTier
      ? (tierLabelMapVi[minLoyaltyTier] ?? `Hạng ${minLoyaltyTier} trở lên`)
      : 'Tất cả khách hàng thành viên';
    const minOrderVi =
      typeof input.minOrderVnd === 'number' && input.minOrderVnd > 0
        ? `Đơn tối thiểu từ ${formatVnd(input.minOrderVnd)}`
        : 'Không giới hạn giá trị đơn tối thiểu';
    const endsVi = input.endsAt
      ? new Date(input.endsAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
      : null;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #B08A4A;border-radius:8px;padding:18px 20px;margin-bottom:16px;">',
      `<p style="margin:0;font-size:12px;color:#6F5D4E;text-transform:uppercase;letter-spacing:0.12em;">Mã ưu đãi chính thức</p>`,
      `<p style="margin:6px 0;font-size:22px;font-weight:700;color:#1C1410;font-family:monospace;letter-spacing:0.12em;">${escapeHtml(input.code)}</p>`,
      `<p style="margin:6px 0 0;font-size:15px;color:#8D6E3B;font-weight:600;">${escapeHtml(input.discountLabelVi)}</p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Điều kiện: <strong>${escapeHtml(minOrderVi)}</strong> · Đối tượng: <strong>${escapeHtml(tierDisplayVi)}</strong></p>`,
      endsVi
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Hiệu lực đến: <strong>${escapeHtml(endsVi)}</strong></p>`
        : '',
      input.description?.trim()
        ? `<p style="margin:10px 0 0;font-size:13px;color:#3A2D25;line-height:1.55;">${escapeHtml(input.description.trim())}</p>`
        : '',
      '</div>',
    ].join('');

    let eligibleTargeted = 0;
    let sentCount = 0;
    let suppressedCount = 0;
    let scheduledQuietCount = 0;

    for (const rec of recipients) {
      const email = rec.email?.trim().toLowerCase();
      if (!email) continue;

      const policy = await this.policyGuard.evaluateSendPolicy({
        userId: rec.userId,
        recipientEmail: email,
        recipientPhone: rec.phone,
        channel: 'EMAIL',
        now,
        bypassQuietHours: Boolean(input.bypassQuietHours),
      });

      if (policy.decision === 'SUPPRESS') {
        suppressedCount += 1;
        if (policy.suppressionReason !== 'OPTED_OUT') {
          eligibleTargeted += 1;
        }
        continue;
      }

      eligibleTargeted += 1;

      if (policy.decision === 'RESCHEDULE') {
        scheduledQuietCount += 1;
        continue;
      }

      if (input.dryRunCountOnly) {
        continue;
      }

      const eventId = `promo-announce:${input.promotionId.trim()}:${email}`;
      const greeting = rec.name?.trim() || 'Quý khách';
      const ctaUrl = `${storefrontBase}/thanh-toan?voucher=${encodeURIComponent(input.code)}`;
      const dispatchRes = await this.notificationService.sendMarketingEmail(
        {
          eventId,
          recipientEmail: email,
          recipientName: rec.name ?? null,
          eyebrow: 'TryVibe Fashion Store · Ưu đãi & Mã khuyến mãi',
          title: input.name,
          lead: `Xin chào ${greeting}, TryVibe Fashion Store trân trọng gửi tặng bạn chương trình ưu đãi "${input.name}".`,
          bodyHtml,
          text: [
            `Xin chào ${greeting},`,
            `Chương trình khuyến mãi: ${input.name}`,
            `Mã ưu đãi: ${input.code} — ${input.discountLabelVi}`,
            `Điều kiện: ${minOrderVi} (${tierDisplayVi})`,
            ...(endsVi ? [`Hạn dùng: ${endsVi}`] : []),
            `Áp dụng ngay tại: ${ctaUrl}`,
          ].join('\n'),
          subject: `[TryVibe Fashion Store] Ưu đãi ${input.name} — Mã ${input.code} (${input.discountLabelVi})`,
          templateCode: 'PROMOTION_BROADCAST_VI',
          ctaUrl,
          ctaLabel: 'Áp dụng Mã Ưu đãi Ngay',
          payload: {
            promotionId: input.promotionId,
            code: input.code,
            discountLabelVi: input.discountLabelVi,
            minLoyaltyTier,
          },
        },
        correlationId,
        traceparent,
      );

      if (dispatchRes.emailStatus === 'SENT') {
        sentCount += 1;
      } else {
        suppressedCount += 1;
      }
    }

    return {
      promotionId: input.promotionId,
      totalTargeted: eligibleTargeted,
      sentCount,
      suppressedCount,
      scheduledQuietCount,
    };
  }

  public async getCampaignMarketingStats(campaignId: string): Promise<{
    campaignId: string;
    broadcasts: {
      totalCount: number;
      totalTargeted: number;
      sentCount: number;
      suppressedCount: number;
      scheduledQuietCount: number;
      items: MarketingBroadcastViewDto[];
    };
    automations: {
      totalEnrollments: number;
      scheduledCount: number;
      sentCount: number;
      convertedCount: number;
      suppressedCount: number;
      failedCount: number;
    };
  }> {
    if (!isValidUuid(campaignId)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'campaignId must be a valid UUID.',
      });
    }
    const cleanId = campaignId.trim();
    const [broadcastItems, autoStatsRes] = await Promise.all([
      this.listBroadcasts({ campaignId: cleanId }),
      this.db.query<{
        total_cnt: number | string;
        scheduled_cnt: number | string;
        sent_cnt: number | string;
        converted_cnt: number | string;
        suppressed_cnt: number | string;
        failed_cnt: number | string;
      }>(
        `SELECT
           COUNT(*)::int AS total_cnt,
           COUNT(*) FILTER (WHERE status = 'SCHEDULED')::int AS scheduled_cnt,
           COUNT(*) FILTER (WHERE status = 'SENT')::int AS sent_cnt,
           COUNT(*) FILTER (WHERE status = 'CONVERTED')::int AS converted_cnt,
           COUNT(*) FILTER (WHERE status = 'SUPPRESSED')::int AS suppressed_cnt,
           COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_cnt
         FROM automation_enrollments
         WHERE campaign_id = $1::uuid`,
        [cleanId],
      ),
    ]);

    const autoRow = autoStatsRes.rows[0];
    return {
      campaignId: cleanId,
      broadcasts: {
        totalCount: broadcastItems.length,
        totalTargeted: broadcastItems.reduce((s, b) => s + b.totalTargeted, 0),
        sentCount: broadcastItems.reduce((s, b) => s + b.sentCount, 0),
        suppressedCount: broadcastItems.reduce((s, b) => s + b.suppressedCount, 0),
        scheduledQuietCount: broadcastItems.reduce((s, b) => s + b.scheduledQuietCount, 0),
        items: broadcastItems,
      },
      automations: {
        totalEnrollments: Number(autoRow?.total_cnt ?? 0),
        scheduledCount: Number(autoRow?.scheduled_cnt ?? 0),
        sentCount: Number(autoRow?.sent_cnt ?? 0),
        convertedCount: Number(autoRow?.converted_cnt ?? 0),
        suppressedCount: Number(autoRow?.suppressed_cnt ?? 0),
        failedCount: Number(autoRow?.failed_cnt ?? 0),
      },
    };
  }

  private mapBroadcastRow(row: BroadcastRow): MarketingBroadcastViewDto {
    const sentCount = Number(row.sent_count ?? 0);
    const suppressedCount = Number(row.suppressed_count ?? 0);
    return {
      id: row.id,
      campaignId: row.campaign_id ?? null,
      title: row.title,
      subject: row.subject,
      body: row.body_html,
      bodyHtml: row.body_html,
      bodyText: row.body_text ?? null,
      channel: row.channel as BroadcastChannelValue,
      targetRfmSegments: parseStringArray(row.target_rfm_segments_jsonb),
      voucherCode: row.voucher_code ?? null,
      ctaUrl: row.cta_url ?? null,
      ctaLabel: row.cta_label ?? null,
      status: row.status as MarketingBroadcastViewDto['status'],
      scheduledFor: row.scheduled_for ? toIso(row.scheduled_for) : null,
      sentAt: row.sent_at ? toIso(row.sent_at) : null,
      totalTargeted: Number(row.total_targeted ?? 0),
      totalSent: sentCount,
      totalSuppressed: suppressedCount,
      sentCount,
      suppressedCount,
      scheduledQuietCount: Number(row.scheduled_quiet_count ?? 0),
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }
}
