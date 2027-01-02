import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
} from '@nestjs/common';
import {
  createApiResponse,
  ErrorCode,
  type ApiResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { assertInternalSecret, readHeader } from '../common/internal-secret';
import { NOTIFY_CONFIG_TOKEN, type NotifyReviewConfig } from '../config/env';
import {
  OmnichannelOrderCardDispatcher,
  type ListDispatchedOrderCardsResult,
  type OmnichannelOrderCardDispatchInput,
  type OmnichannelOrderCardDispatchResponse,
} from './omnichannel-order-card.dispatcher';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Unwraps either a direct `OmnichannelOrderCardPayload` OR a Local HTTP Outbox Relay
 * envelope `{ eventId, routingKey, payload }` (preserving `eventId` for idempotency).
 */
function unwrapDispatchEnvelope(
  rawBody: unknown,
  headerOutboxEventId?: string,
): {
  payload: OmnichannelOrderCardDispatchInput;
  idempotencyKey?: string;
} {
  if (!isRecord(rawBody)) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Request body must be a JSON object.',
    });
  }

  const nestedPayload = rawBody.payload;
  const hasNestedPayload =
    isRecord(nestedPayload) &&
    (typeof rawBody.routingKey === 'string' ||
      typeof rawBody.eventId === 'string' ||
      typeof rawBody.eventType === 'string' ||
      typeof rawBody.eventName === 'string');

  const inner: Record<string, unknown> = hasNestedPayload ? nestedPayload : rawBody;
  const envelopeEventId =
    hasNestedPayload && typeof rawBody.eventId === 'string' && rawBody.eventId.trim().length > 0
      ? rawBody.eventId.trim()
      : undefined;
  const bodyIdempotencyKey =
    typeof inner.idempotencyKey === 'string' && inner.idempotencyKey.trim().length > 0
      ? inner.idempotencyKey.trim()
      : undefined;

  const idempotencyKey = headerOutboxEventId ?? envelopeEventId ?? bodyIdempotencyKey;

  return {
    payload: inner as unknown as OmnichannelOrderCardDispatchInput,
    idempotencyKey,
  };
}

@Controller('internal/notify/order-cards')
export class OmnichannelOrderCardController {
  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly dispatcher: OmnichannelOrderCardDispatcher,
  ) {}

  @Post('dispatch')
  @HttpCode(HttpStatus.OK)
  async dispatchOrderCard(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OmnichannelOrderCardDispatchResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const headerOutboxEventId = readHeader(headers, 'x-outbox-event-id');

    const { payload, idempotencyKey } = unwrapDispatchEnvelope(rawBody, headerOutboxEventId);

    const result = await this.dispatcher.dispatchOrderCard(payload, {
      idempotencyKey,
      correlationId,
      isSandboxSimulation: Boolean(payload.isSandboxSimulation || payload.isSandboxDryRun),
    });

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }

  @Get()
  async listDispatchedOrderCards(
    @Query('page') pageRaw: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('pageSize') pageSizeRaw: string | undefined,
    @Query('channel') channel: string | undefined,
    @Query('orderCode') orderCode: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListDispatchedOrderCardsResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);

    const result = await this.dispatcher.listDispatchedOrderCards({
      page: parseOptionalPositiveInt(pageRaw),
      limit: parseOptionalPositiveInt(limitRaw ?? pageSizeRaw),
      channel: channel?.trim() || undefined,
      orderCode: orderCode?.trim() || undefined,
    });

    return createApiResponse(result, {
      correlationId,
      service: this.config.serviceName,
    });
  }
}
