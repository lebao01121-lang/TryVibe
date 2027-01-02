import { Injectable } from '@nestjs/common';
import { NotifyDbService } from '../db/notify-db.service';

export const VIETNAM_UTC_OFFSET_MINUTES = 420; // UTC+7 (Asia/Ho_Chi_Minh, no DST)
export const VIETNAM_UTC_OFFSET_MS = VIETNAM_UTC_OFFSET_MINUTES * 60_000;
export const DEFAULT_MAX_MKT_PER_WEEK = 2;
export const DEFAULT_QUIET_HOURS_START = '22:00';
export const DEFAULT_QUIET_HOURS_END = '08:00';
export const DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const QUIET_HOURS_RESUME_BUFFER_MINUTES = 5; // 08:00 -> 08:05 UTC+7

export type MarketingChannel = 'EMAIL' | 'ZALO_ZNS';

export type MarketingSuppressionReason =
  | 'OPTED_OUT'
  | 'WEEKLY_CAP_REACHED'
  | 'QUIET_HOURS_DEFERRED'
  | 'MISSING_RECIPIENT'
  | 'FLOW_DISABLED';

export interface CustomerChannelPreferencesRecord {
  userId: string;
  email: string | null;
  phone: string | null;
  marketingEmailOptIn: boolean;
  marketingZnsOptIn: boolean;
  maxMktPerWeek: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone: string;
  updatedAt: string;
}

export interface PolicyEvaluationInput {
  userId?: string | null;
  recipientEmail?: string | null;
  recipientPhone?: string | null;
  channel: MarketingChannel;
  now?: Date;
  bypassQuietHours?: boolean;
}

export interface PolicyEvaluationResult {
  decision: 'ALLOW' | 'SUPPRESS' | 'RESCHEDULE';
  suppressionReason?: MarketingSuppressionReason;
  rescheduledFor?: Date;
  sentInLast7Days: number;
  maxMktPerWeek: number;
  preferences: CustomerChannelPreferencesRecord;
}

interface PrefsRow {
  user_id: string;
  email: string | null;
  phone: string | null;
  marketing_email_opt_in: boolean;
  marketing_zns_opt_in: boolean;
  max_mkt_per_week: number | string;
  quiet_hours_start: string;
  quiet_hours_end: string;
  timezone: string;
  updated_at: Date | string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseTimeHhMm(
  raw: string | number | null | undefined,
  fallbackMin: number,
): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 23) {
    return raw * 60;
  }
  if (!raw || typeof raw !== 'string') {
    return fallbackMin;
  }
  const trimmed = raw.trim();
  if (/^\d{1,2}$/.test(trimmed)) {
    const h = Number.parseInt(trimmed, 10);
    if (Number.isInteger(h) && h >= 0 && h <= 23) {
      return h * 60;
    }
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    return fallbackMin;
  }
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return fallbackMin;
  }
  return hours * 60 + minutes;
}

export function normalizeQuietTimeInput(
  raw: string | number | undefined,
  fallback: string,
): string {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const h = Math.min(23, Math.max(0, Math.trunc(raw)));
    return `${String(h).padStart(2, '0')}:00`;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{1,2}$/.test(trimmed)) {
      const h = Math.min(23, Math.max(0, Number.parseInt(trimmed, 10)));
      return `${String(h).padStart(2, '0')}:00`;
    }
    const m = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
    if (m) {
      const h = Math.min(23, Math.max(0, Number.parseInt(m[1], 10)));
      const min = Math.min(59, Math.max(0, Number.parseInt(m[2], 10)));
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    }
  }
  return fallback;
}

export interface QuietHoursEvaluation {
  inQuietHours: boolean;
  nextAllowedAt: Date;
  vietnamLocalTime: string;
}

/**
 * Evaluates Vietnam Quiet Hours (`22:00 – 08:00` UTC+7 by default).
 * If `targetDate` falls inside `[quietHoursStart, quietHoursEnd)` in UTC+7,
 * returns `inQuietHours: true` and `nextAllowedAt` set to `08:05` UTC+7
 * (i.e. `quietHoursEnd + 5m`) on the appropriate Vietnam morning.
 */
export function evaluateVietnamQuietHours(
  targetDate: Date,
  quietHoursStart: string = DEFAULT_QUIET_HOURS_START,
  quietHoursEnd: string = DEFAULT_QUIET_HOURS_END,
): QuietHoursEvaluation {
  const startMin = parseTimeHhMm(quietHoursStart, 22 * 60);
  const endMin = parseTimeHhMm(quietHoursEnd, 8 * 60);

  const vnMs = targetDate.getTime() + VIETNAM_UTC_OFFSET_MS;
  const vnClock = new Date(vnMs);
  const year = vnClock.getUTCFullYear();
  const month = vnClock.getUTCMonth();
  const day = vnClock.getUTCDate();
  const hour = vnClock.getUTCHours();
  const minute = vnClock.getUTCMinutes();
  const currentMin = hour * 60 + minute;

  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const vietnamLocalTime = `${year}-${pad2(month + 1)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00+07:00`;

  if (startMin === endMin) {
    return {
      inQuietHours: false,
      nextAllowedAt: targetDate,
      vietnamLocalTime,
    };
  }

  const resumeMin = endMin + QUIET_HOURS_RESUME_BUFFER_MINUTES;
  const resumeHour = Math.floor(resumeMin / 60) % 24;
  const resumeMinute = resumeMin % 60;
  const resumeExtraDay = Math.floor(resumeMin / (24 * 60));

  if (startMin > endMin) {
    // Overnight window, e.g. [22:00, 08:00)
    const inQuietHours = currentMin >= startMin || currentMin < endMin;
    if (!inQuietHours) {
      return { inQuietHours: false, nextAllowedAt: targetDate, vietnamLocalTime };
    }
    const dayOffset = (currentMin >= startMin ? 1 : 0) + resumeExtraDay;
    const nextVnUtcMs = Date.UTC(year, month, day + dayOffset, resumeHour, resumeMinute, 0, 0);
    return {
      inQuietHours: true,
      nextAllowedAt: new Date(nextVnUtcMs - VIETNAM_UTC_OFFSET_MS),
      vietnamLocalTime,
    };
  }

  // Same-day window, e.g. [12:00, 14:00)
  const inQuietHours = currentMin >= startMin && currentMin < endMin;
  if (!inQuietHours) {
    return { inQuietHours: false, nextAllowedAt: targetDate, vietnamLocalTime };
  }
  const nextVnUtcMs = Date.UTC(year, month, day + resumeExtraDay, resumeHour, resumeMinute, 0, 0);
  return {
    inQuietHours: true,
    nextAllowedAt: new Date(nextVnUtcMs - VIETNAM_UTC_OFFSET_MS),
    vietnamLocalTime,
  };
}

function mapPrefsRow(row: PrefsRow): CustomerChannelPreferencesRecord {
  const updated =
    row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at);
  return {
    userId: row.user_id,
    email: row.email ?? null,
    phone: row.phone ?? null,
    marketingEmailOptIn: Boolean(row.marketing_email_opt_in),
    marketingZnsOptIn: Boolean(row.marketing_zns_opt_in),
    maxMktPerWeek: Math.max(0, Number(row.max_mkt_per_week ?? DEFAULT_MAX_MKT_PER_WEEK)),
    quietHoursStart: row.quiet_hours_start || DEFAULT_QUIET_HOURS_START,
    quietHoursEnd: row.quiet_hours_end || DEFAULT_QUIET_HOURS_END,
    timezone: row.timezone || DEFAULT_TIMEZONE,
    updatedAt: updated,
  };
}

function buildDefaultPreferences(
  userId?: string | null,
  email?: string | null,
  phone?: string | null,
): CustomerChannelPreferencesRecord {
  return {
    userId: userId ?? '00000000-0000-0000-0000-000000000000',
    email: email ?? null,
    phone: phone ?? null,
    marketingEmailOptIn: true,
    marketingZnsOptIn: false,
    maxMktPerWeek: DEFAULT_MAX_MKT_PER_WEEK,
    quietHoursStart: DEFAULT_QUIET_HOURS_START,
    quietHoursEnd: DEFAULT_QUIET_HOURS_END,
    timezone: DEFAULT_TIMEZONE,
    updatedAt: new Date().toISOString(),
  };
}

@Injectable()
export class MarketingPolicyGuard {
  constructor(private readonly db: NotifyDbService) {}

  public async getPreferences(
    userId?: string | null,
    email?: string | null,
    phone?: string | null,
  ): Promise<CustomerChannelPreferencesRecord> {
    const cleanUserId = userId?.trim() || null;
    const cleanEmail = email?.trim().toLowerCase() || null;

    if (cleanUserId && UUID_REGEX.test(cleanUserId)) {
      const res = await this.db.query<PrefsRow>(
        `SELECT user_id, email, phone, marketing_email_opt_in, marketing_zns_opt_in,
                max_mkt_per_week, quiet_hours_start, quiet_hours_end, timezone, updated_at
         FROM customer_channel_preferences
         WHERE user_id = $1::uuid
         LIMIT 1`,
        [cleanUserId],
      );
      if (res.rows[0]) {
        return mapPrefsRow(res.rows[0]);
      }
    }

    if (cleanEmail) {
      const res = await this.db.query<PrefsRow>(
        `SELECT user_id, email, phone, marketing_email_opt_in, marketing_zns_opt_in,
                max_mkt_per_week, quiet_hours_start, quiet_hours_end, timezone, updated_at
         FROM customer_channel_preferences
         WHERE LOWER(email) = $1
         ORDER BY updated_at DESC
         LIMIT 1`,
        [cleanEmail],
      );
      if (res.rows[0]) {
        return mapPrefsRow(res.rows[0]);
      }
    }

    return buildDefaultPreferences(cleanUserId, cleanEmail, phone ?? null);
  }

  public async upsertPreferences(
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
    const existing = await this.getPreferences(userId, input.email, input.phone);
    const nextEmail =
      input.email !== undefined
        ? input.email
          ? input.email.trim().toLowerCase()
          : null
        : existing.email;
    const nextPhone =
      input.phone !== undefined ? (input.phone ? input.phone.trim() : null) : existing.phone;
    const nextEmailOptIn =
      input.marketingEmailOptIn !== undefined
        ? Boolean(input.marketingEmailOptIn)
        : existing.marketingEmailOptIn;
    const nextZnsOptIn =
      input.marketingZnsOptIn !== undefined
        ? Boolean(input.marketingZnsOptIn)
        : existing.marketingZnsOptIn;
    const nextMaxPerWeek =
      input.maxMktPerWeek !== undefined
        ? Math.min(20, Math.max(0, Math.trunc(input.maxMktPerWeek)))
        : existing.maxMktPerWeek;
    const nextQuietStart = normalizeQuietTimeInput(
      input.quietHoursStart,
      existing.quietHoursStart || DEFAULT_QUIET_HOURS_START,
    );
    const nextQuietEnd = normalizeQuietTimeInput(
      input.quietHoursEnd,
      existing.quietHoursEnd || DEFAULT_QUIET_HOURS_END,
    );
    const nextTimezone = input.timezone?.trim() || existing.timezone || DEFAULT_TIMEZONE;

    const res = await this.db.query<PrefsRow>(
      `INSERT INTO customer_channel_preferences (
         user_id, email, phone, marketing_email_opt_in, marketing_zns_opt_in,
         max_mkt_per_week, quiet_hours_start, quiet_hours_end, timezone, updated_at, created_at
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         email = COALESCE(EXCLUDED.email, customer_channel_preferences.email),
         phone = COALESCE(EXCLUDED.phone, customer_channel_preferences.phone),
         marketing_email_opt_in = EXCLUDED.marketing_email_opt_in,
         marketing_zns_opt_in = EXCLUDED.marketing_zns_opt_in,
         max_mkt_per_week = EXCLUDED.max_mkt_per_week,
         quiet_hours_start = EXCLUDED.quiet_hours_start,
         quiet_hours_end = EXCLUDED.quiet_hours_end,
         timezone = EXCLUDED.timezone,
         updated_at = NOW()
       RETURNING user_id, email, phone, marketing_email_opt_in, marketing_zns_opt_in,
                 max_mkt_per_week, quiet_hours_start, quiet_hours_end, timezone, updated_at`,
      [
        userId,
        nextEmail,
        nextPhone,
        nextEmailOptIn,
        nextZnsOptIn,
        nextMaxPerWeek,
        nextQuietStart,
        nextQuietEnd,
        nextTimezone,
      ],
    );

    return mapPrefsRow(res.rows[0]);
  }

  public async countSentInLast7Days(params: {
    userId?: string | null;
    recipientEmail?: string | null;
    recipientPhone?: string | null;
    now: Date;
  }): Promise<number> {
    const windowStartIso = new Date(params.now.getTime() - 7 * 86_400_000).toISOString();
    const windowEndIso = params.now.toISOString();
    const cleanUserId =
      params.userId && UUID_REGEX.test(params.userId.trim()) ? params.userId.trim() : null;
    const cleanEmail = params.recipientEmail?.trim().toLowerCase() || null;
    const cleanPhone = params.recipientPhone?.trim() || null;

    if (!cleanUserId && !cleanEmail && !cleanPhone) {
      return 0;
    }

    const clauses: string[] = [];
    const values: unknown[] = [windowStartIso, windowEndIso];

    if (cleanUserId) {
      values.push(cleanUserId);
      clauses.push(`user_id = $${values.length}::uuid`);
    }
    if (cleanEmail) {
      values.push(cleanEmail);
      clauses.push(`LOWER(recipient_email) = $${values.length}`);
    }
    if (cleanPhone) {
      values.push(cleanPhone);
      clauses.push(`recipient_phone = $${values.length}`);
    }

    const enrollmentRes = await this.db.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::int AS cnt
       FROM automation_enrollments
       WHERE status IN ('SENT', 'CONVERTED')
         AND sent_at IS NOT NULL
         AND sent_at >= $1::timestamptz
         AND sent_at <= $2::timestamptz
         AND (${clauses.join(' OR ')})`,
      values,
    );

    let broadcastCount = 0;
    const recipientTargets = [cleanEmail, cleanPhone].filter((v): v is string => Boolean(v));
    if (recipientTargets.length > 0) {
      const bcastRes = await this.db.query<{ cnt: number | string }>(
        `SELECT COUNT(*)::int AS cnt
         FROM notification_logs
         WHERE template_code LIKE 'MKT_BROADCAST%'
           AND status IN ('SENT', 'LOCAL_SANDBOX')
           AND sent_at >= $1::timestamptz
           AND sent_at <= $2::timestamptz
           AND LOWER(recipient) = ANY($3::text[])`,
        [windowStartIso, windowEndIso, recipientTargets.map((t) => t.toLowerCase())],
      );
      broadcastCount = Number(bcastRes.rows[0]?.cnt ?? 0);
    }

    return Number(enrollmentRes.rows[0]?.cnt ?? 0) + broadcastCount;
  }

  /**
   * Enforces the 3 mandatory marketing guardrails before every dispatch:
   * 1) Channel opt-in (`marketing_email_opt_in` / `marketing_zns_opt_in`) -> SUPPRESS (`OPTED_OUT`)
   * 2) Weekly frequency cap (`sentInLast7Days < max_mkt_per_week`, default 2) -> SUPPRESS (`WEEKLY_CAP_REACHED`)
   * 3) Vietnam Quiet Hours (`22:00 – 08:00` UTC+7) -> RESCHEDULE to `08:05` UTC+7 (`QUIET_HOURS_DEFERRED`)
   */
  public async evaluateSendPolicy(
    input: PolicyEvaluationInput,
  ): Promise<PolicyEvaluationResult> {
    const now = input.now ?? new Date();
    const preferences = await this.getPreferences(
      input.userId,
      input.recipientEmail,
      input.recipientPhone,
    );

    const effectiveEmail = input.recipientEmail?.trim() || preferences.email;
    const effectivePhone = input.recipientPhone?.trim() || preferences.phone;

    if (input.channel === 'EMAIL' && !effectiveEmail) {
      return {
        decision: 'SUPPRESS',
        suppressionReason: 'MISSING_RECIPIENT',
        sentInLast7Days: 0,
        maxMktPerWeek: preferences.maxMktPerWeek,
        preferences,
      };
    }

    if (input.channel === 'ZALO_ZNS' && !effectivePhone) {
      return {
        decision: 'SUPPRESS',
        suppressionReason: 'MISSING_RECIPIENT',
        sentInLast7Days: 0,
        maxMktPerWeek: preferences.maxMktPerWeek,
        preferences,
      };
    }

    // 1) Opt-in check
    if (input.channel === 'EMAIL' && !preferences.marketingEmailOptIn) {
      return {
        decision: 'SUPPRESS',
        suppressionReason: 'OPTED_OUT',
        sentInLast7Days: 0,
        maxMktPerWeek: preferences.maxMktPerWeek,
        preferences,
      };
    }
    if (input.channel === 'ZALO_ZNS' && !preferences.marketingZnsOptIn) {
      return {
        decision: 'SUPPRESS',
        suppressionReason: 'OPTED_OUT',
        sentInLast7Days: 0,
        maxMktPerWeek: preferences.maxMktPerWeek,
        preferences,
      };
    }

    // 2) Weekly frequency cap check
    const sentInLast7Days = await this.countSentInLast7Days({
      userId: input.userId,
      recipientEmail: effectiveEmail,
      recipientPhone: effectivePhone,
      now,
    });
    if (sentInLast7Days >= preferences.maxMktPerWeek) {
      return {
        decision: 'SUPPRESS',
        suppressionReason: 'WEEKLY_CAP_REACHED',
        sentInLast7Days,
        maxMktPerWeek: preferences.maxMktPerWeek,
        preferences,
      };
    }

    // 3) Vietnam Quiet Hours check (22:00 – 08:00 UTC+7 -> reschedule to 08:05 UTC+7)
    if (!input.bypassQuietHours) {
      const quiet = evaluateVietnamQuietHours(
        now,
        preferences.quietHoursStart,
        preferences.quietHoursEnd,
      );
      if (quiet.inQuietHours) {
        return {
          decision: 'RESCHEDULE',
          suppressionReason: 'QUIET_HOURS_DEFERRED',
          rescheduledFor: quiet.nextAllowedAt,
          sentInLast7Days,
          maxMktPerWeek: preferences.maxMktPerWeek,
          preferences,
        };
      }
    }

    return {
      decision: 'ALLOW',
      sentInLast7Days,
      maxMktPerWeek: preferences.maxMktPerWeek,
      preferences,
    };
  }
}
