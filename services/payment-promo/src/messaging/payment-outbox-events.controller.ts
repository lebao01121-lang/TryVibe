import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
} from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret } from '../common/internal-auth.util';
import { PaymentApiException } from '../common/payment-api.exception';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import { PaymentMessagingLifecycleService } from './payment-messaging.service';

function readHeaderString(headers: HeaderBag, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, raw] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === lower) {
      const val = Array.isArray(raw) ? raw[0] : raw;
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return '';
}

function asPlainObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

export interface LocalHttpOutboxConsumeResponse {
  ok: true;
  handled: boolean;
  duplicate: boolean;
  eventId: string;
  routingKey: string;
  result: Record<string, unknown>;
}

@Controller('internal/events')
export class PaymentOutboxEventsController {
  constructor(
    private readonly messagingService: PaymentMessagingLifecycleService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  @Post('outbox')
  @HttpCode(HttpStatus.OK)
  async consumeLocalHttpOutboxEvent(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<LocalHttpOutboxConsumeResponse> {
    assertInternalSecret(headers, this.config);

    const body = asPlainObject(rawBody);
    const routingKey = (
      (typeof body.routingKey === 'string' && body.routingKey.trim()) ||
      (typeof body.eventType === 'string' && body.eventType.trim()) ||
      (typeof body.eventName === 'string' && body.eventName.trim()) ||
      readHeaderString(headers, 'x-outbox-routing-key') ||
      readHeaderString(headers, 'x-event-type')
    ).trim();

    if (!routingKey) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu routingKey / eventType trong sự kiện outbox.',
      );
    }

    const correlationId =
      (typeof body.correlationId === 'string' && body.correlationId.trim()) ||
      getOrCreateCorrelationId(headers);

    const eventId = (
      (typeof body.eventId === 'string' && body.eventId.trim()) ||
      readHeaderString(headers, 'x-outbox-event-id') ||
      correlationId
    ).trim();

    const payload =
      body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : body;

    const result = await this.messagingService.consumeDomainEvent(
      routingKey,
      eventId,
      payload,
      correlationId,
    );

    const duplicate = result.duplicate === true;
    const ignored = result.ignored === true;
    const handled = !ignored && !duplicate && result.processed !== false;

    return {
      ok: true,
      handled,
      duplicate,
      eventId,
      routingKey,
      result,
    };
  }
}
