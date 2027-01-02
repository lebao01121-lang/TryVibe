import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
} from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { LOCAL_HTTP_OUTBOX_HEADERS } from '@atelier/db-client';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import { assertInternalSecret, readHeader } from '../common/internal-secret';
import { NOTIFY_CONFIG_TOKEN, type NotifyReviewConfig } from '../config/env';
import { NotifyMessagingLifecycleService } from './notify-messaging.service';

export interface OutboxInboundHttpResponse {
  ok: true;
  handled: boolean;
  duplicate: boolean;
  ignored?: boolean;
  eventId: string;
  routingKey: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readStringField(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Local HTTP Outbox Relay ingress (`POST /internal/events/outbox`) for AMQP-offline
 * (`LOCAL_DEV_HARNESS`) runs. Guarded by constant-time `x-internal-secret` /
 * `x-internal-service-secret` and delegates to `NotifyMessagingLifecycleService.consumeDomainEvent`
 * (idempotent via `processed_events(consumer_group = 'notify-review', event_id)`).
 */
@Controller('internal/events')
export class InternalEventsOutboxController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    @Inject(NotifyMessagingLifecycleService)
    private readonly messaging: NotifyMessagingLifecycleService,
  ) {}

  @Post('outbox')
  @HttpCode(HttpStatus.OK)
  async handleOutboxEvent(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<OutboxInboundHttpResponse> {
    assertInternalSecret(headers, this.config.internalServiceSecret);

    if (!isPlainObject(rawBody)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Outbox event body must be a JSON object.',
      });
    }

    const eventId =
      readStringField(rawBody, 'eventId', 'event_id', 'id') ??
      readHeader(headers, LOCAL_HTTP_OUTBOX_HEADERS.EVENT_ID);
    const routingKey =
      readStringField(rawBody, 'routingKey', 'routing_key', 'eventType', 'eventName', 'event_name') ??
      readHeader(headers, LOCAL_HTTP_OUTBOX_HEADERS.ROUTING_KEY);

    if (!eventId || !routingKey) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Outbox event requires non-empty eventId and routingKey.',
        details: {
          hasEventId: Boolean(eventId),
          hasRoutingKey: Boolean(routingKey),
        },
      });
    }

    const payload = isPlainObject(rawBody.payload) ? rawBody.payload : rawBody;
    const correlationId =
      readStringField(rawBody, 'correlationId', 'correlation_id') ??
      getOrCreateCorrelationId(headers);
    const traceparent =
      readStringField(rawBody, 'traceparent') ??
      getOrCreateTraceparent(headers);

    const outcome = await this.messaging.consumeDomainEvent(
      routingKey,
      eventId,
      payload,
      correlationId,
      traceparent,
    );

    return {
      ok: true,
      handled: outcome.processed,
      duplicate: outcome.duplicate,
      ...(outcome.ignored ? { ignored: true } : {}),
      eventId,
      routingKey,
    };
  }
}
