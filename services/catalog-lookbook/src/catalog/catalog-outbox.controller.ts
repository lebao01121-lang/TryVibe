import { randomUUID } from 'node:crypto';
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
import {
  asRecord,
  createApiResponse,
  ErrorCode,
  EVENT_NAMES,
  readSingleHeader,
  type ApiResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { assertCatalogInternalSecret } from '../editorial/editorial-articles.controller';
import { CatalogWacSyncConsumer } from './catalog-wac-sync.consumer';

/**
 * P0-02: Local HTTP Outbox Relay receiver (`POST /internal/events/outbox`) for `catalog-lookbook`.
 * Guarded by fail-closed timing-safe `x-internal-secret` / `x-internal-service-secret` and
 * delegates idempotently to `CatalogWacSyncConsumer`.
 */
@Controller('internal/events')
export class CatalogOutboxController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(CatalogWacSyncConsumer)
    private readonly wacSyncConsumer: CatalogWacSyncConsumer,
  ) {}

  @Post('outbox')
  @HttpCode(HttpStatus.OK)
  async receiveOutboxEvent(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<Record<string, unknown>>> {
    assertCatalogInternalSecret(headers, this.config.infra.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);

    const body = asRecord(rawBody);
    if (!body) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Outbox event payload must be a JSON object',
      });
    }

    const routingKey = String(
      body.routingKey ??
        body.eventType ??
        body.eventName ??
        readSingleHeader(headers, 'x-outbox-routing-key') ??
        readSingleHeader(headers, 'x-event-type') ??
        '',
    ).trim();

    if (!routingKey) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Missing routingKey / eventType in outbox relay payload',
      });
    }

    const eventId = String(
      body.eventId ??
        readSingleHeader(headers, 'x-outbox-event-id') ??
        randomUUID(),
    ).trim();

    if (routingKey === EVENT_NAMES.INVENTORY_WAC_UPDATED) {
      const result = await this.wacSyncConsumer.handleInventoryWacUpdated({
        eventId,
        payload: body.payload ?? body,
      });
      return createApiResponse(
        {
          accepted: true,
          routingKey,
          eventId,
          ...result,
        },
        { correlationId, service: SERVICE_NAME },
      );
    }

    if (routingKey === EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED) {
      const result = await this.wacSyncConsumer.handleStockAvailabilityChanged({
        eventId,
        payload: body.payload ?? body,
      });
      return createApiResponse(
        {
          accepted: true,
          routingKey,
          eventId,
          ...result,
        },
        { correlationId, service: SERVICE_NAME },
      );
    }

    return createApiResponse(
      {
        accepted: true,
        ignored: true,
        routingKey,
        eventId,
      },
      { correlationId, service: SERVICE_NAME },
    );
  }
}
