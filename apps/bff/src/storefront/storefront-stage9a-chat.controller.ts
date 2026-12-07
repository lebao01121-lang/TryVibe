import { createHash } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatHandoverEventType,
  ChatSessionStatus,
  ClaimGuestChatSessionsSchema,
  createApiErrorResponse,
  CreateChatSessionSchema,
  ErrorCode,
  RequestChatHandoverSchema,
  Role,
  SendChatSessionMessageSchema,
  SubmitChatSessionFeedbackSchema,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { buildCanonicalQueryString } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { CustomerAuthGuard, JwtAuthGuard } from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import { sanitizeStorefrontChatPayload } from './storefront-bff.controller';

const STOREFRONT_CHAT_RATE_LIMIT = 20;
const STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT = 30;
const STOREFRONT_CHAT_RATE_WINDOW_SECONDS = 60;

const PRIVILEGED_SPOOFABLE_HEADERS = [
  'x-user-id',
  'x-user-roles',
  'x-actor-roles',
  'x-actor-id',
  'x-supplier-id',
  'x-internal-secret',
  'x-user-email',
  'x-user-name',
  'x-loyalty-tier',
  'x-mfa-verified',
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  return asRecord(rec.data) ?? rec;
}

function extractCookieValue(req: Request, names: readonly string[]): string | null {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const wanted = new Set(names);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!wanted.has(name)) continue;
    try {
      const val = decodeURIComponent(part.slice(idx + 1).trim()).trim();
      if (val.length > 0) return val;
    } catch {
      const rawVal = part.slice(idx + 1).trim();
      if (rawVal.length > 0) return rawVal;
    }
  }
  return null;
}

function stripPiiUnmaskedKeys(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripPiiUnmaskedKeys(item, seen));
    }
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (
        lower === 'contentencryptedref' ||
        lower === 'content_encrypted_ref' ||
        lower === 'contentunmasked' ||
        lower === 'content_unmasked'
      ) {
        continue;
      }
      out[key] = stripPiiUnmaskedKeys(entry, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

@Controller('bff/v1/storefront/chat')
@UseGuards(CustomerAuthGuard)
export class StorefrontStage9aChatController {
  private readonly chatRateWindows = new Map<string, number[]>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
    @Inject(RealtimeGateway) private readonly realtimeGateway: RealtimeGateway,
    @Inject(RootRealtimeGateway) private readonly rootRealtimeGateway: RootRealtimeGateway,
  ) {}

  // ============================================================================
  // 1. GET /bff/v1/storefront/chat/sessions — List User / Guest Sessions
  // ============================================================================

  @Get('sessions')
  async listSessions(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req, undefined, query);

    const forwardedQuery: Record<string, unknown> = {
      ...(typeof query.status === 'string' && query.status.trim()
        ? { status: query.status.trim() }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
      ...(user ? { userId: user.sub } : {}),
      guestSessionId,
    };
    const qs = buildCanonicalQueryString(forwardedQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions${qs ? `?${qs}` : ''}`,
      req: user ? req : undefined,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 2. POST /bff/v1/storefront/chat/sessions — Create New Storefront Session
  // ============================================================================

  @Post('sessions')
  async createSession(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req, body);

    const allowed = await this.enforceChatRateLimit(
      req,
      res,
      user,
      guestSessionId,
      clientIp,
      correlationId,
    );
    if (!allowed) return;

    const rawBody = asRecord(body) ?? {};
    const parsed = CreateChatSessionSchema.safeParse(rawBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin khởi tạo phiên tư vấn không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardedBody: Record<string, unknown> = {
      ...parsed.data,
      channel: ChatChannel.STOREFRONT,
      portal: 'STOREFRONT',
      guestSessionId,
      ...(user ? { userId: user.sub } : {}),
      context: {
        ...(parsed.data.context ?? {}),
        portal: 'STOREFRONT',
        actorType: user ? 'CUSTOMER' : 'GUEST_CUSTOMER',
        guestSessionId,
        ...(user ? { userId: user.sub, loyaltyTier: user.loyaltyTier } : {}),
      },
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions`,
      req: user ? req : undefined,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 3. POST /bff/v1/storefront/chat/sessions/claim-guest — JWT Required!
  // ============================================================================

  @Post('sessions/claim-guest')
  @UseGuards(JwtAuthGuard)
  async claimGuestSessions(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    const allowed = await this.enforceChatRateLimit(
      req,
      res,
      user,
      user.sub,
      clientIp,
      correlationId,
    );
    if (!allowed) return;

    const rawBody = asRecord(body) ?? {};
    const headerGuestRaw = req.headers['x-guest-session-id'];
    const headerGuest = Array.isArray(headerGuestRaw) ? headerGuestRaw[0] : headerGuestRaw;
    const cookieGuest = extractCookieValue(req, [
      'atelier_guest_session',
      'atelier_guest_session_id',
    ]);
    const guestCandidate =
      typeof rawBody.guestSessionId === 'string' && rawBody.guestSessionId.trim().length > 0
        ? rawBody.guestSessionId.trim()
        : typeof headerGuest === 'string' && headerGuest.trim().length > 0
          ? headerGuest.trim()
          : cookieGuest ?? '';

    const parsed = ClaimGuestChatSessionsSchema.safeParse({
      guestSessionId: guestCandidate,
    });
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã phiên khách vãng lai (guestSessionId) hợp lệ để đồng bộ lịch sử trò chuyện.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/claim-guest`,
      req,
      body: {
        guestSessionId: parsed.data.guestSessionId,
        userId: user.sub,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, parsed.data.guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 4. GET /bff/v1/storefront/chat/sessions/:id — Session Transcript Detail
  // ============================================================================

  @Get('sessions/:id')
  async getSessionById(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req);
    const trimmedId = id.trim();

    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên trò chuyện không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const qs = buildCanonicalQueryString({
      ...(user ? { userId: user.sub } : {}),
      guestSessionId,
    });

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}${qs ? `?${qs}` : ''}`,
      req: user ? req : undefined,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 5. DELETE /bff/v1/storefront/chat/sessions/:id — Delete / Archive Session
  // ============================================================================

  @Delete('sessions/:id')
  async deleteSession(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req);
    const trimmedId = id.trim();

    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên trò chuyện không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const qs = buildCanonicalQueryString({
      ...(user ? { userId: user.sub } : {}),
      guestSessionId,
    });

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}${qs ? `?${qs}` : ''}`,
      req: user ? req : undefined,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 6. POST /bff/v1/storefront/chat/sessions/:id/messages — Send Turn
  // ============================================================================

  @Post('sessions/:id/messages')
  async sendMessage(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req, body);

    const allowed = await this.enforceChatRateLimit(
      req,
      res,
      user,
      guestSessionId,
      clientIp,
      correlationId,
    );
    if (!allowed) return;

    const trimmedId = id.trim();
    const rawBody = asRecord(body) ?? {};
    const normalizedMessage =
      typeof rawBody.message === 'string'
        ? rawBody.message
        : typeof rawBody.prompt === 'string'
          ? rawBody.prompt
          : '';

    const parsed = SendChatSessionMessageSchema.safeParse({
      ...rawBody,
      message: normalizedMessage,
    });
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tin nhắn tư vấn cần có từ 1 đến 4000 ký tự.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const existingContext = asRecord(parsed.data.context) ?? {};
    const forwardedBody: Record<string, unknown> = {
      message: parsed.data.message,
      channel: ChatChannel.STOREFRONT,
      portal: 'STOREFRONT',
      guestSessionId,
      ...(user ? { userId: user.sub } : {}),
      ...(parsed.data.bodyProfile ? { bodyProfile: parsed.data.bodyProfile } : {}),
      ...(parsed.data.bypassCache !== undefined
        ? { bypassCache: parsed.data.bypassCache }
        : {}),
      ...(parsed.data.attributedTryonJobId
        ? { attributedTryonJobId: parsed.data.attributedTryonJobId }
        : {}),
      ...(parsed.data.attributedOrderCode
        ? { attributedOrderCode: parsed.data.attributedOrderCode }
        : {}),
      context: {
        ...existingContext,
        ...(parsed.data.bodyProfile ? { bodyProfile: parsed.data.bodyProfile } : {}),
        portal: 'STOREFRONT',
        actorType: user ? 'CUSTOMER' : 'GUEST_CUSTOMER',
        guestSessionId,
        ...(user ? { userId: user.sub, loyaltyTier: user.loyaltyTier } : {}),
      },
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}/messages`,
      req: user ? req : undefined,
      body: forwardedBody,
      correlationId,
      timeoutMs: 65_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 7. POST /bff/v1/storefront/chat/sessions/:id/feedback — CSAT 👍/👎
  // ============================================================================

  @Post('sessions/:id/feedback')
  async submitFeedback(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req, body);

    const allowed = await this.enforceChatRateLimit(
      req,
      res,
      user,
      guestSessionId,
      clientIp,
      correlationId,
    );
    if (!allowed) return;

    const trimmedId = id.trim();
    const rawBody = asRecord(body) ?? {};
    const normalizedRating =
      typeof rawBody.rating === 'string' ? rawBody.rating.trim().toUpperCase() : rawBody.rating;
    const parsed = SubmitChatSessionFeedbackSchema.safeParse({
      ...rawBody,
      rating: normalizedRating,
    });
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Đánh giá CSAT cần có rating (UP/DOWN) và messageId hoặc traceId.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}/feedback`,
      req: user ? req : undefined,
      body: {
        ...parsed.data,
        guestSessionId,
        ...(user ? { userId: user.sub } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 8. POST /bff/v1/storefront/chat/sessions/:id/handover — Escalate to Human
  // ============================================================================

  @Post('sessions/:id/handover')
  async requestHandover(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req, body);

    const allowed = await this.enforceChatRateLimit(
      req,
      res,
      user,
      guestSessionId,
      clientIp,
      correlationId,
    );
    if (!allowed) return;

    const trimmedId = id.trim();
    const rawBody = asRecord(body) ?? {};
    const parsed = RequestChatHandoverSchema.safeParse(rawBody);
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Yêu cầu gặp nhân viên tư vấn không hợp lệ.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}/handover`,
      req: user ? req : undefined,
      body: {
        ...parsed.data,
        guestSessionId,
        ...(user ? { userId: user.sub } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const alreadyBroadcasted = Boolean(dataObj?.realtimeBroadcasted);
      if (!alreadyBroadcasted) {
        const timestamp = new Date().toISOString();
        const eventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          {
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: false,
            eventType: ChatHandoverEventType.USER_REQUESTED,
            reason: parsed.data.reason ?? 'Khách hàng yêu cầu gặp nhân viên tư vấn',
            timestamp,
          },
          { notifyAdminQueue: true, redisOverride: this.redis },
        );
        this.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          eventData,
          { notifyAdminQueue: true },
        );
        this.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          eventData,
          { notifyAdminQueue: true },
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // Shared Security, Identity & 20 req/min Rate-Limit Helpers
  // ============================================================================

  private stripPrivilegedHeaders(req: Request): void {
    for (const key of PRIVILEGED_SPOOFABLE_HEADERS) {
      delete req.headers[key];
    }
  }

  private async resolveStorefrontIdentity(
    req: AuthenticatedRequest,
    body?: unknown,
    query?: Record<string, unknown>,
  ): Promise<{
    correlationId: string;
    clientIp: string;
    user: JwtAccessPayload | null;
    guestSessionId: string;
  }> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    const user = await this.jwtVerifier.verifyRequestOptional(req);

    const bodyObj = asRecord(body) ?? {};
    const headerGuestRaw = req.headers['x-guest-session-id'];
    const headerGuest = Array.isArray(headerGuestRaw) ? headerGuestRaw[0] : headerGuestRaw;
    const cookieGuest = extractCookieValue(req, [
      'atelier_guest_session',
      'atelier_guest_session_id',
    ]);
    const bodyGuest =
      typeof bodyObj.guestSessionId === 'string' && bodyObj.guestSessionId.trim().length > 0
        ? bodyObj.guestSessionId.trim()
        : undefined;
    const queryGuest =
      typeof query?.guestSessionId === 'string' && query.guestSessionId.trim().length > 0
        ? query.guestSessionId.trim()
        : undefined;

    const guestSessionId = (
      (typeof headerGuest === 'string' && headerGuest.trim().length > 0
        ? headerGuest.trim()
        : undefined) ??
      cookieGuest ??
      bodyGuest ??
      queryGuest ??
      `guest-${createHash('sha256').update(clientIp).digest('hex').slice(0, 16)}`
    ).slice(0, 128);

    return { correlationId, clientIp, user, guestSessionId };
  }

  private buildInternalHeaders(
    user: JwtAccessPayload | null,
    guestSessionId: string,
    clientIp: string,
  ): Record<string, string> {
    if (user) {
      return {
        'x-internal-secret': this.config.internalServiceSecret,
        'x-user-id': user.sub,
        'x-user-email': user.email,
        'x-user-roles': Role.CUSTOMER,
        'x-actor-roles': Role.CUSTOMER,
        'x-loyalty-tier': user.loyaltyTier,
        'x-guest-session-id': guestSessionId,
        'x-client-ip': clientIp,
        'X-Forwarded-For': clientIp,
      };
    }

    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-user-roles': 'GUEST_CUSTOMER',
      'x-actor-roles': 'GUEST_CUSTOMER',
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'X-Forwarded-For': clientIp,
    };
  }

  private async enforceChatRateLimit(
    req: Request,
    res: Response,
    user: JwtAccessPayload | null,
    guestSessionId: string,
    clientIp: string,
    correlationId: string,
  ): Promise<boolean> {
    const bypassHeader = req.headers['x-load-test-bypass'];
    if (this.config.nodeEnv !== 'production' && bypassHeader === '1') {
      res.setHeader('X-RateLimit-Limit', String(STOREFRONT_CHAT_RATE_LIMIT));
      res.setHeader('X-RateLimit-Remaining', String(STOREFRONT_CHAT_RATE_LIMIT));
      return true;
    }

    const rateKey = user ? `user:${user.sub}` : `guest:${guestSessionId}:${clientIp}`;
    const [primaryWindow, guestIpWindow] = await Promise.all([
      this.incrementChatRateWindow(rateKey, STOREFRONT_CHAT_RATE_WINDOW_SECONDS),
      user
        ? Promise.resolve(null)
        : this.incrementChatRateWindow(
            `guest-ip:${clientIp}`,
            STOREFRONT_CHAT_RATE_WINDOW_SECONDS,
          ),
    ]);

    const primaryExceeded = primaryWindow.count > STOREFRONT_CHAT_RATE_LIMIT;
    const guestIpExceeded =
      guestIpWindow !== null && guestIpWindow.count > STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT;
    const remaining = Math.max(0, STOREFRONT_CHAT_RATE_LIMIT - primaryWindow.count);

    res.setHeader('X-RateLimit-Limit', String(STOREFRONT_CHAT_RATE_LIMIT));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (primaryExceeded || guestIpExceeded) {
      const retryAfter = Math.max(
        1,
        primaryExceeded
          ? primaryWindow.retryAfterSeconds
          : (guestIpWindow?.retryAfterSeconds ?? 1),
      );
      const appliedLimit = primaryExceeded
        ? STOREFRONT_CHAT_RATE_LIMIT
        : STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(HttpStatus.TOO_MANY_REQUESTS).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          `Bạn đang gửi yêu cầu trò chuyện quá nhanh (giới hạn ${appliedLimit} lượt/phút). Vui lòng thử lại sau ${retryAfter} giây.`,
          {
            bucket: primaryExceeded ? 'storefront_chat' : 'storefront_chat_ip',
            limit: appliedLimit,
            windowSeconds: STOREFRONT_CHAT_RATE_WINDOW_SECONDS,
            retryAfterSeconds: retryAfter,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }

    return true;
  }

  private async incrementChatRateWindow(
    rateKey: string,
    windowSeconds: number,
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const currentSlot = Math.floor(nowMs / windowMs);
    const prevSlot = currentSlot - 1;
    const elapsedRatio = (nowMs % windowMs) / windowMs;
    const prevWeight = 1 - elapsedRatio;

    const hashedKey = createHash('sha256').update(rateKey).digest('hex').slice(0, 24);
    const currentKey = `rl:bff:storefront_chat:${hashedKey}:${currentSlot}`;
    const prevKey = `rl:bff:storefront_chat:${hashedKey}:${prevSlot}`;

    const currentRes = await this.redis.incrWithTtlSafe(currentKey, windowSeconds * 2);
    if (currentRes !== null) {
      const prevRaw = await this.redis.getSafe(prevKey);
      const prevCount = prevRaw ? Number.parseInt(prevRaw, 10) || 0 : 0;
      const weightedCount = Math.ceil(prevCount * prevWeight) + currentRes.count;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (nowMs % windowMs)) / 1000),
      );
      return { count: weightedCount, retryAfterSeconds };
    }

    const cutoff = nowMs - windowMs;
    const existing = this.chatRateWindows.get(rateKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    active.push(nowMs);
    this.chatRateWindows.set(rateKey, active);

    if (this.chatRateWindows.size > 1500) {
      for (const [k, timestamps] of this.chatRateWindows.entries()) {
        if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
          this.chatRateWindows.delete(k);
        }
      }
    }

    const oldest = active[0] ?? nowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000),
    );
    return { count: active.length, retryAfterSeconds };
  }
}
