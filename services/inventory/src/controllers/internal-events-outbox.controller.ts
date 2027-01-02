import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { asRecord, ErrorCode } from '@atelier/contracts';
import { LOCAL_HTTP_OUTBOX_HEADERS } from '@atelier/db-client';
import {
  ApiDomainException,
  getCorrelationIdFromRequest,
  getTraceparentFromRequest,
} from '../common/api-exception';
import { assertInternalSecret, readHeaderValue } from '../common/internal-secret';
import { INVENTORY_CONFIG_TOKEN, type InventoryConfig } from '../config/env';
import { InventoryOutboxEventsWorker } from '../infra/outbox-events.worker';

export interface InventoryOutboxInboundHttpResponse {
  ok: true;
  handled: boolean;
  duplicate: boolean;
  ignored?: boolean;
  eventId: string;
  routingKey: string;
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
 * `x-internal-service-secret` and delegates to `InventoryOutboxEventsWorker.handleDomainEvent`
 * (idempotent via `processed_events`).
 */
@Controller('internal/events')
export class InternalEventsOutboxController {
  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly outboxWorker: InventoryOutboxEventsWorker,
  ) {}

  @Post('outbox')
  @HttpCode(HttpStatus.OK)
  async handleOutboxEvent(
    @Body() rawBody: unknown,
    @Req() req: Request,
  ): Promise<InventoryOutboxInboundHttpResponse> {
    assertInternalSecret(req, this.config.internalServiceSecret);

    const body = asRecord(rawBody);
    if (!body) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Outbox event body must be a JSON object.',
      );
    }

    const eventId =
      readStringField(body, 'eventId', 'event_id', 'id') ??
      readHeaderValue(req, LOCAL_HTTP_OUTBOX_HEADERS.EVENT_ID);
    const routingKey =
      readStringField(
        body,
        'routingKey',
        'routing_key',
        'eventType',
        'eventName',
        'event_name',
      ) ?? readHeaderValue(req, LOCAL_HTTP_OUTBOX_HEADERS.ROUTING_KEY);

    if (!eventId || !routingKey) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Outbox event requires non-empty eventId and routingKey.',
        {
          hasEventId: Boolean(eventId),
          hasRoutingKey: Boolean(routingKey),
        },
      );
    }

    const payload = asRecord(body.payload) ?? body;
    const correlationId =
      readStringField(body, 'correlationId', 'correlation_id') ??
      getCorrelationIdFromRequest(req);
    const traceparent =
      readStringField(body, 'traceparent') ?? getTraceparentFromRequest(req);

    const outcome = await this.outboxWorker.handleDomainEvent({
      eventId,
      routingKey,
      payload,
      correlationId,
      traceparent,
    });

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
