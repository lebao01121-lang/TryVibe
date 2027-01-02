import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  computeYaMeVipDiscountPct,
  normalizeLoyaltyTier,
  resolveYaMeRolling12mTier,
  RfmSegment,
  Role,
  type RfmSegment as RfmSegmentValue,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { AUTH_CONFIG_TOKEN, SERVICE_NAME, type AuthCustomerConfig } from '../config/env';
import { DatabaseService } from '../infra/database.service';
import { AuthRedisService } from '../infra/redis.service';

export type { RfmSegmentValue };

export const ALL_RFM_SEGMENTS: readonly RfmSegmentValue[] = [
  RfmSegment.CHAMPIONS,
  RfmSegment.LOYAL,
  RfmSegment.POTENTIAL,
  RfmSegment.AT_RISK,
  RfmSegment.HIBERNATING,
  RfmSegment.NEW_VIP,
] as const;

export interface RfmOrderMetricInput {
  userId: string;
  orderCount: number;
  totalSpendVnd: number;
  rolling12mSpendVnd?: number;
  lastOrderAt?: string | Date | null;
  recencyDays?: number;
}

export interface CustomerRfmSnapshotView {
  userId: string;
  email?: string;
  phone?: string | null;
  fullName?: string;
  loyaltyTier?: string;
  recencyDays: number;
  frequencyCount: number;
  monetaryVnd: number;
  rScore: number;
  fScore: number;
  mScore: number;
  rfmScore: string;
  segment: RfmSegmentValue;
  rfmSegment: RfmSegmentValue;
  lastOrderAt: string | null;
  computedAt: string;
}

export interface RfmSegmentSummaryBucket {
  segment: RfmSegmentValue;
  customerCount: number;
  totalMonetaryVnd: number;
  revenueSharePct: number;
  avgRecencyDays: number;
  avgFrequency: number;
}

export interface RfmSegmentsOverview {
  totalCustomers: number;
  totalMonetaryVnd: number;
  computedAt: string | null;
  summary: RfmSegmentSummaryBucket[];
  items: CustomerRfmSnapshotView[];
}

export function computeRfmScores(params: {
  recencyDays: number;
  frequencyCount: number;
  monetaryVnd: number;
}): { rScore: number; fScore: number; mScore: number } {
  const recency = Math.max(0, Math.round(params.recencyDays));
  const freq = Math.max(0, Math.trunc(params.frequencyCount));
  const monetary = Math.max(0, Math.round(params.monetaryVnd));

  const rScore =
    recency <= 14 ? 5 : recency <= 30 ? 4 : recency <= 60 ? 3 : recency <= 120 ? 2 : 1;
  const fScore = freq >= 8 ? 5 : freq >= 5 ? 4 : freq >= 3 ? 3 : freq >= 2 ? 2 : 1;
  const mScore =
    monetary >= 25_000_000
      ? 5
      : monetary >= 12_000_000
        ? 4
        : monetary >= 5_000_000
          ? 3
          : monetary >= 1_500_000
            ? 2
            : 1;

  return { rScore, fScore, mScore };
}

export function classifyRfmSegment(scores: {
  rScore: number;
  fScore: number;
  mScore: number;
}): RfmSegmentValue {
  const { rScore, fScore, mScore } = scores;

  // High-value recent newcomers (1–2 orders, high spend >= 12M VND)
  if (rScore >= 4 && fScore <= 2 && mScore >= 4) {
    return 'NEW_VIP';
  }
  // Best overall customers: recent, frequent, high spend
  if (rScore >= 4 && fScore >= 4 && mScore >= 4) {
    return 'CHAMPIONS';
  }
  // Consistent repeat shoppers
  if (rScore >= 3 && fScore >= 3 && mScore >= 3) {
    return 'LOYAL';
  }
  // Previously active or high-spend customers drifting away (61-120 days silent)
  if (rScore === 2 && (fScore >= 2 || mScore >= 3)) {
    return 'AT_RISK';
  }
  // Inactive > 120 days (or zero orders)
  if (rScore <= 1) {
    return 'HIBERNATING';
  }
  // Growing / moderate buyers with upsell potential
  return 'POTENTIAL';
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

@Injectable()
export class RfmSegmentationService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:rfm`);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly db: DatabaseService,
    @Optional() private readonly redis?: AuthRedisService,
  ) {}

  onModuleInit(): void {
    if (this.config.nodeEnv === 'test') {
      return;
    }
    const intervalMs = this.config.crm?.rfmRecomputeIntervalMs ?? 6 * 60 * 60 * 1000;
    this.timer = setInterval(() => {
      void this.recomputeRfmSegments().catch((error: unknown) => {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Periodic in-process RFM recompute encountered an error (non-fatal)',
        );
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopTimer();
  }

  onModuleDestroy(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async fetchMetricsFromOrderRma(): Promise<RfmOrderMetricInput[]> {
    const baseUrl = this.config.upstreams?.orderRmaServiceUrl ?? 'http://127.0.0.1:4006';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    try {
      const response = await fetch(`${baseUrl}/v1/orders/internal/rfm-metrics`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': this.config.security.internalServiceSecret,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger.warn(
          { status: response.status, baseUrl },
          'order-rma RFM metrics endpoint returned non-OK; skipping remote pull',
        );
        return [];
      }
      const raw = (await response.json()) as {
        data?: { items?: RfmOrderMetricInput[] } | RfmOrderMetricInput[];
        items?: RfmOrderMetricInput[];
      };
      const payload = raw.data ?? raw;
      if (Array.isArray(payload)) {
        return payload;
      }
      if (payload && typeof payload === 'object' && Array.isArray(payload.items)) {
        return payload.items;
      }
      return [];
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Unable to reach order-rma for RFM metrics (non-fatal)',
      );
      return [];
    } finally {
      clearTimeout(timeout);
    }
  }

  async recomputeRfmSegments(options: {
    metrics?: RfmOrderMetricInput[];
    includeAllCustomers?: boolean;
    now?: Date;
  } = {}): Promise<{
    processedCount: number;
    computedAt: string;
    segmentCounts: Record<RfmSegmentValue, number>;
    items: CustomerRfmSnapshotView[];
  }> {
    if (this.running) {
      const existing = await this.listRfmSegments();
      const segmentCounts = ALL_RFM_SEGMENTS.reduce(
        (acc, seg) => ({ ...acc, [seg]: 0 }),
        {} as Record<RfmSegmentValue, number>,
      );
      for (const b of existing.summary) {
        segmentCounts[b.segment] = b.customerCount;
      }
      return {
        processedCount: existing.totalCustomers,
        computedAt: existing.computedAt ?? new Date().toISOString(),
        segmentCounts,
        items: existing.items,
      };
    }

    this.running = true;
    try {
      const now = options.now ?? new Date();
      const computedAtIso = now.toISOString();
      const providedMetrics =
        options.metrics !== undefined ? options.metrics : await this.fetchMetricsFromOrderRma();

      const metricByUserId = new Map<string, RfmOrderMetricInput>();
      for (const m of providedMetrics) {
        if (m && typeof m.userId === 'string' && m.userId.trim().length > 0) {
          metricByUserId.set(m.userId.trim(), m);
        }
      }

      // Resolve valid customer user IDs present in auth_db
      const metricUserIds = Array.from(metricByUserId.keys());
      const existingUsersRes =
        options.includeAllCustomers !== false
          ? await this.db.query<{
              id: string;
              email: string;
              phone: string | null;
              full_name: string;
              loyalty_tier: string;
            }>(
              `SELECT u.id, u.email, u.phone, u.full_name, u.loyalty_tier
               FROM users u
               WHERE EXISTS (
                 SELECT 1 FROM user_roles ur
                 INNER JOIN roles r ON r.id = ur.role_id
                 WHERE ur.user_id = u.id AND r.code = $1
               )
               OR u.id = ANY($2::uuid[])`,
              [Role.CUSTOMER, metricUserIds],
            )
          : await this.db.query<{
              id: string;
              email: string;
              phone: string | null;
              full_name: string;
              loyalty_tier: string;
            }>(
              `SELECT u.id, u.email, u.phone, u.full_name, u.loyalty_tier
               FROM users u
               WHERE u.id = ANY($1::uuid[])`,
              [metricUserIds],
            );

      const segmentCounts = ALL_RFM_SEGMENTS.reduce(
        (acc, seg) => ({ ...acc, [seg]: 0 }),
        {} as Record<RfmSegmentValue, number>,
      );

      const results: CustomerRfmSnapshotView[] = [];
      const tierChangedUserIds: string[] = [];

      await this.db.transaction(async (tx) => {
        for (const u of existingUsersRes.rows) {
          const metric = metricByUserId.get(u.id);
          const frequencyCount = Math.max(0, Math.trunc(Number(metric?.orderCount ?? 0)));
          const monetaryVnd = Math.max(0, Math.round(Number(metric?.totalSpendVnd ?? 0)));
          const lastOrderDate = metric?.lastOrderAt ? new Date(metric.lastOrderAt) : null;
          const validLastOrder =
            lastOrderDate && !Number.isNaN(lastOrderDate.getTime()) ? lastOrderDate : null;

          let recencyDays = 999;
          if (metric?.recencyDays !== undefined && Number.isFinite(metric.recencyDays)) {
            recencyDays = Math.max(0, Math.round(metric.recencyDays));
          } else if (validLastOrder) {
            recencyDays = Math.max(
              0,
              Math.floor((now.getTime() - validLastOrder.getTime()) / (24 * 60 * 60 * 1000)),
            );
          }

          const rolling12mSpendVnd =
            metric?.rolling12mSpendVnd !== undefined && Number.isFinite(metric.rolling12mSpendVnd)
              ? Math.max(0, Math.round(metric.rolling12mSpendVnd))
              : recencyDays <= 365
                ? monetaryVnd
                : 0;
          const resolvedRollingTier =
            frequencyCount === 0 && monetaryVnd === 0
              ? normalizeLoyaltyTier(u.loyalty_tier)
              : resolveYaMeRolling12mTier(rolling12mSpendVnd);
          const resolvedVipPct = computeYaMeVipDiscountPct(monetaryVnd);

          if (metric !== undefined) {
            await tx.query(
              `INSERT INTO loyalty_wallets (
                 user_id, available_points, pending_points, lifetime_earned_points,
                 lifetime_spent_points, lifetime_spend_vnd, rolling_12m_spend_vnd,
                 vip_discount_pct, current_tier, tier_updated_at
               ) VALUES ($1, 0, 0, 0, 0, $2, $3, $4, $5, NOW())
               ON CONFLICT (user_id) DO UPDATE
               SET lifetime_spend_vnd = GREATEST(loyalty_wallets.lifetime_spend_vnd, EXCLUDED.lifetime_spend_vnd),
                   rolling_12m_spend_vnd = EXCLUDED.rolling_12m_spend_vnd,
                   vip_discount_pct = GREATEST(loyalty_wallets.vip_discount_pct, EXCLUDED.vip_discount_pct),
                   current_tier = CASE WHEN loyalty_wallets.current_tier = 'DIAMOND' AND $6 = 0 THEN loyalty_wallets.current_tier ELSE EXCLUDED.current_tier END,
                   updated_at = NOW()`,
              [u.id, monetaryVnd, rolling12mSpendVnd, resolvedVipPct, resolvedRollingTier, frequencyCount],
            );
            if (frequencyCount > 0 && resolvedRollingTier !== normalizeLoyaltyTier(u.loyalty_tier)) {
              await tx.query(`UPDATE users SET loyalty_tier = $2, updated_at = NOW() WHERE id = $1`, [
                u.id,
                resolvedRollingTier,
              ]);
              u.loyalty_tier = resolvedRollingTier;
              tierChangedUserIds.push(u.id);
            }
          }

          const scores = computeRfmScores({ recencyDays, frequencyCount, monetaryVnd });
          const rfmSegment = classifyRfmSegment(scores);
          segmentCounts[rfmSegment] += 1;

          await tx.query(
            `INSERT INTO customer_rfm_snapshots (
               user_id, recency_days, frequency_count, monetary_vnd,
               r_score, f_score, m_score, rfm_segment, last_order_at, computed_at
             ) VALUES (
               $1, $2, $3, $4,
               $5, $6, $7, $8, $9::timestamptz, $10::timestamptz
             )
             ON CONFLICT (user_id) DO UPDATE
             SET recency_days = EXCLUDED.recency_days,
                 frequency_count = EXCLUDED.frequency_count,
                 monetary_vnd = EXCLUDED.monetary_vnd,
                 r_score = EXCLUDED.r_score,
                 f_score = EXCLUDED.f_score,
                 m_score = EXCLUDED.m_score,
                 rfm_segment = EXCLUDED.rfm_segment,
                 last_order_at = EXCLUDED.last_order_at,
                 computed_at = EXCLUDED.computed_at`,
            [
              u.id,
              recencyDays,
              frequencyCount,
              monetaryVnd,
              scores.rScore,
              scores.fScore,
              scores.mScore,
              rfmSegment,
              validLastOrder ? validLastOrder.toISOString() : null,
              computedAtIso,
            ],
          );

          results.push({
            userId: u.id,
            email: u.email,
            phone: u.phone ?? null,
            fullName: u.full_name,
            loyaltyTier: u.loyalty_tier,
            recencyDays,
            frequencyCount,
            monetaryVnd,
            rScore: scores.rScore,
            fScore: scores.fScore,
            mScore: scores.mScore,
            rfmScore: `${scores.rScore}${scores.fScore}${scores.mScore}`,
            segment: rfmSegment,
            rfmSegment,
            lastOrderAt: validLastOrder ? validLastOrder.toISOString() : null,
            computedAt: computedAtIso,
          });
        }
      });

      if (tierChangedUserIds.length > 0 && this.redis) {
        await Promise.all(tierChangedUserIds.map((id) => this.redis!.flushUserProfileCache(id)));
      }

      return {
        processedCount: results.length,
        computedAt: computedAtIso,
        segmentCounts,
        items: results,
      };
    } finally {
      this.running = false;
    }
  }

  async listRfmSegments(options: {
    segment?: string;
    limit?: number;
  } = {}): Promise<RfmSegmentsOverview> {
    const normalizedSegment = options.segment?.trim().toUpperCase();
    const filterSegment =
      normalizedSegment &&
      ALL_RFM_SEGMENTS.includes(normalizedSegment as RfmSegmentValue)
        ? (normalizedSegment as RfmSegmentValue)
        : null;
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 200)));

    const [aggRes, rowsRes] = await Promise.all([
      this.db.query<{
        rfm_segment: RfmSegmentValue;
        customer_count: string | number;
        total_monetary_vnd: string | number;
        avg_recency_days: string | number;
        avg_frequency: string | number;
        latest_computed_at: Date | string | null;
      }>(
        `SELECT rfm_segment,
                COUNT(*)::int AS customer_count,
                COALESCE(SUM(monetary_vnd), 0)::bigint AS total_monetary_vnd,
                COALESCE(AVG(recency_days), 0) AS avg_recency_days,
                COALESCE(AVG(frequency_count), 0) AS avg_frequency,
                MAX(computed_at) AS latest_computed_at
         FROM customer_rfm_snapshots
         GROUP BY rfm_segment`,
      ),
      this.db.query<{
        user_id: string;
        email: string;
        phone: string | null;
        full_name: string;
        loyalty_tier: string;
        recency_days: number | string;
        frequency_count: number | string;
        monetary_vnd: number | string;
        r_score: number | string;
        f_score: number | string;
        m_score: number | string;
        rfm_segment: RfmSegmentValue;
        last_order_at: Date | string | null;
        computed_at: Date | string;
      }>(
        filterSegment
          ? `SELECT s.*, u.email, u.phone, u.full_name, u.loyalty_tier
             FROM customer_rfm_snapshots s
             INNER JOIN users u ON u.id = s.user_id
             WHERE s.rfm_segment = $1
             ORDER BY s.monetary_vnd DESC, s.recency_days ASC
             LIMIT $2`
          : `SELECT s.*, u.email, u.phone, u.full_name, u.loyalty_tier
             FROM customer_rfm_snapshots s
             INNER JOIN users u ON u.id = s.user_id
             ORDER BY s.monetary_vnd DESC, s.recency_days ASC
             LIMIT $1`,
        filterSegment ? [filterSegment, limit] : [limit],
      ),
    ]);

    const aggBySeg = new Map(aggRes.rows.map((r) => [r.rfm_segment, r]));
    let totalCustomers = 0;
    let totalMonetaryVnd = 0;
    let latestComputedAt: string | null = null;

    for (const row of aggRes.rows) {
      totalCustomers += Number(row.customer_count ?? 0);
      totalMonetaryVnd += Math.round(Number(row.total_monetary_vnd ?? 0));
      if (row.latest_computed_at) {
        const iso = toIso(row.latest_computed_at);
        if (!latestComputedAt || iso > latestComputedAt) {
          latestComputedAt = iso;
        }
      }
    }

    const summary: RfmSegmentSummaryBucket[] = ALL_RFM_SEGMENTS.map((segment) => {
      const hit = aggBySeg.get(segment);
      const count = Number(hit?.customer_count ?? 0);
      const monetary = Math.round(Number(hit?.total_monetary_vnd ?? 0));
      const revenueSharePct =
        totalMonetaryVnd > 0
          ? Math.round((monetary / totalMonetaryVnd) * 10000) / 100
          : 0;
      return {
        segment,
        customerCount: count,
        totalMonetaryVnd: monetary,
        revenueSharePct,
        avgRecencyDays: Math.round(Number(hit?.avg_recency_days ?? 0) * 10) / 10,
        avgFrequency: Math.round(Number(hit?.avg_frequency ?? 0) * 10) / 10,
      };
    });

    const items: CustomerRfmSnapshotView[] = rowsRes.rows.map((r) => ({
      userId: r.user_id,
      email: r.email,
      phone: r.phone ?? null,
      fullName: r.full_name,
      loyaltyTier: r.loyalty_tier,
      recencyDays: Number(r.recency_days),
      frequencyCount: Number(r.frequency_count),
      monetaryVnd: Math.round(Number(r.monetary_vnd)),
      rScore: Number(r.r_score),
      fScore: Number(r.f_score),
      mScore: Number(r.m_score),
      rfmScore: `${Number(r.r_score)}${Number(r.f_score)}${Number(r.m_score)}`,
      segment: r.rfm_segment,
      rfmSegment: r.rfm_segment,
      lastOrderAt: r.last_order_at ? toIso(r.last_order_at) : null,
      computedAt: toIso(r.computed_at),
    }));

    return {
      totalCustomers,
      totalMonetaryVnd,
      computedAt: latestComputedAt,
      summary,
      items,
    };
  }
}
