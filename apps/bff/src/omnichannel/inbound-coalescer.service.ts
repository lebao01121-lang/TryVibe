import * as crypto from 'node:crypto';
import { Inject, Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import {
  redactRestrictedFields,
  type OutboundProductCardInput,
} from '@atelier/ai-harness';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ExternalMarketplacePlatformSchema,
  getOmnichannelPlatformPolicyMeta,
  OmnichannelAttachmentHint,
  OrderStatus,
  PaymentMethod,
  Role,
  ShippingMethod,
  type DamageProofForensicsReport,
  type NormalizedInboundChannelEvent,
  type OmnichannelMediaAttachmentInput,
  type OmnichannelPlatform,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
  DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
  type BffConfig,
} from '../config/env';
import {
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { DamageProofOrchestratorService } from './damage-proof-orchestrator.service';
import { LivePlatformConnectorsService } from './live-platform-connectors.service';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import {
  OutboundDeliveryService,
  type DeliverOutboundReplyOutcome,
} from './outbound-delivery.service';

// ============================================================================
// Stage U2 + U3 (CHK-06 & CHK-07 — BN-01 & BN-02):
// 1. ACK-First < 50 ms Idempotent Dedup (`Redis SET NX EX 86400` + RAM TTL fallback)
// 2. 1.800 ms Sliding Window Rapid-Fire Coalescer (`maxCoalesceWaitMs = 5.000 ms`)
// 3. Re-entrant-Safe FIFO Per-Session Async Mutex + End-to-End Turn Orchestration
// ============================================================================

export const OMNICHANNEL_DEDUP_TTL_SECONDS = 86_400;
const MAX_LOCAL_DEDUP_ENTRIES = 10_000;

export interface IngestInboundAckResult {
  accepted: true;
  duplicateIgnored: boolean;
  coalesced: boolean;
  pendingBubbleCount: number;
  eventId: string;
  platform: OmnichannelPlatform;
  externalThreadId: string;
  ackLatencyMs: number;
}

export interface CoalescedTurnExecutionSummary {
  threadKey: string;
  platform: OmnichannelPlatform;
  externalThreadId: string;
  sessionId: string;
  mergedEventIds: string[];
  mergedBubbleCount: number;
  mergedText: string;
  externalOrderSn: string | null;
  mirroredOrderCode: string | null;
  ingestedAttachmentKeys: string[];
  ssrfBlockedCount: number;
  damageProofReports: DamageProofForensicsReport[];
  tier0CacheHit: boolean;
  backpressureTriggered: boolean;
  outboundOutcome: DeliverOutboundReplyOutcome | null;
  broadcastedAdminRoom: string;
}

interface PendingThreadCoalesceBuffer {
  threadKey: string;
  platform: OmnichannelPlatform;
  externalThreadId: string;
  firstReceivedAtMs: number;
  events: NormalizedInboundChannelEvent[];
  correlationId: string;
  debounceTimer: NodeJS.Timeout | null;
  maxWaitTimer: NodeJS.Timeout | null;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildThreadKey(
  platform: OmnichannelPlatform,
  externalThreadId: string,
): string {
  return `${platform}::${externalThreadId.trim()}`;
}

function computeZeroPiiSenderHash(
  platform: OmnichannelPlatform,
  externalSenderId: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`atelier:omni:sender:v1:${platform}:${externalSenderId.trim()}`, 'utf8')
    .digest('hex');
}

function extractProductCardsFromCopilotTurn(
  turnData: Record<string, unknown> | null,
): OutboundProductCardInput[] {
  if (!turnData) {
    return [];
  }
  const chatResp = asPlainRecord(turnData.chatResponse);
  const assistantMsg = asPlainRecord(turnData.assistantMessage);
  const rawCards =
    (Array.isArray(chatResp?.productCards) ? chatResp.productCards : null) ??
    (Array.isArray(turnData.productCards) ? turnData.productCards : null) ??
    (Array.isArray(assistantMsg?.productCards) ? assistantMsg.productCards : null) ??
    [];

  const cards: OutboundProductCardInput[] = [];
  for (const rawCard of rawCards) {
    const rec = asPlainRecord(rawCard);
    if (!rec || typeof rec.name !== 'string' || !rec.name.trim()) {
      continue;
    }
    cards.push({
      name: rec.name.trim(),
      skuCode: typeof rec.skuCode === 'string' ? rec.skuCode : null,
      slug: typeof rec.slug === 'string' ? rec.slug : null,
      priceVnd:
        typeof rec.priceVnd === 'number'
          ? rec.priceVnd
          : typeof rec.basePriceVnd === 'number'
            ? rec.basePriceVnd
            : null,
      colorName: typeof rec.colorName === 'string' ? rec.colorName : null,
      sizeCode: typeof rec.sizeCode === 'string' ? rec.sizeCode : null,
      stockStatusVi: typeof rec.stockStatusVi === 'string' ? rec.stockStatusVi : null,
      productUrl: typeof rec.productUrl === 'string' ? rec.productUrl : null,
    });
  }
  return cards;
}

@Injectable()
export class InboundCoalescerService implements OnModuleDestroy {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly activeTimers = new Set<NodeJS.Timeout>();
  private readonly pendingBuffers = new Map<string, PendingThreadCoalesceBuffer>();
  private readonly localDedupExpiryMap = new Map<string, number>();
  private readonly threadMutexChains = new Map<string, Promise<unknown>>();
  private readonly sessionMutexChains = new Map<string, Promise<unknown>>();
  private readonly inFlightFlushes = new Set<
    Promise<CoalescedTurnExecutionSummary | null>
  >();
  private destroyed = false;

  private totalAcceptedEvents = 0;
  private totalDuplicatesIgnored = 0;
  private totalCoalescedFlushes = 0;
  private totalSsrfBlockedAttachments = 0;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(OmnichannelMediaIngestorService)
    private readonly mediaIngestor: OmnichannelMediaIngestorService,
    @Inject(DamageProofOrchestratorService)
    private readonly damageProofOrchestrator: DamageProofOrchestratorService,
    @Inject(OmnichannelTrafficFunnelService)
    private readonly trafficFunnel: OmnichannelTrafficFunnelService,
    @Inject(OutboundDeliveryService)
    private readonly outboundDelivery: OutboundDeliveryService,
    @Optional() @Inject(RealtimeGateway) private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    @Inject(RootRealtimeGateway)
    private readonly rootRealtimeGateway?: RootRealtimeGateway,
    @Optional()
    @Inject(LivePlatformConnectorsService)
    private readonly liveConnectors?: LivePlatformConnectorsService,
  ) {}

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const buffer of this.pendingBuffers.values()) {
      this.clearBufferTimers(buffer);
    }
    this.pendingBuffers.clear();
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }

  getCoalescerMetrics(): {
    pendingThreadBuffers: number;
    inFlightFlushes: number;
    activeSessionLocks: number;
    debounceMs: number;
    maxCoalesceWaitMs: number;
    totalAcceptedEvents: number;
    totalDuplicatesIgnored: number;
    totalCoalescedFlushes: number;
    totalSsrfBlockedAttachments: number;
  } {
    return {
      pendingThreadBuffers: this.pendingBuffers.size,
      inFlightFlushes: this.inFlightFlushes.size,
      activeSessionLocks: this.sessionMutexChains.size,
      debounceMs: this.resolveDebounceMs(),
      maxCoalesceWaitMs: this.resolveMaxCoalesceWaitMs(),
      totalAcceptedEvents: this.totalAcceptedEvents,
      totalDuplicatesIgnored: this.totalDuplicatesIgnored,
      totalCoalescedFlushes: this.totalCoalescedFlushes,
      totalSsrfBlockedAttachments: this.totalSsrfBlockedAttachments,
    };
  }

  /**
   * FIFO Per-Session Async Mutex (`CHK-07` / `BN-02`):
   * Guarantees strictly sequential turn execution for any given `sessionId` so rapid
   * concurrent turns/attachments never collide on `seq_no` or fork the SHA-256 hash chain.
   */
  async withSessionMutex<T>(
    sessionId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.runInKeyedMutex(this.sessionMutexChains, sessionId, task);
  }

  /**
   * `ACK-First < 50 ms` Inbound Event Ingestor (`CHK-06` & `CHK-07`):
   * 1. Atomic `Redis SET NX EX 86400` (`omni:dedup:<platform>:<eventId>`) + TTL RAM fallback.
   *    Duplicate `eventId` returns `{ accepted: true, duplicateIgnored: true }` with `0` downstream calls.
   * 2. Enqueues into `(platform, externalThreadId)` sliding debounce buffer (`1.800 ms` / max `5.000 ms`)
   *    and returns immediately without blocking on LLM, media, or ERP I/O!
   */
  async ingestInboundEvent(
    event: NormalizedInboundChannelEvent,
    options: { correlationId?: string; nowMs?: number } = {},
  ): Promise<IngestInboundAckResult> {
    const startedNs = process.hrtime.bigint();
    const nowMs = options.nowMs ?? Date.now();
    const correlationId = options.correlationId ?? `omni-in-${event.eventId}`;

    const isFreshUniqueEvent = await this.claimIdempotentEventKey(
      event.platform,
      event.eventId,
      nowMs,
    );

    if (!isFreshUniqueEvent) {
      this.totalDuplicatesIgnored += 1;
      return {
        accepted: true,
        duplicateIgnored: true,
        coalesced: false,
        pendingBubbleCount: 0,
        eventId: event.eventId,
        platform: event.platform,
        externalThreadId: event.externalThreadId,
        ackLatencyMs: Number(
          (Number(process.hrtime.bigint() - startedNs) / 1_000_000).toFixed(3),
        ),
      };
    }

    this.totalAcceptedEvents += 1;

    if (this.liveConnectors) {
      if (event.isSandboxSimulation) {
        await this.liveConnectors.markSandboxThread(
          event.platform,
          event.externalThreadId,
        );
      } else {
        this.liveConnectors.recordLiveInboundTimestamp(
          event.platform,
          event.receivedAt,
        );
      }
      await this.liveConnectors.rememberInboundRecipient(
        event.platform,
        event.externalThreadId,
        event.externalSenderId,
      );
    }

    const threadKey = buildThreadKey(event.platform, event.externalThreadId);
    const debounceMs = this.resolveDebounceMs();
    const maxWaitMs = Math.max(debounceMs, this.resolveMaxCoalesceWaitMs());

    const existing = this.pendingBuffers.get(threadKey);
    if (!existing) {
      const buffer: PendingThreadCoalesceBuffer = {
        threadKey,
        platform: event.platform,
        externalThreadId: event.externalThreadId,
        firstReceivedAtMs: nowMs,
        events: [event],
        correlationId,
        debounceTimer: null,
        maxWaitTimer: null,
      };
      this.pendingBuffers.set(threadKey, buffer);

      buffer.debounceTimer = this.scheduleTrackedTimer(() => {
        void this.flushThreadKey(threadKey);
      }, debounceMs);

      buffer.maxWaitTimer = this.scheduleTrackedTimer(() => {
        void this.flushThreadKey(threadKey);
      }, maxWaitMs);

      return {
        accepted: true,
        duplicateIgnored: false,
        coalesced: false,
        pendingBubbleCount: 1,
        eventId: event.eventId,
        platform: event.platform,
        externalThreadId: event.externalThreadId,
        ackLatencyMs: Number(
          (Number(process.hrtime.bigint() - startedNs) / 1_000_000).toFixed(3),
        ),
      };
    }

    existing.events.push(event);
    existing.correlationId = correlationId;

    if (existing.debounceTimer) {
      clearTimeout(existing.debounceTimer);
      this.activeTimers.delete(existing.debounceTimer);
      existing.debounceTimer = null;
    }

    const elapsedMs = Math.max(0, nowMs - existing.firstReceivedAtMs);
    const remainingMaxMs = Math.max(0, maxWaitMs - elapsedMs);
    const pendingBubbleCount = existing.events.length;

    if (remainingMaxMs === 0) {
      // Max coalesce ceiling reached -> schedule microtask flush without blocking < 50 ms HTTP ACK
      queueMicrotask(() => {
        void this.flushThreadKey(threadKey);
      });
    } else {
      const nextDelay = Math.min(debounceMs, remainingMaxMs);
      existing.debounceTimer = this.scheduleTrackedTimer(() => {
        void this.flushThreadKey(threadKey);
      }, nextDelay);
    }

    return {
      accepted: true,
      duplicateIgnored: false,
      coalesced: true,
      pendingBubbleCount,
      eventId: event.eventId,
      platform: event.platform,
      externalThreadId: event.externalThreadId,
      ackLatencyMs: Number(
        (Number(process.hrtime.bigint() - startedNs) / 1_000_000).toFixed(3),
      ),
    };
  }

  /** Flushes a single `(platform, externalThreadId)` buffer immediately and awaits completion. */
  async flushThreadForTesting(
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): Promise<CoalescedTurnExecutionSummary | null> {
    const threadKey = buildThreadKey(platform, externalThreadId);
    return this.flushThreadKey(threadKey);
  }

  /**
   * Deterministically flushes all pending debounce buffers and awaits every in-flight
   * turn & per-session mutex chain for fast, flake-free automated tests.
   */
  async flushAllPendingForTesting(): Promise<CoalescedTurnExecutionSummary[]> {
    const keys = Array.from(this.pendingBuffers.keys());
    const results: CoalescedTurnExecutionSummary[] = [];

    const launched = keys.map((key) => this.flushThreadKey(key));
    const settled = await Promise.all(launched);
    for (const item of settled) {
      if (item) {
        results.push(item);
      }
    }

    if (this.inFlightFlushes.size > 0) {
      const extra = await Promise.all(Array.from(this.inFlightFlushes));
      for (const item of extra) {
        if (item && !results.includes(item)) {
          results.push(item);
        }
      }
    }

    return results;
  }

  private flushThreadKey(
    threadKey: string,
  ): Promise<CoalescedTurnExecutionSummary | null> {
    const buffer = this.pendingBuffers.get(threadKey);
    if (!buffer || buffer.events.length === 0 || this.destroyed) {
      return Promise.resolve(null);
    }

    this.pendingBuffers.delete(threadKey);
    this.clearBufferTimers(buffer);
    this.totalCoalescedFlushes += 1;

    const batchEvents = [...buffer.events];
    const correlationId = buffer.correlationId;

    const promise = this.runInKeyedMutex(
      this.threadMutexChains,
      threadKey,
      async () =>
        this.executeCoalescedBatch(
          threadKey,
          buffer.platform,
          buffer.externalThreadId,
          batchEvents,
          correlationId,
        ),
    ).catch((err) => {
      this.logger.error(
        {
          threadKey,
          correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed executing coalesced omnichannel batch turn',
      );
      return null;
    });

    this.inFlightFlushes.add(promise);
    void promise.finally(() => {
      this.inFlightFlushes.delete(promise);
    });
    return promise;
  }

  private async executeCoalescedBatch(
    threadKey: string,
    platform: OmnichannelPlatform,
    externalThreadId: string,
    events: NormalizedInboundChannelEvent[],
    correlationId: string,
  ): Promise<CoalescedTurnExecutionSummary> {
    const mergedEventIds = events.map((e) => e.eventId);
    const mergedText = events
      .map((e) => e.text.trim())
      .filter((t) => t.length > 0)
      .join('\n');

    const seenMediaIds = new Set<string>();
    const mergedAttachments: OmnichannelMediaAttachmentInput[] = [];
    for (const ev of events) {
      for (const att of ev.mediaAttachments) {
        const dedupMediaKey = `${att.mediaId}::${att.sourceUrl}`;
        if (!seenMediaIds.has(dedupMediaKey)) {
          seenMediaIds.add(dedupMediaKey);
          mergedAttachments.push(att);
        }
      }
    }

    const latestWithOrder = [...events].reverse().find((e) => Boolean(e.externalOrderSn));
    const externalOrderSn = latestWithOrder?.externalOrderSn ?? null;
    const latestWithName = [...events]
      .reverse()
      .find((e) => Boolean(e.senderDisplayName));
    const senderDisplayName = latestWithName?.senderDisplayName ?? null;
    const latestWithWindow = [...events]
      .reverse()
      .find((e) => Boolean(e.replyWindowExpiresAt));
    const replyWindowExpiresAt = latestWithWindow?.replyWindowExpiresAt ?? null;
    const isSandboxSimulation = events.some((e) => e.isSandboxSimulation);
    const lastEvent = events[events.length - 1]!;
    const externalSenderHash = computeZeroPiiSenderHash(
      platform,
      lastEvent.externalSenderId,
    );
    const policyMeta = getOmnichannelPlatformPolicyMeta(platform);

    // Step 1: Resolve canonical chat session on mcp-copilot (:4010)
    const sessionResolved = await this.resolveOmnichannelSession({
      platform,
      externalThreadId,
      externalOrderSn,
      replyWindowExpiresAt,
      senderDisplayName,
      shortBadgeVi: policyMeta.shortBadgeVi,
      correlationId,
    });

    const sessionId = sessionResolved.sessionId;

    // Step 2: Execute turn strictly inside Per-Session FIFO Mutex (`sessionId`)
    return this.withSessionMutex(sessionId, async () => {
      // 2a. Link Zero-PII Cross-Channel Blind Identity (CHK-02)
      const linkedUserId = await this.resolveCrossChannelBlindIdentity({
        platform,
        externalSenderHash,
        senderDisplayName,
        externalOrderSn,
        wasCreated: sessionResolved.wasCreated,
        correlationId,
      });

      // 2b. Mirror external marketplace order (CHK-03) if externalOrderSn is present
      const rawMetaMerged = Object.assign(
        {},
        ...events.map((e) => e.rawMetadata ?? {}),
      ) as Record<string, unknown>;
      const mirroredOrderCode = await this.mirrorExternalOrderIfPresent({
        platform,
        externalOrderSn,
        externalSenderHash,
        linkedUserId,
        rawMetadata: rawMetaMerged,
        correlationId,
      });

      // 2c. Ingest & analyze media attachments (CHK-08 Anti-SSRF + CHK-12..14 DAMAGE_PROOF)
      const ingestedAttachmentKeys: string[] = [];
      const damageProofReports: DamageProofForensicsReport[] = [];
      let ssrfBlockedCount = 0;

      for (const att of mergedAttachments) {
        try {
          const ingested = await this.mediaIngestor.ingestAttachment({
            sessionId,
            platform,
            attachment: att,
            orderCode: mirroredOrderCode ?? externalOrderSn,
            correlationId,
          });
          ingestedAttachmentKeys.push(ingested.minioObjectKey);

          let damageProofReport: DamageProofForensicsReport | null = null;
          if (att.attachmentHint === OmnichannelAttachmentHint.DAMAGE_PROOF) {
            try {
              const dmgEval = await this.damageProofOrchestrator.evaluateDamageProof({
                imageBuffer: ingested.rawImageBuffer,
                mimeType: ingested.mimeType,
                fileName: att.fileName ?? `${ingested.attachmentId}.jpg`,
                sessionId,
                platform,
                orderCode: mirroredOrderCode ?? externalOrderSn,
                externalOrderSn,
                actorRoles: [Role.ORDER_STAFF],
                correlationId,
              });
              damageProofReport = dmgEval.forensicsReport;
              damageProofReports.push(damageProofReport);
            } catch (dmgErr) {
              this.logger.warn(
                {
                  sessionId,
                  attachmentId: ingested.attachmentId,
                  err: dmgErr instanceof Error ? dmgErr.message : String(dmgErr),
                },
                'DAMAGE_PROOF forensics evaluation failed; continuing with sanitized private attachment',
              );
            }
          }

          await this.attachSanitizedMediaToCopilotSession({
            sessionId,
            guestSessionId: sessionResolved.guestSessionId,
            userId: linkedUserId,
            orderCode: mirroredOrderCode ?? externalOrderSn,
            ingested,
            damageProofReport,
            correlationId,
          });
        } catch (mediaErr) {
          ssrfBlockedCount += 1;
          this.totalSsrfBlockedAttachments += 1;
          this.logger.warn(
            {
              sessionId,
              platform,
              mediaId: att.mediaId,
              err: mediaErr instanceof Error ? mediaErr.message : String(mediaErr),
            },
            'Omnichannel attachment blocked by Anti-SSRF / media validation guard',
          );
        }
      }

      // 2d. Evaluate Livestream Traffic Funnel (Tier-0 FAQ Cache -> Queue Depth Backpressure -> 1 Merged Copilot Turn)
      let tier0CacheHit = false;
      let backpressureTriggered = false;
      let replyTextToSend: string | null = null;
      let replyProductCards: OutboundProductCardInput[] = [];
      let sessionAiMuted = sessionResolved.aiMuted;

      const tier0 = this.trafficFunnel.evaluateTier0FaqCache({
        platform,
        text: mergedText,
        hasMediaAttachments: mergedAttachments.length > 0,
        externalOrderSn,
      });

      if (tier0.hit && tier0.replyTextVi && !sessionAiMuted) {
        tier0CacheHit = true;
        replyTextToSend = tier0.replyTextVi;
      } else {
        const slot = await this.trafficFunnel.tryAcquireLlmTurnSlot({
          platform,
          checkUpstreamLoad: true,
          correlationId,
        });

        if (!slot.acquired && slot.backpressureTriggered) {
          backpressureTriggered = true;
          if (!sessionAiMuted) {
            replyTextToSend = slot.holdingReplyVi;
          }
          // Flag session for online ORDER_STAFF priority handover
          await this.proxy
            .request({
              method: 'POST',
              url: `${this.config.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(sessionId)}/auto-dispatch`,
              body: {
                reason: 'OMNICHANNEL_LIVESTREAM_QUEUE_BACKPRESSURE',
                actorId: `omni:${platform.toLowerCase()}`,
                actorRole: 'GUEST_CUSTOMER',
              },
              correlationId,
              extraHeaders: {
                'x-internal-secret': this.config.internalServiceSecret,
              },
              timeoutMs: 4_000,
            })
            .catch(() => undefined);
        } else {
          try {
            const effectivePrompt =
              mergedText ||
              (ingestedAttachmentKeys.length > 0
                ? '[Khách hàng gửi hình ảnh minh chứng trên kênh Omnichannel]'
                : '[Tin nhắn khách hàng]');

            const copilotTurnResp = await this.proxy.request({
              method: 'POST',
              url: `${this.config.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
              body: {
                message: effectivePrompt,
                ...(sessionResolved.guestSessionId
                  ? { guestSessionId: sessionResolved.guestSessionId }
                  : {}),
                ...(senderDisplayName ? { customerDisplayName: senderDisplayName } : {}),
                context: {
                  sourcePlatform: platform,
                  externalThreadId,
                  ...(externalOrderSn ? { externalOrderSn } : {}),
                  ...(mirroredOrderCode ? { orderCode: mirroredOrderCode } : {}),
                  coalescedEventCount: events.length,
                },
              },
              correlationId,
              extraHeaders: {
                'x-internal-secret': this.config.internalServiceSecret,
                ...(linkedUserId ? { 'x-user-id': linkedUserId } : {}),
                ...(sessionResolved.guestSessionId
                  ? { 'x-guest-session-id': sessionResolved.guestSessionId }
                  : {}),
              },
              timeoutMs: 25_000,
            });

            if (copilotTurnResp.ok) {
              const turnRoot = asPlainRecord(copilotTurnResp.body);
              const turnData = asPlainRecord(turnRoot?.data) ?? turnRoot;
              const updatedSession = asPlainRecord(turnData?.session);
              if (typeof updatedSession?.aiMuted === 'boolean') {
                sessionAiMuted = updatedSession.aiMuted;
              }
              const assistantMsg = asPlainRecord(turnData?.assistantMessage);
              const chatResponse = asPlainRecord(turnData?.chatResponse);
              const candidateReply =
                (typeof assistantMsg?.contentRedacted === 'string' &&
                assistantMsg.contentRedacted.trim()
                  ? assistantMsg.contentRedacted.trim()
                  : null) ??
                (typeof chatResponse?.answer === 'string' && chatResponse.answer.trim()
                  ? chatResponse.answer.trim()
                  : null) ??
                (typeof turnData?.reply === 'string' && turnData.reply.trim()
                  ? turnData.reply.trim()
                  : null);

              if (candidateReply && !sessionAiMuted) {
                replyTextToSend = candidateReply;
                replyProductCards = extractProductCardsFromCopilotTurn(turnData);
              }
            }
          } finally {
            slot.release();
          }
        }
      }

      // 2e. Deliver outbound reply through PlatformPolicyGuard + Exponential Backoff (CHK-06 & CHK-09)
      let outboundOutcome: DeliverOutboundReplyOutcome | null = null;
      if (replyTextToSend && !sessionAiMuted) {
        outboundOutcome = await this.outboundDelivery.deliverOutboundReply({
          sessionId,
          platform,
          externalThreadId,
          externalRecipientId: lastEvent.externalSenderId,
          text: replyTextToSend,
          visibility: 'PUBLIC',
          productCards: replyProductCards,
          replyWindowExpiresAt,
          isSandboxSimulation,
          correlationId,
        });
      }

      // 2f. Broadcast Realtime Socket.io notification to CHAT_ADMIN_QUEUE_ROOM (Layer-5 Redacted!)
      await this.broadcastOmnichannelTurnToRealtime({
        sessionId,
        platform,
        externalThreadId,
        externalOrderSn,
        mirroredOrderCode,
        mergedText,
        mergedBubbleCount: events.length,
        ingestedAttachmentKeys,
        damageProofReports,
        tier0CacheHit,
        backpressureTriggered,
        outboundStatus: outboundOutcome?.status ?? null,
        correlationId,
      });

      return {
        threadKey,
        platform,
        externalThreadId,
        sessionId,
        mergedEventIds,
        mergedBubbleCount: events.length,
        mergedText,
        externalOrderSn,
        mirroredOrderCode,
        ingestedAttachmentKeys,
        ssrfBlockedCount,
        damageProofReports,
        tier0CacheHit,
        backpressureTriggered,
        outboundOutcome,
        broadcastedAdminRoom: CHAT_ADMIN_QUEUE_ROOM,
      };
    });
  }

  private async resolveOmnichannelSession(params: {
    platform: OmnichannelPlatform;
    externalThreadId: string;
    externalOrderSn: string | null;
    replyWindowExpiresAt: string | null;
    senderDisplayName: string | null;
    shortBadgeVi: string;
    correlationId: string;
  }): Promise<{
    sessionId: string;
    guestSessionId: string | null;
    aiMuted: boolean;
    wasCreated: boolean;
  }> {
    const guestSessionId = `omni_${params.platform.toLowerCase()}_${crypto
      .createHash('sha256')
      .update(params.externalThreadId, 'utf8')
      .digest('hex')
      .slice(0, 16)}`;

    const resp = await this.proxy.request({
      method: 'POST',
      url: `${this.config.mcpCopilotUrl}/internal/chatbot/omnichannel/threads/resolve-session`,
      body: {
        sourcePlatform: params.platform,
        externalThreadId: params.externalThreadId,
        externalOrderSn: params.externalOrderSn,
        replyWindowExpiresAt: params.replyWindowExpiresAt,
        guestSessionId,
        title: params.senderDisplayName
          ? `[${params.shortBadgeVi}] ${params.senderDisplayName}`
          : `[${params.shortBadgeVi}] Hội thoại đa kênh`,
      },
      correlationId: params.correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 6_000,
    });

    if (resp.ok) {
      const root = asPlainRecord(resp.body);
      const data = asPlainRecord(root?.data) ?? root;
      const session = asPlainRecord(data?.session) ?? data;
      const resolvedId =
        typeof (data?.id ?? session?.id) === 'string' &&
        String(data?.id ?? session?.id).trim()
          ? String(data?.id ?? session?.id).trim()
          : null;
      if (resolvedId) {
        return {
          sessionId: resolvedId,
          guestSessionId:
            typeof session?.guestSessionId === 'string' && session.guestSessionId.trim()
              ? session.guestSessionId.trim()
              : guestSessionId,
          aiMuted: Boolean(session?.aiMuted),
          wasCreated: Boolean(data?.wasCreated),
        };
      }
    }

    const fallbackSessionId = `sess-${params.platform.toLowerCase()}-${crypto
      .createHash('sha256')
      .update(params.externalThreadId, 'utf8')
      .digest('hex')
      .slice(0, 16)}`;

    return {
      sessionId: fallbackSessionId,
      guestSessionId,
      aiMuted: false,
      wasCreated: false,
    };
  }

  private async resolveCrossChannelBlindIdentity(params: {
    platform: OmnichannelPlatform;
    externalSenderHash: string;
    senderDisplayName: string | null;
    externalOrderSn: string | null;
    wasCreated: boolean;
    correlationId: string;
  }): Promise<string | null> {
    const resp = await this.proxy.request({
      method: 'POST',
      url: `${this.config.mcpCopilotUrl}/internal/chatbot/omnichannel/identities/resolve`,
      body: {
        sourcePlatform: params.platform,
        externalSenderHash: params.externalSenderHash,
        senderDisplayName: params.senderDisplayName,
        externalOrderSn: params.externalOrderSn,
        incrementSessionCount: params.wasCreated,
      },
      correlationId: params.correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 5_000,
    });

    if (!resp.ok) {
      return null;
    }
    const root = asPlainRecord(resp.body);
    const data = asPlainRecord(root?.data) ?? root;
    const identity = asPlainRecord(data?.identity);
    if (typeof identity?.linkedUserId === 'string' && identity.linkedUserId.trim()) {
      return identity.linkedUserId.trim();
    }
    if (Array.isArray(data?.linkedUserIds) && typeof data.linkedUserIds[0] === 'string') {
      return data.linkedUserIds[0].trim();
    }
    return null;
  }

  private async mirrorExternalOrderIfPresent(params: {
    platform: OmnichannelPlatform;
    externalOrderSn: string | null;
    externalSenderHash: string;
    linkedUserId: string | null;
    rawMetadata: Record<string, unknown>;
    correlationId: string;
  }): Promise<string | null> {
    const cleanSn = params.externalOrderSn?.trim() ?? '';
    const parsedExtPlatform = ExternalMarketplacePlatformSchema.safeParse(
      params.platform,
    );
    if (!cleanSn || !parsedExtPlatform.success) {
      return null;
    }

    const explicitOrderObj = asPlainRecord(params.rawMetadata.externalOrder);
    const rawItems = Array.isArray(explicitOrderObj?.items)
      ? explicitOrderObj.items
      : Array.isArray(params.rawMetadata.items)
        ? params.rawMetadata.items
        : null;

    // If no verified structured platform items were carried in webhook metadata,
    // only link an existing legitimate order from order-rma; NEVER fabricate a
    // fake DELIVERED / OMNI-SYNC-PLACEHOLDER order from unverified free-text chat!
    if (!rawItems || rawItems.length === 0) {
      const lookup = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/internal/orders/by-external-sn?externalOrderSn=${encodeURIComponent(cleanSn)}&orderChannel=${encodeURIComponent(parsedExtPlatform.data)}`,
        correlationId: params.correlationId,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
        timeoutMs: 4_500,
      });
      if (lookup.ok) {
        const lookupData =
          asPlainRecord(asPlainRecord(lookup.body)?.data) ?? asPlainRecord(lookup.body);
        const existingOrder = asPlainRecord(lookupData?.order);
        if (
          lookupData?.matched === true &&
          typeof existingOrder?.orderCode === 'string' &&
          existingOrder.orderCode.trim()
        ) {
          return existingOrder.orderCode.trim();
        }
      }
      return null;
    }

    const normalizedItems = rawItems;

    const subtotalVnd =
      typeof explicitOrderObj?.subtotalVnd === 'number'
        ? Math.max(0, Math.round(explicitOrderObj.subtotalVnd))
        : 0;
    const grandTotalVnd =
      typeof explicitOrderObj?.grandTotalVnd === 'number'
        ? Math.max(0, Math.round(explicitOrderObj.grandTotalVnd))
        : subtotalVnd;

    const mirrorResp = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/internal/orders/mirror-external`,
      body: {
        orderChannel: parsedExtPlatform.data,
        externalOrderSn: cleanSn,
        userId: params.linkedUserId,
        externalBuyerHash: params.externalSenderHash,
        status:
          typeof explicitOrderObj?.status === 'string'
            ? explicitOrderObj.status
            : OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        subtotalVnd,
        shippingFeeVnd: 0,
        voucherDiscountVnd: 0,
        grandTotalVnd,
        items: normalizedItems,
      },
      correlationId: params.correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 6_000,
    });

    if (mirrorResp.ok) {
      const data =
        asPlainRecord(asPlainRecord(mirrorResp.body)?.data) ??
        asPlainRecord(mirrorResp.body);
      if (typeof data?.orderCode === 'string' && data.orderCode.trim()) {
        return data.orderCode.trim();
      }
    }
    return null;
  }

  private async attachSanitizedMediaToCopilotSession(params: {
    sessionId: string;
    guestSessionId: string | null;
    userId: string | null;
    orderCode: string | null;
    ingested: Awaited<ReturnType<OmnichannelMediaIngestorService['ingestAttachment']>>;
    damageProofReport: DamageProofForensicsReport | null;
    correlationId: string;
  }): Promise<void> {
    const attachmentType =
      params.ingested.attachmentHint === OmnichannelAttachmentHint.DAMAGE_PROOF
        ? 'DAMAGE_PROOF'
        : params.ingested.attachmentHint === OmnichannelAttachmentHint.BANK_RECEIPT
          ? 'BANK_RECEIPT'
          : 'AUTO';

    await this.proxy.request({
      method: 'POST',
      url: `${this.config.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(params.sessionId)}/attachments`,
      body: {
        attachmentId: params.ingested.attachmentId,
        attachmentType,
        minioBucket: params.ingested.minioBucket,
        minioObjectKey: params.ingested.minioObjectKey,
        mimeType: 'image/png',
        byteSize: params.ingested.byteSize,
        phashHex: params.ingested.phashHex,
        piiRedacted: params.ingested.piiRedacted,
        detectedRotationDeg: params.ingested.detectedRotationDeg,
        redactedRegions: params.ingested.redactedRegions,
        detectedQrPayloads: params.ingested.detectedQrPayloads,
        extractedOrderRefs: params.ingested.extractedOrderCodes,
        extractedAmountVnd: params.ingested.extractedAmountVnd,
        extractedTxRef: params.ingested.extractedTxRef,
        orderCode: params.orderCode,
        ...(params.damageProofReport
          ? { damageProofForensics: params.damageProofReport }
          : {}),
        ...(params.guestSessionId ? { guestSessionId: params.guestSessionId } : {}),
        ...(params.userId ? { userId: params.userId } : {}),
      },
      correlationId: params.correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 8_000,
    });
  }

  private async broadcastOmnichannelTurnToRealtime(params: {
    sessionId: string;
    platform: OmnichannelPlatform;
    externalThreadId: string;
    externalOrderSn: string | null;
    mirroredOrderCode: string | null;
    mergedText: string;
    mergedBubbleCount: number;
    ingestedAttachmentKeys: string[];
    damageProofReports: DamageProofForensicsReport[];
    tier0CacheHit: boolean;
    backpressureTriggered: boolean;
    outboundStatus: string | null;
    correlationId: string;
  }): Promise<void> {
    const safePayload = redactRestrictedFields(
      {
        sessionId: params.sessionId,
        channel: ChatChannel.STOREFRONT,
        sourcePlatform: params.platform,
        externalThreadId: params.externalThreadId,
        externalOrderSn: params.externalOrderSn,
        orderCode: params.mirroredOrderCode,
        lastMessagePreview: params.mergedText.slice(0, 180) || '[Hình ảnh đính kèm]',
        mergedBubbleCount: params.mergedBubbleCount,
        attachmentCount: params.ingestedAttachmentKeys.length,
        hasDamageProofForensics: params.damageProofReports.length > 0,
        damageProofForensics: params.damageProofReports[0] ?? null,
        tier0CacheHit: params.tier0CacheHit,
        backpressureTriggered: params.backpressureTriggered,
        outboundDeliveryStatus: params.outboundStatus,
        awaitingStaffReply: params.backpressureTriggered,
        unreadStaffCount: params.backpressureTriggered ? 1 : 0,
        correlationId: params.correlationId,
        timestamp: new Date().toISOString(),
      },
      [Role.ORDER_STAFF],
    );

    const eventType = params.backpressureTriggered
      ? CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED
      : CHAT_SOCKET_EVENTS.MESSAGE;

    const eventData = await recordChatEventForReplay(
      params.sessionId,
      eventType,
      safePayload,
      {
        notifyAdminQueue: true,
        broadcastToSessionRoom: true,
        redisOverride: this.redis,
      },
    );

    this.realtimeGateway?.emitChatEvent(params.sessionId, eventType, eventData, {
      notifyAdminQueue: true,
      broadcastToSessionRoom: true,
    });
    this.rootRealtimeGateway?.emitChatEvent(params.sessionId, eventType, eventData, {
      notifyAdminQueue: true,
      broadcastToSessionRoom: true,
    });
  }

  private async claimIdempotentEventKey(
    platform: OmnichannelPlatform,
    eventId: string,
    nowMs: number,
  ): Promise<boolean> {
    const dedupKey = `omni:dedup:${platform}:${eventId}`;
    const redisResult = await this.redis.setNxWithTtlSafe(
      dedupKey,
      '1',
      OMNICHANNEL_DEDUP_TTL_SECONDS,
    );
    if (redisResult !== null) {
      return redisResult;
    }

    // In-memory TTL fallback when Redis is offline
    this.pruneExpiredLocalDedup(nowMs);
    const existingExpiry = this.localDedupExpiryMap.get(dedupKey);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return false;
    }
    this.localDedupExpiryMap.set(
      dedupKey,
      nowMs + OMNICHANNEL_DEDUP_TTL_SECONDS * 1000,
    );
    return true;
  }

  private pruneExpiredLocalDedup(nowMs: number): void {
    if (this.localDedupExpiryMap.size <= MAX_LOCAL_DEDUP_ENTRIES) {
      return;
    }
    for (const [key, exp] of this.localDedupExpiryMap.entries()) {
      if (exp <= nowMs) {
        this.localDedupExpiryMap.delete(key);
      }
    }
    while (this.localDedupExpiryMap.size > MAX_LOCAL_DEDUP_ENTRIES) {
      const oldest = this.localDedupExpiryMap.keys().next().value;
      if (oldest === undefined) break;
      this.localDedupExpiryMap.delete(oldest);
    }
  }

  private scheduleTrackedTimer(fn: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      if (!this.destroyed) {
        fn();
      }
    }, Math.max(1, delayMs));
    this.activeTimers.add(timer);
    return timer;
  }

  private clearBufferTimers(buffer: PendingThreadCoalesceBuffer): void {
    if (buffer.debounceTimer) {
      clearTimeout(buffer.debounceTimer);
      this.activeTimers.delete(buffer.debounceTimer);
      buffer.debounceTimer = null;
    }
    if (buffer.maxWaitTimer) {
      clearTimeout(buffer.maxWaitTimer);
      this.activeTimers.delete(buffer.maxWaitTimer);
      buffer.maxWaitTimer = null;
    }
  }

  private async runInKeyedMutex<T>(
    chains: Map<string, Promise<unknown>>,
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const nextChain = previous.then(() => currentGate);
    chains.set(key, nextChain);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (chains.get(key) === nextChain) {
        chains.delete(key);
      }
    }
  }

  private resolveDebounceMs(): number {
    return this.config.omnichannelDebounceMs ?? DEFAULT_OMNICHANNEL_DEBOUNCE_MS;
  }

  private resolveMaxCoalesceWaitMs(): number {
    return (
      this.config.omnichannelMaxCoalesceWaitMs ??
      DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS
    );
  }
}
