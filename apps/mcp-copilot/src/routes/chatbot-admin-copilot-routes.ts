import type { CallerAuthContext } from '@atelier/ai-harness';
import {
  ADMIN_PORTAL_ROLES,
  AdminAiProposalStatusSchema,
  AdminAiProposalTypeSchema,
  AdminAnnotateMessageSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatReplySchema,
  AdminFlagAbuseSchema,
  ChatAgentChannelScope,
  ChatAgentChannelScopeSchema,
  ChatAgentPresenceUpdateRequestSchema,
  ChatChannel,
  ChatChannelSchema,
  ChatPriorityTier,
  ChatResolvedByRole,
  ChatSessionStatus,
  ClaimNextPrioritySessionRequestSchema,
  CreateChatSessionSchema,
  ErrorCode,
  InternalCopilotWhisperRequestSchema,
  InternalStaffSocketPresenceRequestSchema,
  Permission,
  PromoteMessageToRagSchema,
  ResolveChatSessionRequestSchema,
  Role,
  SendChatSessionMessageSchema,
  createApiErrorResponse,
  createApiResponse,
  hasPermission,
  isMfaRequiredForRoles,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { AdminBiHitlService } from '../admin-bi-hitl-service.js';
import { BffPassThroughClient } from '../bff-client.js';
import {
  deriveAgentChannelScope,
  normalizeChatChannelInput,
} from '../chat-session-service.js';
import { runInThreadAgentWhisperAssist } from '../whisper-assist-service.js';
import {
  InternalHitlDecisionBodySchema,
  InternalRecordCompensationBodySchema,
  InternalTransitionAdminAiProposalBodySchema,
  InternalUnmaskPiiBodySchema,
  VALID_ROLE_SET,
  asRecord,
  hasExplicitChannelOutsideRoleCeiling,
  normalizeMessagePayload,
  parseAllowedChannels,
  resolveInternalAdminRoles,
  safeDecodeSegment,
  type ChatbotRouteContext,
} from './chatbot-route-schemas.js';

export async function handleChatbotAgentWorkloadAndSweepRoutes(
  ctx: ChatbotRouteContext,
  rawCaller: CallerAuthContext,
  headerActorId: string | undefined,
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
    chatSessionService,
    chatLifecycleScheduler,
    getSingleHeader,
    readJsonBody,
    sendJson,
  } = ctx;

  if (
    method === 'GET' &&
    (pathname === '/internal/chatbot/admin/agents/workload' ||
      pathname === '/v1/chatbot/agents/workload')
  ) {
    const effectiveRoles = resolveInternalAdminRoles(req, rawCaller, getSingleHeader);
    const allowedChannels = parseAllowedChannels(
      requestUrl.searchParams.get('allowedChannels') ??
        getSingleHeader(req, 'x-allowed-channels'),
      effectiveRoles,
    );
    const rawChannelParam = requestUrl.searchParams.get('channel')?.trim();
    const parsedChannel = rawChannelParam
      ? normalizeChatChannelInput(rawChannelParam)
      : undefined;
    if (rawChannelParam && !parsedChannel) {
      sendJson(
        res,
        400,
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Giá trị channel không hợp lệ: "${rawChannelParam}".`,
          undefined,
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    if (
      parsedChannel &&
      allowedChannels &&
      !allowedChannels.includes(parsedChannel)
    ) {
      sendJson(
        res,
        403,
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Vai trò hiện tại không có quyền xem tải nhân sự thuộc kênh ${parsedChannel}.`,
          undefined,
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const effectiveChannelFilter =
      parsedChannel ??
      (allowedChannels && allowedChannels.length === 1
        ? allowedChannels[0]
        : undefined);
    const roster = await chatSessionService.getAgentWorkloadRoster(
      effectiveChannelFilter,
    );
    sendJson(
      res,
      200,
      createApiResponse(roster, { correlationId, service: config.serviceName }),
      correlationId,
      traceparent,
    );
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/internal/chatbot/admin/agents/presence' ||
      pathname === '/v1/chatbot/agents/presence')
  ) {
    const rawBody = asRecord(await readJsonBody(req));
    const parsed = ChatAgentPresenceUpdateRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(
        res,
        400,
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid agent presence update payload.',
          { issues: parsed.error.issues },
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const effectiveRoles = resolveInternalAdminRoles(
      req,
      rawCaller,
      getSingleHeader,
      rawBody.role ?? rawBody.actorRole,
    );
    const agentId =
      (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
      headerActorId ||
      'admin';
    const agentName =
      parsed.data.agentName ??
      (typeof rawBody.agentName === 'string' && rawBody.agentName.trim()
        ? rawBody.agentName.trim()
        : getSingleHeader(req, 'x-user-name') ?? null);
    const agentEmail =
      typeof rawBody.agentEmail === 'string' && rawBody.agentEmail.trim()
        ? rawBody.agentEmail.trim()
        : getSingleHeader(req, 'x-user-email') ?? null;
    const roleStr =
      (typeof rawBody.role === 'string' && rawBody.role.trim()) ||
      (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
      (effectiveRoles.length > 0 ? effectiveRoles.join(',') : null);
    const parsedBodyScope = ChatAgentChannelScopeSchema.safeParse(
      rawBody.channelScope,
    );
    const derivedScope = deriveAgentChannelScope(effectiveRoles);
    const effectiveChannelScope: ChatAgentChannelScope =
      effectiveRoles.length > 0 &&
      derivedScope === ChatAgentChannelScope.STOREFRONT_ONLY
        ? ChatAgentChannelScope.STOREFRONT_ONLY
        : parsedBodyScope.success
          ? parsedBodyScope.data
          : effectiveRoles.length > 0
            ? derivedScope
            : deriveAgentChannelScope(roleStr);

    const workload = await chatSessionService.updateAgentPresence(
      {
        agentId,
        agentName,
        agentEmail,
        role: roleStr,
        roles: effectiveRoles,
        channelScope: effectiveChannelScope,
      },
      parsed.data,
    );
    sendJson(
      res,
      200,
      createApiResponse(workload, { correlationId, service: config.serviceName }),
      correlationId,
      traceparent,
    );
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/internal/chatbot/admin/agents/socket-presence' ||
      pathname === '/v1/chatbot/agents/socket-presence')
  ) {
    const rawBody = asRecord(await readJsonBody(req));
    const parsed = InternalStaffSocketPresenceRequestSchema.safeParse({
      ...rawBody,
      staffUserId:
        (typeof rawBody.staffUserId === 'string' && rawBody.staffUserId.trim()) ||
        headerActorId ||
        undefined,
    });
    if (!parsed.success) {
      sendJson(
        res,
        400,
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid staff socket-presence payload.',
          { issues: parsed.error.issues },
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const workload = await chatSessionService.updateStaffSocketPresence(parsed.data);
    sendJson(
      res,
      200,
      createApiResponse(workload, { correlationId, service: config.serviceName }),
      correlationId,
      traceparent,
    );
    return true;
  }

  if (
    method === 'POST' &&
    (pathname === '/internal/chatbot/admin/sessions/claim-next' ||
      pathname === '/v1/chatbot/sessions/claim-next')
  ) {
    const rawBody = asRecord(await readJsonBody(req));
    const normalizedBody: Record<string, unknown> = { ...rawBody };
    if (
      typeof normalizedBody.channel === 'string' &&
      normalizedBody.channel.trim().toUpperCase() === 'ADMIN_OPS'
    ) {
      normalizedBody.channel = ChatChannel.ADMIN_MCP;
    }

    const parsed = ClaimNextPrioritySessionRequestSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      sendJson(
        res,
        400,
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid claim-next priority session payload.',
          { issues: parsed.error.issues },
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const effectiveRoles = resolveInternalAdminRoles(
      req,
      rawCaller,
      getSingleHeader,
      rawBody.agentRole ?? rawBody.actorRole ?? rawBody.role,
    );
    const allowedChannels = parseAllowedChannels(
      requestUrl.searchParams.get('allowedChannels') ??
        getSingleHeader(req, 'x-allowed-channels'),
      effectiveRoles,
    );
    const isSuperAdmin = effectiveRoles.includes(Role.SUPER_ADMIN);
    const agentId =
      (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
      headerActorId ||
      'admin';
    const agentName =
      (typeof rawBody.agentName === 'string' && rawBody.agentName.trim()) ||
      getSingleHeader(req, 'x-user-name') ||
      null;
    const agentEmail =
      (typeof rawBody.agentEmail === 'string' && rawBody.agentEmail.trim()) ||
      getSingleHeader(req, 'x-user-email') ||
      null;
    const actorRole =
      (typeof rawBody.agentRole === 'string' && rawBody.agentRole.trim()) ||
      (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
      (effectiveRoles.length > 0 ? effectiveRoles.join(',') : Role.ORDER_STAFF);

    const result = await chatSessionService.claimNextPrioritySession(
      {
        agentId,
        agentName,
        agentEmail,
        actorRole,
        roles: effectiveRoles,
        allowedChannels,
      },
      {
        channel: parsed.data.channel,
        priorityTier: parsed.data.priorityTier,
        bypassWipCap: isSuperAdmin ? Boolean(parsed.data.bypassWipCap) : false,
        correlationId,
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

  if (
    method === 'POST' &&
    (pathname === '/internal/chatbot/admin/lifecycle/sweep' ||
      pathname === '/v1/chatbot/lifecycle/sweep')
  ) {
    if (!chatLifecycleScheduler) {
      sendJson(
        res,
        503,
        createApiErrorResponse(
          ErrorCode.INTERNAL_ERROR,
          'ChatLifecycleScheduler is not initialized on this server instance.',
          undefined,
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const rawBody = asRecord(await readJsonBody(req));
    let effectiveNowMs = Date.now();
    if (typeof rawBody.nowMs === 'number' && Number.isFinite(rawBody.nowMs)) {
      effectiveNowMs = rawBody.nowMs;
    } else if (typeof rawBody.nowIso === 'string' && rawBody.nowIso.trim()) {
      const parsedMs = Date.parse(rawBody.nowIso.trim());
      if (!Number.isNaN(parsedMs)) {
        effectiveNowMs = parsedMs;
      }
    }

    const sweepResult = await chatLifecycleScheduler.runSweepNow(effectiveNowMs);
    sendJson(
      res,
      200,
      createApiResponse(sweepResult, {
        correlationId,
        service: config.serviceName,
      }),
      correlationId,
      traceparent,
    );
    return true;
  }

  return false;
}

export async function handleChatbotAdminAndCopilotRoutes(
  ctx: ChatbotRouteContext,
  rawCaller: CallerAuthContext,
  headerActorId: string | undefined,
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
    getSingleHeader,
    readJsonBody,
    sendJson,
  } = ctx;

  // =========================================================================
  // 2. ADMIN GOVERNANCE ROUTES (`/internal/chatbot/admin/*`)
  // =========================================================================
  if (pathname.startsWith('/internal/chatbot/admin/')) {
    const actorId = headerActorId || 'admin';
    const actorRoleStr = rawCaller.roles.join(',') || Role.SUPER_ADMIN;
    const rawAllowedChannelsParam =
      requestUrl.searchParams.get('allowedChannels') ??
      getSingleHeader(req, 'x-allowed-channels');
    const mfaHeaderVal = getSingleHeader(req, 'x-mfa-verified');
    const effectiveAdminRoles =
      mfaHeaderVal === 'false' && rawCaller.roles.includes(Role.SUPER_ADMIN)
        ? rawCaller.roles.filter((r) => r !== Role.SUPER_ADMIN)
        : rawCaller.roles;
    const allowedChannels = parseAllowedChannels(
      rawAllowedChannelsParam,
      effectiveAdminRoles,
    );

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

      if (
        parsed.data.sessionId &&
        (rawCaller.bearerToken || headerActorId)
      ) {
        await chatSessionService.assertExistingSessionOwnership(
          parsed.data.sessionId,
          {
            allowedChannels: parseAllowedChannels(undefined, rawCaller.roles, {
              allowOwnAdminMcpDetail: true,
            }),
            userId: actorId,
            isSuperAdmin: rawCaller.roles.includes(Role.SUPER_ADMIN),
            requireOwner: !rawCaller.roles.includes(Role.SUPER_ADMIN),
          },
        );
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
        decidedBy:
          (rawCaller.bearerToken || headerActorId ? actorId : undefined) ??
          parsed.data.decidedBy ??
          actorId,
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

    if (method === 'GET' && pathname === '/internal/chatbot/admin/sessions') {
      const queryObj: Record<string, string> = {};
      let criticalTierRequested = false;
      requestUrl.searchParams.forEach((v, k) => {
        if (k === 'priorityTier' && v.trim().toUpperCase() === 'CRITICAL') {
          criticalTierRequested = true;
          return;
        }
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
        hasExplicitChannelOutsideRoleCeiling(
          rawAllowedChannelsParam,
          effectiveAdminRoles,
        )
      ) {
        opsMetrics.recordRbacDenial();
        sendJson(
          res,
          403,
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Vai trò hiện tại không có quyền vượt giới hạn kênh được phép xem (từ chối ADMIN_MCP).',
            undefined,
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }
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
      const queryActorId =
        requestUrl.searchParams.get('actorId')?.trim() || actorId;
      const result = await chatSessionService.listSessions({
        tab: q.tab,
        currentAgentId: queryActorId,
        channel: q.channel,
        sourcePlatform: q.sourcePlatform,
        allowedChannels,
        status: q.status,
        intent: q.intent,
        csat: q.csat,
        ragStatus: q.ragStatus,
        model: q.model ?? q.modelName,
        assignedAgentId: q.assignedAgentId,
        search: q.search,
        hasSecurityFlags: q.hasSecurityFlags,
        riskLevel: q.riskLevel,
        priorityTier: criticalTierRequested
          ? ('CRITICAL' as unknown as ChatPriorityTier)
          : q.priorityTier,
        issueCategory: q.issueCategory,
        slaBreached: q.slaBreached,
        unassignedOnly: q.unassignedOnly,
        sortBy: q.sortBy,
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

    const adminSessMatch =
      /^\/internal\/chatbot\/admin\/sessions\/([^/]+)(?:\/(takeover|reply|release-to-ai|close|resolve|mark-read|flag-abuse|unmask-pii|record-compensation|whisper-ai|integrity-audit))?$/.exec(
        pathname,
      );
    if (adminSessMatch) {
      const sessionId = safeDecodeSegment(adminSessMatch[1]);
      const action = adminSessMatch[2];

      if (action === 'integrity-audit' && method === 'GET') {
        if (!rawCaller.roles.includes(Role.SUPER_ADMIN)) {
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

      if (!action && method === 'GET') {
        if (
          hasExplicitChannelOutsideRoleCeiling(
            rawAllowedChannelsParam,
            effectiveAdminRoles,
            { allowOwnAdminMcpDetail: true },
          )
        ) {
          opsMetrics.recordRbacDenial();
          sendJson(
            res,
            403,
            createApiErrorResponse(
              ErrorCode.FORBIDDEN,
              'Vai trò hiện tại không có quyền truy cập kênh được yêu cầu.',
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
        const isSuperAdminCaller = effectiveAdminRoles.includes(Role.SUPER_ADMIN);
        const detailAllowedChannels = parseAllowedChannels(
          rawAllowedChannelsParam,
          effectiveAdminRoles,
          { allowOwnAdminMcpDetail: true },
        );
        const detail = await chatSessionService.getSessionDetail(sessionId, {
          allowedChannels: detailAllowedChannels,
          isSuperAdmin: isSuperAdminCaller,
          includeInternalWhispers: true,
        });
        const callerUserId =
          (rawCaller.bearerToken && rawCaller.userId !== 'anonymous-caller'
            ? rawCaller.userId
            : undefined) ??
          headerActorId ??
          (rawCaller.userId !== 'anonymous-caller' ? rawCaller.userId : undefined);
        if (
          detail.session.channel === ChatChannel.ADMIN_MCP &&
          !isSuperAdminCaller &&
          (!callerUserId || detail.session.userId !== callerUserId)
        ) {
          opsMetrics.recordRbacDenial();
          sendJson(
            res,
            403,
            createApiErrorResponse(
              ErrorCode.FORBIDDEN,
              'Chỉ SUPER_ADMIN hoặc chính chủ sở hữu phiên mới được phép đọc phiên Admin Copilot (ADMIN_MCP).',
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }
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

        if (action === 'mark-read') {
          const markReadActorId =
            (typeof rawBody.actorId === 'string' && rawBody.actorId.trim()) ||
            (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
            actorId;
          const result = await chatSessionService.markSessionReadByStaff(sessionId, {
            actorId: markReadActorId,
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

        if (action === 'close' || action === 'resolve') {
          const parsedResolve = ResolveChatSessionRequestSchema.safeParse(rawBody);
          if (!parsedResolve.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid resolve session payload.',
                { issues: parsedResolve.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }
          const explicitResolvedByRole =
            typeof rawBody.resolvedByRole === 'string' &&
            rawBody.resolvedByRole.trim()
              ? rawBody.resolvedByRole.trim().toUpperCase()
              : rawCaller.roles.includes(Role.SUPER_ADMIN)
                ? ChatResolvedByRole.SUPER_ADMIN
                : undefined;
          const result = await chatSessionService.resolveSessionByStaffOrAdmin(
            sessionId,
            {
              actorId:
                (typeof rawBody.actorId === 'string' && rawBody.actorId.trim()) ||
                (typeof rawBody.agentId === 'string' && rawBody.agentId.trim()) ||
                actorId,
              actorRole:
                (typeof rawBody.actorRole === 'string' && rawBody.actorRole.trim()) ||
                actorRoleStr,
              resolvedByRole: explicitResolvedByRole,
              reason: parsedResolve.data.reason ?? null,
              forceClose: Boolean(rawBody.forceClose),
              autoDrainQueue:
                typeof rawBody.autoDrainQueue === 'boolean'
                  ? rawBody.autoDrainQueue
                  : undefined,
              allowedChannels,
              correlationId,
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

          const resolvedUnmaskRoles = resolveInternalAdminRoles(
            req,
            rawCaller,
            getSingleHeader,
          );
          const unmaskHeaderMfa = getSingleHeader(req, 'x-mfa-verified');
          const result = await chatSessionService.unmaskSessionPii(sessionId, {
            actorId:
              (rawCaller.bearerToken || headerActorId ? actorId : undefined) ??
              parsed.data.actorId ??
              actorId,
            actorRoles:
              resolvedUnmaskRoles.length > 0
                ? resolvedUnmaskRoles
                : ((parsed.data.actorRoles as Role[] | undefined) ?? []),
            mfaVerified: rawCaller.bearerToken
              ? ctx.getVerifiedJwtPayload?.(req)?.mfaVerified === true
              : unmaskHeaderMfa !== undefined
                ? unmaskHeaderMfa === 'true'
                : parsed.data.mfaVerified,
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

        if (action === 'record-compensation') {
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
          const result = await chatSessionService.recordCompensationResolution(
            sessionId,
            {
              compensationResult: parsed.data.compensationResult,
              actorId: actorId || parsed.data.actorId || 'unknown-admin',
              actorRole: actorRoleStr || parsed.data.actorRole,
              note: parsed.data.note ?? null,
              allowedChannels,
              correlationId,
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

        if (action === 'whisper-ai') {
          const parsed = InternalCopilotWhisperRequestSchema.safeParse(rawBody);
          if (!parsed.success) {
            sendJson(
              res,
              400,
              createApiErrorResponse(
                ErrorCode.VALIDATION_ERROR,
                'Invalid internal whisper-ai payload.',
                { issues: parsed.error.issues },
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const effectiveRoles: Role[] =
            rawCaller.roles.length > 0
              ? [...rawCaller.roles]
              : parsed.data.actorRole
                ? (parsed.data.actorRole
                    .split(',')
                    .map((r) => r.trim().toUpperCase())
                    .filter((r): r is Role =>
                      (Object.values(Role) as string[]).includes(r),
                    ) as Role[])
                : [];

          const canUseWhisper = effectiveRoles.some(
            (r) =>
              r === Role.SUPER_ADMIN ||
              r === Role.ORDER_STAFF ||
              hasPermission(r, Permission.CHATBOT_SESSION_READ),
          );
          if (!canUseWhisper) {
            sendJson(
              res,
              403,
              createApiErrorResponse(
                ErrorCode.FORBIDDEN,
                'Vai trò hiện tại không có quyền sử dụng trợ lý tham mưu nội bộ @TryVibe AI.',
                undefined,
                { correlationId, service: config.serviceName },
              ),
              correlationId,
              traceparent,
            );
            return true;
          }

          const effectiveLogger = ctx.logger ?? createLogger(config.serviceName);
          const effectiveBffClient =
            ctx.bffClient ??
            new BffPassThroughClient(config.bffUrl, harness.jwtContext, effectiveLogger);

          const whisperResult = await runInThreadAgentWhisperAssist(
            {
              chatSessionService,
              ragService,
              harness,
              bffClient: effectiveBffClient,
              onTrackOllamaStream: ctx.orchestrator
                ? (fn) => ctx.orchestrator!.withTrackedOllamaStream(fn)
                : undefined,
              logger: effectiveLogger,
            },
            {
              sessionId,
              promptText: parsed.data.promptText,
              mentionedOrderCodes: parsed.data.mentionedOrderCodes,
              actorId: actorId || parsed.data.actorId || 'unknown-admin',
              actorRoles: effectiveRoles,
              actorName:
                parsed.data.actorName ?? getSingleHeader(req, 'x-user-name') ?? null,
              allowedChannels,
              callerContext: rawCaller,
              mentionableOrdersHint: parsed.data.mentionableOrdersHint,
              orderDossierHint: parsed.data.orderDossierHint ?? null,
              correlationId,
            },
          );

          sendJson(
            res,
            200,
            createApiResponse(whisperResult, {
              correlationId,
              service: config.serviceName,
            }),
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
    const hasCopilotPerm = Array.isArray(rawCaller.permissions)
      ? isSuperAdmin || rawCaller.permissions.includes(Permission.COPILOT_ACCESS)
      : hasPermission(effectiveRoles, Permission.COPILOT_ACCESS);
    if (!isAdminRole || !hasCopilotPerm) {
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

    const jwtPayload = ctx.getVerifiedJwtPayload?.(req) ?? null;
    if (
      isMfaRequiredForRoles(effectiveRoles) &&
      (rawCaller.bearerToken
        ? jwtPayload?.mfaVerified !== true
        : getSingleHeader(req, 'x-mfa-verified') === 'false')
    ) {
      opsMetrics.recordRbacDenial();
      sendJson(
        res,
        403,
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'Tài khoản quản trị yêu cầu xác thực 2 lớp (2FA) trước khi truy cập Admin MCP Copilot.',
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

        await chatSessionService.assertExistingSessionOwnership(sessionId, {
          channel: ChatChannel.ADMIN_MCP,
          userId: adminUserId,
          isSuperAdmin,
          requireOwner: true,
        });

        const result = await chatSessionService.recordHitlDecision({
          sessionId,
          messageId: parsed.data.messageId ?? null,
          traceId: parsed.data.traceId ?? null,
          cardId: parsed.data.cardId ?? null,
          toolName: parsed.data.toolName ?? null,
          entityId: parsed.data.entityId ?? parsed.data.draftAssetId ?? null,
          jobId: parsed.data.jobId ?? parsed.data.draftAssetId ?? null,
          decision: parsed.data.decision,
          decidedBy: adminUserId || parsed.data.decidedBy || 'unknown-admin',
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
  // 3b. INTERNAL ADMIN AI PROPOSALS CRUD & F5 SYNC (`/internal/admin/ai-proposals*`)
  // =========================================================================
  if (
    pathname === '/internal/admin/ai-proposals' ||
    pathname.startsWith('/internal/admin/ai-proposals/')
  ) {
    const effectiveLogger = ctx.logger ?? createLogger(config.serviceName);
    const effectiveBffClient =
      ctx.bffClient ??
      new BffPassThroughClient(config.bffUrl, harness.jwtContext, effectiveLogger);
    const adminBiHitl =
      ctx.adminBiHitlService ?? new AdminBiHitlService(effectiveBffClient, ragService);

    const explicitProposalRoleHeader =
      getSingleHeader(req, 'x-user-roles') ??
      getSingleHeader(req, 'x-actor-roles') ??
      getSingleHeader(req, 'x-caller-roles') ??
      getSingleHeader(req, 'x-user-role');
    const parsedProposalHeaderRoles = explicitProposalRoleHeader
      ? explicitProposalRoleHeader
          .split(',')
          .map((item) => item.trim().toUpperCase())
          .filter((item): item is Role => VALID_ROLE_SET.has(item))
      : [];
    const resolvedProposalRoles: Role[] =
      rawCaller.bearerToken && rawCaller.roles.length > 0
        ? [...rawCaller.roles]
        : parsedProposalHeaderRoles;
    const hasExplicitProposalCaller = Boolean(
      rawCaller.bearerToken ||
        explicitProposalRoleHeader ||
        headerActorId ||
        getSingleHeader(req, 'x-guest-session-id'),
    );
    if (hasExplicitProposalCaller) {
      if (!resolvedProposalRoles.some((r) => ADMIN_PORTAL_ROLES.includes(r))) {
        opsMetrics.recordRbacDenial();
        sendJson(
          res,
          403,
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Chỉ quản trị viên mới có quyền truy cập đề xuất AI quản trị.',
            undefined,
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }
      const proposalJwt = ctx.getVerifiedJwtPayload?.(req) ?? null;
      if (
        isMfaRequiredForRoles(resolvedProposalRoles) &&
        (rawCaller.bearerToken
          ? proposalJwt?.mfaVerified !== true
          : getSingleHeader(req, 'x-mfa-verified') === 'false')
      ) {
        opsMetrics.recordRbacDenial();
        sendJson(
          res,
          403,
          createApiErrorResponse(
            ErrorCode.MFA_REQUIRED,
            'Tài khoản quản trị yêu cầu xác thực 2FA trước khi thao tác đề xuất AI.',
            undefined,
            { correlationId, service: config.serviceName },
          ),
          correlationId,
          traceparent,
        );
        return true;
      }
    }

    const callerRolesForRedaction: Role[] =
      resolvedProposalRoles.length > 0
        ? resolvedProposalRoles
        : [Role.CUSTOMER];

    if (method === 'GET' && pathname === '/internal/admin/ai-proposals') {
      const statusRaw = requestUrl.searchParams.get('status')?.trim().toUpperCase();
      const parsedStatus = statusRaw
        ? AdminAiProposalStatusSchema.safeParse(statusRaw)
        : null;
      const typeRaw = requestUrl.searchParams.get('proposalType')?.trim().toUpperCase();
      const parsedType = typeRaw
        ? AdminAiProposalTypeSchema.safeParse(typeRaw)
        : null;
      const sessionIdParam = requestUrl.searchParams.get('sessionId')?.trim() || undefined;
      const createdByParam =
        requestUrl.searchParams.get('createdByUserId')?.trim() || undefined;
      const limitRaw = Number(requestUrl.searchParams.get('limit') ?? 20);
      const limit = Number.isFinite(limitRaw)
        ? Math.max(1, Math.min(100, Math.floor(limitRaw)))
        : 20;
      const pageRaw = requestUrl.searchParams.get('page');
      const offsetRaw = requestUrl.searchParams.get('offset');
      const offset =
        offsetRaw !== null && Number.isFinite(Number(offsetRaw))
          ? Math.max(0, Math.floor(Number(offsetRaw)))
          : pageRaw !== null && Number.isFinite(Number(pageRaw))
            ? Math.max(0, (Math.max(1, Math.floor(Number(pageRaw))) - 1) * limit)
            : 0;

      const listed = await adminBiHitl.listAdminAiProposals(
        {
          status: parsedStatus?.success ? parsedStatus.data : undefined,
          proposalType: parsedType?.success ? parsedType.data : undefined,
          sessionId: sessionIdParam,
          createdByUserId: createdByParam,
          limit,
          offset,
        },
        callerRolesForRedaction,
        rawCaller.permissions,
      );

      sendJson(
        res,
        200,
        createApiResponse(
          {
            items: listed.items,
            proposals: listed.items,
            total: listed.total,
            limit,
            offset,
          },
          { correlationId, service: config.serviceName },
        ),
        correlationId,
        traceparent,
      );
      return true;
    }

    const proposalMatch =
      /^\/internal\/admin\/ai-proposals\/([^/]+)(?:\/(status))?$/.exec(pathname);
    if (proposalMatch) {
      const proposalId = safeDecodeSegment(proposalMatch[1]!);
      const subRoute = proposalMatch[2];

      if (!subRoute && method === 'GET') {
        const proposal = await adminBiHitl.getAdminAiProposalById(
          proposalId,
          callerRolesForRedaction,
          rawCaller.permissions,
        );
        if (!proposal) {
          sendJson(
            res,
            404,
            createApiErrorResponse(
              ErrorCode.NOT_FOUND,
              `Không tìm thấy đề xuất AI "${proposalId}".`,
              undefined,
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        sendJson(
          res,
          200,
          createApiResponse(proposal, {
            correlationId,
            service: config.serviceName,
          }),
          correlationId,
          traceparent,
        );
        return true;
      }

      if (subRoute === 'status' && (method === 'PATCH' || method === 'POST')) {
        const rawBody = await readJsonBody(req);
        const parsed = InternalTransitionAdminAiProposalBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Invalid transition Admin AI proposal status payload.',
              { issues: parsed.error.issues },
              { correlationId, service: config.serviceName },
            ),
            correlationId,
            traceparent,
          );
          return true;
        }

        const d = parsed.data;
        const verifiedActorId =
          headerActorId ??
          (rawCaller.bearerToken && rawCaller.userId !== 'anonymous-caller'
            ? rawCaller.userId
            : undefined);
        const updated = await adminBiHitl.transitionAdminAiProposalStatus(proposalId, {
          status: d.status,
          actorUserId:
            verifiedActorId ?? d.actorUserId ?? d.actorId ?? d.decidedBy ?? null,
          actorRole:
            (resolvedProposalRoles.length > 0
              ? resolvedProposalRoles.join(',')
              : null) ??
            d.actorRole ??
            d.approvedByRole ??
            null,
          approvedByUserId: d.approvedByUserId ?? null,
          approvedByRole: d.approvedByRole ?? null,
          approvedAt: d.approvedAt ?? null,
          rejectedByUserId: d.rejectedByUserId ?? null,
          rejectedAt: d.rejectedAt ?? null,
          rejectionReason: d.rejectionReason ?? d.reason ?? null,
          executedEntityType: d.executedEntityType ?? null,
          executedEntityId: d.executedEntityId ?? null,
          executedEntityCode: d.executedEntityCode ?? null,
          auditLogId: d.auditLogId ?? null,
          editedParams: d.editedParams ?? null,
        });

        sendJson(
          res,
          200,
          createApiResponse(updated, {
            correlationId,
            service: config.serviceName,
          }),
          correlationId,
          traceparent,
        );
        return true;
      }
    }

    sendJson(
      res,
      404,
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        `Internal Admin AI proposal route not found: ${method} ${pathname}`,
        undefined,
        { correlationId, service: config.serviceName },
      ),
      correlationId,
      traceparent,
    );
    return true;
  }

  // =========================================================================
  // 4. ARCHITECTURE v9.0 (2 Portals :3000 & :3001):
  //    Partner Copilot (`/internal/partner-copilot/*`) is RETIRED (404).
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

  return false;
}
