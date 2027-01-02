import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSessionStatus,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  getChatSessionRoom,
  ChatStreamEventPayloadSchema,
  InternalChatRealtimeEventSchema,
  ModelStylingComboUpdatedEventSchema,
  ModelStylingSocketEvents,
  type ApiResponse,
  type ChatBroadcastEventName,
  type ModelComboRenderStatus,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  verifyInternalSecretToken,
  type HeaderBag,
  type Logger,
} from '@atelier/observability';
import type { Request } from 'express';
import { BffRedisService } from '../common/redis.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import { sanitizePublicModelStylingPayload } from '../storefront/model-styling-inventory.service';
import {
  CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
  getUserRealtimeRoom,
  isAdminOnlyChatSocketEvent,
  isTransientChatRealtimeEvent,
  RealtimeGateway,
  recordChatEventForReplay,
  recordOrderEventForReplay,
  recordTryOnEventForReplay,
  RootRealtimeGateway,
  type ChatRealtimeEventName,
  type OrderRealtimeEventName,
  type TryOnRealtimeEventName,
} from './realtime.gateway';

const ALLOWED_TRYON_EVENTS: ReadonlySet<string> = new Set([
  'tryon:progress',
  'tryon:completed',
  'tryon:failed',
]);

const ALLOWED_ORDER_EVENTS: ReadonlySet<string> = new Set([
  'order:paid',
  'order:updated',
  'order:packed',
  'order:shipped',
  'order:delivered',
  'payment:late-alert',
]);

const DEFAULT_ADMIN_QUEUE_CHAT_EVENTS: ReadonlySet<ChatBroadcastEventName> = new Set([
  CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
  CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
  CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
  CHAT_SOCKET_EVENTS.SESSION_CLOSED,
  CHAT_SOCKET_EVENTS.SLA_WARNING,
  CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
  CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
]);

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractInboxSyncFields(
  flatRest: Record<string, unknown>,
  nestedPayload: Record<string, unknown>,
): Record<string, unknown> {
  const nestedSession = asPlainRecord(nestedPayload.session) ?? asPlainRecord(flatRest.session);
  const pick = <T>(key: string, validator: (v: unknown) => v is T): T | undefined => {
    for (const src of [nestedPayload, flatRest, nestedSession]) {
      if (src && validator(src[key])) {
        return src[key] as T;
      }
    }
    return undefined;
  };
  const isNonNegNum = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
  const isNullableStr = (v: unknown): v is string | null =>
    typeof v === 'string' || v === null;
  const isRecordVal = (v: unknown): v is Record<string, unknown> => asPlainRecord(v) !== null;

  const out: Record<string, unknown> = {};
  const unreadStaffCount = pick('unreadStaffCount', isNonNegNum);
  if (unreadStaffCount !== undefined) out.unreadStaffCount = Math.floor(unreadStaffCount);

  const awaitingStaffReply = pick('awaitingStaffReply', isBool);
  if (awaitingStaffReply !== undefined) out.awaitingStaffReply = awaitingStaffReply;

  const lastMessagePreview = pick('lastMessagePreview', isNullableStr);
  if (lastMessagePreview !== undefined) out.lastMessagePreview = lastMessagePreview;

  const lastCustomerMessageAt = pick('lastCustomerMessageAt', isNullableStr);
  if (lastCustomerMessageAt !== undefined) out.lastCustomerMessageAt = lastCustomerMessageAt;

  const lastStaffReadAt = pick('lastStaffReadAt', isNullableStr);
  if (lastStaffReadAt !== undefined) out.lastStaffReadAt = lastStaffReadAt;

  const tabCounts = pick('tabCounts', isRecordVal);
  if (tabCounts !== undefined) out.tabCounts = tabCounts;

  const resolvedAt = pick('resolvedAt', isNullableStr);
  if (resolvedAt !== undefined) out.resolvedAt = resolvedAt;

  const resolvedByUserId = pick('resolvedByUserId', isNullableStr);
  if (resolvedByUserId !== undefined) out.resolvedByUserId = resolvedByUserId;

  const resolvedByRole = pick('resolvedByRole', isNullableStr);
  if (resolvedByRole !== undefined) out.resolvedByRole = resolvedByRole;

  const hasPendingManualReconciliation = pick('hasPendingManualReconciliation', isBool);
  if (hasPendingManualReconciliation !== undefined) {
    out.hasPendingManualReconciliation = hasPendingManualReconciliation;
  }

  return out;
}

export interface InternalChatEventBody {
  event?: string;
  sessionId?: string;
  channel?: string;
  status?: string;
  aiMuted?: boolean;
  notifyAdminQueue?: boolean;
  broadcastToAdminQueue?: boolean;
  broadcastToSessionRoom?: boolean;
  payload?: Record<string, unknown>;
  timestamp?: string;
  emittedAt?: string;
  [key: string]: unknown;
}

export interface InternalTryOnEventBody {
  event?: string;
  sessionId?: string;
  errorCode?: string | null;
  providerDisplayBadge?: string | null;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface InternalOrderEventBody {
  event?: string;
  orderId?: string;
  orderCode?: string;
  status?: string;
  shipment?: Record<string, unknown> | null;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface InternalModelStylingComboUpdatedBody {
  userId?: string;
  requestedByUserId?: string;
  targetUserId?: string;
  userIds?: string[];
  subscriberUserIds?: string[];
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

const timingSafeSecretEqual = verifyInternalSecretToken;

@Controller('internal/realtime')
export class InternalRealtimeController {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(RealtimeGateway) private readonly realtimeGateway: RealtimeGateway,
    @Inject(RootRealtimeGateway) private readonly rootRealtimeGateway: RootRealtimeGateway,
  ) {}

  @Post('tryon-event')
  @HttpCode(HttpStatus.OK)
  async broadcastTryOnEvent(
    @Body() body: InternalTryOnEventBody | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<{ broadcasted: boolean; room: string; event: TryOnRealtimeEventName }>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertInternalSecret(req, correlationId);

    const eventName = typeof body?.event === 'string' ? body.event.trim() : '';
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';

    if (!ALLOWED_TRYON_EVENTS.has(eventName) || !sessionId) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Body must include valid event (tryon:progress | tryon:completed | tryon:failed) and non-empty sessionId.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const typedEvent = eventName as TryOnRealtimeEventName;
    const nestedPayload: Record<string, unknown> =
      body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? body.payload
        : {};
    const flatRest: Record<string, unknown> = {};
    if (body && typeof body === 'object') {
      for (const [k, v] of Object.entries(body)) {
        if (k !== 'event' && k !== 'sessionId' && k !== 'payload') {
          flatRest[k] = v;
        }
      }
    }

    const mergedPayload: Record<string, unknown> = {
      ...flatRest,
      ...nestedPayload,
    };
    if (mergedPayload.errorCode === undefined && typeof mergedPayload.error_code === 'string') {
      mergedPayload.errorCode = mergedPayload.error_code;
    }
    if (
      mergedPayload.providerDisplayBadge === undefined &&
      typeof mergedPayload.provider_display_badge === 'string'
    ) {
      mergedPayload.providerDisplayBadge = mergedPayload.provider_display_badge;
    }

    const eventData = await recordTryOnEventForReplay(
      sessionId,
      typedEvent,
      mergedPayload,
      this.redis,
    );
    this.realtimeGateway.emitTryOnEvent(sessionId, typedEvent, eventData);
    this.rootRealtimeGateway.emitTryOnEvent(sessionId, typedEvent, eventData);

    const room = `tryon:${sessionId}`;
    this.logger.info(
      { room, event: typedEvent, correlationId },
      'Broadcasted AI Try-On realtime event to Socket.io rooms (/realtime and /)',
    );

    return createApiResponse(
      {
        broadcasted: true,
        room,
        event: typedEvent,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  /**
   * Internal callback invoked by `ai-tryon (:4009)` when a Tier-2 Model Styling
   * on-demand combo render job updates (QUEUED / RENDERING / SUCCEEDED / FAILED / CANCELLED_SUPERSEDED).
   * - Requires valid timing-safe `x-internal-secret`.
   * - Validates payload against `ModelStylingComboUpdatedEventSchema`.
   * - Applies Layer-5 `sanitizePublicModelStylingPayload()` before emitting.
   * - Broadcasts `model-styling:combo-updated` directly to authenticated `user:<userId>`
   *   rooms on both `/realtime` and `/` namespaces WITHOUT touching `atelier:ws:replay:*`.
   */
  @Post('model-styling/combo-updated')
  @HttpCode(HttpStatus.OK)
  async broadcastModelStylingComboUpdated(
    @Body() body: InternalModelStylingComboUpdatedBody | undefined,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      broadcasted: boolean;
      event: typeof ModelStylingSocketEvents.COMBO_UPDATED;
      room: string;
      rooms: string[];
      jobId: string;
      comboHash: string;
      status: ModelComboRenderStatus;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertInternalSecret(req, correlationId);

    const rawBody =
      body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const nestedPayload =
      rawBody.payload &&
      typeof rawBody.payload === 'object' &&
      !Array.isArray(rawBody.payload)
        ? rawBody.payload
        : {};

    const targetUserIds = new Set<string>();
    for (const candidate of [
      rawBody.userId,
      rawBody.requestedByUserId,
      rawBody.targetUserId,
      nestedPayload.userId,
      nestedPayload.requestedByUserId,
      nestedPayload.targetUserId,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        targetUserIds.add(candidate.trim());
      }
    }
    const rawUserIds =
      rawBody.userIds ?? rawBody.subscriberUserIds ?? nestedPayload.userIds;
    if (Array.isArray(rawUserIds)) {
      for (const entry of rawUserIds) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          targetUserIds.add(entry.trim());
        }
      }
    }

    if (targetUserIds.size === 0) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Body must include at least one authenticated target userId (userId | requestedByUserId | userIds).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const candidateEvent: Record<string, unknown> = {
      ...rawBody,
      ...nestedPayload,
    };
    const parsed = ModelStylingComboUpdatedEventSchema.safeParse(candidateEvent);
    if (!parsed.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid model-styling:combo-updated event payload.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const sanitizedEvent = sanitizePublicModelStylingPayload(parsed.data);
    const rooms: string[] = [];
    for (const userId of targetUserIds) {
      this.realtimeGateway.emitModelStylingComboUpdated(userId, sanitizedEvent);
      this.rootRealtimeGateway.emitModelStylingComboUpdated(userId, sanitizedEvent);
      rooms.push(getUserRealtimeRoom(userId));
    }

    this.logger.info(
      {
        rooms,
        event: ModelStylingSocketEvents.COMBO_UPDATED,
        jobId: sanitizedEvent.jobId,
        comboHash: sanitizedEvent.comboHash,
        status: sanitizedEvent.status,
        correlationId,
      },
      'Broadcasted model-styling:combo-updated event to authenticated user rooms (/realtime and /)',
    );

    return createApiResponse(
      {
        broadcasted: true,
        event: ModelStylingSocketEvents.COMBO_UPDATED,
        room: rooms[0],
        rooms,
        jobId: sanitizedEvent.jobId,
        comboHash: sanitizedEvent.comboHash,
        status: sanitizedEvent.status,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  @Post('order-event')
  @HttpCode(HttpStatus.OK)
  async broadcastOrderEvent(
    @Body() body: InternalOrderEventBody | undefined,
    @Req() req: Request,
  ): Promise<ApiResponse<{ broadcasted: boolean; rooms: string[]; event: OrderRealtimeEventName }>> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertInternalSecret(req, correlationId);

    const eventName = typeof body?.event === 'string' ? body.event.trim() : '';
    const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
    const orderCode = typeof body?.orderCode === 'string' ? body.orderCode.trim() : '';

    if (!ALLOWED_ORDER_EVENTS.has(eventName) || (!orderId && !orderCode)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Body must include valid order event (order:paid | order:updated | ...) and orderCode or orderId.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const typedEvent = eventName as OrderRealtimeEventName;
    const keys = [orderCode, orderId].filter((k) => k.length > 0);
    const rooms = Array.from(new Set(keys.map((k) => `order:${k}`)));

    const nestedPayload: Record<string, unknown> =
      body?.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? body.payload
        : {};
    const flatRest: Record<string, unknown> = {};
    if (body && typeof body === 'object') {
      for (const [k, v] of Object.entries(body)) {
        if (k !== 'event' && k !== 'payload') {
          flatRest[k] = v;
        }
      }
    }

    const mergedPayload: Record<string, unknown> = {
      ...flatRest,
      ...nestedPayload,
      ...(orderId ? { orderId } : {}),
      ...(orderCode ? { orderCode } : {}),
      timestamp: new Date().toISOString(),
    };

    const eventData = await recordOrderEventForReplay(keys, typedEvent, mergedPayload, this.redis);
    this.realtimeGateway.emitOrderEvent(keys, typedEvent, eventData);
    this.rootRealtimeGateway.emitOrderEvent(keys, typedEvent, eventData);

    this.logger.info(
      { rooms, event: typedEvent, correlationId },
      'Broadcasted Order realtime event to Socket.io rooms (/realtime and /)',
    );

    return createApiResponse(
      {
        broadcasted: true,
        rooms,
        event: typedEvent,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  @Post('chat-event')
  @HttpCode(HttpStatus.OK)
  async broadcastChatEvent(
    @Body() body: InternalChatEventBody | undefined,
    @Req() req: Request,
  ): Promise<
    ApiResponse<{
      broadcasted: boolean;
      room: string;
      rooms: string[];
      event: ChatRealtimeEventName;
      notifyAdminQueue: boolean;
      broadcastToSessionRoom: boolean;
      timestamp: string;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertInternalSecret(req, correlationId);

    const parsed = InternalChatRealtimeEventSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Body must include valid chat event (chat:message | chat:typing | chat:handover:requested | chat:handover:taken | chat:handover:released | chat:session:closed | chat:sla:warning | chat:stream | chat:session_unread_updated | chat:session_resolved) and non-empty sessionId.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const input = parsed.data;
    const typedEvent: ChatRealtimeEventName = input.event;
    const sessionId = input.sessionId;
    const channel = input.channel ?? ChatChannel.STOREFRONT;
    const timestamp = input.timestamp ?? input.emittedAt ?? new Date().toISOString();

    if (isTransientChatRealtimeEvent(typedEvent)) {
      return this.broadcastChatStreamChunk(body, input, correlationId, timestamp);
    }

    const flatRest: Record<string, unknown> = {};
    if (body && typeof body === 'object') {
      for (const [k, v] of Object.entries(body)) {
        if (
          k !== 'event' &&
          k !== 'sessionId' &&
          k !== 'payload' &&
          k !== 'notifyAdminQueue' &&
          k !== 'broadcastToAdminQueue' &&
          k !== 'broadcastToSessionRoom'
        ) {
          flatRest[k] = v;
        }
      }
    }

    const nestedPayload =
      input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
        ? input.payload
        : {};

    const explicitBroadcastToSessionRoom =
      typeof body?.broadcastToSessionRoom === 'boolean'
        ? body.broadcastToSessionRoom
        : undefined;
    const isAdminOnlyEvent = isAdminOnlyChatSocketEvent(typedEvent);
    // Zero-Trust: internal admin-only events (`chat:sla:warning`, `chat:session_unread_updated`,
    // `chat:session_resolved`, `chat:internal_whisper`) must NEVER broadcast to customer `chat:<sessionId>` rooms
    const broadcastToSessionRoom = isAdminOnlyEvent
      ? false
      : explicitBroadcastToSessionRoom !== false;

    const inboxSyncFields = extractInboxSyncFields(flatRest, nestedPayload);
    const hasUnreadOrAwaiting =
      (typeof inboxSyncFields.unreadStaffCount === 'number' &&
        inboxSyncFields.unreadStaffCount > 0) ||
      inboxSyncFields.awaitingStaffReply === true;

    const explicitNotifyQueue = input.notifyAdminQueue ?? input.broadcastToAdminQueue;
    const notifyAdminQueue = isAdminOnlyEvent
      ? true
      : typeof explicitNotifyQueue === 'boolean'
        ? explicitNotifyQueue
        : DEFAULT_ADMIN_QUEUE_CHAT_EVENTS.has(typedEvent) ||
          (typedEvent === CHAT_SOCKET_EVENTS.MESSAGE &&
            (input.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
              input.status === ChatSessionStatus.AGENT_HANDLING ||
              input.aiMuted === true ||
              hasUnreadOrAwaiting));

    const mergedPayload: Record<string, unknown> = {
      ...flatRest,
      ...nestedPayload,
      ...inboxSyncFields,
      sessionId,
      channel,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.aiMuted !== undefined ? { aiMuted: input.aiMuted } : {}),
      payload: nestedPayload,
      correlationId: input.correlationId ?? correlationId,
      timestamp,
    };

    const eventData = await recordChatEventForReplay(sessionId, typedEvent, mergedPayload, {
      notifyAdminQueue,
      broadcastToSessionRoom,
      redisOverride: this.redis,
    });

    this.realtimeGateway.emitChatEvent(sessionId, typedEvent, eventData, {
      notifyAdminQueue,
      broadcastToSessionRoom,
    });
    this.rootRealtimeGateway.emitChatEvent(sessionId, typedEvent, eventData, {
      notifyAdminQueue,
      broadcastToSessionRoom,
    });

    const sessionRoom = getChatSessionRoom(sessionId);
    const adminQueueRoom =
      channel === ChatChannel.STOREFRONT
        ? CHAT_ADMIN_QUEUE_ROOM
        : CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM;
    const rooms: string[] = [];
    if (broadcastToSessionRoom) {
      rooms.push(sessionRoom);
    }
    if (notifyAdminQueue) {
      rooms.push(adminQueueRoom);
    }
    const primaryRoom = broadcastToSessionRoom ? sessionRoom : adminQueueRoom;

    this.logger.info(
      {
        rooms,
        event: typedEvent,
        channel,
        notifyAdminQueue,
        broadcastToSessionRoom,
        correlationId,
      },
      'Broadcasted Chatbot realtime event to Socket.io rooms (/realtime and /)',
    );

    return createApiResponse(
      {
        broadcasted: true,
        room: primaryRoom,
        rooms,
        event: typedEvent,
        notifyAdminQueue,
        broadcastToSessionRoom,
        timestamp,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  /**
   * `chat:stream` — Local AI token streaming chunk. Validated against
   * `ChatStreamEventPayloadSchema`, forwarded ONLY to the customer `chat:<sessionId>` room
   * (never admin queues) and NEVER persisted into the Redis replay buffer: reconnect replay
   * must only contain complete persisted messages (`chat:message`).
   */
  private broadcastChatStreamChunk(
    body: InternalChatEventBody | undefined,
    input: { sessionId: string; channel?: ChatChannel; payload: Record<string, unknown>; correlationId?: string },
    correlationId: string,
    timestamp: string,
  ): ApiResponse<{
    broadcasted: boolean;
    room: string;
    rooms: string[];
    event: ChatRealtimeEventName;
    notifyAdminQueue: boolean;
    broadcastToSessionRoom: boolean;
    timestamp: string;
  }> {
    const sessionId = input.sessionId;
    const pick = (key: string): unknown =>
      input.payload[key] !== undefined ? input.payload[key] : body?.[key];
    const streamParsed = ChatStreamEventPayloadSchema.safeParse({
      sessionId,
      streamId: pick('streamId'),
      delta: pick('delta') ?? '',
      accumulatedText: pick('accumulatedText'),
      done: pick('done'),
      ...(pick('stageLabel') !== undefined ? { stageLabel: pick('stageLabel') } : {}),
      emittedAt:
        typeof pick('emittedAt') === 'string' ? (pick('emittedAt') as string) : timestamp,
    });
    if (!streamParsed.success) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'chat:stream payload must include streamId, delta, accumulatedText and boolean done.',
          { issues: streamParsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const channel = input.channel ?? ChatChannel.STOREFRONT;
    const eventData: Record<string, unknown> = {
      event: CHAT_SOCKET_EVENTS.STREAM,
      ...streamParsed.data,
      channel,
      correlationId: input.correlationId ?? correlationId,
      timestamp,
    };
    const emitOptions = { notifyAdminQueue: false, broadcastToSessionRoom: true };
    this.realtimeGateway.emitChatEvent(sessionId, CHAT_SOCKET_EVENTS.STREAM, eventData, emitOptions);
    this.rootRealtimeGateway.emitChatEvent(
      sessionId,
      CHAT_SOCKET_EVENTS.STREAM,
      eventData,
      emitOptions,
    );

    const sessionRoom = getChatSessionRoom(sessionId);
    if (streamParsed.data.done) {
      this.logger.info(
        {
          room: sessionRoom,
          event: CHAT_SOCKET_EVENTS.STREAM,
          streamId: streamParsed.data.streamId,
          chars: streamParsed.data.accumulatedText.length,
          correlationId,
        },
        'Completed Chatbot token stream broadcast (session room only, not replay-buffered)',
      );
    }

    return createApiResponse(
      {
        broadcasted: true,
        room: sessionRoom,
        rooms: [sessionRoom],
        event: CHAT_SOCKET_EVENTS.STREAM,
        notifyAdminQueue: false,
        broadcastToSessionRoom: true,
        timestamp,
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );
  }

  private assertInternalSecret(req: Request, correlationId: string): void {
    const rawSecret = req.headers['x-internal-secret'];
    const providedSecret = Array.isArray(rawSecret) ? rawSecret[0] : rawSecret;

    if (
      typeof providedSecret !== 'string' ||
      providedSecret.length === 0 ||
      !timingSafeSecretEqual(providedSecret, this.config.internalServiceSecret)
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Invalid or missing x-internal-secret header.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }
}
