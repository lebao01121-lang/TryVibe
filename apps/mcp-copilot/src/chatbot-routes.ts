import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  SuperuserTokenRejectedError,
  assertNoSuperuserToken,
  detectStorefrontPromptInjection,
  maskPii,
  type AiSecurityHarness,
  type CallerAuthContext,
} from '@atelier/ai-harness';
import {
  ADMIN_PORTAL_ROLES,
  AdminAnnotateMessageSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatReplySchema,
  AdminFlagAbuseSchema,
  ChatChannel,
  ChatChannelSchema,
  ChatSessionStatus,
  ClaimGuestChatSessionsSchema,
  CreateChatSessionSchema,
  ErrorCode,
  Permission,
  PromoteMessageToRagSchema,
  RecordChatHitlDecisionSchema,
  RequestChatHandoverSchema,
  Role,
  SendChatSessionMessageSchema,
  SubmitChatSessionFeedbackSchema,
  createApiErrorResponse,
  createApiResponse,
  hasPermission,
} from '@atelier/contracts';
import type { ChatSessionService } from './chat-session-service.js';
import { ChatSessionError } from './chat-session-service.js';
import type { McpCopilotConfig } from './config.js';
import type { CopilotOpsMetricsTracker } from './ops-metrics.js';
import type { CopilotRagService } from './rag-service.js';

export interface ChatbotRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  requestUrl: URL;
  correlationId: string;
  traceparent: string;
  config: McpCopilotConfig;
  harness: AiSecurityHarness;
  ragService: CopilotRagService;
  opsMetrics: CopilotOpsMetricsTracker;
  chatSessionService: ChatSessionService;
  ensureHydrated: () => Promise<void>;
  hasValidInternalSecret: (req: IncomingMessage, secret: string) => boolean;
  getSingleHeader: (req: IncomingMessage, name: string) => string | undefined;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  sendJson: (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    correlationId: string,
    traceparent: string,
  ) => void;
  extractCallerFromRequest: (
    req: IncomingMessage,
    bodyCaller: { userId: string; roles: Role[]; supplierId?: string } | undefined,
    correlationId: string,
    traceparent: string,
  ) => CallerAuthContext;
}

const StorefrontRagQuerySchema = z.object({
  query: z.string().trim().min(1).max(2000),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

const InternalUnmaskPiiBodySchema = z.object({
  actorId: z.string().trim().min(1).optional(),
  actorRoles: z.array(z.string().trim().min(1)).optional(),
  mfaVerified: z.boolean(),
  auditLogId: z.string().trim().min(1),
  reason: z.string().trim().min(3).max(500),
  messageIds: z.array(z.string().trim().min(1)).max(100).optional(),
});

const InternalHitlDecisionBodySchema = RecordChatHitlDecisionSchema.extend({
  jobId: z.string().trim().min(1).optional(),
  draftAssetId: z.string().trim().min(1).optional(),
  auditLogId: z.string().trim().max(255).optional(),
  decidedBy: z.string().trim().min(1).optional(),
  decision: z.enum(['APPROVED', 'REJECTED']).default('APPROVED'),
});

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

function parseAllowedChannels(
  rawList: string | undefined,
  actorRoles: readonly Role[],
): ChatChannel[] | undefined {
  if (rawList && rawList.trim()) {
    const parsed = rawList
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is ChatChannel => ChatChannelSchema.safeParse(s).success);
    if (parsed.length > 0) {
      return parsed;
    }
  }
  const hasBroadAdminRole = actorRoles.some(
    (r) =>
      r === Role.SUPER_ADMIN ||
      r === Role.CATALOG_AI_OPERATOR ||
      r === Role.WAREHOUSE_MANAGER,
  );
  if (!hasBroadAdminRole && actorRoles.includes(Role.ORDER_STAFF)) {
    return [ChatChannel.STOREFRONT];
  }
  return undefined;
}

function normalizeMessagePayload(rawBody: unknown): unknown {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return rawBody;
  }
  const rec = { ...(rawBody as Record<string, unknown>) };
  if (
    (typeof rec.message !== 'string' || !rec.message.trim()) &&
    typeof rec.prompt === 'string' &&
    rec.prompt.trim()
  ) {
    rec.message = rec.prompt.trim();
  }
  return rec;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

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
    pathname === '/internal/copilot' ||
    pathname.startsWith('/internal/copilot/') ||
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
          limit: Number.isFinite(limit) ? limit : 30,
          offset: Number.isFinite(offset) ? offset : 0,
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

        const userId = parsed.data.userId ?? effectiveUserId ?? null;
        const guestSessionId =
          parsed.data.guestSessionId ??
          effectiveGuestId ??
          (userId ? null : `guest_${correlationId.slice(0, 12)}`);

        const session = await chatSessionService.createSession({
          channel: ChatChannel.STOREFRONT,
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
          (typeof rawBody.userId === 'string' && rawBody.userId.trim()) ||
          effectiveUserId ||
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
        /^\/internal\/chatbot\/storefront\/sessions\/([^/]+)(?:\/(messages|feedback|handover))?$/.exec(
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
          const parsed = SendChatSessionMessageSchema.safeParse(rawBody);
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
          const caller: CallerAuthContext = {
            bearerToken: rawCaller.bearerToken,
            userId: effectiveUserId ?? guestId ?? 'guest-customer',
            roles: [Role.CUSTOMER],
            correlationId,
            traceparent,
          };

          const turn = await chatSessionService.sendMessage(
            sessionId,
            parsed.data,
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
          const parsed = RequestChatHandoverSchema.safeParse(rawBody);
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
              correlationId,
            },
            {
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

    // =========================================================================
    // 2. ADMIN GOVERNANCE ROUTES (`/internal/chatbot/admin/*`)
    // =========================================================================
    if (pathname.startsWith('/internal/chatbot/admin/')) {
      const actorId = headerActorId || 'admin';
      const actorRoleStr = rawCaller.roles.join(',') || Role.SUPER_ADMIN;
      const allowedChannels = parseAllowedChannels(
        requestUrl.searchParams.get('allowedChannels') ??
          getSingleHeader(req, 'x-allowed-channels'),
        rawCaller.roles,
      );

      // 2a. GET /internal/chatbot/admin/analytics/summary
      if (
        method === 'GET' &&
        pathname === '/internal/chatbot/admin/analytics/summary'
      ) {
        const rawDays = Number(requestUrl.searchParams.get('days') ?? 30);
        const channelParam = requestUrl.searchParams.get('channel')?.trim().toUpperCase();
        const channelFilter =
          channelParam && ChatChannelSchema.safeParse(channelParam).success
            ? (channelParam as ChatChannel)
            : undefined;
        const summary = await chatSessionService.getAnalyticsSummary({
          days: Number.isFinite(rawDays) ? rawDays : 30,
          channel: channelFilter,
          allowedChannels,
        });
        sendJson(
          res,
          200,
          createApiResponse(summary, { correlationId, service: config.serviceName }),
          correlationId,
          traceparent,
        );
        return true;
      }

      // 2b. POST /internal/chatbot/admin/hitl/decision
      if (method === 'POST' && pathname === '/internal/chatbot/admin/hitl/decision') {
        const rawBody = asRecord(await readJsonBody(req));
        const parsed = InternalHitlDecisionBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid HITL decision payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const result = await chatSessionService.recordHitlDecision({
          sessionId: parsed.data.sessionId ?? null,
          messageId: parsed.data.messageId ?? null,
          traceId: parsed.data.traceId ?? null,
          cardId: parsed.data.cardId ?? null,
          toolName: parsed.data.toolName ?? null,
          entityId: parsed.data.entityId ?? parsed.data.draftAssetId ?? null,
          jobId: parsed.data.jobId ?? parsed.data.draftAssetId ?? null,
          decision: parsed.data.decision,
          decidedBy: parsed.data.decidedBy ?? actorId,
          auditLogId: parsed.data.hitlAuditLogId ?? parsed.data.auditLogId ?? null,
          hitlTargetRef:
            parsed.data.hitlTargetRef ??
            parsed.data.entityId ??
            parsed.data.draftAssetId ??
            parsed.data.jobId ??
            null,
          note: parsed.data.note ?? null,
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

      // 2c. POST /internal/chatbot/admin/retention/run
      if (method === 'POST' && pathname === '/internal/chatbot/admin/retention/run') {
        const rawBody = asRecord(await readJsonBody(req));
        const nowOverride =
          typeof rawBody.nowIso === 'string' && rawBody.nowIso.trim()
            ? new Date(rawBody.nowIso.trim())
            : undefined;
        const result = await chatSessionService.runPiiRetentionJob(
          nowOverride && !Number.isNaN(nowOverride.getTime())
            ? nowOverride
            : undefined,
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

      // 2d. GET /internal/chatbot/admin/sessions
      if (method === 'GET' && pathname === '/internal/chatbot/admin/sessions') {
        const queryObj: Record<string, string> = {};
        requestUrl.searchParams.forEach((v, k) => {
          queryObj[k] = v;
        });
        const parsed = AdminChatbotSessionsQuerySchema.safeParse(queryObj);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid admin chatbot sessions query parameters.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const q = parsed.data;
        if (
          q.channel &&
          allowedChannels &&
          !allowedChannels.includes(q.channel)
        ) {
          sendJson(
            res,
            403,
            createApiErrorResponse(
              ErrorCode.FORBIDDEN,
              `Vai trò hiện tại không có quyền xem kênh ${q.channel}.`,
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const effectiveLimit = q.limit ?? q.pageSize;
        const effectiveOffset = q.offset ?? (q.page - 1) * effectiveLimit;
        const result = await chatSessionService.listSessions({
          channel: q.channel,
          allowedChannels,
          status: q.status,
          intent: q.intent,
          csat: q.csat,
          ragStatus: q.ragStatus,
          model: q.model ?? q.modelName,
          assignedAgentId: q.assignedAgentId,
          search: q.search,
          hasSecurityFlags: q.hasSecurityFlags,
          minLatencyMs: q.minLatencyMs,
          maxLatencyMs: q.maxLatencyMs,
          includeArchived: q.status === ChatSessionStatus.ARCHIVED,
          pinEscalatedFirst: true,
          limit: effectiveLimit,
          offset: effectiveOffset,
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

      // 2e. /internal/chatbot/admin/messages/:msgId/(annotate|promote-to-rag)
      const msgMatch =
        /^\/internal\/chatbot\/admin\/messages\/([^/]+)\/(annotate|promote-to-rag)$/.exec(
          pathname,
        );
      if (msgMatch && method === 'POST') {
        const msgId = safeDecodeSegment(msgMatch[1]);
        const msgAction = msgMatch[2];
        const rawBody = await readJsonBody(req);

        if (msgAction === 'annotate') {
          const parsed = AdminAnnotateMessageSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid QA annotation payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const result = await chatSessionService.annotateMessage(msgId, {
            qualityLabel: parsed.data.qualityLabel,
            rating: parsed.data.rating ?? null,
            reviewerId: actorId,
            note: parsed.data.note ?? null,
            suggestedAnswer: parsed.data.suggestedAnswer ?? null,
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

        if (msgAction === 'promote-to-rag') {
          const parsed = PromoteMessageToRagSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid promote-to-rag payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const result = await chatSessionService.promoteMessageToRag(msgId, {
            title: parsed.data.title,
            content: parsed.data.content,
            category: parsed.data.category,
            tags: parsed.data.tags,
            reviewerId: actorId,
            qualityLabel: parsed.data.qualityLabel,
            note: parsed.data.note ?? null,
            sourceAnnotationId: parsed.data.sourceAnnotationId ?? null,
          });
          sendJson(
            res,
            201,
            createApiResponse(result, { correlationId, service: config.serviceName }),
            correlationId,
            traceparent,
          );
          return true;
        }
      }

      // 2f. /internal/chatbot/admin/sessions/:id[/:action]
      const adminSessMatch =
        /^\/internal\/chatbot\/admin\/sessions\/([^/]+)(?:\/(takeover|reply|release-to-ai|close|flag-abuse|unmask-pii))?$/.exec(
          pathname,
        );
      if (adminSessMatch) {
        const sessionId = safeDecodeSegment(adminSessMatch[1]);
        const action = adminSessMatch[2];

        if (!action && method === 'GET') {
          const detail = await chatSessionService.getSessionDetail(sessionId, {
            allowedChannels,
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

        if (action && method === 'POST') {
          const rawBody = asRecord(await readJsonBody(req));

          if (action === 'takeover') {
            const result = await chatSessionService.takeoverSession(sessionId, {
              agentId:
                (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
                actorId,
              agentName:
                typeof rawBody.agentName === 'string'
                  ? rawBody.agentName.trim()
                  : getSingleHeader(req, 'x-user-name') ?? null,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              reason:
                typeof rawBody.reason === 'string' ? rawBody.reason.trim() : null,
              allowedChannels,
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

          if (action === 'reply') {
            const parsed = AdminChatReplySchema.safeParse(rawBody);
            if (!parsed.success) {
              sendJson(
                res,
                400,
                createApiErrorResponse(
                  ErrorCode.VALIDATION_ERROR,
                  'Invalid human agent reply payload.',
                  { issues: parsed.error.issues },
                  { correlationId, service: config.serviceName },
                ),
                correlationId,
                traceparent,
              );
              return true;
            }
            const replyText = (parsed.data.content ?? parsed.data.message ?? '').trim();
            const result = await chatSessionService.sendHumanAgentReply(sessionId, {
              content: replyText,
              agentId:
                (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
                actorId,
              agentName:
                typeof rawBody.agentName === 'string'
                  ? rawBody.agentName.trim()
                  : getSingleHeader(req, 'x-user-name') ?? null,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              allowedChannels,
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

          if (action === 'release-to-ai') {
            const result = await chatSessionService.releaseToAi(sessionId, {
              actorId:
                (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
                actorId,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              reason:
                typeof rawBody.reason === 'string' ? rawBody.reason.trim() : null,
              allowedChannels,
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

          if (action === 'close') {
            const result = await chatSessionService.closeSession(sessionId, {
              actorId:
                (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
                actorId,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              reason:
                typeof rawBody.reason === 'string' ? rawBody.reason.trim() : null,
              forceClose: Boolean(rawBody.forceClose),
              allowedChannels,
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

          if (action === 'flag-abuse') {
            const parsed = AdminFlagAbuseSchema.safeParse(rawBody);
            if (!parsed.success) {
              sendJson(
                res,
                400,
                createApiErrorResponse(
                  ErrorCode.VALIDATION_ERROR,
                  'Invalid flag-abuse payload.',
                  { issues: parsed.error.issues },
                  { correlationId, service: config.serviceName },
                ),
                correlationId,
                traceparent,
              );
              return true;
            }
            const result = await chatSessionService.flagAbuse(sessionId, {
              actorId:
                (typeof rawBody.actorId === 'string' && rawBody.actorId.trim()) ||
                actorId,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              reason: parsed.data.reason,
              forceClose: parsed.data.forceClose,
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

          if (action === 'unmask-pii') {
            const parsed = InternalUnmaskPiiBodySchema.safeParse({
              ...rawBody,
              mfaVerified:
                rawBody.mfaVerified ??
                (getSingleHeader(req, 'x-mfa-verified') === 'true'),
            });
            if (!parsed.success) {
              sendJson(
                res,
                400,
                createApiErrorResponse(
                  ErrorCode.VALIDATION_ERROR,
                  'Invalid unmask-pii payload (mfaVerified, auditLogId, and reason are required).',
                  { issues: parsed.error.issues },
                  { correlationId, service: config.serviceName },
                ),
                correlationId,
                traceparent,
              );
              return true;
            }

            const result = await chatSessionService.unmaskSessionPii(sessionId, {
              actorId: parsed.data.actorId ?? actorId,
              actorRoles: parsed.data.actorRoles ?? rawCaller.roles,
              mfaVerified: parsed.data.mfaVerified,
              auditLogId: parsed.data.auditLogId,
              reason: parsed.data.reason,
              messageIds: parsed.data.messageIds,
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
      }
    }

    // =========================================================================
    // 3. ADMIN MCP COPILOT MULTI-SESSION ROUTES (`/internal/copilot/*`)
    // =========================================================================
    if (pathname.startsWith('/internal/copilot/')) {
      const effectiveRoles = rawCaller.roles;
      const isAdminRole = effectiveRoles.some((r) => ADMIN_PORTAL_ROLES.includes(r));
      const isSuperAdmin = effectiveRoles.includes(Role.SUPER_ADMIN);
      if (!isAdminRole || !hasPermission(effectiveRoles, Permission.COPILOT_ACCESS)) {
        opsMetrics.recordRbacDenial();
        sendJson(
          res,
          403,
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            `Vai trò [${effectiveRoles.join(', ')}] không có quyền truy cập Admin MCP Copilot.`,
            undefined,
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }

      const adminUserId = headerActorId || rawCaller.userId;

      if (method === 'GET' && pathname === '/internal/copilot/sessions') {
        const limit = Number(requestUrl.searchParams.get('limit') ?? 30);
        const offset = Number(requestUrl.searchParams.get('offset') ?? 0);
        const includeAll =
          isSuperAdmin && requestUrl.searchParams.get('all') === 'true';
        const result = await chatSessionService.listSessions({
          channel: ChatChannel.ADMIN_MCP,
          userId: includeAll ? undefined : adminUserId,
          limit: Number.isFinite(limit) ? limit : 30,
          offset: Number.isFinite(offset) ? offset : 0,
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

      if (method === 'POST' && pathname === '/internal/copilot/sessions') {
        const rawBody = await readJsonBody(req);
        const parsed = CreateChatSessionSchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid create Admin Copilot session payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const session = await chatSessionService.createSession({
          channel: ChatChannel.ADMIN_MCP,
          userId: adminUserId,
          actorRole: effectiveRoles.join(','),
          title: parsed.data.title ?? null,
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

      const copilotMatch =
        /^\/internal\/copilot\/sessions\/([^/]+)(?:\/(messages|hitl-decision))?$/.exec(
          pathname,
        );
      if (copilotMatch) {
        const sessionId = safeDecodeSegment(copilotMatch[1]);
        const action = copilotMatch[2];

        if (!action && method === 'GET') {
          const detail = await chatSessionService.getSessionDetail(sessionId, {
            channel: ChatChannel.ADMIN_MCP,
            userId: adminUserId,
            isSuperAdmin,
            requireOwner: true,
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
            channel: ChatChannel.ADMIN_MCP,
            userId: adminUserId,
            isSuperAdmin,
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
          const parsed = SendChatSessionMessageSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid Admin Copilot message payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const turn = await chatSessionService.sendMessage(
            sessionId,
            parsed.data,
            {
              ...rawCaller,
              userId: adminUserId,
              roles: effectiveRoles,
            },
            {
              channel: ChatChannel.ADMIN_MCP,
              userId: adminUserId,
              isSuperAdmin,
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

        if (action === 'hitl-decision' && method === 'POST') {
          const rawBody = asRecord(await readJsonBody(req));
          const parsed = InternalHitlDecisionBodySchema.safeParse({
            ...rawBody,
            sessionId,
          });
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid HITL decision payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const result = await chatSessionService.recordHitlDecision({
            sessionId,
            messageId: parsed.data.messageId ?? null,
            traceId: parsed.data.traceId ?? null,
            cardId: parsed.data.cardId ?? null,
            toolName: parsed.data.toolName ?? null,
            entityId: parsed.data.entityId ?? parsed.data.draftAssetId ?? null,
            jobId: parsed.data.jobId ?? parsed.data.draftAssetId ?? null,
            decision: parsed.data.decision,
            decidedBy: parsed.data.decidedBy ?? adminUserId,
            auditLogId: parsed.data.hitlAuditLogId ?? parsed.data.auditLogId ?? null,
            hitlTargetRef:
              parsed.data.hitlTargetRef ??
              parsed.data.entityId ??
              parsed.data.draftAssetId ??
              parsed.data.jobId ??
              null,
            note: parsed.data.note ?? null,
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
    }

    // =========================================================================
    // 4. ARCHITECTURE v9.0 (2 Portals :3000 & :3001):
    //    Partner Copilot (`/internal/partner-copilot/*`) is RETIRED (404).
    //    Only 2 active chat channels remain: STOREFRONT and ADMIN_MCP.
    // =========================================================================
    if (
      pathname === '/internal/partner-copilot' ||
      pathname.startsWith('/internal/partner-copilot/')
    ) {
      sendJson(
        res,
        404,
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Kênh Partner Copilot (:3002) đã bị gỡ bỏ theo Kiến trúc v9.0 (chỉ còn 2 kênh STOREFRONT và ADMIN_MCP).',
          { retiredChannel: 'PARTNER' },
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
        `Stage 9A internal route not found: ${method} ${pathname}`,
        undefined,
        { correlationId, service: config.serviceName },
      ),
      correlationId,
      traceparent,
    );
    return true;
  } catch (err) {
    if (err instanceof ChatSessionError) {
      sendJson(
        res,
        err.statusCode,
        createApiErrorResponse(err.code, err.message, err.details, {
          correlationId,
          service: config.serviceName,
        }),
        correlationId,
        traceparent,
      );
      return true;
    }
    throw err;
  }
}
