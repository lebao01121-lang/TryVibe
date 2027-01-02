import {
  SuperuserTokenRejectedError,
  assertNoSuperuserToken,
  detectStorefrontPromptInjection,
  maskPii,
  type CallerAuthContext,
} from '@atelier/ai-harness';
import {
  ADMIN_PORTAL_ROLES,
  ChatChannel,
  ChatSessionStatus,
  ClaimGuestChatSessionsSchema,
  CreateChatSessionSchema,
  CustomerConfirmResolvedSchema,
  ErrorCode,
  HTTP_HEADERS,
  InternalAutoDispatchSessionRequestSchema,
  Role,
  SubmitChatSessionFeedbackSchema,
  computePhashLshBands,
  createApiErrorResponse,
  createApiResponse,
  normalizePhashHex64,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { AdminAiProposalError } from './admin-bi-hitl-service.js';
import { ChatSessionError } from './chat-session-service.js';
import {
  isRawSqlOrPgliteInternalError,
  SAFE_CHATBOT_DB_RECOVERY_MESSAGE_VI,
  sanitizeDbErrorForHttp,
} from './db-error-sanitizer.js';
import { FraudRingAndDossierService } from './fraud-ring-and-dossier.service.js';
import { OmnichannelIdentityService } from './omnichannel-identity.service.js';
import {
  handleChatbotAdminAndCopilotRoutes,
  handleChatbotAgentWorkloadAndSweepRoutes,
} from './routes/chatbot-admin-copilot-routes.js';
import {
  InternalAbuseStateBodySchema,
  InternalAttachReceiptBodySchema,
  InternalCryptoShredBodySchema,
  InternalFindOrCreateOmnichannelThreadSessionBodySchema,
  InternalHandoverRequestSchema,
  InternalPhashLshSearchBodySchema,
  InternalRecordCompensationBodySchema,
  InternalResolveOmnichannelIdentityBodySchema,
  InternalResumeAiBodySchema,
  InternalSizeExchangeContextBodySchema,
  InternalStorefrontSendMessageSchema,
  InternalVerifiedOrderContextBodySchema,
  StorefrontRagQuerySchema,
  asRecord,
  normalizeMessagePayload,
  parseAllowedChannels,
  safeDecodeSegment,
  type ChatbotRouteContext,
} from './routes/chatbot-route-schemas.js';

export type { ChatbotRouteContext };
export * from './routes/chatbot-route-schemas.js';

export async function handleStage9aChatbotRoutes(
  ctx: ChatbotRouteContext,
): Promise<boolean> {
  const {
    req,
    res,
    method,
    pathname,
    requestUrl,
    correlationId,
    traceparent,
    config,
    harness,
    ragService,
    opsMetrics,
    chatSessionService,
    ensureHydrated,
    hasValidInternalSecret,
    getSingleHeader,
    readJsonBody,
    sendJson,
    extractCallerFromRequest,
  } = ctx;

  const isStage9aRoute =
    pathname.startsWith('/internal/chatbot/') ||
    pathname.startsWith('/internal/chat/') ||
    pathname.startsWith('/v1/chatbot/') ||
    pathname === '/internal/copilot' ||
    pathname.startsWith('/internal/copilot/') ||
    pathname === '/internal/admin/ai-proposals' ||
    pathname.startsWith('/internal/admin/ai-proposals/') ||
    pathname === '/internal/partner-copilot' ||
    pathname.startsWith('/internal/partner-copilot/');

  if (!isStage9aRoute) {
    return false;
  }

  // Strict internal service secret verification for ALL /internal/* routes
  const providedSecret = getSingleHeader(req, 'x-internal-secret');
  if (!providedSecret) {
    sendJson(
      res,
      401,
      createApiErrorResponse(
        ErrorCode.UNAUTHORIZED,
        'Missing x-internal-secret header for Stage 9A internal chatbot endpoint.',
        undefined,
        { correlationId, service: config.serviceName },
      ),
      correlationId,
      traceparent,
    );
    return true;
  }
  if (!hasValidInternalSecret(req, config.internalServiceSecret)) {
    sendJson(
      res,
      403,
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'Invalid x-internal-secret header for Stage 9A internal chatbot endpoint.',
        undefined,
        { correlationId, service: config.serviceName },
      ),
      correlationId,
      traceparent,
    );
    return true;
  }

  const rawCaller = extractCallerFromRequest(req, undefined, correlationId, traceparent);
  if (rawCaller.bearerToken) {
    try {
      assertNoSuperuserToken(rawCaller.bearerToken);
    } catch (err) {
      opsMetrics.recordRbacDenial();
      sendJson(
        res,
        403,
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          err instanceof SuperuserTokenRejectedError
            ? err.message
            : 'Superuser/bypass token rejected.',
          undefined,
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }
  }

  await ensureHydrated();

  const headerActorId =
    getSingleHeader(req, 'x-actor-id') ??
    getSingleHeader(req, 'x-caller-user-id') ??
    getSingleHeader(req, 'x-user-id') ??
    (rawCaller.userId !== 'anonymous-caller' ? rawCaller.userId : undefined);
  const headerGuestId = getSingleHeader(req, 'x-guest-session-id');
  const headerGuestOrderToken = getSingleHeader(req, HTTP_HEADERS.GUEST_ORDER_TOKEN);
  const headerVerifiedOrderCode = getSingleHeader(req, HTTP_HEADERS.VERIFIED_ORDER_CODE);
  const headerSupplierId =
    rawCaller.supplierId ?? getSingleHeader(req, 'x-supplier-id');

  try {
    // =========================================================================
    // 0. GET /internal/chatbot/sessions/:id/access-check (Socket.io room auth)
    // =========================================================================
    const accessMatch = /^\/internal\/chatbot\/sessions\/([^/]+)\/access-check$/.exec(
      pathname,
    );
    if (method === 'GET' && accessMatch) {
      const sessionId = safeDecodeSegment(accessMatch[1]);
      const userId =
        requestUrl.searchParams.get('userId')?.trim() || headerActorId || null;
      const guestSessionId =
        requestUrl.searchParams.get('guestSessionId')?.trim() ||
        headerGuestId ||
        null;
      const supplierId =
        requestUrl.searchParams.get('supplierId')?.trim() ||
        headerSupplierId ||
        null;
      const queryRolesRaw = requestUrl.searchParams.get('roles')?.trim();
      const roles = queryRolesRaw
        ? queryRolesRaw
            .split(',')
            .map((r) => r.trim().toUpperCase())
            .filter(Boolean)
        : rawCaller.bearerToken || getSingleHeader(req, 'x-actor-roles')
          ? rawCaller.roles
          : [];

      const result = await chatSessionService.checkSessionAccess(sessionId, {
        userId,
        guestSessionId,
        supplierId,
        roles,
      });

      sendJson(
        res,
        200,
        createApiResponse(result, { correlationId, service: config.serviceName }),
        correlationId,
        traceparent,
      );
      return true;
    }

    // =========================================================================
    // 0A. STAGE-U1 / STAGE-U2 OMNICHANNEL IDENTITY, 8-BAND LSH PHASH & LOAD ROUTES
    //     - GET  /internal/chatbot/omnichannel/load-status        (CHK-10)
    //     - POST /internal/chatbot/omnichannel/identities/resolve (CHK-02)
    //     - POST /internal/chatbot/omnichannel/phash-lsh/search   (CHK-04)
    //     - POST /internal/chatbot/omnichannel/threads/resolve-session (CHK-01)
    // =========================================================================
    if (pathname.startsWith('/internal/chatbot/omnichannel/')) {
      if (
        method === 'GET' &&
        pathname === '/internal/chatbot/omnichannel/load-status'
      ) {
        const loadStatus = ctx.orchestrator
          ? ctx.orchestrator.getOmnichannelLoadStatus()
          : {
              activeOllamaStreams: 0,
              maxRecommendedConcurrentStreams: 6,
              backpressureRecommended: false,
              localZeroCostMode: true as const,
            };
        sendJson(
          res,
          200,
          createApiResponse(loadStatus, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      const effectiveLogger = ctx.logger ?? createLogger(config.serviceName);
      const identitySvc =
        ctx.omnichannelIdentityService ??
        new OmnichannelIdentityService(
          ragService,
          chatSessionService.getChatCryptoEngine(),
          effectiveLogger,
        );

      if (
        method === 'POST' &&
        pathname === '/internal/chatbot/omnichannel/identities/resolve'
      ) {
        const rawBody = await readJsonBody(req);
        const parsed = InternalResolveOmnichannelIdentityBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid cross-channel identity resolution payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const resolved = await identitySvc.resolveCrossChannelIdentity(parsed.data);
        sendJson(
          res,
          200,
          createApiResponse(resolved, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      if (
        method === 'POST' &&
        pathname === '/internal/chatbot/omnichannel/phash-lsh/search'
      ) {
        const rawBody = await readJsonBody(req);
        const parsed = InternalPhashLshSearchBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid 8-Band LSH pHash near-duplicate search payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const startedAt = performance.now();
        const matches = await identitySvc.findNearDuplicateAttachmentsByPhashLsh(
          parsed.data,
        );
        const queryLatencyMs = Number((performance.now() - startedAt).toFixed(3));
        const normalizedPhash =
          normalizePhashHex64(parsed.data.phashHex) ??
          parsed.data.phashHex.trim().toLowerCase();

        sendJson(
          res,
          200,
          createApiResponse(
            {
              phashHex: normalizedPhash,
              phashLshBands: computePhashLshBands(normalizedPhash),
              maxHammingDistance: parsed.data.maxHammingDistance,
              matches,
              items: matches,
              total: matches.length,
              queryLatencyMs,
            },
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      if (
        method === 'POST' &&
        pathname === '/internal/chatbot/omnichannel/threads/resolve-session'
      ) {
        const rawBody = await readJsonBody(req);
        const parsed =
          InternalFindOrCreateOmnichannelThreadSessionBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid omnichannel thread session resolution payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const resolvedSession =
          await chatSessionService.findOrCreateActiveOmnichannelThreadSession(
            parsed.data,
          );
        const { wasCreated, ...session } = resolvedSession;
        sendJson(
          res,
          wasCreated ? 201 : 200,
          createApiResponse(
            {
              session,
              id: session.id,
              wasCreated,
            },
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      sendJson(
        res,
        404,
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          `Internal omnichannel chatbot route not found: ${method} ${pathname}`,
          undefined,
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    // =========================================================================
    // 0B. STAGE-U4 CROSS-PLATFORM ZERO-PII FRAUD RING CLUSTER (CHK-15)
    //     - GET /internal/chatbot/sessions/:sessionId/fraud-cluster
    // =========================================================================
    const fraudClusterMatch =
      /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/fraud-cluster$/.exec(
        pathname,
      );

    if (method === 'GET' && fraudClusterMatch) {
      const effectiveLogger = ctx.logger ?? createLogger(config.serviceName);
      const identitySvc =
        ctx.omnichannelIdentityService ??
        new OmnichannelIdentityService(
          ragService,
          chatSessionService.getChatCryptoEngine(),
          effectiveLogger,
        );
      const fraudAndDossierSvc =
        ctx.fraudRingAndDossierService ??
        new FraudRingAndDossierService(
          ragService,
          chatSessionService,
          identitySvc,
          effectiveLogger,
        );

      const sessionId = safeDecodeSegment(fraudClusterMatch[1]!);
      const alert =
        await fraudAndDossierSvc.evaluateSessionFraudRingCluster(sessionId);
      sendJson(
        res,
        200,
        createApiResponse(alert, { correlationId, service: config.serviceName }),
        correlationId,
        traceparent,
      );
      return true;
    }

    // =========================================================================
    // 1. STOREFRONT ROUTES (`/internal/chatbot/storefront/*`)
    // =========================================================================
    if (pathname.startsWith('/internal/chatbot/storefront/')) {
      const verifiedUserId =
        requestUrl.searchParams.get('userId')?.trim() ||
        (rawCaller.bearerToken ? rawCaller.userId : undefined) ||
        headerActorId ||
        undefined;
      const effectiveUserId =
        verifiedUserId && verifiedUserId !== 'anonymous-caller'
          ? verifiedUserId
          : undefined;
      const effectiveGuestId =
        requestUrl.searchParams.get('guestSessionId')?.trim() ||
        headerGuestId ||
        undefined;

      // 1a. POST /internal/chatbot/storefront/rag-query (Fix B14 legacy RAG bypass)
      if (method === 'POST' && pathname === '/internal/chatbot/storefront/rag-query') {
        const rawBody = await readJsonBody(req);
        const parsed = StorefrontRagQuerySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid storefront RAG query payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const startedAt = Date.now();
        const rawQuery = parsed.data.query;
        const maskedQuery = maskPii(rawQuery);
        const guardrailScan = detectStorefrontPromptInjection(rawQuery);

        if (guardrailScan.blocked) {
          const latencyMs = Date.now() - startedAt;
          harness.telemetry.record({
            userId: effectiveUserId ?? effectiveGuestId ?? 'storefront-guest',
            roles: [effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER'],
            toolName: 'storefront_rag_query_guardrail',
            tier: 0,
            latencyMs,
            aiProvider: 'ollama',
            modelUsed: 'layer6-guardrail',
            correlationId,
            traceId: correlationId,
            portal: 'STOREFRONT',
            status: 'BLOCKED_GUARDRAIL',
            metadata: {
              matchedRules: guardrailScan.matchedRules,
              blockedLayer: 'LAYER_6_GUARDRAILS',
              userId: effectiveUserId ?? effectiveGuestId ?? 'storefront-guest',
              promptRedacted: maskedQuery.slice(0, 1000),
            },
          });
          opsMetrics.recordChatTurn({
            toolNames: ['storefront_rag_query_guardrail'],
            promptInjectionBlocked: true,
          });
          sendJson(
            res,
            200,
            createApiResponse(
              {
                status: 'BLOCKED_GUARDRAIL',
                guardrailBlocked: true,
                matchedRules: guardrailScan.matchedRules,
                query: maskedQuery,
                answer:
                  'Yêu cầu đã bị chặn bởi lớp bảo vệ Guardrails (Layer 6). Kho tri thức Storefront chỉ phục vụ câu hỏi chính sách & tư vấn khách hàng.',
                citations: [],
                passages: [],
                rrfK: 60,
              },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const rag = await ragService.retrieveStorefront(
          maskedQuery,
          parsed.data.limit,
        );
        const latencyMs = Date.now() - startedAt;
        harness.telemetry.record({
          userId: effectiveUserId ?? effectiveGuestId ?? 'storefront-guest',
          roles: [effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER'],
          toolName: 'storefront_rag_query',
          tier: 1,
          latencyMs,
          aiProvider: 'ollama',
          modelUsed: ragService.getEmbedModel(),
          correlationId,
          traceId: correlationId,
          portal: 'STOREFRONT',
          status: 'SUCCESS',
          metadata: {
            ragStatus: rag.status,
            citationsCount: rag.citations.length,
          },
        });

        const passages = rag.fusedHits.map((hit) => ({
          sourceId: hit.sourceId,
          title: hit.title,
          content: hit.snippet,
          snippet: hit.snippet,
          score: hit.score,
          rrfScore: hit.score,
        }));

        sendJson(
          res,
          200,
          createApiResponse(
            {
              status: rag.status,
              guardrailBlocked: false,
              query: maskedQuery,
              answer: rag.answer,
              citations: rag.citations,
              passages,
              rrfK: rag.rrfK,
              latencyMs,
            },
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      // 1b. GET /internal/chatbot/storefront/sessions
      if (method === 'GET' && pathname === '/internal/chatbot/storefront/sessions') {
        const statusParam = requestUrl.searchParams.get('status')?.trim().toUpperCase();
        const statusFilter =
          statusParam &&
          (Object.values(ChatSessionStatus) as string[]).includes(statusParam)
            ? (statusParam as ChatSessionStatus)
            : undefined;
        const limit = Number(requestUrl.searchParams.get('limit') ?? 30);
        const offset = Number(requestUrl.searchParams.get('offset') ?? 0);

        if (!effectiveUserId && !effectiveGuestId) {
          sendJson(
            res,
            200,
            createApiResponse(
              { sessions: [], items: [], total: 0, escalatedCount: 0 },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const result = await chatSessionService.listSessions({
          channel: ChatChannel.STOREFRONT,
          userId: effectiveUserId,
          guestSessionId: effectiveGuestId,
          status: statusFilter,
          includeInternalWhispers: false,
          limit: Number.isFinite(limit) ? limit : 30,
          offset: Number.isFinite(offset) ? offset : 0,
        });
        sendJson(
          res,
          200,
          createApiResponse(
            {
              sessions: result.sessions,
              items: result.items,
              total: result.total,
              escalatedCount: result.escalatedCount,
            },
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      // 1c. POST /internal/chatbot/storefront/sessions
      if (method === 'POST' && pathname === '/internal/chatbot/storefront/sessions') {
        const rawBody = await readJsonBody(req);
        const parsed = CreateChatSessionSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid create storefront session payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const userId = effectiveUserId ?? parsed.data.userId ?? null;
        const guestSessionId =
          effectiveGuestId ??
          parsed.data.guestSessionId ??
          (userId ? null : `guest_${correlationId.slice(0, 12)}`);

        const session = await chatSessionService.createSession({
          channel: ChatChannel.STOREFRONT,
          sourcePlatform: parsed.data.sourcePlatform,
          externalThreadId: parsed.data.externalThreadId ?? null,
          externalOrderSn: parsed.data.externalOrderSn ?? null,
          replyWindowExpiresAt: parsed.data.replyWindowExpiresAt ?? null,
          frustrationScore: parsed.data.frustrationScore ?? null,
          frustrationLevel: parsed.data.frustrationLevel ?? null,
          fraudClusterRisk: parsed.data.fraudClusterRisk ?? null,
          userId,
          guestSessionId,
          actorRole: userId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
          title: parsed.data.title ?? null,
          attributedTryonJobId: parsed.data.attributedTryonJobId ?? null,
          attributedOrderCode: parsed.data.attributedOrderCode ?? null,
        });

        sendJson(
          res,
          201,
          createApiResponse(
            { session, id: session.id },
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      // 1d. POST /internal/chatbot/storefront/sessions/claim-guest
      if (
        method === 'POST' &&
        pathname === '/internal/chatbot/storefront/sessions/claim-guest'
      ) {
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = ClaimGuestChatSessionsSchema.safeParse(rawBody);
        const targetUserId =
          effectiveUserId ||
          (typeof rawBody.userId === 'string' && rawBody.userId.trim()) ||
          '';
        if (!parsed.success || !targetUserId) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Valid guestSessionId and authenticated userId are required.',
              !parsed.success ? { issues: parsed.error.issues } : undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const claimed = await chatSessionService.claimGuestSessions(
          parsed.data.guestSessionId,
          targetUserId,
        );
        sendJson(
          res,
          200,
          createApiResponse(claimed, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // 1e. /internal/chatbot/storefront/sessions/:id[/:action]
      const sfMatch =
        /^\/internal\/chatbot\/storefront\/sessions\/([^/]+)(?:\/(messages|feedback|handover|resume-ai|confirm-resolved))?$/.exec(
          pathname,
        );
      if (sfMatch) {
        const sessionId = safeDecodeSegment(sfMatch[1]);
        const action = sfMatch[2];

        if (!action && method === 'GET') {
          const detail = await chatSessionService.getSessionDetail(sessionId, {
            channel: ChatChannel.STOREFRONT,
            userId: effectiveUserId,
            guestSessionId: effectiveGuestId,
            requireOwner: true,
            includeInternalWhispers: false,
          });
          sendJson(
            res,
            200,
            createApiResponse(
              { ...detail, annotations: detail.feedbackAnnotations },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (!action && method === 'DELETE') {
          const session = await chatSessionService.archiveSession(sessionId, {
            channel: ChatChannel.STOREFRONT,
            userId: effectiveUserId,
            guestSessionId: effectiveGuestId,
            requireOwner: true,
          });
          sendJson(
            res,
            200,
            createApiResponse(
              { session, archived: true },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (action === 'messages' && method === 'POST') {
          const rawBody = normalizeMessagePayload(await readJsonBody(req));
          const parsed = InternalStorefrontSendMessageSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid storefront chat message payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const guestId = parsed.data.guestSessionId ?? effectiveGuestId;
          const rawHeaderCustomerName =
            getSingleHeader(req, 'x-user-name') ??
            getSingleHeader(req, 'x-caller-name') ??
            undefined;
          const headerCustomerName = rawHeaderCustomerName
            ? safeDecodeSegment(rawHeaderCustomerName)
            : undefined;
          const resolvedCustomerDisplayName =
            parsed.data.customerDisplayName?.trim() ||
            headerCustomerName?.trim() ||
            (typeof parsed.data.context?.customerDisplayName === 'string' &&
            parsed.data.context.customerDisplayName.trim()
              ? parsed.data.context.customerDisplayName.trim()
              : undefined);
          const caller: CallerAuthContext = {
            bearerToken: rawCaller.bearerToken,
            userId: effectiveUserId ?? guestId ?? 'guest-customer',
            roles: [Role.CUSTOMER],
            correlationId,
            traceparent,
          };

          const turn = await chatSessionService.sendMessage(
            sessionId,
            {
              ...parsed.data,
              ...(resolvedCustomerDisplayName
                ? { customerDisplayName: resolvedCustomerDisplayName }
                : {}),
              ...(headerGuestOrderToken ? { guestOrderToken: headerGuestOrderToken } : {}),
              ...(headerVerifiedOrderCode ? { verifiedOrderCode: headerVerifiedOrderCode } : {}),
            },
            caller,
            {
              channel: ChatChannel.STOREFRONT,
              userId: effectiveUserId,
              guestSessionId: guestId,
              requireOwner: true,
            },
          );

          if (turn.chatResponse) {
            opsMetrics.recordChatTurn({
              toolNames: turn.chatResponse.toolTraces
                .filter((t) => t.authorized)
                .map((t) => t.toolName),
              cacheHit: turn.chatResponse.cacheHit,
              promptInjectionBlocked:
                turn.chatResponse.guardrailBlocked ||
                turn.chatResponse.promptInjectionDetected,
              fallbackUsed: turn.chatResponse.fallbackUsed,
              modelUsed: turn.chatResponse.modelUsed,
              tokensPerSec: turn.chatResponse.tokensPerSec,
            });
          }

          sendJson(
            res,
            200,
            createApiResponse(turn, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (action === 'feedback' && method === 'POST') {
          const rawBody = await readJsonBody(req);
          const parsed = SubmitChatSessionFeedbackSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid storefront feedback payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const guestId = parsed.data.guestSessionId ?? effectiveGuestId;
          const result = await chatSessionService.submitFeedback(
            sessionId,
            {
              ...parsed.data,
              reviewerId: effectiveUserId ?? guestId ?? 'guest-customer',
              actorRole: effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
            },
            {
              channel: ChatChannel.STOREFRONT,
              userId: effectiveUserId,
              guestSessionId: guestId,
              requireOwner: true,
            },
          );
          opsMetrics.recordFeedback(
            parsed.data.rating,
            parsed.data.reason ?? parsed.data.note ?? null,
          );
          sendJson(
            res,
            200,
            createApiResponse(result, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (action === 'handover' && method === 'POST') {
          const rawBody = await readJsonBody(req);
          const parsed = InternalHandoverRequestSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid handover request payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const guestId = parsed.data.guestSessionId ?? effectiveGuestId;
          const result = await chatSessionService.requestHandover(
            sessionId,
            {
              actorId: effectiveUserId ?? guestId ?? 'guest-customer',
              actorRole: effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
              reason: parsed.data.reason,
              complaintCategory: parsed.data.complaintCategory,
              orderCode: parsed.data.orderCode,
              orderStatus: parsed.data.orderStatus,
              paymentStatus: parsed.data.paymentStatus,
              orderTotalVnd: parsed.data.orderTotalVnd,
              erpVerificationStatus: parsed.data.erpVerificationStatus,
              erpContext: parsed.data.erpContext,
              customerOrderProfile: parsed.data.customerOrderProfile ?? null,
              legitimacyVerdict: parsed.data.legitimacyVerdict ?? null,
              abuseStrikeSnapshot: parsed.data.abuseStrikeSnapshot ?? null,
              suppressAdminEscalation: parsed.data.suppressAdminEscalation,
              correlationId,
            },
            {
              channel: ChatChannel.STOREFRONT,
              userId: effectiveUserId,
              guestSessionId: guestId,
              requireOwner: true,
            },
          );
          sendJson(
            res,
            200,
            createApiResponse(result, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (action === 'resume-ai' && method === 'POST') {
          const rawBody = asRecord(await readJsonBody(req));
          const parsed = InternalResumeAiBodySchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid resume-ai payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const guestId = effectiveGuestId ?? parsed.data.guestSessionId;
          const resolvedUserId = effectiveUserId ?? parsed.data.userId;
          const result = await chatSessionService.resumeAiByCustomer(
            sessionId,
            {
              actorId: resolvedUserId ?? guestId ?? 'guest-customer',
              actorRole: resolvedUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
              reason: parsed.data.reason,
              correlationId,
            },
            {
              channel: ChatChannel.STOREFRONT,
              userId: resolvedUserId,
              guestSessionId: guestId,
              requireOwner: true,
            },
          );
          sendJson(
            res,
            200,
            createApiResponse(result, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }

        if (action === 'confirm-resolved' && method === 'POST') {
          const rawBody = await readJsonBody(req);
          const parsed = CustomerConfirmResolvedSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid confirm-resolved payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const guestId = parsed.data.guestSessionId ?? effectiveGuestId;
          const result = await chatSessionService.confirmResolvedByCustomer(
            sessionId,
            {
              actorId: effectiveUserId ?? guestId ?? 'guest-customer',
              actorRole: effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
              satisfied: parsed.data.satisfied,
              note: parsed.data.note,
              correlationId,
            },
            {
              channel: ChatChannel.STOREFRONT,
              userId: effectiveUserId,
              guestSessionId: guestId,
              requireOwner: true,
            },
          );
          sendJson(
            res,
            200,
            createApiResponse(result, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }
      }
    }

    // 1A. P2.7 AGENT WORKLOAD BALANCING, CLAIM-NEXT & LIFECYCLE SWEEP ROUTES
    if (
      await handleChatbotAgentWorkloadAndSweepRoutes(
        ctx,
        rawCaller,
        headerActorId,
      )
    ) {
      return true;
    }

    // =========================================================================
    // 1B. SAFECSKH INTERNAL CHAT ROUTES (`/internal/{chat|chatbot}/sessions/:id/*` & `/v1/chatbot/sessions/:id/*`)
    // =========================================================================
    if (
      pathname.startsWith('/internal/chat/') ||
      pathname.startsWith('/v1/chatbot/') ||
      /^\/internal\/chatbot\/messages\/[^/]+\/attachments\/[^/]+$/.test(pathname) ||
      /^\/internal\/chatbot\/sessions\/[^/]+\/(?:attachments(?:\/[^/]+)?|abuse-state|auto-dispatch|crypto-shred|integrity-audit|policy-suggestions|confirm-resolved|record-compensation|resume-ai|verified-order-context|size-exchange-context)$/.test(
        pathname,
      )
    ) {
      const effectiveRoles = rawCaller.roles;
      const isAdminCaller = effectiveRoles.some((r) => ADMIN_PORTAL_ROLES.includes(r));
      const allowedChannels = isAdminCaller
        ? parseAllowedChannels(
            requestUrl.searchParams.get('allowedChannels') ??
              getSingleHeader(req, 'x-allowed-channels'),
            effectiveRoles,
          )
        : undefined;
      const effectiveUserId =
        requestUrl.searchParams.get('userId')?.trim() ||
        (rawCaller.bearerToken ? rawCaller.userId : undefined) ||
        headerActorId ||
        undefined;
      const effectiveGuestId =
        requestUrl.searchParams.get('guestSessionId')?.trim() ||
        headerGuestId ||
        undefined;

      // GET /internal/chat/sessions/:id & GET /v1/chatbot/sessions/:id
      const directSessionMatch =
        /^\/(?:internal\/chat|v1\/chatbot)\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && directSessionMatch) {
        const sessionId = safeDecodeSegment(directSessionMatch[1]);
        const detail = await chatSessionService.getSessionDetail(
          sessionId,
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
                includeInternalWhispers: true,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: effectiveUserId,
                guestSessionId: effectiveGuestId,
                requireOwner: true,
                includeInternalWhispers: false,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(detail, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/confirm-resolved
      const confirmResolvedMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/confirm-resolved$/.exec(
          pathname,
        );
      if (method === 'POST' && confirmResolvedMatch) {
        const sessionId = safeDecodeSegment(confirmResolvedMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = CustomerConfirmResolvedSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid confirm-resolved payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const guestId = parsed.data.guestSessionId ?? effectiveGuestId;
        const result = await chatSessionService.confirmResolvedByCustomer(
          sessionId,
          {
            actorId: effectiveUserId ?? guestId ?? 'guest-customer',
            actorRole: effectiveUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
            satisfied: parsed.data.satisfied,
            note: parsed.data.note,
            correlationId,
          },
          isAdminCaller
            ? {
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: effectiveUserId,
                guestSessionId: guestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/record-compensation
      const recordCompMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/record-compensation$/.exec(
          pathname,
        );
      if (method === 'POST' && recordCompMatch) {
        const sessionId = safeDecodeSegment(recordCompMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalRecordCompensationBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid record-compensation payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const effectiveActorRole =
          parsed.data.actorRole ?? (effectiveRoles.join(',') || Role.ORDER_STAFF);
        const result = await chatSessionService.recordCompensationResolution(sessionId, {
          compensationResult: parsed.data.compensationResult,
          actorId:
            parsed.data.actorId ??
            headerActorId ??
            parsed.data.compensationResult.executedBy,
          actorRole: effectiveActorRole,
          note: parsed.data.note ?? null,
          allowedChannels: isAdminCaller ? allowedChannels : undefined,
          correlationId,
        });
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /internal/{chat|chatbot}/sessions/:id/attachments
      const attachPostMatch =
        /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/attachments$/.exec(pathname);
      if (method === 'POST' && attachPostMatch) {
        const sessionId = safeDecodeSegment(attachPostMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalAttachReceiptBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid receipt attachment payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const guestId = effectiveGuestId ?? parsed.data.guestSessionId;
        const resolvedUserId = effectiveUserId ?? parsed.data.userId;
        const result = await chatSessionService.attachReceiptToSession(
          sessionId,
          {
            id: parsed.data.attachmentId ?? parsed.data.id,
            attachmentType: parsed.data.attachmentType,
            imageCategory: parsed.data.imageCategory ?? null,
            piiRedacted: parsed.data.piiRedacted,
            redactedRegions: parsed.data.redactedRegions,
            detectedRotationDeg: parsed.data.detectedRotationDeg,
            detectedQrPayloads: parsed.data.detectedQrPayloads,
            extractedReferences: parsed.data.extractedReferences ?? null,
            verifiedOrderContext: parsed.data.verifiedOrderContext ?? null,
            customerOrderProfile: parsed.data.customerOrderProfile ?? null,
            legitimacyVerdict: parsed.data.legitimacyVerdict ?? null,
            orderCode: parsed.data.orderCode ?? null,
            caption: parsed.data.caption ?? null,
            minioBucket: parsed.data.minioBucket,
            minioObjectKey: parsed.data.minioObjectKey,
            redactedUrl: parsed.data.redactedUrl ?? null,
            originalPrivateObjectKey: parsed.data.originalPrivateObjectKey ?? null,
            originalPrivateBucket: parsed.data.originalPrivateBucket ?? null,
            viewLevel: parsed.data.viewLevel ?? null,
            isIncompleteOrCropped: parsed.data.isIncompleteOrCropped,
            redactedFields: parsed.data.redactedFields,
            ocrAmountVnd: parsed.data.ocrAmountVnd ?? null,
            extractedOrderRefs: parsed.data.extractedOrderRefs,
            matchedOrderCode: parsed.data.matchedOrderCode ?? null,
            reconciliationDiffVnd:
              parsed.data.reconciliationDiffVnd !== undefined
                ? parsed.data.reconciliationDiffVnd
                : undefined,
            badgeLabelVi: parsed.data.badgeLabelVi ?? null,
            mimeType: parsed.data.mimeType,
            byteSize: parsed.data.byteSize,
            phashHex: parsed.data.phashHex,
            exifSuspicious: parsed.data.exifSuspicious,
            exifFlags: parsed.data.exifFlags,
            ocrMode: parsed.data.ocrMode,
            damageProofForensics:
              parsed.data.damageProofForensics ??
              (parsed.data.ocrExtracted &&
              typeof parsed.data.ocrExtracted === 'object' &&
              'damageProofForensics' in parsed.data.ocrExtracted
                ? (parsed.data.ocrExtracted.damageProofForensics as Record<
                    string,
                    unknown
                  > | null)
                : null),
            ocrExtracted:
              parsed.data.ocrExtracted ||
              parsed.data.extractedAmountVnd !== undefined ||
              parsed.data.extractedOrderCode !== undefined ||
              parsed.data.extractedTxRef !== undefined ||
              parsed.data.receiptExtraction
                ? {
                    ...(parsed.data.ocrExtracted ?? {}),
                    detectedAmountVnd:
                      parsed.data.ocrExtracted?.detectedAmountVnd ??
                      parsed.data.extractedAmountVnd ??
                      parsed.data.receiptExtraction?.extractedAmountVnd ??
                      null,
                    detectedOrderCode:
                      parsed.data.ocrExtracted?.detectedOrderCode ??
                      parsed.data.extractedOrderCode ??
                      parsed.data.receiptExtraction?.extractedOrderCode ??
                      null,
                    detectedBankName:
                      parsed.data.ocrExtracted?.detectedBankName ??
                      parsed.data.receiptExtraction?.bankOrWalletName ??
                      null,
                    detectedTxRef:
                      parsed.data.ocrExtracted?.detectedTxRef ??
                      parsed.data.extractedTxRef ??
                      parsed.data.receiptExtraction?.transactionRef ??
                      null,
                  }
                : null,
            receiptExtraction: parsed.data.receiptExtraction ?? null,
            redactedBoxCount: parsed.data.redactedBoxCount,
            expectedAmountVnd: parsed.data.expectedAmountVnd ?? null,
            forensicsVerdict: parsed.data.forensicsVerdict ?? null,
            qualityIssue: parsed.data.qualityIssue ?? null,
            qualityScore: parsed.data.qualityScore ?? null,
            complaintCategory: parsed.data.complaintCategory ?? null,
            orderStatus: parsed.data.orderStatus ?? null,
            paymentStatus: parsed.data.paymentStatus ?? null,
            orderTotalVnd: parsed.data.orderTotalVnd ?? null,
            erpVerificationStatus: parsed.data.erpVerificationStatus ?? null,
            erpContext: parsed.data.erpContext ?? null,
            erpReceiptCrossCheck: parsed.data.erpReceiptCrossCheck ?? null,
            abuseStrikeSnapshot: parsed.data.abuseStrikeSnapshot ?? null,
            suppressAdminEscalation: parsed.data.suppressAdminEscalation,
            closeSessionAsAbuse: parsed.data.closeSessionAsAbuse,
            stage2AbuseProtection: parsed.data.stage2AbuseProtection,
            actorId: resolvedUserId ?? guestId ?? null,
            actorRole: resolvedUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
            correlationId,
          },
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: resolvedUserId,
                guestSessionId: guestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          201,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/resume-ai
      const resumeAiMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/resume-ai$/.exec(
          pathname,
        );
      if (method === 'POST' && resumeAiMatch) {
        const sessionId = safeDecodeSegment(resumeAiMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalResumeAiBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid resume-ai payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const guestId = effectiveGuestId ?? parsed.data.guestSessionId;
        const resolvedUserId = effectiveUserId ?? parsed.data.userId;
        const result = await chatSessionService.resumeAiByCustomer(
          sessionId,
          {
            actorId: resolvedUserId ?? guestId ?? 'guest-customer',
            actorRole: resolvedUserId ? Role.CUSTOMER : 'GUEST_CUSTOMER',
            reason: parsed.data.reason,
            correlationId,
          },
          isAdminCaller
            ? {
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: resolvedUserId,
                guestSessionId: guestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/verified-order-context
      const verifiedOrderCtxMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/verified-order-context$/.exec(
          pathname,
        );
      if (method === 'POST' && verifiedOrderCtxMatch) {
        const sessionId = safeDecodeSegment(verifiedOrderCtxMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalVerifiedOrderContextBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid verified-order-context payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const guestId = effectiveGuestId ?? parsed.data.guestSessionId;
        const resolvedUserId = effectiveUserId ?? parsed.data.userId;
        const result = await chatSessionService.saveVerifiedOrderContext(
          sessionId,
          parsed.data.verifiedOrderContext,
          { attachmentId: parsed.data.attachmentId ?? null },
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: resolvedUserId,
                guestSessionId: guestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/size-exchange-context
      const sizeExchangeCtxMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/size-exchange-context$/.exec(
          pathname,
        );
      if (method === 'POST' && sizeExchangeCtxMatch) {
        const sessionId = safeDecodeSegment(sizeExchangeCtxMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalSizeExchangeContextBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid size-exchange-context payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const guestId = effectiveGuestId ?? parsed.data.guestSessionId;
        const resolvedUserId = effectiveUserId ?? parsed.data.userId;
        const result = await chatSessionService.saveSizeExchangeContext(
          sessionId,
          parsed.data.sizeExchangeContext,
          { updateLatestCard: parsed.data.updateLatestCard ?? true },
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: resolvedUserId,
                guestSessionId: guestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/auto-dispatch
      const autoDispatchMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/auto-dispatch$/.exec(
          pathname,
        );
      if (method === 'POST' && autoDispatchMatch) {
        const sessionId = safeDecodeSegment(autoDispatchMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalAutoDispatchSessionRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid auto-dispatch session payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const dispatchRes = await chatSessionService.autoDispatchSessionToOnlineStaff(
          sessionId,
          {
            ...parsed.data,
            actorId: effectiveUserId ?? parsed.data.actorId ?? effectiveGuestId ?? null,
            actorRole:
              (effectiveRoles.length > 0 ? effectiveRoles.join(',') : null) ??
              parsed.data.actorRole ??
              null,
          },
          { correlationId },
        );
        sendJson(
          res,
          200,
          createApiResponse(dispatchRes, {
            correlationId,
            service: config.serviceName,
          }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /{v1/chatbot|internal/chat|internal/chatbot}/sessions/:id/abuse-state
      const abuseStateMatch =
        /^\/(?:v1\/chatbot|internal\/(?:chat|chatbot))\/sessions\/([^/]+)\/abuse-state$/.exec(
          pathname,
        );
      if (method === 'POST' && abuseStateMatch) {
        const sessionId = safeDecodeSegment(abuseStateMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalAbuseStateBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid session abuse-state payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const resolvedActorId =
          effectiveUserId ??
          parsed.data.actorId ??
          parsed.data.userId ??
          effectiveGuestId ??
          parsed.data.guestSessionId ??
          'system-abuse-guard';
        const resolvedActorRole =
          (isAdminCaller ? effectiveRoles.join(',') : null) ??
          parsed.data.actorRole ??
          'SYSTEM';
        const result = await chatSessionService.updateSessionAbuseState(
          sessionId,
          {
            abuseStrikeSnapshot: parsed.data.abuseStrikeSnapshot,
            closeSessionAsAbuse: parsed.data.closeSessionAsAbuse,
            reason: parsed.data.reason ?? null,
            actorId: resolvedActorId,
            actorRole: resolvedActorRole,
            correlationId,
          },
          isAdminCaller ? { allowedChannels } : {},
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // GET /internal/{chat|chatbot}/messages/:messageId/attachments/:attachmentIdx
      const msgAttachGetMatch =
        /^\/internal\/(?:chat|chatbot)\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(
          pathname,
        );
      if (method === 'GET' && msgAttachGetMatch) {
        const messageId = safeDecodeSegment(msgAttachGetMatch[1]);
        const attachmentIdxRaw = safeDecodeSegment(msgAttachGetMatch[2]);
        const attachmentIdx = Number(attachmentIdxRaw);
        if (!Number.isInteger(attachmentIdx) || attachmentIdx < 0) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid attachmentIdx parameter.',
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const result = await chatSessionService.getMessageAttachmentByIndex(
          messageId,
          attachmentIdx,
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: effectiveUserId,
                guestSessionId: effectiveGuestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // GET /internal/{chat|chatbot}/sessions/:id/attachments/:attId
      const attachGetMatch =
        /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && attachGetMatch) {
        const sessionId = safeDecodeSegment(attachGetMatch[1]);
        const attId = safeDecodeSegment(attachGetMatch[2]);
        const result = await chatSessionService.getSessionAttachment(
          sessionId,
          attId,
          isAdminCaller
            ? {
                allowedChannels,
                isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
                requireOwner: false,
              }
            : {
                channel: ChatChannel.STOREFRONT,
                userId: effectiveUserId,
                guestSessionId: effectiveGuestId,
                requireOwner: true,
              },
        );
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // POST /internal/{chat|chatbot}/sessions/:id/crypto-shred
      const shredMatch =
        /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/crypto-shred$/.exec(pathname);
      if (method === 'POST' && shredMatch) {
        const sessionId = safeDecodeSegment(shredMatch[1]);
        const rawBody = asRecord(await readJsonBody(req));
        const shredHeaderMfa = getSingleHeader(req, 'x-mfa-verified');
        const verifiedMfa = rawCaller.bearerToken
          ? ctx.getVerifiedJwtPayload?.(req)?.mfaVerified === true
          : shredHeaderMfa !== undefined
            ? shredHeaderMfa === 'true'
            : rawBody.mfaVerified === true;
        const hasExplicitShredRoles = Boolean(
          rawCaller.bearerToken ||
            getSingleHeader(req, 'x-caller-roles') ||
            getSingleHeader(req, 'x-actor-roles') ||
            getSingleHeader(req, 'x-user-roles'),
        );
        const parsed = InternalCryptoShredBodySchema.safeParse({
          ...rawBody,
          auditLogId:
            getSingleHeader(req, 'x-audit-log-id') ||
            (typeof rawBody.auditLogId === 'string' && rawBody.auditLogId.trim()),
          mfaVerified: verifiedMfa,
        });
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid crypto-shred payload (mfaVerified, auditLogId, and reason >= 5 chars are required).',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const result = await chatSessionService.shredSessionPiiDek(sessionId, {
          actorId:
            (rawCaller.bearerToken || headerActorId
              ? (headerActorId ?? rawCaller.userId)
              : undefined) ??
            parsed.data.actorId ??
            rawCaller.userId,
          actorRoles: hasExplicitShredRoles
            ? effectiveRoles
            : ((parsed.data.actorRoles as Role[] | undefined) ?? effectiveRoles),
          mfaVerified: verifiedMfa,
          auditLogId: parsed.data.auditLogId,
          reason: parsed.data.reason,
          purgeReceiptImages: parsed.data.purgeReceiptImages,
        });
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // GET /internal/{chat|chatbot}/sessions/:id/integrity-audit (SUPER_ADMIN ONLY)
      const directIntegrityMatch =
        /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/integrity-audit$/.exec(pathname);
      if (method === 'GET' && directIntegrityMatch) {
        const sessionId = safeDecodeSegment(directIntegrityMatch[1]);
        if (!effectiveRoles.includes(Role.SUPER_ADMIN)) {
          opsMetrics.recordRbacDenial();
          sendJson(
            res,
            403,
            createApiErrorResponse(
              ErrorCode.FORBIDDEN,
              'Chỉ SUPER_ADMIN mới được phép kiểm tra toàn vẹn chuỗi băm lưu trữ phiên trò chuyện.',
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const auditResult = await chatSessionService.verifySessionIntegrity(sessionId);
        sendJson(
          res,
          200,
          createApiResponse(auditResult, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // GET /internal/{chat|chatbot}/sessions/:id/policy-suggestions
      const policyMatch =
        /^\/internal\/(?:chat|chatbot)\/sessions\/([^/]+)\/policy-suggestions$/.exec(pathname);
      if (method === 'GET' && policyMatch) {
        const sessionId = safeDecodeSegment(policyMatch[1]);
        if (!isAdminCaller) {
          opsMetrics.recordRbacDenial();
          sendJson(
            res,
            403,
            createApiErrorResponse(
              ErrorCode.FORBIDDEN,
              'Chỉ nhân sự Admin/CSKH mới được phép truy xuất gợi ý chính sách.',
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const result = await chatSessionService.getPolicySuggestions(sessionId, {
          allowedChannels,
          isSuperAdmin: effectiveRoles.includes(Role.SUPER_ADMIN),
          requireOwner: false,
        });
        sendJson(
          res,
          200,
          createApiResponse(result, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }
    }

    // 2–4. ADMIN GOVERNANCE, ADMIN MCP COPILOT, AI PROPOSALS & RETIRED PARTNER ROUTES
    if (
      await handleChatbotAdminAndCopilotRoutes(ctx, rawCaller, headerActorId)
    ) {
      return true;
    }

    sendJson(
      res,
      404,
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        `Stage 9A internal route not found: ${method} ${pathname}`,
        undefined,
        { correlationId, service: config.serviceName },
      ),
      correlationId,
      traceparent,
    );
    return true;
  } catch (err) {
    if (err instanceof AdminAiProposalError) {
      sendJson(
        res,
        err.statusCode,
        createApiErrorResponse(
          err.code,
          err.message,
          err.details,
          {
            correlationId,
            service: config.serviceName,
          },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    if (err instanceof ChatSessionError) {
      const sanitizedSessionErr = sanitizeDbErrorForHttp(err);
      if (sanitizedSessionErr.isCorruption) {
        void ragService
          .verifyAndHealChatbotTables({ triggerError: err })
          .catch(() => undefined);
      }
      const safeMsg = isRawSqlOrPgliteInternalError(err.message)
        ? SAFE_CHATBOT_DB_RECOVERY_MESSAGE_VI
        : err.message;
      const safeStatus = isRawSqlOrPgliteInternalError(err.message)
        ? 503
        : err.statusCode;
      sendJson(
        res,
        safeStatus,
        createApiErrorResponse(
          (isRawSqlOrPgliteInternalError(err.message)
            ? ErrorCode.DEPENDENCY_UNAVAILABLE
            : err.code) as ErrorCode,
          safeMsg,
          err.details,
          {
            correlationId,
            service: config.serviceName,
          },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const sanitizedRouteErr = sanitizeDbErrorForHttp(err);
    if (sanitizedRouteErr.isInternalDbError) {
      if (sanitizedRouteErr.isCorruption) {
        void ragService
          .verifyAndHealChatbotTables({ triggerError: err })
          .catch(() => undefined);
      }
      sendJson(
        res,
        sanitizedRouteErr.statusCode,
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          sanitizedRouteErr.safeMessage,
          undefined,
          {
            correlationId,
            service: config.serviceName,
          },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }
    throw err;
  }
}
