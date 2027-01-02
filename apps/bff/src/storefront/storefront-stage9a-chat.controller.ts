import { createHash } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  AbuseRestrictionLevel,
  boundedMapSet,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatErpVerificationStatus,
  ChatHandoverEventType,
  ChatSessionStatus,
  ClaimGuestChatSessionsSchema,
  createApiErrorResponse,
  createApiResponse,
  CreateChatSessionSchema,
  CustomerConfirmResolvedSchema,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileRecommendedAction,
  ErrorCode,
  EvaluateSizeExchangeRequestSchema,
  extractPurchaseReferences,
  HTTP_HEADERS,
  QuickSizeExchangeSubmitSchema,
  RequestChatHandoverSchema,
  Role,
  SendChatSessionMessageSchema,
  SubmitChatSessionFeedbackSchema,
  VerifyOrderProofRequestSchema,
  VerifyOrderProofResponseSchema,
  type AbuseStrikeSnapshot,
  type ChatSilentErpContext,
  type CustomerOrderProfile,
  type FollowUpReceiptReconciliation,
  type JwtAccessPayload,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  type HeaderBag,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  HttpProxyService,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import {
  normalizeValidEmail,
  rememberGuestSessionContactEmail,
  resolveAndDispatchCskhSupportEmailNonFatal,
} from '../common/cskh-support-email.helper';
import { BffRedisService } from '../common/redis.service';
import { buildCanonicalQueryString } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, isProductionRuntime, type BffConfig } from '../config/env';
import { isLoadTestBypassAllowed } from '../security/client-ip';
import {
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { resolveLiveCustomerLoyaltyTier } from '../realtime/order-realtime-broadcaster.helper';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import {
  buildAuthRequiredForServiceException,
  CustomerAuthGuard,
  JwtAuthGuard,
} from '../security/guards';
import { GuestOrderTokenService } from '../security/guest-order-token.service';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import {
  isPenalizedLegitimacyVerdict,
  ProgressiveAbuseGuardService,
} from '../security/progressive-abuse-guard.service';
import { CustomerOrderLegitimacyService } from './customer-order-legitimacy.service';
import { OrderProofVerificationService } from './order-proof-verification.service';
import { ReceiptErpCrossCheckService } from './receipt-erp-crosscheck.service';
import { SizeExchangeBffService } from './size-exchange-bff.service';
import { sanitizeStorefrontChatPayload } from './storefront-bff.controller';
import {
  attachCustomerOrderProfileToResponse,
  containsRawSqlOrPgliteInternalError,
  executeSendGuestOrderOtp,
  executeVerifyGuestOrderOtp,
  extractCookieValue,
  extractGuestOrderToken,
  extractStorefrontInboxUnreadSyncPayload,
  FRIENDLY_CHAT_DB_RECOVERY_ERROR_VI,
  GUEST_SESSION_COOKIE_NAME,
  mintSignedGuestSession,
  PRIVILEGED_SPOOFABLE_HEADERS,
  setSignedGuestSessionCookie,
  sha256Hex,
  signGuestSessionId,
  stripInternalWhisperMessagesForStorefront,
  stripPiiUnmaskedKeys,
  timingSafeStringEqual,
  VALID_GUEST_SESSION_ID_RE,
  verifySignedGuestSessionCookie,
  type StorefrontChatGuestContext,
} from './storefront-chat-guest.helper';
import {
  executeReconcileOrderPayment,
  executeStreamSessionAttachmentImage,
  extractDataObject,
  extractOrderCodeFromText,
  normalizeOptionalOrderCode,
  ORDER_CODE_IN_TEXT_RE,
  processUploadSessionAttachment,
  resolveSilentErpOrderContext,
  rewriteStorefrontSessionAttachmentUrls,
  tryReconcileFollowUpReceipt,
  type StorefrontChatProofContext,
} from './storefront-chat-proof.helper';

export {
  containsRawSqlOrPgliteInternalError,
  GUEST_SESSION_COOKIE_NAME,
  mintSignedGuestSession,
  signGuestSessionId,
  stripInternalWhisperMessagesForStorefront,
  verifySignedGuestSessionCookie,
};

const STOREFRONT_CHAT_RATE_LIMIT = 20;
const STOREFRONT_CHAT_GUEST_IP_RATE_LIMIT = 30;
const STOREFRONT_CHAT_RATE_WINDOW_SECONDS = 60;

const STOREFRONT_CHAT_SESSION_CREATE_LIMIT = 5;
const STOREFRONT_CHAT_SESSION_CREATE_WINDOW_SECONDS = 300;
const STOREFRONT_CHAT_HANDOVER_COOLDOWN_SECONDS = 60;

@Controller('bff/v1/storefront/chat')
export class StorefrontStage9aChatController {
  private readonly logger = createLogger('bff:storefront-chat');
  private readonly chatRateWindows = new Map<string, number[]>();
  private readonly fallbackOtpStore = new Map<
    string,
    { value: string; expiresAtMs: number }
  >();
  private readonly fallbackOtpAttempts = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  private readonly fallbackOtpCooldowns = new Map<string, number>();
  private readonly fallbackHandoverCooldowns = new Map<string, number>();
  private readonly fallbackOtpSendCounts = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  private readonly guestOrderTokenService: GuestOrderTokenService;
  private readonly receiptCrossCheck: ReceiptErpCrossCheckService;
  private readonly abuseGuard: ProgressiveAbuseGuardService;
  private readonly orderProofVerification: OrderProofVerificationService;
  private readonly customerOrderLegitimacy: CustomerOrderLegitimacyService;
  private readonly sizeExchangeBff: SizeExchangeBffService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
    @Inject(RealtimeGateway) private readonly realtimeGateway: RealtimeGateway,
    @Inject(RootRealtimeGateway) private readonly rootRealtimeGateway: RootRealtimeGateway,
    @Optional()
    @Inject(GuestOrderTokenService)
    guestOrderTokenService?: GuestOrderTokenService,
    @Optional()
    @Inject(ReceiptErpCrossCheckService)
    receiptErpCrossCheckService?: ReceiptErpCrossCheckService,
    @Optional()
    @Inject(ProgressiveAbuseGuardService)
    progressiveAbuseGuardService?: ProgressiveAbuseGuardService,
    @Optional()
    @Inject(OrderProofVerificationService)
    orderProofVerificationService?: OrderProofVerificationService,
    @Optional()
    @Inject(CustomerOrderLegitimacyService)
    customerOrderLegitimacyService?: CustomerOrderLegitimacyService,
    @Optional()
    @Inject(SizeExchangeBffService)
    sizeExchangeBffService?: SizeExchangeBffService,
  ) {
    this.guestOrderTokenService =
      guestOrderTokenService ?? new GuestOrderTokenService(config);
    this.receiptCrossCheck =
      receiptErpCrossCheckService ??
      new ReceiptErpCrossCheckService(config, proxy, redis, this.guestOrderTokenService);
    this.abuseGuard =
      progressiveAbuseGuardService ?? new ProgressiveAbuseGuardService(config, redis);
    this.orderProofVerification =
      orderProofVerificationService ?? new OrderProofVerificationService(config, proxy);
    this.customerOrderLegitimacy =
      customerOrderLegitimacyService ??
      new CustomerOrderLegitimacyService(config, proxy, redis);
    this.sizeExchangeBff =
      sizeExchangeBffService ?? new SizeExchangeBffService(config, proxy);
  }

  private sendSafeMcpProxyResponse(
    res: Response,
    upstream: ProxyResponseResult,
    correlationId: string,
    transform?: (payload: unknown) => unknown,
  ): void {
    if (containsRawSqlOrPgliteInternalError(upstream.body, upstream.rawText)) {
      this.logger.warn(
        {
          correlationId,
          upstreamStatus: upstream.status,
        },
        'Sanitized downstream mcp-copilot raw SQL/PGlite internal error into clean 503 response',
      );
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          FRIENDLY_CHAT_DB_RECOVERY_ERROR_VI,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
    this.proxy.sendProxyResponse(res, upstream, transform);
  }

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
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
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
    const {
      correlationId,
      clientIp,
      user,
      guestSessionId,
      hasValidSignedGuestCookie,
    } = await this.resolveStorefrontIdentity(req, body);

    const attachGuestCookieIfNeeded = (): void => {
      if (user || hasValidSignedGuestCookie) {
        return;
      }
      const signingSecret = this.resolveGuestSessionSigningSecret();
      const signedVal = VALID_GUEST_SESSION_ID_RE.test(guestSessionId)
        ? signGuestSessionId(guestSessionId, signingSecret)
        : mintSignedGuestSession(signingSecret).cookieValue;
      const isProd = isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '');
      setSignedGuestSessionCookie(req, res, signedVal, isProd);
    };

    const actorKey = this.resolveAbuseActorKey(req, user, clientIp);
    await this.abuseGuard.assertActorAllowedForChatAction(actorKey, null, 'CREATE_SESSION');

    const createAllowed = await this.enforceDedicatedRateLimit({
      req,
      res,
      user,
      guestSessionId,
      clientIp,
      correlationId,
      bucket: 'storefront_chat_create_session',
      limit: STOREFRONT_CHAT_SESSION_CREATE_LIMIT,
      windowSeconds: STOREFRONT_CHAT_SESSION_CREATE_WINDOW_SECONDS,
      errorMessage: (retryAfter) =>
        `Bạn đang tạo phiên trò chuyện quá nhanh (giới hạn ${STOREFRONT_CHAT_SESSION_CREATE_LIMIT} phiên / 5 phút). Vui lòng thử lại sau ${retryAfter} giây.`,
    });
    if (!createAllowed) return;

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

    const bodyContext = asRecord(parsed.data.context);
    const requestedOrderCode =
      normalizeOptionalOrderCode(parsed.data.attributedOrderCode) ??
      normalizeOptionalOrderCode(rawBody.orderCode) ??
      normalizeOptionalOrderCode(bodyContext?.orderCode);

    // Reuse an existing open ACTIVE / WAITING_EVIDENCE session for the same orderCode
    if (requestedOrderCode) {
      const listQs = buildCanonicalQueryString({
        limit: 20,
        ...(user ? { userId: user.sub } : {}),
        guestSessionId,
      });
      const existingListRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions${listQs ? `?${listQs}` : ''}`,
        req: user ? req : undefined,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
      });
      if (existingListRes.ok) {
        const listData = extractDataObject(existingListRes.body);
        const rawList = Array.isArray(listData?.sessions)
          ? listData.sessions
          : Array.isArray(listData?.items)
            ? listData.items
            : [];
        const reusableSession = rawList
          .map((item) => asRecord(item))
          .find((session) => {
            if (!session) return false;
            const st = typeof session.status === 'string' ? session.status.trim().toUpperCase() : '';
            if (
              st !== ChatSessionStatus.ACTIVE &&
              st !== ChatSessionStatus.WAITING_EVIDENCE
            ) {
              return false;
            }
            const summaryObj = asRecord(session.handoverSummary);
            const sessionOrderCode =
              normalizeOptionalOrderCode(session.attributedOrderCode) ??
              normalizeOptionalOrderCode(summaryObj?.orderCode);
            return sessionOrderCode === requestedOrderCode;
          });
        if (reusableSession && typeof reusableSession.id === 'string' && reusableSession.id.trim()) {
          attachGuestCookieIfNeeded();
          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.OK).json(
            sanitizeStorefrontChatPayload(
              stripPiiUnmaskedKeys(
                createApiResponse(
                  {
                    session: reusableSession,
                    id: reusableSession.id,
                    reused: true,
                  },
                  { correlationId, service: this.config.serviceName },
                ),
              ),
            ),
          );
          return;
        }
      }
    }

    const sanitizedCreateContext: Record<string, unknown> = {
      ...(parsed.data.context ?? {}),
    };
    delete sanitizedCreateContext.customerOrderProfile;
    delete sanitizedCreateContext.legitimacyVerdict;
    delete sanitizedCreateContext.verifiedOrderContext;

    const forwardedBody: Record<string, unknown> = {
      ...parsed.data,
      ...(requestedOrderCode ? { attributedOrderCode: requestedOrderCode } : {}),
      channel: ChatChannel.STOREFRONT,
      portal: 'STOREFRONT',
      guestSessionId,
      ...(user ? { userId: user.sub } : {}),
      context: {
        ...sanitizedCreateContext,
        ...(requestedOrderCode ? { orderCode: requestedOrderCode } : {}),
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

    attachGuestCookieIfNeeded();
    res.setHeader('Cache-Control', 'no-store');
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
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
      GUEST_SESSION_COOKIE_NAME,
      'atelier_guest_session_id',
    ]);
    const signingSecret = this.resolveGuestSessionSigningSecret();
    const verifiedCookieGuestId = verifySignedGuestSessionCookie(
      cookieGuest,
      signingSecret,
    );

    if (!verifiedCookieGuestId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Phiên khách vãng lai chưa có chữ ký cookie hợp lệ (atelier_guest_session). Không thể đồng bộ lịch sử từ mã phiên không được ký xác thực.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const bodyCandidate =
      typeof rawBody.guestSessionId === 'string' && rawBody.guestSessionId.trim().length > 0
        ? rawBody.guestSessionId.trim()
        : undefined;
    // Only compare signed x-guest-session-id headers; browsers auto-attach unsigned localStorage UUIDs via api-sdk
    const signedHeaderCandidate =
      typeof headerGuest === 'string' && headerGuest.trim().length > 0
        ? (verifySignedGuestSessionCookie(headerGuest, signingSecret) ?? undefined)
        : undefined;
    const explicitCandidate = bodyCandidate ?? signedHeaderCandidate;

    if (explicitCandidate) {
      const normalizedExplicit =
        verifySignedGuestSessionCookie(explicitCandidate, signingSecret) ??
        explicitCandidate;
      if (!timingSafeStringEqual(normalizedExplicit, verifiedCookieGuestId)) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.FORBIDDEN).json(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Mã phiên khách vãng lai không khớp với cookie đã ký xác thực (atelier_guest_session).',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    }

    const parsed = ClaimGuestChatSessionsSchema.safeParse({
      guestSessionId: verifiedCookieGuestId,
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
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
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
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
      rewriteStorefrontSessionAttachmentUrls(
        sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
        trimmedId,
      ),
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
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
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

    const trimmedId = id.trim();
    const actorKey = this.resolveAbuseActorKey(req, user, clientIp);
    await this.abuseGuard.assertActorAllowedForChatAction(
      actorKey,
      trimmedId || null,
      'SEND_MESSAGE',
    );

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
    // Zero-Trust strip: NEVER accept client-forged reconciliation, abuse, legitimacy, or ERP fields
    const sanitizedRawBody: Record<string, unknown> = { ...rawBody };
    delete sanitizedRawBody.followUpReceiptReconciliation;
    delete sanitizedRawBody.suppressAdminEscalation;
    delete sanitizedRawBody.closeSessionAsAbuse;
    delete sanitizedRawBody.abuseStrikeSnapshot;
    delete sanitizedRawBody.erpReceiptCrossCheck;
    delete sanitizedRawBody.finalVerdict;
    delete sanitizedRawBody.erpContext;
    delete sanitizedRawBody.erpVerificationStatus;
    delete sanitizedRawBody.orderStatus;
    delete sanitizedRawBody.paymentStatus;
    delete sanitizedRawBody.orderTotalVnd;
    delete sanitizedRawBody.verifiedOrderContext;
    delete sanitizedRawBody.customerOrderProfile;
    delete sanitizedRawBody.legitimacyVerdict;

    const normalizedMessage =
      typeof sanitizedRawBody.message === 'string'
        ? sanitizedRawBody.message
        : typeof sanitizedRawBody.prompt === 'string'
          ? sanitizedRawBody.prompt
          : '';

    const parsed = SendChatSessionMessageSchema.safeParse({
      ...sanitizedRawBody,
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
    const rawGuestOrderToken = !user ? extractGuestOrderToken(req) : null;
    const verifiedGuestOrder =
      rawGuestOrderToken && !user
        ? this.guestOrderTokenService.verify(rawGuestOrderToken, {
            guestSessionId,
            sessionId: trimmedId,
          })
        : null;

    const internalHeaders = this.buildInternalHeaders(user, guestSessionId, clientIp);
    // Forward verified caller Bearer JWT cleanly to mcp-copilot (:4010) for Caller JWT Pass-Through tools
    const rawCallerAuth =
      typeof req.headers.authorization === 'string'
        ? req.headers.authorization.trim()
        : '';
    if (user && rawCallerAuth.startsWith('Bearer ')) {
      internalHeaders[HTTP_HEADERS.AUTHORIZATION] = rawCallerAuth;
    }
    if (verifiedGuestOrder && rawGuestOrderToken) {
      internalHeaders[HTTP_HEADERS.GUEST_ORDER_TOKEN] = rawGuestOrderToken;
      internalHeaders[HTTP_HEADERS.VERIFIED_ORDER_CODE] = verifiedGuestOrder.ord;
    }

    // Silent Zero-Trust ERP/OMS cross-check & Stage-3 Text Follow-Up Reconciliation (Branch 3)
    // Uses extractPurchaseReferences() to recognize hyphenated & compact codes (ORD2026001234, BL2026008492, 1C26TTR...).
    const messagePurchaseRefs = extractPurchaseReferences(parsed.data.message);
    let candidateOrderCode =
      normalizeOptionalOrderCode(parsed.data.orderCode) ??
      normalizeOptionalOrderCode(parsed.data.attributedOrderCode) ??
      extractOrderCodeFromText(parsed.data.message);

    // DB-First Customer Order Legitimacy Pre-Check BEFORE processing complaint messages
    const priorAbuseSnapshot = await this.abuseGuard.getSnapshot(actorKey, trimmedId);
    let customerOrderProfile: CustomerOrderProfile | null =
      await this.customerOrderLegitimacy.evaluate({
        user,
        verifiedGuestOrder,
        action: 'SEND_MESSAGE',
        message: parsed.data.message,
        complaintCategory: parsed.data.complaintCategory,
        candidateOrderCode,
        extractedReferences: messagePurchaseRefs,
        existingAbuseSnapshot: priorAbuseSnapshot,
        req,
        clientIp,
        correlationId,
      });

    let verifiedOrderContextFromMessage: VerifiedOrderProofContext | null = null;
    const hasCompactOrDocumentRefInText =
      messagePurchaseRefs.receiptNumbers.length > 0 ||
      messagePurchaseRefs.einvoiceNumbers.length > 0 ||
      messagePurchaseRefs.receiptVerifyTokens.length > 0 ||
      (messagePurchaseRefs.compactOrderCodes.length > 0 &&
        !ORDER_CODE_IN_TEXT_RE.test(parsed.data.message));

    if (
      user &&
      hasCompactOrDocumentRefInText &&
      (customerOrderProfile === null || customerOrderProfile.totalOrders >= 1)
    ) {
      try {
        const proofResult = await this.orderProofVerification.verifyOrderProof({
          actor: {
            userId: user.sub,
            email: user.email,
            loyaltyTier: user.loyaltyTier,
            roles: user.roles,
          },
          extractedReferences: messagePurchaseRefs,
          rawText: parsed.data.message,
          orderCodeHint: candidateOrderCode,
          req,
          clientIp,
          correlationId,
        });
        if (proofResult.verifiedOrderContext.matched) {
          verifiedOrderContextFromMessage = proofResult.verifiedOrderContext;
          if (proofResult.verifiedOrderContext.orderCode) {
            candidateOrderCode = proofResult.verifiedOrderContext.orderCode;
          }
          if (customerOrderProfile) {
            customerOrderProfile = {
              ...customerOrderProfile,
              legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
              legitimacyReasonCode: 'VERIFIED_ORDER_PROOF_MATCHED',
              recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
            };
          }
        }
      } catch (proofErr) {
        this.logger.warn(
          {
            sessionId: trimmedId,
            correlationId,
            err: proofErr instanceof Error ? proofErr.message : String(proofErr),
          },
          'Non-fatal error verifying purchase reference in text message',
        );
      }
    }

    let followUpReceiptReconciliation: FollowUpReceiptReconciliation | null = null;
    let silentErpContext: ChatSilentErpContext | null = null;

    if (candidateOrderCode) {
      // Also run for unverified guests so ReceiptErpCrossCheckService returns Zero-IDOR
      // UNVERIFIED_ORDER_OWNERSHIP / GUEST_OTP_REQUIRED_FOR_ORDER (0 ERP calls) plus
      // receiver/duplicate checks, allowing MCP to prompt 6-digit OTP verification directly.
      const followUpOutcome = await tryReconcileFollowUpReceipt(this.getProofHelperContext(), {
        sessionId: trimmedId,
        candidateOrderCode,
        actorKey,
        req,
        user,
        guestSessionId,
        clientIp,
        correlationId,
        internalHeaders,
      });
      if (followUpOutcome) {
        followUpReceiptReconciliation = followUpOutcome.reconciliation;
        silentErpContext = followUpOutcome.silentErpContext;
      }
    }

    let legitimacyAbuseSnapshot: AbuseStrikeSnapshot | null = null;
    let suppressAdminEscalationFromLegitimacy = false;

    if (
      customerOrderProfile &&
      isPenalizedLegitimacyVerdict(customerOrderProfile.legitimacyVerdict)
    ) {
      suppressAdminEscalationFromLegitimacy = true;
      if (followUpReceiptReconciliation?.abuseStrikeSnapshot) {
        legitimacyAbuseSnapshot = followUpReceiptReconciliation.abuseStrikeSnapshot;
      } else {
        legitimacyAbuseSnapshot = await this.abuseGuard.recordLegitimacyAbuseSignal({
          actorKey,
          sessionId: trimmedId,
          verdict: customerOrderProfile.legitimacyVerdict,
          action: 'SEND_MESSAGE',
          reasonCode: customerOrderProfile.legitimacyReasonCode,
          correlationId,
        });
      }

      if (legitimacyAbuseSnapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED) {
        const lockedProfile: CustomerOrderProfile = {
          ...customerOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
          recommendedAction: CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN,
        };
        throw this.abuseGuard.buildRestrictionHttpException(
          legitimacyAbuseSnapshot,
          'SEND_MESSAGE',
          {
            legitimacyVerdict: lockedProfile.legitimacyVerdict,
            customerOrderProfile: lockedProfile,
          },
        );
      }

      if (legitimacyAbuseSnapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN) {
        customerOrderProfile = {
          ...customerOrderProfile,
          recommendedAction: CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN,
        };
      }
    }

    if (
      candidateOrderCode &&
      !followUpReceiptReconciliation &&
      customerOrderProfile?.legitimacyVerdict !==
        CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER &&
      customerOrderProfile?.legitimacyVerdict !==
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM
    ) {
      silentErpContext = await resolveSilentErpOrderContext(this.getProofHelperContext(), {
        orderCode: candidateOrderCode,
        sessionId: trimmedId,
        req,
        user,
        guestSessionId,
        clientIp,
        correlationId,
      });
    }

    const sanitizedExistingContext = { ...existingContext };
    delete sanitizedExistingContext.erpContext;
    delete sanitizedExistingContext.erpVerificationStatus;
    delete sanitizedExistingContext.orderStatus;
    delete sanitizedExistingContext.paymentStatus;
    delete sanitizedExistingContext.orderTotalVnd;
    delete sanitizedExistingContext.followUpReceiptReconciliation;
    delete sanitizedExistingContext.erpReceiptCrossCheck;
    delete sanitizedExistingContext.abuseStrikeSnapshot;
    delete sanitizedExistingContext.suppressAdminEscalation;
    delete sanitizedExistingContext.closeSessionAsAbuse;
    delete sanitizedExistingContext.finalVerdict;
    delete sanitizedExistingContext.verifiedOrderContext;
    delete sanitizedExistingContext.customerOrderProfile;
    delete sanitizedExistingContext.legitimacyVerdict;

    const resolvedOrderTotalVnd =
      typeof silentErpContext?.orderTotalVnd === 'number'
        ? silentErpContext.orderTotalVnd
        : typeof followUpReceiptReconciliation?.erpReceiptCrossCheck.expectedOrderTotalVnd ===
            'number'
          ? followUpReceiptReconciliation.erpReceiptCrossCheck.expectedOrderTotalVnd
          : null;

    const forwardedBody: Record<string, unknown> = {
      message: parsed.data.message,
      channel: ChatChannel.STOREFRONT,
      portal: 'STOREFRONT',
      guestSessionId,
      ...(user ? { userId: user.sub } : {}),
      ...(parsed.data.bodyProfile ? { bodyProfile: parsed.data.bodyProfile } : {}),
      ...(parsed.data.savedBodyProfile
        ? { savedBodyProfile: parsed.data.savedBodyProfile }
        : {}),
      ...(parsed.data.ambientViewingProduct
        ? { ambientViewingProduct: parsed.data.ambientViewingProduct }
        : {}),
      ...(parsed.data.bypassCache !== undefined
        ? { bypassCache: parsed.data.bypassCache }
        : {}),
      ...(parsed.data.attributedTryonJobId
        ? { attributedTryonJobId: parsed.data.attributedTryonJobId }
        : {}),
      ...(parsed.data.attributedOrderCode
        ? { attributedOrderCode: parsed.data.attributedOrderCode }
        : {}),
      ...(parsed.data.complaintCategory
        ? { complaintCategory: parsed.data.complaintCategory }
        : {}),
      ...(candidateOrderCode ? { orderCode: candidateOrderCode } : {}),
      ...(verifiedOrderContextFromMessage
        ? { verifiedOrderContext: verifiedOrderContextFromMessage }
        : {}),
      ...(customerOrderProfile
        ? {
            customerOrderProfile,
            legitimacyVerdict: customerOrderProfile.legitimacyVerdict,
          }
        : {}),
      ...(legitimacyAbuseSnapshot ? { abuseStrikeSnapshot: legitimacyAbuseSnapshot } : {}),
      ...(suppressAdminEscalationFromLegitimacy ? { suppressAdminEscalation: true } : {}),
      ...(followUpReceiptReconciliation ? { followUpReceiptReconciliation } : {}),
      ...(silentErpContext
        ? {
            erpContext: silentErpContext,
            ...(silentErpContext.orderStatus
              ? { orderStatus: silentErpContext.orderStatus }
              : {}),
            ...(silentErpContext.paymentStatus
              ? { paymentStatus: silentErpContext.paymentStatus }
              : {}),
            ...(silentErpContext.erpVerificationStatus
              ? { erpVerificationStatus: silentErpContext.erpVerificationStatus }
              : {}),
          }
        : {}),
      ...(resolvedOrderTotalVnd !== null ? { orderTotalVnd: resolvedOrderTotalVnd } : {}),
      context: {
        ...sanitizedExistingContext,
        ...(parsed.data.bodyProfile ? { bodyProfile: parsed.data.bodyProfile } : {}),
        ...(parsed.data.complaintCategory
          ? { complaintCategory: parsed.data.complaintCategory }
          : {}),
        ...(candidateOrderCode ? { orderCode: candidateOrderCode } : {}),
        ...(verifiedOrderContextFromMessage
          ? { verifiedOrderContext: verifiedOrderContextFromMessage }
          : {}),
        ...(silentErpContext ? { erpContext: silentErpContext } : {}),
        portal: 'STOREFRONT',
        actorType: user ? 'CUSTOMER' : 'GUEST_CUSTOMER',
        guestSessionId,
        ...(verifiedGuestOrder ? { verifiedOrderCode: verifiedGuestOrder.ord } : {}),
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
      extraHeaders: internalHeaders,
    });

    if (upstream.ok && !suppressAdminEscalationFromLegitimacy) {
      const dataObj = extractDataObject(upstream.body);
      const alreadyBroadcasted = Boolean(dataObj?.realtimeBroadcasted);
      const sessionObj = asRecord(dataObj?.session);
      const unreadSync = extractStorefrontInboxUnreadSyncPayload(dataObj, sessionObj);
      const effectiveStatus = String(sessionObj?.status ?? dataObj?.status ?? '')
        .trim()
        .toUpperCase();
      const isClosedOrLocked =
        effectiveStatus === ChatSessionStatus.FLAGGED_ABUSE ||
        effectiveStatus === ChatSessionStatus.ARCHIVED ||
        effectiveStatus === ChatSessionStatus.RESOLVED ||
        effectiveStatus === ChatSessionStatus.AUTO_RESOLVED;
      const shouldPushAdminUnread =
        !alreadyBroadcasted &&
        !isClosedOrLocked &&
        ((typeof unreadSync.unreadStaffCount === 'number' && unreadSync.unreadStaffCount > 0) ||
          unreadSync.awaitingStaffReply === true);

      if (shouldPushAdminUnread) {
        const unreadEventPayload: Record<string, unknown> = {
          channel: ChatChannel.STOREFRONT,
          ...(effectiveStatus ? { status: effectiveStatus } : {}),
          ...(typeof sessionObj?.sessionCode === 'string'
            ? { sessionCode: sessionObj.sessionCode }
            : {}),
          unreadStaffCount: unreadSync.unreadStaffCount ?? 0,
          awaitingStaffReply: unreadSync.awaitingStaffReply ?? true,
          ...(unreadSync.lastMessagePreview !== undefined
            ? { lastMessagePreview: unreadSync.lastMessagePreview }
            : {}),
          ...(unreadSync.lastCustomerMessageAt !== undefined
            ? { lastCustomerMessageAt: unreadSync.lastCustomerMessageAt }
            : {}),
          ...(unreadSync.tabCounts ? { tabCounts: unreadSync.tabCounts } : {}),
          timestamp: new Date().toISOString(),
        };
        const unreadEventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          unreadEventPayload,
          {
            notifyAdminQueue: true,
            broadcastToSessionRoom: false,
            redisOverride: this.redis,
          },
        );
        this.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          unreadEventData,
          { notifyAdminQueue: true, broadcastToSessionRoom: false },
        );
        this.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
          unreadEventData,
          { notifyAdminQueue: true, broadcastToSessionRoom: false },
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) => {
      const sanitized = rewriteStorefrontSessionAttachmentUrls(
        sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
        trimmedId,
      );
      if (!upstream.ok) {
        return sanitized;
      }
      return attachCustomerOrderProfileToResponse(sanitized, customerOrderProfile);
    });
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
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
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

    const trimmedId = id.trim();
    const actorKey = this.resolveAbuseActorKey(req, user, clientIp);
    await this.abuseGuard.assertActorAllowedForChatAction(
      actorKey,
      trimmedId || null,
      'REQUEST_HANDOVER',
    );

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
    const guestContactEmail = normalizeValidEmail(
      rawBody.contactEmail ?? rawBody.customerEmail,
    );
    const guestContactName =
      typeof rawBody.contactName === 'string' && rawBody.contactName.trim().length > 0
        ? rawBody.contactName.trim().slice(0, 140)
        : typeof rawBody.customerName === 'string' && rawBody.customerName.trim().length > 0
          ? rawBody.customerName.trim().slice(0, 140)
          : null;
    // Zero-Trust strip: NEVER accept client-forged legitimacy or ERP fields on handover
    const sanitizedHandoverRawBody: Record<string, unknown> = { ...rawBody };
    delete sanitizedHandoverRawBody.customerOrderProfile;
    delete sanitizedHandoverRawBody.legitimacyVerdict;
    delete sanitizedHandoverRawBody.erpContext;
    delete sanitizedHandoverRawBody.erpVerificationStatus;
    delete sanitizedHandoverRawBody.orderStatus;
    delete sanitizedHandoverRawBody.paymentStatus;
    delete sanitizedHandoverRawBody.orderTotalVnd;

    const parsed = RequestChatHandoverSchema.safeParse(sanitizedHandoverRawBody);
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

    // Dedicated 60s cooldown per (actor, sessionId) to prevent handover button spam
    const bypassCooldown =
      isLoadTestBypassAllowed(this.config) && req.headers['x-load-test-bypass'] === '1';
    const actorRateKey = user ? `user:${user.sub}` : `guest:${guestSessionId}:${clientIp}`;
    const handoverCooldownKey = `cd:bff:storefront_chat_handover:${sha256Hex(actorRateKey).slice(0, 24)}:${trimmedId}`;
    if (!bypassCooldown && (await this.hasHandoverCooldown(handoverCooldownKey))) {
      res.setHeader('Retry-After', String(STOREFRONT_CHAT_HANDOVER_COOLDOWN_SECONDS));
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        code: ErrorCode.RATE_LIMITED,
        ...createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          'Bạn vừa gửi yêu cầu kết nối nhân viên cho phiên này. Vui lòng chờ 60 giây trước khi gửi lại.',
          {
            bucket: 'storefront_chat_handover_cooldown',
            cooldownSeconds: STOREFRONT_CHAT_HANDOVER_COOLDOWN_SECONDS,
            retryAfterSeconds: STOREFRONT_CHAT_HANDOVER_COOLDOWN_SECONDS,
          },
          { correlationId, service: this.config.serviceName },
        ),
      });
      return;
    }

    const rawGuestOrderToken = !user ? extractGuestOrderToken(req) : null;
    const verifiedGuestOrder =
      rawGuestOrderToken && !user
        ? this.guestOrderTokenService.verify(rawGuestOrderToken, {
            guestSessionId,
            sessionId: trimmedId,
          })
        : null;

    // Silent Zero-Trust ERP/OMS cross-check & DB-First Legitimacy Pre-Check on handover
    const candidateOrderCode =
      normalizeOptionalOrderCode(parsed.data.orderCode) ??
      extractOrderCodeFromText(parsed.data.reason);

    const priorHandoverAbuseSnapshot = await this.abuseGuard.getSnapshot(actorKey, trimmedId);
    const handoverOrderProfile: CustomerOrderProfile | null =
      await this.customerOrderLegitimacy.evaluate({
        user,
        verifiedGuestOrder,
        action: 'REQUEST_HANDOVER',
        message: parsed.data.reason ?? null,
        complaintCategory: parsed.data.complaintCategory,
        candidateOrderCode,
        existingAbuseSnapshot: priorHandoverAbuseSnapshot,
        req,
        clientIp,
        correlationId,
      });

    let handoverAbuseSnapshot: AbuseStrikeSnapshot | null = null;
    let suppressHandoverEscalation = false;

    if (
      handoverOrderProfile &&
      isPenalizedLegitimacyVerdict(handoverOrderProfile.legitimacyVerdict)
    ) {
      if (priorHandoverAbuseSnapshot.strikeCount >= 1) {
        const escalatedSnapshot = await this.abuseGuard.recordLegitimacyAbuseSignal({
          actorKey,
          sessionId: trimmedId,
          verdict: handoverOrderProfile.legitimacyVerdict,
          action: 'REQUEST_HANDOVER',
          reasonCode: handoverOrderProfile.legitimacyReasonCode,
          correlationId,
        });
        const blockedProfile: CustomerOrderProfile = {
          ...handoverOrderProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD,
          recommendedAction: CustomerOrderProfileRecommendedAction.BLOCK_ABUSE_COOLDOWN,
        };
        throw this.abuseGuard.buildRestrictionHttpException(
          escalatedSnapshot,
          'REQUEST_HANDOVER',
          {
            legitimacyVerdict: blockedProfile.legitimacyVerdict,
            customerOrderProfile: blockedProfile,
          },
        );
      }

      handoverAbuseSnapshot = await this.abuseGuard.recordLegitimacyAbuseSignal({
        actorKey,
        sessionId: trimmedId,
        verdict: handoverOrderProfile.legitimacyVerdict,
        action: 'REQUEST_HANDOVER',
        reasonCode: handoverOrderProfile.legitimacyReasonCode,
        correlationId,
      });
      suppressHandoverEscalation = true;
    }

    const silentErpContext =
      candidateOrderCode &&
      handoverOrderProfile?.legitimacyVerdict !==
        CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER &&
      handoverOrderProfile?.legitimacyVerdict !==
        CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM
        ? await resolveSilentErpOrderContext(this.getProofHelperContext(), {
            orderCode: candidateOrderCode,
            sessionId: trimmedId,
            req,
            user,
            guestSessionId,
            clientIp,
            correlationId,
          })
        : null;

    const internalHeaders = this.buildInternalHeaders(user, guestSessionId, clientIp);
    // Forward verified caller Bearer JWT cleanly to mcp-copilot (:4010) for Caller JWT Pass-Through tools
    const rawCallerAuth =
      typeof req.headers.authorization === 'string'
        ? req.headers.authorization.trim()
        : '';
    if (user && rawCallerAuth.startsWith('Bearer ')) {
      internalHeaders[HTTP_HEADERS.AUTHORIZATION] = rawCallerAuth;
    }
    if (verifiedGuestOrder && rawGuestOrderToken) {
      internalHeaders[HTTP_HEADERS.GUEST_ORDER_TOKEN] = rawGuestOrderToken;
      internalHeaders[HTTP_HEADERS.VERIFIED_ORDER_CODE] = verifiedGuestOrder.ord;
    }

    const forwardedHandoverBody: Record<string, unknown> = {
      ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
      ...(parsed.data.complaintCategory
        ? { complaintCategory: parsed.data.complaintCategory }
        : {}),
      ...(candidateOrderCode ? { orderCode: candidateOrderCode } : {}),
      ...(handoverOrderProfile
        ? {
            customerOrderProfile: handoverOrderProfile,
            legitimacyVerdict: handoverOrderProfile.legitimacyVerdict,
          }
        : {}),
      ...(handoverAbuseSnapshot ? { abuseStrikeSnapshot: handoverAbuseSnapshot } : {}),
      ...(suppressHandoverEscalation ? { suppressAdminEscalation: true } : {}),
      ...(silentErpContext
        ? {
            erpContext: silentErpContext,
            ...(silentErpContext.orderStatus
              ? { orderStatus: silentErpContext.orderStatus }
              : {}),
            ...(silentErpContext.paymentStatus
              ? { paymentStatus: silentErpContext.paymentStatus }
              : {}),
            ...(typeof silentErpContext.orderTotalVnd === 'number'
              ? { orderTotalVnd: silentErpContext.orderTotalVnd }
              : {}),
            ...(silentErpContext.erpVerificationStatus
              ? { erpVerificationStatus: silentErpContext.erpVerificationStatus }
              : {}),
          }
        : {}),
      guestSessionId,
      ...(guestContactEmail ? { contactEmail: guestContactEmail } : {}),
      ...(guestContactName ? { contactName: guestContactName } : {}),
      ...(user ? { userId: user.sub } : {}),
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/${encodeURIComponent(trimmedId)}/handover`,
      req: user ? req : undefined,
      body: forwardedHandoverBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: internalHeaders,
    });

    if (upstream.ok) {
      if (!bypassCooldown && !suppressHandoverEscalation) {
        await this.setHandoverCooldown(
          handoverCooldownKey,
          STOREFRONT_CHAT_HANDOVER_COOLDOWN_SECONDS,
        );
      }
      const dataObj = extractDataObject(upstream.body);
      const alreadyBroadcasted = Boolean(dataObj?.realtimeBroadcasted);
      const sessionObj = asRecord(dataObj?.session);
      const normalizedSessionStatus =
        typeof sessionObj?.status === 'string' ? sessionObj.status.trim().toUpperCase() : '';
      const mcpAutoAssignedDirectly =
        dataObj?.escalated !== false &&
        normalizedSessionStatus === ChatSessionStatus.AGENT_HANDLING;
      const mcpBlockedEscalation =
        dataObj?.escalated === false ||
        (normalizedSessionStatus.length > 0 &&
          normalizedSessionStatus !== ChatSessionStatus.ESCALATED_TO_HUMAN &&
          normalizedSessionStatus !== ChatSessionStatus.AGENT_HANDLING);
      if (!alreadyBroadcasted && !suppressHandoverEscalation && !mcpBlockedEscalation) {
        const timestamp = new Date().toISOString();
        const unreadSync = extractStorefrontInboxUnreadSyncPayload(dataObj, sessionObj);
        if (mcpAutoAssignedDirectly) {
          const assignedAgentId =
            (typeof sessionObj?.assignedAgentId === 'string' &&
              sessionObj.assignedAgentId.trim()) ||
            (typeof dataObj?.assignedAgentId === 'string' && dataObj.assignedAgentId.trim()) ||
            null;
          const assignedAgentName =
            (typeof sessionObj?.assignedAgentName === 'string' &&
              sessionObj.assignedAgentName.trim()) ||
            (typeof dataObj?.assignedAgentName === 'string' &&
              dataObj.assignedAgentName.trim()) ||
            null;

          if (assignedAgentId) {
            const takenEventData = await recordChatEventForReplay(
              trimmedId,
              CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
              {
                channel: ChatChannel.STOREFRONT,
                status: ChatSessionStatus.AGENT_HANDLING,
                aiMuted: true,
                assignedAgentId,
                assignedAgentName,
                ...unreadSync,
                timestamp,
              },
              { notifyAdminQueue: true, redisOverride: this.redis },
            );
            this.realtimeGateway.emitChatEvent(
              trimmedId,
              CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
              takenEventData,
              { notifyAdminQueue: true },
            );
            this.rootRealtimeGateway.emitChatEvent(
              trimmedId,
              CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
              takenEventData,
              { notifyAdminQueue: true },
            );

            const autoAssignEventData = await recordChatEventForReplay(
              trimmedId,
              CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
              {
                channel: ChatChannel.STOREFRONT,
                status: ChatSessionStatus.AGENT_HANDLING,
                aiMuted: true,
                assignedAgentId,
                assignedAgentName,
                dispatchMode:
                  typeof sessionObj?.dispatchMode === 'string'
                    ? sessionObj.dispatchMode
                    : 'AUTO_ASSIGNED',
                reason: parsed.data.reason ?? 'Khách hàng yêu cầu gặp nhân viên tư vấn',
                ...(candidateOrderCode ? { orderCode: candidateOrderCode } : {}),
                unreadStaffCount: unreadSync.unreadStaffCount ?? 1,
                awaitingStaffReply: unreadSync.awaitingStaffReply ?? true,
                ...unreadSync,
                timestamp,
              },
              {
                notifyAdminQueue: true,
                broadcastToSessionRoom: false,
                redisOverride: this.redis,
              },
            );
            this.realtimeGateway.emitChatEvent(
              trimmedId,
              CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
              autoAssignEventData,
              { notifyAdminQueue: true, broadcastToSessionRoom: false },
            );
            this.rootRealtimeGateway.emitChatEvent(
              trimmedId,
              CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
              autoAssignEventData,
              { notifyAdminQueue: true, broadcastToSessionRoom: false },
            );
          }
        } else {
          const eventData = await recordChatEventForReplay(
            trimmedId,
            CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
            {
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
              aiMuted: Boolean(sessionObj?.aiMuted ?? false),
              customerCanResumeAi: Boolean(
                sessionObj?.customerCanResumeAi ?? !(sessionObj?.aiMuted === true),
              ),
              eventType:
                silentErpContext?.erpVerificationStatus ===
                ChatErpVerificationStatus.PAID_BUT_CANCELLED
                  ? ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED
                  : ChatHandoverEventType.USER_REQUESTED,
              reason: parsed.data.reason ?? 'Khách hàng yêu cầu gặp nhân viên tư vấn',
              ...(typeof sessionObj?.priorityTier === 'string'
                ? { priorityTier: sessionObj.priorityTier }
                : {}),
              ...(typeof sessionObj?.priorityScore === 'number'
                ? { priorityScore: sessionObj.priorityScore }
                : {}),
              ...(typeof sessionObj?.slaDueAt === 'string'
                ? { slaDueAt: sessionObj.slaDueAt }
                : {}),
              ...(parsed.data.complaintCategory
                ? { complaintCategory: parsed.data.complaintCategory }
                : {}),
              ...unreadSync,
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

      if (!suppressHandoverEscalation && !mcpBlockedEscalation) {
        if (guestContactEmail) {
          await rememberGuestSessionContactEmail(
            this.redis,
            trimmedId,
            guestContactEmail,
            guestContactName,
          );
        }
        await resolveAndDispatchCskhSupportEmailNonFatal(
          { config: this.config, proxy: this.proxy, redis: this.redis },
          {
            sessionId: trimmedId,
            correlationId,
            eventType: 'HANDOVER_REQUESTED',
            authenticatedUserEmail: user?.email ?? null,
            customerUserId: user?.sub ?? null,
            orderCode:
              candidateOrderCode ??
              handoverOrderProfile?.recentOrders?.[0]?.orderCode ??
              verifiedGuestOrder?.ord ??
              null,
            guestContactEmail,
            guestContactName,
            messagePreview:
              parsed.data.reason ?? 'Khách hàng yêu cầu gặp chuyên viên tư vấn',
            sessionPayload: upstream.body,
          },
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) => {
      const sanitized = sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload));
      if (!upstream.ok) {
        return sanitized;
      }
      return attachCustomerOrderProfileToResponse(sanitized, handoverOrderProfile);
    });
  }

  // ============================================================================
  // 8A. POST /bff/v1/storefront/chat/sessions/:id/resume-ai — Resume TryVibe AI
  // ============================================================================

  @Post('sessions/:id/resume-ai')
  @HttpCode(HttpStatus.OK)
  async resumeSessionAi(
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

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(trimmedId)}/resume-ai`,
      req: user ? req : undefined,
      body: {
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
          CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
          {
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ACTIVE,
            aiMuted: false,
            customerCanResumeAi: false,
            resumedByCustomer: true,
            action: 'SESSION_RESUMED_AI',
            eventType: ChatHandoverEventType.RELEASED_TO_AI,
            actorId: user?.sub ?? guestSessionId,
            reason: 'Khách hàng quay lại trò chuyện cùng TryVibe AI',
            timestamp,
          },
          { notifyAdminQueue: true, redisOverride: this.redis },
        );
        this.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
          eventData,
          { notifyAdminQueue: true },
        );
        this.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
          eventData,
          { notifyAdminQueue: true },
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 8B. POST /bff/v1/storefront/chat/verify-order-proof — Zero-IDOR Proof Check
  // ============================================================================

  @Post('verify-order-proof')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CustomerAuthGuard)
  async verifyOrderProof(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    if (!user || !user.sub) {
      throw buildAuthRequiredForServiceException(correlationId, this.config.serviceName);
    }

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
    const parsed = VerifyOrderProofRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng cung cấp ít nhất một thông tin chứng từ (mã đơn hàng, số biên lai, số hóa đơn hoặc mã xác thực) để đối chiếu.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const verification = await this.orderProofVerification.verifyOrderProof({
      actor: {
        userId: user.sub,
        email: user.email,
        loyaltyTier: user.loyaltyTier,
        roles: user.roles,
      },
      extractedReferences: parsed.data.extractedReferences ?? null,
      extractedAmountVnd: parsed.data.extractedAmountVnd ?? null,
      rawText: parsed.data.referenceText ?? null,
      qrPayloads: parsed.data.qrPayloads ?? null,
      orderCodeHint: parsed.data.orderCode ?? null,
      receiptNumberHint: parsed.data.receiptNumber ?? null,
      einvoiceNumberHint: parsed.data.einvoiceNumber ?? null,
      receiptVerifyTokenHint: parsed.data.receiptVerifyToken ?? null,
      req,
      clientIp,
      correlationId,
    });

    const guestSessionId = parsed.data.guestSessionId ?? `user-${user.sub}`;

    const trimmedAttachmentId =
      typeof parsed.data.attachmentId === 'string' && parsed.data.attachmentId.trim().length > 0
        ? parsed.data.attachmentId.trim()
        : undefined;

    // Non-fatally persist verifiedOrderContext on the chat session in mcp-copilot
    if (parsed.data.sessionId) {
      try {
        const persistRes = await this.proxy.request({
          method: 'POST',
          url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(parsed.data.sessionId)}/verified-order-context`,
          req,
          body: {
            verifiedOrderContext: verification.verifiedOrderContext,
            extractedReferences: verification.extractedReferences,
            ...(trimmedAttachmentId ? { attachmentId: trimmedAttachmentId } : {}),
            userId: user.sub,
            guestSessionId,
          },
          correlationId,
          timeoutMs: 4_000,
          extraHeaders: this.buildInternalHeaders(user, guestSessionId, clientIp),
        });
        if (!persistRes.ok) {
          this.logger.warn(
            {
              sessionId: parsed.data.sessionId,
              correlationId,
              status: persistRes.status,
              upstreamBody: persistRes.body,
            },
            'Non-fatal HTTP error forwarding verifiedOrderContext to mcp-copilot',
          );
        }
      } catch (persistErr) {
        this.logger.warn(
          {
            sessionId: parsed.data.sessionId,
            correlationId,
            err: persistErr instanceof Error ? persistErr.message : String(persistErr),
          },
          'Non-fatal failure forwarding verifiedOrderContext to mcp-copilot',
        );
      }
    }

    const responseData = VerifyOrderProofResponseSchema.parse({
      verified: verification.verified,
      extractedReferences: verification.extractedReferences,
      verifiedOrderContext: verification.verifiedOrderContext,
      sessionId: parsed.data.sessionId ?? null,
      attachmentId: parsed.data.attachmentId ?? null,
      messageVi: verification.messageVi,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      sanitizeStorefrontChatPayload(
        stripPiiUnmaskedKeys(
          createApiResponse(responseData, {
            correlationId,
            service: this.config.serviceName,
          }),
        ),
      ),
    );
  }

  // ============================================================================
  // 8B-2. POST /bff/v1/storefront/chat/evaluate-size-exchange — Zero-IDOR Eval
  // ============================================================================

  @Post('evaluate-size-exchange')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CustomerAuthGuard)
  async evaluateSizeExchange(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    if (!user || !user.sub) {
      throw buildAuthRequiredForServiceException(correlationId, this.config.serviceName);
    }

    const allowed = await this.enforceDedicatedRateLimit({
      req,
      res,
      user,
      guestSessionId: user.sub,
      clientIp,
      correlationId,
      bucket: 'storefront_size_exchange_eval',
      limit: 30,
      windowSeconds: 60,
      errorMessage: (retryAfter) =>
        `Bạn đang kiểm tra đổi size quá nhanh. Vui lòng thử lại sau ${retryAfter} giây.`,
    });
    if (!allowed) return;

    const rawBody = asRecord(body) ?? {};
    const parsed = EvaluateSizeExchangeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin kiểm tra đổi size chưa hợp lệ. Vui lòng kiểm tra lại và thử lại.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const evaluation = await this.sizeExchangeBff.evaluateCustomerSizeExchange(
      user,
      parsed.data,
      req,
      correlationId,
    );

    const safePayload = sanitizeStorefrontChatPayload(
      stripPiiUnmaskedKeys(
        redactRestrictedFields(
          createApiResponse(evaluation, {
            correlationId,
            service: this.config.serviceName,
          }),
          [Role.CUSTOMER],
        ),
      ),
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(safePayload);
  }

  // ============================================================================
  // 8B-3. POST /bff/v1/storefront/chat/submit-size-exchange — Quick RMA Submit
  // ============================================================================

  @Post('submit-size-exchange')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(CustomerAuthGuard)
  async submitSizeExchange(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    if (!user || !user.sub) {
      throw buildAuthRequiredForServiceException(correlationId, this.config.serviceName);
    }

    const allowed = await this.enforceDedicatedRateLimit({
      req,
      res,
      user,
      guestSessionId: user.sub,
      clientIp,
      correlationId,
      bucket: 'storefront_size_exchange_submit',
      limit: 10,
      windowSeconds: 60,
      errorMessage: (retryAfter) =>
        `Bạn đang gửi yêu cầu đổi size quá nhanh. Vui lòng thử lại sau ${retryAfter} giây.`,
    });
    if (!allowed) return;

    const rawBody = asRecord(body) ?? {};
    const parsed = QuickSizeExchangeSubmitSchema.safeParse(rawBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin gửi yêu cầu đổi size chưa đầy đủ hoặc không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const submitted = await this.sizeExchangeBff.submitQuickSizeExchange(
      user,
      parsed.data,
      req,
      correlationId,
    );
    const submittedWithoutInternalStaffId: Record<string, unknown> = { ...submitted };
    delete submittedWithoutInternalStaffId.assignedAgentId;
    delete submittedWithoutInternalStaffId.assigned_agent_id;

    const safePayload = sanitizeStorefrontChatPayload(
      stripPiiUnmaskedKeys(
        redactRestrictedFields(
          createApiResponse(submittedWithoutInternalStaffId, {
            correlationId,
            service: this.config.serviceName,
          }),
          [Role.CUSTOMER],
        ),
      ),
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.CREATED).json(safePayload);
  }

  // ============================================================================
  // 8C. POST /bff/v1/storefront/chat/sessions/:id/confirm-resolved — Branch A
  // ============================================================================

  @Post('sessions/:id/confirm-resolved')
  @HttpCode(HttpStatus.OK)
  async confirmSessionResolved(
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
    const parsed = CustomerConfirmResolvedSchema.safeParse(rawBody);
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin xác nhận đã giải quyết phiên trò chuyện không hợp lệ.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/v1/chatbot/sessions/${encodeURIComponent(trimmedId)}/confirm-resolved`,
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
        const sessionObj = asRecord(dataObj?.session);
        const closedStatus =
          sessionObj?.status === ChatSessionStatus.RESOLVED
            ? ChatSessionStatus.RESOLVED
            : ChatSessionStatus.AUTO_RESOLVED;
        const eventData = await recordChatEventForReplay(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          {
            channel: ChatChannel.STOREFRONT,
            status: closedStatus,
            closedBy: user?.sub ?? guestSessionId,
            reason: parsed.data.note ?? 'Khách hàng xác nhận đã giải quyết vấn đề',
            timestamp: new Date().toISOString(),
          },
          { notifyAdminQueue: true, redisOverride: this.redis },
        );
        this.realtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          eventData,
          { notifyAdminQueue: true },
        );
        this.rootRealtimeGateway.emitChatEvent(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          eventData,
          { notifyAdminQueue: true },
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.sendSafeMcpProxyResponse(res, upstream, correlationId, (payload) =>
      sanitizeStorefrontChatPayload(stripPiiUnmaskedKeys(payload)),
    );
  }

  // ============================================================================
  // 9. SafeCSKH Guest Order 6-Digit OTP Verification (Send & Verify)
  // ============================================================================

  @Post('orders/otp/send')
  @HttpCode(HttpStatus.OK)
  async sendGuestOrderOtp(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await executeSendGuestOrderOtp(this.getGuestHelperContext(), body, req, res);
  }

  @Post('orders/otp/verify')
  @HttpCode(HttpStatus.OK)
  async verifyGuestOrderOtp(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await executeVerifyGuestOrderOtp(this.getGuestHelperContext(), body, req, res);
  }

  // ============================================================================
  // 10. Read-Only Order & Payment Reconciliation (Called by MCP Tool)
  // ============================================================================

  @Get('orders/:orderCode/reconcile')
  async reconcileOrderPayment(
    @Param('orderCode') orderCode: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await executeReconcileOrderPayment(this.getProofHelperContext(), orderCode, req, res);
  }

  // ============================================================================
  // 11. Chat Receipt / Damage Attachment Upload & Private Image Proxy
  // ============================================================================

  @Post('sessions/:id/attachments')
  @HttpCode(HttpStatus.CREATED)
  async uploadSessionAttachment(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const { correlationId, clientIp, user, guestSessionId } =
      await this.resolveStorefrontIdentity(req);
    const trimmedId = id.trim();
    const actorKey = this.resolveAbuseActorKey(req, user, clientIp);

    // Stage-2 early progressive abuse gate BEFORE file processing, MinIO, or ai-tryon forensics!
    await this.abuseGuard.assertActorAllowedForChatAction(
      actorKey,
      trimmedId || null,
      'UPLOAD_ATTACHMENT',
    );

    return this.abuseGuard.runSerializedForActor(actorKey, async () => {
      // Re-check inside serialized actor gate so concurrent Promise.all bursts
      // block excess requests immediately once cooldown/lock trips mid-burst!
      await this.abuseGuard.assertActorAllowedForChatAction(
        actorKey,
        trimmedId || null,
        'UPLOAD_ATTACHMENT',
      );
      await processUploadSessionAttachment(this.getProofHelperContext(), {
        trimmedId,
        actorKey,
        correlationId,
        clientIp,
        user,
        guestSessionId,
        req,
        res,
      });
    });
  }

  @Get('sessions/:id/attachments/:attId/image')
  async getSessionAttachmentImage(
    @Param('id') id: string,
    @Param('attId') attId: string,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await executeStreamSessionAttachmentImage(this.getProofHelperContext(), id, attId, query, req, res);
  }

  // ============================================================================
  // Shared Security, Silent ERP Cross-Check, OTP & Split Rate-Limit Helpers
  // ============================================================================

  /**
   * Stage-3 Branch 3: Fail-safe Text Follow-Up Receipt Reconciliation.
   * When a customer supplies `#ORD-...` in a `WAITING_EVIDENCE` session that already holds
   * a pending `BANK_RECEIPT` attachment with a valid extracted amount, silently runs the
   * Zero-Trust `ReceiptErpCrossCheckService` against the newly supplied orderCode.
   * - ZERO-IDOR: Foreign orders (`CROSS_ACCOUNT_ORDER_CODE`) or replayed `transactionRef`
   *   (`DUPLICATE_TX_REF`) produce `FORGED_OR_REUSED_RECEIPT`, `expectedOrderTotalVnd === null`,
   *   record abuse strikes + security audit telemetry, and suppress admin escalation.
   * - Non-fatal: Any read error or timeout on the session detail GET falls through silently.
   */
  private async hasHandoverCooldown(key: string): Promise<boolean> {
    const fromRedis = await this.redis.getSafe(key);
    if (fromRedis !== null) {
      return true;
    }
    const exp = this.fallbackHandoverCooldowns.get(key);
    if (!exp) {
      return false;
    }
    if (exp <= Date.now()) {
      this.fallbackHandoverCooldowns.delete(key);
      return false;
    }
    return true;
  }

  private async setHandoverCooldown(key: string, ttlSeconds: number): Promise<void> {
    const ok = await this.redis.setSafe(key, '1', ttlSeconds);
    if (ok) {
      this.fallbackHandoverCooldowns.delete(key);
    } else {
      const now = Date.now();
      boundedMapSet(
        this.fallbackHandoverCooldowns,
        key,
        now + ttlSeconds * 1000,
        5_000,
        (exp) => exp <= now,
      );
    }
  }

  private async enforceDedicatedRateLimit(params: {
    req: Request;
    res: Response;
    user: JwtAccessPayload | null;
    guestSessionId: string;
    clientIp: string;
    correlationId: string;
    bucket: string;
    limit: number;
    windowSeconds: number;
    errorMessage: (retryAfterSeconds: number) => string;
  }): Promise<boolean> {
    const bypassHeader = params.req.headers['x-load-test-bypass'];
    if (isLoadTestBypassAllowed(this.config) && bypassHeader === '1') {
      params.res.setHeader('X-RateLimit-Limit', String(params.limit));
      params.res.setHeader('X-RateLimit-Remaining', String(params.limit));
      return true;
    }

    const actorKey = params.user
      ? `user:${params.user.sub}`
      : `guest:${params.guestSessionId}:${params.clientIp}`;
    const rateKey = `${params.bucket}:${actorKey}`;
    const windowRes = await this.incrementChatRateWindow(
      rateKey,
      params.windowSeconds,
      params.bucket,
    );

    const remaining = Math.max(0, params.limit - windowRes.count);
    params.res.setHeader('X-RateLimit-Limit', String(params.limit));
    params.res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (windowRes.count > params.limit) {
      const retryAfter = Math.max(1, windowRes.retryAfterSeconds);
      params.res.setHeader('Retry-After', String(retryAfter));
      params.res.status(HttpStatus.TOO_MANY_REQUESTS).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          params.errorMessage(retryAfter),
          {
            bucket: params.bucket,
            limit: params.limit,
            windowSeconds: params.windowSeconds,
            retryAfterSeconds: retryAfter,
          },
          { correlationId: params.correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }

    return true;
  }

  private getGuestHelperContext(): StorefrontChatGuestContext {
    return {
      config: this.config,
      proxy: this.proxy,
      redis: this.redis,
      abuseGuard: this.abuseGuard,
      guestOrderTokenService: this.guestOrderTokenService,
      fallbackOtpStore: this.fallbackOtpStore,
      fallbackOtpAttempts: this.fallbackOtpAttempts,
      fallbackOtpCooldowns: this.fallbackOtpCooldowns,
      fallbackOtpSendCounts: this.fallbackOtpSendCounts,
      resolveStorefrontIdentity: (r, b, q) => this.resolveStorefrontIdentity(r, b, q),
    };
  }

  private getProofHelperContext(): StorefrontChatProofContext {
    return {
      config: this.config,
      proxy: this.proxy,
      redis: this.redis,
      logger: this.logger,
      realtimeGateway: this.realtimeGateway,
      rootRealtimeGateway: this.rootRealtimeGateway,
      guestOrderTokenService: this.guestOrderTokenService,
      receiptCrossCheck: this.receiptCrossCheck,
      abuseGuard: this.abuseGuard,
      orderProofVerification: this.orderProofVerification,
      customerOrderLegitimacy: this.customerOrderLegitimacy,
      resolveStorefrontIdentity: (r, b, q) => this.resolveStorefrontIdentity(r, b, q),
      buildInternalHeaders: (u, gid, ip) => this.buildInternalHeaders(u, gid, ip),
      enforceChatRateLimit: (r, s, u, gid, ip, cid) =>
        this.enforceChatRateLimit(r, s, u, gid, ip, cid),
      enforceDedicatedRateLimit: (p) => this.enforceDedicatedRateLimit(p),
      sendSafeMcpProxyResponse: (s, up, cid, fn) =>
        this.sendSafeMcpProxyResponse(s, up, cid, fn),
    };
  }

  private resolveAbuseActorKey(
    req: Request,
    user: JwtAccessPayload | null,
    clientIp: string,
  ): string {
    return this.abuseGuard.buildActorKey({
      user,
      clientIp,
      userAgent: req.headers['user-agent'],
    });
  }

  private stripPrivilegedHeaders(req: Request): void {
    for (const key of PRIVILEGED_SPOOFABLE_HEADERS) {
      delete req.headers[key];
    }
  }

  private resolveGuestSessionSigningSecret(): string {
    return (
      this.config.guestOrderTokenSecret?.trim() ||
      this.config.internalServiceSecret
    );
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
    hasValidSignedGuestCookie: boolean;
  }> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    this.stripPrivilegedHeaders(req);

    const rawUser = await this.jwtVerifier.verifyRequestOptional(req);
    const user: JwtAccessPayload | null = rawUser
      ? {
          ...rawUser,
          loyaltyTier: await resolveLiveCustomerLoyaltyTier({
            user: rawUser,
            redis: this.redis,
            proxy: this.proxy,
            authCustomerUrl: this.config.upstreams.authCustomerUrl,
            internalServiceSecret: this.config.internalServiceSecret,
          }),
        }
      : null;
    const signingSecret = this.resolveGuestSessionSigningSecret();

    const bodyObj = asRecord(body) ?? {};
    const headerGuestRaw = req.headers['x-guest-session-id'];
    const headerGuest = Array.isArray(headerGuestRaw) ? headerGuestRaw[0] : headerGuestRaw;
    const cookieGuest = extractCookieValue(req, [
      GUEST_SESSION_COOKIE_NAME,
      'atelier_guest_session_id',
    ]);
    const verifiedCookieGuestId = verifySignedGuestSessionCookie(
      cookieGuest,
      signingSecret,
    );

    if (verifiedCookieGuestId) {
      return {
        correlationId,
        clientIp,
        user,
        guestSessionId: verifiedCookieGuestId.slice(0, 128),
        hasValidSignedGuestCookie: true,
      };
    }

    const bodyGuest =
      typeof bodyObj.guestSessionId === 'string' && bodyObj.guestSessionId.trim().length > 0
        ? bodyObj.guestSessionId.trim()
        : undefined;
    const queryGuest =
      typeof query?.guestSessionId === 'string' && query.guestSessionId.trim().length > 0
        ? query.guestSessionId.trim()
        : undefined;

    const explicitRaw =
      (typeof headerGuest === 'string' && headerGuest.trim().length > 0
        ? headerGuest.trim()
        : undefined) ??
      bodyGuest ??
      queryGuest;

    const resolvedExplicit = explicitRaw
      ? (verifySignedGuestSessionCookie(explicitRaw, signingSecret) ?? undefined)
      : undefined;

    // Never trust raw unsigned guestSessionId headers/body/query (prevents cross-guest hijacking
    // and signing-oracle abuse); always require a verified HMAC-signed token or mint a fresh ID.
    const guestSessionId = (
      resolvedExplicit ?? mintSignedGuestSession(signingSecret).guestSessionId
    ).slice(0, 128);

    return {
      correlationId,
      clientIp,
      user,
      guestSessionId,
      hasValidSignedGuestCookie: false,
    };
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
    if (isLoadTestBypassAllowed(this.config) && bypassHeader === '1') {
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
    bucketPrefix = 'storefront_chat',
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const currentSlot = Math.floor(nowMs / windowMs);
    const prevSlot = currentSlot - 1;
    const elapsedRatio = (nowMs % windowMs) / windowMs;
    const prevWeight = 1 - elapsedRatio;

    const hashedKey = createHash('sha256').update(rateKey).digest('hex').slice(0, 24);
    const currentKey = `rl:bff:${bucketPrefix}:${hashedKey}:${currentSlot}`;
    const prevKey = `rl:bff:${bucketPrefix}:${hashedKey}:${prevSlot}`;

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
    boundedMapSet(
      this.chatRateWindows,
      rateKey,
      active,
      1_500,
      (timestamps) => timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff,
    );

    const oldest = active[0] ?? nowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - nowMs) / 1000),
    );
    return { count: active.length, retryAfterSeconds };
  }
}
