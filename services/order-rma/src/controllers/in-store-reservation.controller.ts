import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  asRecord,
  createApiResponse,
  ErrorCode,
  type ApiResponse,
  type InStoreReservationResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  type HeaderBag,
} from '@atelier/observability';
import {
  ApiDomainException,
  assertInternalSecret,
  extractHeader,
} from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import {
  InStoreReservationService,
  type CompletePosReservationResult,
  type ListInStoreReservationsResult,
  type ReleaseExpiredReservationsResult,
} from '../services/in-store-reservation.service';

@Controller(['internal/reservations/in-store', 'internal/showrooms/reservations'])
export class InStoreReservationController {
  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly reservationService: InStoreReservationService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createInStoreReservation(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InStoreReservationResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const payload = { ...(asRecord(body) ?? {}) };
    const headerUserId = extractHeader(headers, 'x-user-id');
    const headerIdempotencyKey =
      extractHeader(headers, 'idempotency-key') ??
      extractHeader(headers, 'Idempotency-Key');

    if (!payload.userId && headerUserId) {
      payload.userId = headerUserId;
    }
    if (!payload.idempotencyKey && headerIdempotencyKey) {
      payload.idempotencyKey = headerIdempotencyKey;
    }

    const data = await this.reservationService.createInStoreReservation(payload, {
      correlationId,
      traceparent,
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get()
  async listInStoreReservations(
    @Query('page') pageRaw: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Query('status') status: string | undefined,
    @Query('reservationStatus') reservationStatus: string | undefined,
    @Query('pickupWarehouseId') pickupWarehouseId: string | undefined,
    @Query('warehouseId') warehouseId: string | undefined,
    @Query('reservationChannel') reservationChannel: string | undefined,
    @Query('channel') channel: string | undefined,
    @Query('search') search: string | undefined,
    @Query('q') q: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListInStoreReservationsResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);

    const page = pageRaw ? Number.parseInt(pageRaw, 10) : undefined;
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;

    const data = await this.reservationService.listReservations({
      page: Number.isFinite(page) ? page : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      status: status ?? reservationStatus,
      pickupWarehouseId: pickupWarehouseId ?? warehouseId,
      reservationChannel: reservationChannel ?? channel,
      search: search ?? q,
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('sweep-expired')
  @HttpCode(HttpStatus.OK)
  async sweepExpiredReservations(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ReleaseExpiredReservationsResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const rec = asRecord(body) ?? {};
    let overrideNow: Date | undefined;
    if (typeof rec.now === 'string' && rec.now.trim().length > 0) {
      const parsedMs = Date.parse(rec.now.trim());
      if (!Number.isFinite(parsedMs)) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Tham số now không đúng định dạng ISO-8601.',
        );
      }
      overrideNow = new Date(parsedMs);
    }

    const data = await this.reservationService.releaseExpiredReservations(overrideNow, {
      correlationId,
      traceparent,
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(':orderCode')
  async getReservationByOrderCode(
    @Param('orderCode') orderCode: string,
    @Query('customerPhone') customerPhone: string | undefined,
    @Query('phone') phoneQuery: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InStoreReservationResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);

    const actorId = extractHeader(headers, 'x-user-id') ?? null;
    const phone =
      customerPhone?.trim() ||
      phoneQuery?.trim() ||
      extractHeader(headers, 'x-customer-phone') ||
      null;
    const portalScope = extractHeader(headers, 'x-portal-scope') ?? null;
    const rawRoles = extractHeader(headers, 'x-actor-roles') ?? extractHeader(headers, 'x-user-roles');
    const actorRoles = rawRoles
      ? rawRoles
          .split(',')
          .map((role) => role.trim().toUpperCase())
          .filter(Boolean)
      : [];

    const data = await this.reservationService.getReservationByOrderCode(orderCode, {
      actorId,
      phone,
      portalScope,
      actorRoles,
    });
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(':orderCode/check-in')
  @HttpCode(HttpStatus.OK)
  async checkInReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InStoreReservationResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);

    const rec = asRecord(body) ?? {};
    const staffId =
      (typeof rec.staffId === 'string' && rec.staffId.trim()) ||
      (typeof rec.staffActorId === 'string' && rec.staffActorId.trim()) ||
      (typeof rec.checkedInByUserId === 'string' && rec.checkedInByUserId.trim()) ||
      extractHeader(headers, 'x-user-id') ||
      null;
    const staffEmail =
      (typeof rec.staffEmail === 'string' && rec.staffEmail.trim()) ||
      (typeof rec.staffActorEmail === 'string' && rec.staffActorEmail.trim()) ||
      (typeof rec.checkedInByEmail === 'string' && rec.checkedInByEmail.trim()) ||
      extractHeader(headers, 'x-user-email') ||
      null;
    const note = typeof rec.note === 'string' ? rec.note.trim() : null;

    const data = await this.reservationService.checkInReservation(orderCode, {
      staffId,
      staffEmail,
      note,
    });

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(':orderCode/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InStoreReservationResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const rec = asRecord(body) ?? {};
    const actorId =
      (typeof rec.actorId === 'string' && rec.actorId.trim()) ||
      (typeof rec.userId === 'string' && rec.userId.trim()) ||
      extractHeader(headers, 'x-user-id') ||
      null;
    const actorLabel =
      (typeof rec.actorLabel === 'string' && rec.actorLabel.trim()) ||
      (typeof rec.cancelledBy === 'string' && rec.cancelledBy.trim()) ||
      extractHeader(headers, 'x-user-email') ||
      null;
    const phone =
      (typeof rec.customerPhone === 'string' && rec.customerPhone.trim()) ||
      (typeof rec.phone === 'string' && rec.phone.trim()) ||
      extractHeader(headers, 'x-customer-phone') ||
      null;
    const portalScope = extractHeader(headers, 'x-portal-scope') ?? null;
    const rawRoles = extractHeader(headers, 'x-actor-roles') ?? extractHeader(headers, 'x-user-roles');
    const actorRoles = rawRoles
      ? rawRoles
          .split(',')
          .map((role) => role.trim().toUpperCase())
          .filter(Boolean)
      : [];
    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : null;

    const data = await this.reservationService.cancelReservation(
      orderCode,
      { actorId, actorLabel, phone, portalScope, actorRoles },
      reason,
      { correlationId, traceparent },
    );

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(':orderCode/release')
  @HttpCode(HttpStatus.OK)
  async releaseReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<InStoreReservationResponse>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const actorId = extractHeader(headers, 'x-user-id') ?? null;
    const actorLabel = extractHeader(headers, 'x-user-email') ?? null;
    const portalScope = extractHeader(headers, 'x-portal-scope') ?? 'ADMIN_PORTAL';
    const rawRoles = extractHeader(headers, 'x-actor-roles') ?? extractHeader(headers, 'x-user-roles');
    const actorRoles = rawRoles
      ? rawRoles
          .split(',')
          .map((role) => role.trim().toUpperCase())
          .filter(Boolean)
      : ['ORDER_STAFF'];

    const data = await this.reservationService.releaseReservation(
      orderCode,
      body,
      { actorId, actorLabel, portalScope, actorRoles },
      { correlationId, traceparent },
    );

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(':orderCode/complete-pos')
  @HttpCode(HttpStatus.OK)
  async completePosReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CompletePosReservationResult>> {
    assertInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const traceparent = getOrCreateTraceparent(headers);

    const actorId = extractHeader(headers, 'x-user-id') ?? null;
    const actorEmail = extractHeader(headers, 'x-user-email') ?? null;

    const data = await this.reservationService.completePosReservation(
      orderCode,
      body,
      { actorId, actorEmail },
      { correlationId, traceparent },
    );

    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
