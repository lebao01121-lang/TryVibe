import * as crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  formatOutboundReplyForPlatform,
  type ChannelFormattedOutboundReply,
  type OutboundProductCardInput,
} from '@atelier/ai-harness';
import {
  ChatMessageVisibility,
  OmnichannelPlatform,
  OutboundChannelDeliveryJobSchema,
  OutboundDeliveryStatus,
  normalizeOmnichannelPlatform,
  type OutboundChannelDeliveryJob,
  type OutboundDeliveryStatus as OutboundDeliveryStatusValue,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { BffRedisService } from '../common/redis.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import { LivePlatformConnectorsService } from './live-platform-connectors.service';
import { OutboundDeliveryStoreService } from './outbound-delivery-store.service';

// ============================================================================
// Stage U2 (CHK-06 & CHK-09) + Phase 0D: Omnichannel Outbound Policy Formatter,
// Reliable Exponential Backoff Delivery Engine (`baseDelayMs * 3^attempt` -> 1s, 3s, 9s)
// & Persistent Redis Store + Startup/Periodic Retry Sweep Recovery
// ============================================================================

export const DEFAULT_OUTBOUND_BASE_DELAY_MS = 1_000;
export const OUTBOUND_BACKOFF_MULTIPLIER = 3;
export const DEFAULT_OUTBOUND_MAX_RETRIES = 3;
export const DEFAULT_OUTBOUND_RETRY_SWEEP_INTERVAL_MS = 5_000;
export const DEFAULT_OUTBOUND_RETRY_SWEEP_LIMIT = 25;
const MAX_RECENT_DELIVERY_JOBS_IN_RAM = 200;

export interface SweepDueRetriesOptions {
  nowMs?: number;
  limit?: number;
  baseDelayMs?: number;
}

export interface SweepDueRetriesResult {
  sweptCount: number;
  deliveredCount: number;
  rescheduledCount: number;
  failedPermanentCount: number;
  expiredCount: number;
  skippedCount: number;
  processedJobIds: string[];
}

export interface OutboundTransportRequest {
  jobId: string;
  sessionId: string;
  platform: OmnichannelPlatform;
  externalThreadId: string;
  externalRecipientId: string | null;
  formattedText: string;
  attemptIndex: number;
  isSandboxSimulation: boolean;
  correlationId?: string;
}

export interface OutboundTransportResult {
  ok: boolean;
  statusCode?: number;
  providerMessageId?: string | null;
  retryable?: boolean;
  errorMessage?: string | null;
}

export type OutboundTransportHandler = (
  req: OutboundTransportRequest,
) => Promise<OutboundTransportResult>;

export interface DeliverOutboundReplyInput {
  sessionId: string;
  messageId?: string | null;
  platform: OmnichannelPlatform;
  externalThreadId: string;
  externalRecipientId?: string | null;
  text: string;
  visibility?: ChatMessageVisibility | 'PUBLIC' | 'INTERNAL_WHISPER';
  productCards?: ReadonlyArray<OutboundProductCardInput>;
  replyWindowExpiresAt?: string | Date | null;
  isSandboxSimulation?: boolean;
  now?: Date;
  baseDelayMs?: number;
  maxRetries?: number;
  correlationId?: string;
}

export interface DeliverOutboundReplyOutcome {
  status: OutboundDeliveryStatusValue;
  delivered: boolean;
  formatted: ChannelFormattedOutboundReply;
  attemptCount: number;
  retryDelaysMs: number[];
  providerMessageId: string | null;
  lastError: string | null;
  job: OutboundChannelDeliveryJob | null;
}

/**
 * Pure exponential backoff calculator (`baseDelayMs * 3^attempt` -> `1000ms`, `3000ms`, `9000ms`).
 */
export function computeExponentialBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_OUTBOUND_BASE_DELAY_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const safeBase = Math.max(0, baseDelayMs);
  return Math.round(safeBase * Math.pow(OUTBOUND_BACKOFF_MULTIPLIER, safeAttempt));
}

function isRetryableStatusCode(statusCode: number | undefined): boolean {
  if (statusCode === undefined) {
    return true;
  }
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

@Injectable()
export class OutboundDeliveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly activeTimers = new Set<NodeJS.Timeout>();
  private readonly pendingSleepCancelResolvers = new Set<() => void>();
  private readonly recentJobs: OutboundChannelDeliveryJob[] = [];
  private readonly inFlightJobIds = new Set<string>();
  private startupSweepTimer: NodeJS.Timeout | null = null;
  private retrySweepTimer: NodeJS.Timeout | null = null;
  private sweepInProgress = false;
  private destroyed = false;

  private customTransportOverride: OutboundTransportHandler | null = null;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Optional()
    @Inject(LivePlatformConnectorsService)
    private readonly liveConnectors?: LivePlatformConnectorsService,
    @Optional()
    @Inject(OutboundDeliveryStoreService)
    private readonly store?: OutboundDeliveryStoreService,
  ) {}

  onModuleInit(): void {
    if (!this.store || this.destroyed) {
      return;
    }
    this.startupSweepTimer = setTimeout(() => {
      this.startupSweepTimer = null;
      void this.sweepDueRetries().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Initial startup omnichannel outbound retry sweep failed',
        );
      });
    }, 250);
    this.startupSweepTimer.unref?.();

    this.retrySweepTimer = setInterval(() => {
      void this.sweepDueRetries().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Periodic omnichannel outbound retry sweep failed',
        );
      });
    }, DEFAULT_OUTBOUND_RETRY_SWEEP_INTERVAL_MS);
    this.retrySweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.startupSweepTimer) {
      clearTimeout(this.startupSweepTimer);
      this.startupSweepTimer = null;
    }
    if (this.retrySweepTimer) {
      clearInterval(this.retrySweepTimer);
      this.retrySweepTimer = null;
    }
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    for (const cancelResolve of this.pendingSleepCancelResolvers) {
      cancelResolve();
    }
    this.pendingSleepCancelResolvers.clear();
  }

  /** Overrides the outbound channel HTTP transport (used by integration tests). */
  setTransportHandler(handler: OutboundTransportHandler): void {
    this.customTransportOverride = handler;
  }

  /** Clears a custom test transport override so live HTTPS connectors resume control. */
  clearTransportHandler(): void {
    this.customTransportOverride = null;
  }

  getRecentDeliveryJobs(limit = 50): OutboundChannelDeliveryJob[] {
    const safeLimit = Math.max(1, Math.min(MAX_RECENT_DELIVERY_JOBS_IN_RAM, limit));
    return this.recentJobs.slice(-safeLimit).reverse();
  }

  async listRecentDeliveryJobs(limit = 50): Promise<OutboundChannelDeliveryJob[]> {
    if (this.store) {
      return this.store.listRecentJobs(limit);
    }
    return this.getRecentDeliveryJobs(limit);
  }

  /**
   * Recovers and retries due outbound delivery jobs persisted in
   * `OutboundDeliveryStoreService` (`atelier:omnichannel:outbound:retry_zset`).
   * Safe across BFF restarts and guarded against concurrent in-process sweeps.
   */
  async sweepDueRetries(
    options: SweepDueRetriesOptions = {},
  ): Promise<SweepDueRetriesResult> {
    const result: SweepDueRetriesResult = {
      sweptCount: 0,
      deliveredCount: 0,
      rescheduledCount: 0,
      failedPermanentCount: 0,
      expiredCount: 0,
      skippedCount: 0,
      processedJobIds: [],
    };
    if (!this.store || this.destroyed || this.sweepInProgress) {
      return result;
    }

    this.sweepInProgress = true;
    try {
      const nowMs = options.nowMs ?? Date.now();
      const limit = options.limit ?? DEFAULT_OUTBOUND_RETRY_SWEEP_LIMIT;
      const baseDelayMs = options.baseDelayMs ?? DEFAULT_OUTBOUND_BASE_DELAY_MS;

      const dueJobIds = await this.store.popDueRetries(nowMs, limit);
      result.sweptCount = dueJobIds.length;

      for (const jobId of dueJobIds) {
        if (this.destroyed) {
          await this.store.scheduleRetry(jobId, nowMs).catch(() => undefined);
          break;
        }

        if (this.inFlightJobIds.has(jobId)) {
          await this.store
            .scheduleRetry(jobId, nowMs + Math.max(1_000, baseDelayMs))
            .catch(() => undefined);
          result.skippedCount += 1;
          continue;
        }

        const job = await this.store.getJob(jobId);
        if (
          !job ||
          (job.status !== OutboundDeliveryStatus.PENDING &&
            job.status !== OutboundDeliveryStatus.RETRYING)
        ) {
          result.skippedCount += 1;
          continue;
        }

        const nowIso = new Date(nowMs).toISOString();

        // Respect 24h/48h reply window SLA even on recovered retries (0 external calls!)
        if (job.replyWindowExpiresAt) {
          const windowExpiresMs = Date.parse(job.replyWindowExpiresAt);
          if (Number.isFinite(windowExpiresMs) && windowExpiresMs <= nowMs) {
            const expiredJob = OutboundChannelDeliveryJobSchema.parse({
              ...job,
              status: OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
              nextRetryAt: null,
              lastError: 'REPLY_WINDOW_EXPIRED',
              updatedAt: nowIso,
            });
            await this.recordDeliveryJob(expiredJob, { clearRetry: true });
            result.expiredCount += 1;
            result.processedJobIds.push(jobId);
            continue;
          }
        }

        if (job.attemptCount >= job.maxAttempts) {
          const exhaustedJob = OutboundChannelDeliveryJobSchema.parse({
            ...job,
            status: OutboundDeliveryStatus.FAILED_PERMANENT,
            nextRetryAt: null,
            lastError: job.lastError ?? 'MAX_RETRIES_EXCEEDED',
            updatedAt: nowIso,
          });
          await this.recordDeliveryJob(exhaustedJob, { clearRetry: true });
          result.failedPermanentCount += 1;
          result.processedJobIds.push(jobId);
          continue;
        }

        this.inFlightJobIds.add(jobId);
        try {
          const transportRes = await this.executeTransportAttempt({
            jobId: job.jobId,
            sessionId: job.sessionId,
            platform: job.platform,
            externalThreadId: job.externalThreadId,
            externalRecipientId: job.externalRecipientId ?? null,
            formattedText: job.formattedText,
            attemptIndex: job.attemptCount,
            isSandboxSimulation: job.isSandboxSimulation,
          });

          const nextAttemptCount = job.attemptCount + 1;
          if (transportRes.ok) {
            const deliveredJob = OutboundChannelDeliveryJobSchema.parse({
              ...job,
              status: OutboundDeliveryStatus.DELIVERED,
              attemptCount: nextAttemptCount,
              nextRetryAt: null,
              lastError: null,
              updatedAt: nowIso,
              deliveredAt: nowIso,
            });
            await this.recordDeliveryJob(deliveredJob, { clearRetry: true });
            result.deliveredCount += 1;
            result.processedJobIds.push(jobId);
            continue;
          }

          const errMsg = (
            transportRes.errorMessage ??
            `Outbound delivery failed with HTTP ${transportRes.statusCode ?? 'ERR'}`
          ).slice(0, 500);
          const canRetry =
            nextAttemptCount < job.maxAttempts &&
            (transportRes.retryable ?? isRetryableStatusCode(transportRes.statusCode));

          if (canRetry) {
            const delayMs = computeExponentialBackoffDelayMs(
              Math.max(0, nextAttemptCount - 1),
              baseDelayMs,
            );
            const nextAttemptAtMs = nowMs + delayMs;
            const retryingJob = OutboundChannelDeliveryJobSchema.parse({
              ...job,
              status: OutboundDeliveryStatus.RETRYING,
              attemptCount: nextAttemptCount,
              nextRetryAt: new Date(nextAttemptAtMs).toISOString(),
              lastError: errMsg,
              updatedAt: nowIso,
            });
            await this.recordDeliveryJob(retryingJob, {
              scheduleRetryAtMs: nextAttemptAtMs,
            });
            result.rescheduledCount += 1;
            result.processedJobIds.push(jobId);
          } else {
            const failedJob = OutboundChannelDeliveryJobSchema.parse({
              ...job,
              status: OutboundDeliveryStatus.FAILED_PERMANENT,
              attemptCount: nextAttemptCount,
              nextRetryAt: null,
              lastError: errMsg,
              updatedAt: nowIso,
            });
            await this.recordDeliveryJob(failedJob, { clearRetry: true });
            result.failedPermanentCount += 1;
            result.processedJobIds.push(jobId);
          }
        } finally {
          this.inFlightJobIds.delete(jobId);
        }
      }

      return result;
    } finally {
      this.sweepInProgress = false;
    }
  }

  /** Alias for `deliverOutboundReply` used by Admin CSKH human-reply & gateway callers. */
  async deliverReply(
    input: DeliverOutboundReplyInput,
  ): Promise<DeliverOutboundReplyOutcome> {
    return this.deliverOutboundReply(input);
  }

  /**
   * Formats and delivers an outbound omnichannel reply (`CHK-06` & `CHK-09`):
   * 1. `INTERNAL_WHISPER` -> hard blocked (`BLOCKED_POLICY`), `0` external transport calls!
   * 2. Expired 24h/48h window -> blocked (`EXPIRED_24H_WINDOW`), `0` external transport calls,
   *    retaining sanitized preview text for ZNS/Tag template follow-up!
   * 3. `SHOPEE_SHOP` / `TIKTOK_SHOP` -> strips external URLs & phones + formats max-3 0-URL SKU lines.
   * 4. Retries transient transport failures with `baseDelayMs * 3^attempt` (`1s`, `3s`, `9s`, max 3 retries).
   */
  async deliverOutboundReply(
    input: DeliverOutboundReplyInput,
  ): Promise<DeliverOutboundReplyOutcome> {
    const platform = normalizeOmnichannelPlatform(
      input.platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const formatted = formatOutboundReplyForPlatform({
      platform,
      text: input.text,
      visibility: input.visibility ?? ChatMessageVisibility.PUBLIC,
      productCards: input.productCards,
      replyWindowExpiresAt: input.replyWindowExpiresAt,
      now: input.now,
      storefrontBaseUrl: this.config.storefrontUrl,
    });

    // 1. Hard-block INTERNAL_WHISPER (0 external calls!)
    if (formatted.deliveryStatus === OutboundDeliveryStatus.BLOCKED_POLICY) {
      return {
        status: OutboundDeliveryStatus.BLOCKED_POLICY,
        delivered: false,
        formatted,
        attemptCount: 0,
        retryDelaysMs: [],
        providerMessageId: null,
        lastError: formatted.blockReason ?? 'INTERNAL_WHISPER_ISOLATED',
        job: null,
      };
    }

    const createdAtIso = (input.now ?? new Date()).toISOString();
    const jobId = `outjob-${crypto.randomUUID()}`;
    const safeFormattedText = formatted.formattedText.trim() || '[Tin nhắn phản hồi]';
    const replyWindowIso =
      input.replyWindowExpiresAt instanceof Date
        ? input.replyWindowExpiresAt.toISOString()
        : typeof input.replyWindowExpiresAt === 'string' &&
            input.replyWindowExpiresAt.trim()
          ? input.replyWindowExpiresAt.trim()
          : null;

    // 2. Enforce 24h/48h Reply Window SLA (0 external calls!)
    if (
      !formatted.allowedToDeliver ||
      formatted.deliveryStatus === OutboundDeliveryStatus.EXPIRED_24H_WINDOW
    ) {
      const expiredJob = OutboundChannelDeliveryJobSchema.parse({
        jobId,
        sessionId: input.sessionId,
        messageId: input.messageId ?? null,
        platform,
        externalThreadId: input.externalThreadId,
        externalRecipientId: input.externalRecipientId ?? null,
        formattedText: safeFormattedText.slice(0, 4000),
        status: OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
        attemptCount: 0,
        maxAttempts: 1 + (input.maxRetries ?? DEFAULT_OUTBOUND_MAX_RETRIES),
        nextRetryAt: null,
        replyWindowExpiresAt: replyWindowIso,
        policyViolationsStripped: formatted.policyViolationsStripped,
        lastError: 'REPLY_WINDOW_EXPIRED',
        isSandboxSimulation: Boolean(input.isSandboxSimulation),
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
        deliveredAt: null,
      });
      await this.recordDeliveryJob(expiredJob, { clearRetry: true });

      return {
        status: OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
        delivered: false,
        formatted,
        attemptCount: 0,
        retryDelaysMs: [],
        providerMessageId: null,
        lastError: 'REPLY_WINDOW_EXPIRED',
        job: expiredJob,
      };
    }

    // 3. Deliver with Exponential Backoff (`1s`, `3s`, `9s`, max 3 retries -> up to 4 total attempts)
    const maxRetries = Math.max(
      0,
      Math.min(5, input.maxRetries ?? DEFAULT_OUTBOUND_MAX_RETRIES),
    );
    const baseDelayMs = input.baseDelayMs ?? DEFAULT_OUTBOUND_BASE_DELAY_MS;
    const maxTotalAttempts = 1 + maxRetries;

    let attemptCount = 0;
    const retryDelaysMs: number[] = [];
    let lastError: string | null = null;
    let providerMessageId: string | null = null;
    let finalStatus: OutboundDeliveryStatusValue = OutboundDeliveryStatus.PENDING;
    let deliveredAt: string | null = null;
    let lastPersistedRetryingJob: OutboundChannelDeliveryJob | null = null;
    let interruptedForRestartRecovery = false;

    this.inFlightJobIds.add(jobId);
    try {
      for (let attemptIdx = 0; attemptIdx < maxTotalAttempts; attemptIdx += 1) {
        if (this.destroyed) {
          lastError = 'MODULE_DESTROYED_ABORT';
          if (this.store && lastPersistedRetryingJob) {
            interruptedForRestartRecovery = true;
            finalStatus = OutboundDeliveryStatus.RETRYING;
          } else {
            finalStatus = OutboundDeliveryStatus.FAILED_PERMANENT;
          }
          break;
        }

        attemptCount += 1;
        const transportRes = await this.executeTransportAttempt({
          jobId,
          sessionId: input.sessionId,
          platform,
          externalThreadId: input.externalThreadId,
          externalRecipientId: input.externalRecipientId ?? null,
          formattedText: safeFormattedText.slice(0, 4000),
          attemptIndex: attemptIdx,
          isSandboxSimulation: Boolean(input.isSandboxSimulation),
          correlationId: input.correlationId,
        });

        if (transportRes.ok) {
          finalStatus = OutboundDeliveryStatus.DELIVERED;
          providerMessageId = transportRes.providerMessageId ?? null;
          lastError = null;
          deliveredAt = new Date().toISOString();
          break;
        }

        lastError = (
          transportRes.errorMessage ??
          `Outbound delivery failed with HTTP ${transportRes.statusCode ?? 'ERR'}`
        ).slice(0, 500);

        const canRetry =
          attemptIdx < maxRetries &&
          (transportRes.retryable ?? isRetryableStatusCode(transportRes.statusCode));

        if (!canRetry) {
          finalStatus = OutboundDeliveryStatus.FAILED_PERMANENT;
          break;
        }

        const retryAttemptNumber = attemptIdx; // 0 -> 1s, 1 -> 3s, 2 -> 9s
        const delayMs = computeExponentialBackoffDelayMs(
          retryAttemptNumber,
          baseDelayMs,
        );
        retryDelaysMs.push(delayMs);

        const nextAttemptAtMs = Date.now() + delayMs;
        const retryingJob = OutboundChannelDeliveryJobSchema.parse({
          jobId,
          sessionId: input.sessionId,
          messageId: input.messageId ?? null,
          platform,
          externalThreadId: input.externalThreadId,
          externalRecipientId: input.externalRecipientId ?? null,
          formattedText: safeFormattedText.slice(0, 4000),
          status: OutboundDeliveryStatus.RETRYING,
          attemptCount,
          maxAttempts: maxTotalAttempts,
          nextRetryAt: new Date(nextAttemptAtMs).toISOString(),
          replyWindowExpiresAt: replyWindowIso,
          policyViolationsStripped: formatted.policyViolationsStripped,
          lastError,
          isSandboxSimulation: Boolean(input.isSandboxSimulation),
          createdAt: createdAtIso,
          updatedAt: new Date().toISOString(),
          deliveredAt: null,
        });
        await this.recordDeliveryJob(retryingJob, {
          scheduleRetryAtMs: nextAttemptAtMs,
        });
        lastPersistedRetryingJob = retryingJob;

        this.logger.warn(
          {
            jobId,
            sessionId: input.sessionId,
            platform,
            attemptCount,
            nextDelayMs: delayMs,
            lastError,
          },
          'Transient omnichannel outbound delivery error; scheduling exponential backoff retry',
        );

        const sleptCleanly = await this.sleepTracked(delayMs);
        if (!sleptCleanly) {
          lastError = 'MODULE_DESTROYED_DURING_BACKOFF';
          if (this.store && lastPersistedRetryingJob) {
            // Preserve RETRYING state & ZSET schedule in Redis so restarted BFF recovers it
            interruptedForRestartRecovery = true;
            finalStatus = OutboundDeliveryStatus.RETRYING;
          } else {
            finalStatus = OutboundDeliveryStatus.FAILED_PERMANENT;
          }
          break;
        }
      }
    } finally {
      this.inFlightJobIds.delete(jobId);
    }

    if (interruptedForRestartRecovery && lastPersistedRetryingJob) {
      return {
        status: OutboundDeliveryStatus.RETRYING,
        delivered: false,
        formatted,
        attemptCount,
        retryDelaysMs,
        providerMessageId,
        lastError,
        job: lastPersistedRetryingJob,
      };
    }

    const completedJob = OutboundChannelDeliveryJobSchema.parse({
      jobId,
      sessionId: input.sessionId,
      messageId: input.messageId ?? null,
      platform,
      externalThreadId: input.externalThreadId,
      externalRecipientId: input.externalRecipientId ?? null,
      formattedText: safeFormattedText.slice(0, 4000),
      status: finalStatus,
      attemptCount,
      maxAttempts: maxTotalAttempts,
      nextRetryAt: null,
      replyWindowExpiresAt: replyWindowIso,
      policyViolationsStripped: formatted.policyViolationsStripped,
      lastError,
      isSandboxSimulation: Boolean(input.isSandboxSimulation),
      createdAt: createdAtIso,
      updatedAt: new Date().toISOString(),
      deliveredAt,
    });
    await this.recordDeliveryJob(completedJob, { clearRetry: true });

    return {
      status: finalStatus,
      delivered: finalStatus === OutboundDeliveryStatus.DELIVERED,
      formatted,
      attemptCount,
      retryDelaysMs,
      providerMessageId,
      lastError,
      job: completedJob,
    };
  }

  private async executeTransportAttempt(
    transportReq: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    try {
      if (this.customTransportOverride !== null) {
        return await this.customTransportOverride(transportReq);
      }
      if (this.liveConnectors && !transportReq.isSandboxSimulation) {
        return await this.liveConnectors.sendLivePlatformMessage(transportReq);
      }
      return {
        ok: true,
        statusCode: 200,
        providerMessageId: `sandbox-ack-${transportReq.platform.toLowerCase()}-${transportReq.jobId}`,
      };
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async sleepTracked(delayMs: number): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }
    if (delayMs <= 0) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cancelResolver = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        this.pendingSleepCancelResolvers.delete(cancelResolver);
        resolve(false);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.activeTimers.delete(timer);
        this.pendingSleepCancelResolvers.delete(cancelResolver);
        resolve(!this.destroyed);
      }, delayMs);

      this.activeTimers.add(timer);
      this.pendingSleepCancelResolvers.add(cancelResolver);
    });
  }

  private async recordDeliveryJob(
    job: OutboundChannelDeliveryJob,
    options: { scheduleRetryAtMs?: number; clearRetry?: boolean } = {},
  ): Promise<void> {
    const existingIdx = this.recentJobs.findIndex((item) => item.jobId === job.jobId);
    if (existingIdx >= 0) {
      this.recentJobs[existingIdx] = job;
    } else {
      this.recentJobs.push(job);
      if (this.recentJobs.length > MAX_RECENT_DELIVERY_JOBS_IN_RAM) {
        this.recentJobs.splice(
          0,
          this.recentJobs.length - MAX_RECENT_DELIVERY_JOBS_IN_RAM,
        );
      }
    }

    if (this.store) {
      await this.store.saveJob(job).catch(() => undefined);
      if (typeof options.scheduleRetryAtMs === 'number') {
        await this.store
          .scheduleRetry(job.jobId, options.scheduleRetryAtMs)
          .catch(() => undefined);
      } else if (options.clearRetry) {
        await this.store.removeRetry(job.jobId).catch(() => undefined);
      }
      return;
    }

    await this.redis
      .setSafe(`omni:outbound:job:${job.jobId}`, JSON.stringify(job), 86_400)
      .catch(() => false);
  }
}
