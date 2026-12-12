import * as crypto from 'node:crypto';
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
  InternalChatRealtimeEventSchema,
  type ApiResponse,
  type ChatBroadcastEventName,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  type HeaderBag,
  type Logger,
} from '@atelier/observability';
import type { Request } from 'express';
import { BffRedisService } from '../common/redis.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import {
  CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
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
]);

export interface InternalChatEventBody {
  event?: string;
  sessionId?: string;
  channel?: string;
  status?: string;
  aiMuted?: boolean;
  notifyAdminQueue?: boolean;
  broadcastToAdminQueue?: boolean;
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

function timingSafeSecretEqual(provided: string, expected: string): boolean {
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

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
          'Body must include valid chat event (chat:message | chat:typing | chat:handover:requested | chat:handover:taken | chat:handover:released | chat:session:closed) and non-empty sessionId.',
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

    const flatRest: Record<string, unknown> = {};
    if (body && typeof body === 'object') {
      for (const [k, v] of Object.entries(body)) {
        if (
          k !== 'event' &&
          k !== 'sessionId' &&
          k !== 'payload' &&
          k !== 'notifyAdminQueue' &&
          k !== 'broadcastToAdminQueue'
        ) {
          flatRest[k] = v;
        }
      }
    }

    const nestedPayload =
      input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
        ? input.payload
        : {};

    const explicitNotifyQueue = input.notifyAdminQueue ?? input.broadcastToAdminQueue;
    const notifyAdminQueue =
      typeof explicitNotifyQueue === 'boolean'
        ? explicitNotifyQueue
        : DEFAULT_ADMIN_QUEUE_CHAT_EVENTS.has(typedEvent) ||
          (typedEvent === CHAT_SOCKET_EVENTS.MESSAGE &&
            (input.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
              input.status === ChatSessionStatus.AGENT_HANDLING ||
              input.aiMuted === true));

    const mergedPayload: Record<string, unknown> = {
      ...flatRest,
      ...nestedPayload,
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
      redisOverride: this.redis,
    });

    this.realtimeGateway.emitChatEvent(sessionId, typedEvent, eventData, {
      notifyAdminQueue,
    });
    this.rootRealtimeGateway.emitChatEvent(sessionId, typedEvent, eventData, {
      notifyAdminQueue,
    });

    const sessionRoom = getChatSessionRoom(sessionId);
    const adminQueueRoom =
      channel === ChatChannel.STOREFRONT
        ? CHAT_ADMIN_QUEUE_ROOM
        : CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM;
    const rooms = notifyAdminQueue ? [sessionRoom, adminQueueRoom] : [sessionRoom];

    this.logger.info(
      { rooms, event: typedEvent, channel, notifyAdminQueue, correlationId },
      'Broadcasted Chatbot realtime event to Socket.io rooms (/realtime and /)',
    );

    return createApiResponse(
      {
        broadcasted: true,
        room: sessionRoom,
        rooms,
        event: typedEvent,
        notifyAdminQueue,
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
