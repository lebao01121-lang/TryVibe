import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  AbuseRestrictionLevel,
  boundedMapSet,
  CustomerLegitimacyVerdict,
  ErpReceiptCrossCheckMatchStatus,
  ReceiptForensicsVerdict,
  type AbuseStrikeSnapshot,
  type ChatAttachmentType,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  type BffConfig,
} from '../config/env';
import { AuditLoggerService } from './audit-logger.service';

export type ChatAbuseAction =
  | 'CREATE_SESSION'
  | 'SEND_MESSAGE'
  | 'UPLOAD_ATTACHMENT'
  | 'REQUEST_HANDOVER';

interface StoredRestrictionRecord {
  strikeCount: number;
  restrictionLevel: AbuseRestrictionLevel;
  cooldownUntil: string;
  reasonCode: string | null;
  expiresAtMs: number;
}

interface FallbackStrikeEntry {
  count: number;
  expiresAtMs: number;
  reasonCode: string | null;
}

export interface RecordAttachmentVerdictOutcomeInput {
  actorKey: string;
  sessionId: string;
  attachmentType?: ChatAttachmentType;
  verdict: ReceiptForensicsVerdict | string;
  matchStatus?: ErpReceiptCrossCheckMatchStatus | string | null;
  reasonCode?: string | null;
  correlationId?: string;
}

export interface RecordLegitimacyAbuseSignalInput {
  actorKey: string;
  sessionId: string;
  verdict: CustomerLegitimacyVerdict | string;
  action?: ChatAbuseAction;
  reasonCode?: string | null;
  correlationId?: string;
}

const ZERO_PENALTY_VERDICTS: ReadonlySet<string> = new Set([
  ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
  ReceiptForensicsVerdict.AMOUNT_MISMATCH,
  ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
  ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
  ReceiptForensicsVerdict.CLEAN,
  ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
]);

const FRAUD_VERDICTS: ReadonlySet<string> = new Set([
  ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
  ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
  ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
]);

const ZERO_PENALTY_LEGITIMACY_VERDICTS: ReadonlySet<string> = new Set([
  CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
  CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
  CustomerLegitimacyVerdict.GENERAL_INQUIRY,
  CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
]);

const PENALIZED_LEGITIMACY_VERDICTS: ReadonlySet<string> = new Set([
  CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
  CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
  CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function isFraudForensicsVerdict(verdict: string | null | undefined): boolean {
  return Boolean(verdict && FRAUD_VERDICTS.has(verdict.trim().toUpperCase()));
}

export function isPenalizedLegitimacyVerdict(verdict: string | null | undefined): boolean {
  return Boolean(verdict && PENALIZED_LEGITIMACY_VERDICTS.has(verdict.trim().toUpperCase()));
}

/**
 * Stage-2 Progressive Abuse Guard for Storefront SafeCSKH Chat.
 * - ZERO-PII: Never stores or logs raw IP addresses, phone numbers, or full bank accounts.
 *   Guest actor keys are strictly derived from `SHA-256(clientIp + '|' + userAgent).slice(0, 24)`.
 * - Atomic Redis operations (`INCRBY` Lua + TTL) with atomic in-memory fallback Maps.
 * - Per-actor async serialization mutex prevents concurrent `Promise.all` bursts from slipping
 *   extra spam uploads into CPU-bound `ai-tryon` forensics once cooldown/lock triggers.
 */
@Injectable()
export class ProgressiveAbuseGuardService {
  private readonly logger = createLogger('bff:progressive-abuse-guard');
  private readonly fallbackStrikes = new Map<string, FallbackStrikeEntry>();
  private readonly fallbackCooldowns = new Map<string, StoredRestrictionRecord>();
  private readonly fallbackLocks = new Map<string, StoredRestrictionRecord>();
  private readonly fallbackSessionLocks = new Map<string, StoredRestrictionRecord>();
  private readonly actorMutexChains = new Map<string, Promise<void>>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Optional()
    @Inject(AuditLoggerService)
    private readonly auditLogger?: AuditLoggerService,
  ) {}

  buildActorKey(params: {
    user: JwtAccessPayload | null;
    clientIp: string;
    userAgent?: string | string[] | null;
  }): string {
    if (params.user?.sub && params.user.sub.trim().length > 0) {
      return `customer:${params.user.sub.trim()}`;
    }
    const rawUa = Array.isArray(params.userAgent)
      ? (params.userAgent[0] ?? '')
      : (params.userAgent ?? '');
    const digest = sha256Hex(`${params.clientIp.trim()}|${rawUa.trim()}`).slice(0, 24);
    return `guest:${digest}`;
  }

  hashActorKey(actorKey: string): string {
    return sha256Hex(actorKey).slice(0, 24);
  }

  /**
   * Serializes concurrent upload evaluations per actor key so a `Promise.all` burst
   * from the same attacker immediately trips cooldown/lock mid-burst BEFORE calling
   * downstream `ai-tryon` forensics for remaining requests in the burst.
   */
  async runSerializedForActor<T>(actorKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.actorMutexChains.get(actorKey) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.then(() => currentGate);
    this.actorMutexChains.set(actorKey, chained);

    await previous;
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.actorMutexChains.get(actorKey) === chained) {
        this.actorMutexChains.delete(actorKey);
      }
    }
  }

  async getSnapshot(actorKey: string, sessionId: string | null): Promise<AbuseStrikeSnapshot> {
    const now = Date.now();
    const [actorLock, sessionLock, cooldown, strikeState] = await Promise.all([
      this.readRestriction(this.lockKey(actorKey), this.fallbackLocks, now),
      sessionId
        ? this.readRestriction(this.sessionLockKey(sessionId), this.fallbackSessionLocks, now)
        : Promise.resolve(null),
      this.readRestriction(this.cooldownKey(actorKey), this.fallbackCooldowns, now),
      this.readStrikeState(this.strikeKey(actorKey), now, actorKey),
    ]);

    const activeLock = actorLock ?? sessionLock;
    if (activeLock) {
      return {
        strikeCount: Math.max(strikeState.count, activeLock.strikeCount),
        restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        cooldownUntil: activeLock.cooldownUntil,
        reasonCode: activeLock.reasonCode,
        remainingUploadsBeforeCooldown: 0,
      };
    }

    if (cooldown) {
      return {
        strikeCount: Math.max(strikeState.count, cooldown.strikeCount),
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        cooldownUntil: cooldown.cooldownUntil,
        reasonCode: cooldown.reasonCode,
        remainingUploadsBeforeCooldown: 0,
      };
    }

    if (strikeState.count >= 1) {
      return {
        strikeCount: strikeState.count,
        restrictionLevel: AbuseRestrictionLevel.WARN,
        cooldownUntil: null,
        reasonCode: strikeState.reasonCode,
        remainingUploadsBeforeCooldown: Math.max(0, 2 - strikeState.count),
      };
    }

    return {
      strikeCount: 0,
      restrictionLevel: AbuseRestrictionLevel.NONE,
      cooldownUntil: null,
      reasonCode: null,
      remainingUploadsBeforeCooldown: 2,
    };
  }

  async assertActorAllowedForChatAction(
    actorKey: string,
    sessionId: string | null,
    action: ChatAbuseAction,
  ): Promise<void> {
    const snapshot = await this.getSnapshot(actorKey, sessionId);

    if (snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED) {
      throw this.buildRestrictionHttpException(snapshot, action);
    }

    if (
      snapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN &&
      (action === 'UPLOAD_ATTACHMENT' || action === 'REQUEST_HANDOVER')
    ) {
      throw this.buildRestrictionHttpException(snapshot, action);
    }
  }

  buildRestrictionHttpException(
    snapshot: AbuseStrikeSnapshot,
    action: ChatAbuseAction,
    extraDetails?: Record<string, unknown>,
  ): HttpException {
    if (snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED) {
      return new HttpException(
        {
          ok: false,
          success: false,
          code: 'CHAT_ABUSE_SESSION_LOCKED',
          error: {
            code: 'CHAT_ABUSE_SESSION_LOCKED',
            message:
              action === 'SEND_MESSAGE'
                ? 'Phiên hỗ trợ hoặc tài khoản đang tạm khóa do gửi nhiều yêu cầu khiếu nại hoặc tệp không hợp lệ liên tiếp. Vui lòng thử lại sau khi hết thời gian khóa.'
                : 'Tài khoản hoặc phiên hỗ trợ đang tạm khóa do gửi nhiều yêu cầu hoặc tệp không hợp lệ. Vui lòng thử lại sau khi hết thời gian khóa.',
            details: {
              ...(extraDetails ?? {}),
              abuseStrikeSnapshot: snapshot,
            },
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return new HttpException(
      {
        ok: false,
        success: false,
        code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
        error: {
          code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
          message:
            'Tính năng gửi ảnh đính kèm và chuyển nhân viên đang tạm nghỉ (cooldown) do gửi yêu cầu hoặc ảnh không hợp lệ liên tiếp. Vui lòng chờ hết thời gian cooldown rồi thử lại.',
          details: {
            ...(extraDetails ?? {}),
            abuseStrikeSnapshot: snapshot,
          },
        },
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * DB-First Customer Order Legitimacy progressive abuse signal recorder.
   * - 0-strike protection for `VERIFIED_ORDER_OWNER`, `LEGITIMATE_HAS_ORDERS`,
   *   `GENERAL_INQUIRY`, and `UNVERIFIED_GUEST_ORDER_CLAIM`.
   * - For `ZERO_ORDER_ACCOUNT_CLAIM` / `UNOWNED_OR_FABRICATED_ORDER` / `SUSPECTED_ABUSE_OR_FRAUD`:
   *   1st offense -> `WARN` (soft warning, no lockout)
   *   2nd offense -> `UPLOAD_COOLDOWN` + `audit_logs`
   *   3rd+ offense -> `SESSION_LOCKED` (actor + session) + `audit_logs`
   */
  async recordLegitimacyAbuseSignal(
    input: RecordLegitimacyAbuseSignalInput,
  ): Promise<AbuseStrikeSnapshot> {
    const normalizedVerdict = String(input.verdict ?? '')
      .trim()
      .toUpperCase();

    if (
      ZERO_PENALTY_LEGITIMACY_VERDICTS.has(normalizedVerdict) ||
      !PENALIZED_LEGITIMACY_VERDICTS.has(normalizedVerdict)
    ) {
      return this.getSnapshot(input.actorKey, input.sessionId);
    }

    const reasonCode = input.reasonCode?.trim() || normalizedVerdict;
    const strikeWindowSec =
      this.config.chatAbuseStrikeWindowSec ?? DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC;
    const cooldownSec = this.config.chatAbuseCooldownSec ?? DEFAULT_CHAT_ABUSE_COOLDOWN_SEC;
    const lockSec = this.config.chatAbuseLockSec ?? DEFAULT_CHAT_ABUSE_LOCK_SEC;

    const now = Date.now();
    const strikeCount = await this.incrementStrikeCounter(
      this.strikeKey(input.actorKey),
      1,
      strikeWindowSec,
      reasonCode,
      now,
      input.actorKey,
    );

    let snapshot: AbuseStrikeSnapshot;

    if (strikeCount >= 3) {
      const cooldownUntil = new Date(now + lockSec * 1000).toISOString();
      const lockRecord: StoredRestrictionRecord = {
        strikeCount,
        restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        cooldownUntil,
        reasonCode,
        expiresAtMs: now + lockSec * 1000,
      };
      await Promise.all([
        this.writeRestriction(
          this.lockKey(input.actorKey),
          lockRecord,
          lockSec,
          this.fallbackLocks,
        ),
        this.writeRestriction(
          this.sessionLockKey(input.sessionId),
          lockRecord,
          lockSec,
          this.fallbackSessionLocks,
        ),
      ]);
      snapshot = {
        strikeCount,
        restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
        cooldownUntil,
        reasonCode,
        remainingUploadsBeforeCooldown: 0,
      };
    } else if (strikeCount === 2) {
      const cooldownUntil = new Date(now + cooldownSec * 1000).toISOString();
      const cooldownRecord: StoredRestrictionRecord = {
        strikeCount,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        cooldownUntil,
        reasonCode,
        expiresAtMs: now + cooldownSec * 1000,
      };
      await this.writeRestriction(
        this.cooldownKey(input.actorKey),
        cooldownRecord,
        cooldownSec,
        this.fallbackCooldowns,
      );
      snapshot = {
        strikeCount,
        restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
        cooldownUntil,
        reasonCode,
        remainingUploadsBeforeCooldown: 0,
      };
    } else {
      snapshot = {
        strikeCount,
        restrictionLevel: AbuseRestrictionLevel.WARN,
        cooldownUntil: null,
        reasonCode,
        remainingUploadsBeforeCooldown: Math.max(0, 2 - strikeCount),
      };
    }

    if (
      snapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN ||
      snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED
    ) {
      await this.emitSecurityAbuseTelemetry({
        actorKey: input.actorKey,
        sessionId: input.sessionId,
        verdict: normalizedVerdict,
        reasonCode,
        snapshot,
        correlationId: input.correlationId ?? 'bff-legitimacy-abuse-guard',
        auditActionOverride:
          snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED
            ? 'CHAT_ABUSE_SESSION_LOCKED'
            : 'CHAT_ABUSE_LEGITIMACY_COOLDOWN',
      });
    }

    return snapshot;
  }

  async recordAttachmentVerdictOutcome(
    input: RecordAttachmentVerdictOutcomeInput,
  ): Promise<AbuseStrikeSnapshot> {
    const normalizedVerdict = String(input.verdict ?? '')
      .trim()
      .toUpperCase();
    const normalizedMatchStatus =
      typeof input.matchStatus === 'string' ? input.matchStatus.trim().toUpperCase() : null;
    const attachmentType = input.attachmentType ?? 'BANK_RECEIPT';

    // 0-strike protection: NEVER penalize legitimate customers, poor/ambiguous photos, or ERP outages!
    if (
      normalizedMatchStatus === ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE ||
      ZERO_PENALTY_VERDICTS.has(normalizedVerdict) ||
      (normalizedVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE &&
        attachmentType !== 'BANK_RECEIPT')
    ) {
      return this.getSnapshot(input.actorKey, input.sessionId);
    }

    const reasonCode = input.reasonCode?.trim() || normalizedVerdict || null;
    const strikeWindowSec =
      this.config.chatAbuseStrikeWindowSec ?? DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC;
    const cooldownSec = this.config.chatAbuseCooldownSec ?? DEFAULT_CHAT_ABUSE_COOLDOWN_SEC;
    const lockSec = this.config.chatAbuseLockSec ?? DEFAULT_CHAT_ABUSE_LOCK_SEC;
    const fraudLockSec = this.config.chatAbuseFraudLockSec ?? DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC;

    const now = Date.now();
    const isFraud = FRAUD_VERDICTS.has(normalizedVerdict);
    const isNonReceiptSpam =
      normalizedVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE &&
      attachmentType === 'BANK_RECEIPT';

    if (!isFraud && !isNonReceiptSpam) {
      return this.getSnapshot(input.actorKey, input.sessionId);
    }

    const delta = isFraud ? 2 : 1;
    const windowTtlSec = isFraud ? fraudLockSec : strikeWindowSec;
    const strikeCount = await this.incrementStrikeCounter(
      this.strikeKey(input.actorKey),
      delta,
      windowTtlSec,
      reasonCode,
      now,
      input.actorKey,
    );

    let snapshot: AbuseStrikeSnapshot;

    if (isFraud) {
      if (strikeCount >= 4) {
        const cooldownUntil = new Date(now + fraudLockSec * 1000).toISOString();
        const lockRecord: StoredRestrictionRecord = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
          cooldownUntil,
          reasonCode,
          expiresAtMs: now + fraudLockSec * 1000,
        };
        await Promise.all([
          this.writeRestriction(
            this.lockKey(input.actorKey),
            lockRecord,
            fraudLockSec,
            this.fallbackLocks,
          ),
          this.writeRestriction(
            this.sessionLockKey(input.sessionId),
            lockRecord,
            fraudLockSec,
            this.fallbackSessionLocks,
          ),
        ]);
        snapshot = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
          cooldownUntil,
          reasonCode,
          remainingUploadsBeforeCooldown: 0,
        };
      } else {
        const cooldownUntil = new Date(now + cooldownSec * 1000).toISOString();
        const cooldownRecord: StoredRestrictionRecord = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
          cooldownUntil,
          reasonCode,
          expiresAtMs: now + cooldownSec * 1000,
        };
        await this.writeRestriction(
          this.cooldownKey(input.actorKey),
          cooldownRecord,
          cooldownSec,
          this.fallbackCooldowns,
        );
        snapshot = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
          cooldownUntil,
          reasonCode,
          remainingUploadsBeforeCooldown: 0,
        };
      }
    } else {
      // NON_RECEIPT_IMAGE spam (+1 per strike): 1=WARN, 2=UPLOAD_COOLDOWN, >=3=SESSION_LOCKED
      if (strikeCount >= 3) {
        const cooldownUntil = new Date(now + lockSec * 1000).toISOString();
        const lockRecord: StoredRestrictionRecord = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
          cooldownUntil,
          reasonCode,
          expiresAtMs: now + lockSec * 1000,
        };
        await Promise.all([
          this.writeRestriction(
            this.lockKey(input.actorKey),
            lockRecord,
            lockSec,
            this.fallbackLocks,
          ),
          this.writeRestriction(
            this.sessionLockKey(input.sessionId),
            lockRecord,
            lockSec,
            this.fallbackSessionLocks,
          ),
        ]);
        snapshot = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
          cooldownUntil,
          reasonCode,
          remainingUploadsBeforeCooldown: 0,
        };
      } else if (strikeCount === 2) {
        const cooldownUntil = new Date(now + cooldownSec * 1000).toISOString();
        const cooldownRecord: StoredRestrictionRecord = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
          cooldownUntil,
          reasonCode,
          expiresAtMs: now + cooldownSec * 1000,
        };
        await this.writeRestriction(
          this.cooldownKey(input.actorKey),
          cooldownRecord,
          cooldownSec,
          this.fallbackCooldowns,
        );
        snapshot = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
          cooldownUntil,
          reasonCode,
          remainingUploadsBeforeCooldown: 0,
        };
      } else {
        snapshot = {
          strikeCount,
          restrictionLevel: AbuseRestrictionLevel.WARN,
          cooldownUntil: null,
          reasonCode,
          remainingUploadsBeforeCooldown: Math.max(0, 2 - strikeCount),
        };
      }
    }

    // Security audit & structured Pino warn log (ZERO raw IP / ZERO raw PII / ZERO full STK)
    if (
      snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED ||
      (snapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN && isFraud)
    ) {
      await this.emitSecurityAbuseTelemetry({
        actorKey: input.actorKey,
        sessionId: input.sessionId,
        verdict: normalizedVerdict,
        reasonCode,
        snapshot,
        correlationId: input.correlationId ?? 'bff-abuse-guard',
      });
    }

    return snapshot;
  }

  private async emitSecurityAbuseTelemetry(params: {
    actorKey: string;
    sessionId: string;
    verdict: string;
    reasonCode: string | null;
    snapshot: AbuseStrikeSnapshot;
    correlationId: string;
    auditActionOverride?: string;
  }): Promise<void> {
    const actorKeyHash = this.hashActorKey(params.actorKey);
    const isCustomer = params.actorKey.startsWith('customer:');

    this.logger.warn(
      {
        event: 'CHAT_ABUSE_RESTRICTION_APPLIED',
        actorKeyHash,
        actorType: isCustomer ? 'CUSTOMER' : 'GUEST',
        sessionId: params.sessionId,
        verdict: params.verdict,
        reasonCode: params.reasonCode,
        strikeCount: params.snapshot.strikeCount,
        restrictionLevel: params.snapshot.restrictionLevel,
        cooldownUntil: params.snapshot.cooldownUntil,
        correlationId: params.correlationId,
      },
      'Progressive abuse guard applied storefront chat restriction',
    );

    if (!this.auditLogger) {
      return;
    }

    try {
      await this.auditLogger.record({
        actorId: isCustomer
          ? params.actorKey.slice('customer:'.length)
          : `guest:${actorKeyHash}`,
        action:
          params.auditActionOverride ??
          (params.snapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED
            ? 'CHAT_ABUSE_SESSION_LOCKED'
            : 'CHAT_ABUSE_FRAUD_COOLDOWN'),
        resourceType: 'CHAT_SESSION',
        resourceId: params.sessionId,
        afterJsonb: {
          actorKeyHash,
          verdict: params.verdict,
          reasonCode: params.reasonCode,
          strikeCount: params.snapshot.strikeCount,
          restrictionLevel: params.snapshot.restrictionLevel,
          cooldownUntil: params.snapshot.cooldownUntil,
        },
        correlationId: params.correlationId,
        throwOnError: false,
      });
    } catch (err) {
      this.logger.warn(
        {
          actorKeyHash,
          sessionId: params.sessionId,
          correlationId: params.correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal failure recording chat abuse restriction audit log',
      );
    }
  }

  private strikeKey(actorKey: string): string {
    return `chat:abuse:strikes:${actorKey}`;
  }

  private strikeReasonKey(actorKey: string): string {
    return `chat:abuse:strike-reason:${actorKey}`;
  }

  private cooldownKey(actorKey: string): string {
    return `chat:abuse:cooldown:${actorKey}`;
  }

  private lockKey(actorKey: string): string {
    return `chat:abuse:lock:${actorKey}`;
  }

  private sessionLockKey(sessionId: string): string {
    return `chat:abuse:session-lock:${sessionId}`;
  }

  private async incrementStrikeCounter(
    key: string,
    delta: number,
    ttlSeconds: number,
    reasonCode: string | null,
    nowMs: number,
    actorKeyForReason?: string,
  ): Promise<number> {
    if (typeof this.redis?.incrByWithTtlSafe === 'function') {
      const redisCount = await this.redis.incrByWithTtlSafe(key, delta, ttlSeconds);
      if (redisCount !== null) {
        this.fallbackStrikes.delete(key);
        if (reasonCode && actorKeyForReason && typeof this.redis?.setSafe === 'function') {
          await this.redis.setSafe(
            this.strikeReasonKey(actorKeyForReason),
            reasonCode,
            ttlSeconds,
          );
        }
        return redisCount;
      }
    }

    const existing = this.fallbackStrikes.get(key);
    const active = existing && existing.expiresAtMs > nowMs ? existing : null;
    const nextCount = (active?.count ?? 0) + delta;
    const candidateExpiry = nowMs + ttlSeconds * 1000;
    const nextExpiry = active ? Math.max(active.expiresAtMs, candidateExpiry) : candidateExpiry;
    boundedMapSet(
      this.fallbackStrikes,
      key,
      {
        count: nextCount,
        expiresAtMs: nextExpiry,
        reasonCode,
      },
      5_000,
      (entry) => entry.expiresAtMs <= nowMs,
    );
    return nextCount;
  }

  private async readStrikeState(
    key: string,
    nowMs: number,
    actorKeyForReason?: string,
  ): Promise<{ count: number; reasonCode: string | null }> {
    const fallback = this.fallbackStrikes.get(key);
    if (fallback) {
      if (fallback.expiresAtMs <= nowMs) {
        this.fallbackStrikes.delete(key);
      } else {
        return { count: fallback.count, reasonCode: fallback.reasonCode };
      }
    }

    if (typeof this.redis?.getSafe === 'function') {
      const raw = await this.redis.getSafe(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          const reason = actorKeyForReason
            ? await this.redis.getSafe(this.strikeReasonKey(actorKeyForReason))
            : null;
          return { count: parsed, reasonCode: reason ?? null };
        }
      }
    }

    return { count: 0, reasonCode: null };
  }

  private async writeRestriction(
    key: string,
    record: StoredRestrictionRecord,
    ttlSeconds: number,
    fallbackMap: Map<string, StoredRestrictionRecord>,
  ): Promise<void> {
    const serialized = JSON.stringify(record);
    const storedInRedis =
      typeof this.redis?.setSafe === 'function'
        ? await this.redis.setSafe(key, serialized, ttlSeconds)
        : false;
    if (storedInRedis) {
      fallbackMap.delete(key);
    } else {
      const nowMs = Date.now();
      boundedMapSet(
        fallbackMap,
        key,
        record,
        5_000,
        (entry) => entry.expiresAtMs <= nowMs,
      );
    }
  }

  private async readRestriction(
    key: string,
    fallbackMap: Map<string, StoredRestrictionRecord>,
    nowMs: number,
  ): Promise<StoredRestrictionRecord | null> {
    if (typeof this.redis?.getSafe === 'function') {
      const raw = await this.redis.getSafe(key);
      if (raw) {
        const parsed = this.parseRestrictionRecord(raw, nowMs);
        if (parsed) {
          return parsed;
        }
        if (typeof this.redis?.delSafe === 'function') {
          await this.redis.delSafe(key);
        }
      }
    }

    const fallback = fallbackMap.get(key);
    if (!fallback) {
      return null;
    }
    if (fallback.expiresAtMs <= nowMs) {
      fallbackMap.delete(key);
      return null;
    }
    return fallback;
  }

  private parseRestrictionRecord(raw: string, nowMs: number): StoredRestrictionRecord | null {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredRestrictionRecord>;
      if (
        !parsed ||
        typeof parsed.strikeCount !== 'number' ||
        typeof parsed.cooldownUntil !== 'string' ||
        typeof parsed.restrictionLevel !== 'string'
      ) {
        return null;
      }
      const expiresAtMs =
        typeof parsed.expiresAtMs === 'number' && Number.isFinite(parsed.expiresAtMs)
          ? parsed.expiresAtMs
          : Date.parse(parsed.cooldownUntil);
      if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) {
        return null;
      }
      return {
        strikeCount: Math.max(0, Math.trunc(parsed.strikeCount)),
        restrictionLevel: parsed.restrictionLevel as AbuseRestrictionLevel,
        cooldownUntil: parsed.cooldownUntil,
        reasonCode: typeof parsed.reasonCode === 'string' ? parsed.reasonCode : null,
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : nowMs + 60_000,
      };
    } catch {
      return null;
    }
  }
}
