import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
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
  AdminAnnotateMessageSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatReplySchema,
  AdminFlagAbuseSchema,
  AdminUnmaskPiiSchema,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSessionStatus,
  createApiErrorResponse,
  createApiResponse,
  CreateChatSessionSchema,
  ErrorCode,
  GarmentHitlApproveSchema,
  hasPermission,
  Permission,
  PromoteMessageToRagSchema,
  RecordChatHitlDecisionSchema,
  Role,
  SendChatSessionMessageSchema,
  type ChatBroadcastEventName,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  isOrderStaffStorefrontOnly,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';

const COPILOT_CACHE_PATTERN = 'copilot:cache:*';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return asRecord(root.data) ?? root;
}

function extractSessionChannel(body: unknown): string | null {
  const dataObj = extractDataObject(body);
  if (!dataObj) return null;
  const nestedSession = asRecord(dataObj.session);
  const rawChannel = nestedSession?.channel ?? dataObj.channel;
  if (typeof rawChannel === 'string' && rawChannel.trim().length > 0) {
    return rawChannel.trim().toUpperCase();
  }
  return null;
}

function stripUnmaskedPiiFields<T>(
  payload: T,
  seen: WeakSet<object> = new WeakSet<object>(),
): T {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return payload;
  }
  if (payload instanceof Date) {
    return new Date(payload.getTime()) as unknown as T;
  }
  if (seen.has(payload)) {
    return undefined as unknown as T;
  }
  seen.add(payload);
  try {
    if (Array.isArray(payload)) {
      return payload.map((item) => stripUnmaskedPiiFields(item, seen)) as unknown as T;
    }
    const rec = payload as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (
        lower === 'contentencryptedref' ||
        lower === 'content_encrypted_ref' ||
        lower === 'contentunmasked' ||
        lower === 'content_unmasked'
      ) {
        continue;
      }
      cleaned[key] = stripUnmaskedPiiFields(value, seen);
    }
    return cleaned as T;
  } finally {
    seen.delete(payload);
  }
}

function userHasPermission(user: JwtAccessPayload, permission: Permission): boolean {
  if (user.roles.includes(Role.SUPER_ADMIN)) {
    return true;
  }
  return user.permissions.includes(permission) || hasPermission(user.roles, permission);
}

@Controller('api/v1/admin')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage9aChatbotController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Inject(RealtimeGateway) private readonly realtimeGateway: RealtimeGateway,
    @Inject(RootRealtimeGateway) private readonly rootRealtimeGateway: RootRealtimeGateway,
  ) {}

  // ============================================================================
  // 1. Chatbot Session Governance — List & Detail (`/api/v1/admin/chatbot/*`)
  // ============================================================================

  @Get('chatbot/sessions')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async listChatbotSessions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);

    const parsed = AdminChatbotSessionsQuerySchema.safeParse(query);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số lọc danh sách phiên Chatbot không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const orderStaffOnly = isOrderStaffStorefrontOnly(user);
    if (orderStaffOnly && parsed.data.channel && parsed.data.channel !== ChatChannel.STOREFRONT) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép xem các phiên Chatbot kênh STOREFRONT (từ chối truy cập ADMIN_MCP / PARTNER).',
          { requestedChannel: parsed.data.channel, allowedChannel: ChatChannel.STOREFRONT },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const isWarehouseOnly = this.isWarehouseReadOnly(user);
    const forwardedQuery: Record<string, unknown> = {
      ...parsed.data,
      ...(orderStaffOnly
        ? { channel: ChatChannel.STOREFRONT, allowedChannels: ChatChannel.STOREFRONT }
        : {}),
      ...(isWarehouseOnly ? { scopeMode: 'WAREHOUSE_PERMITTED' } : {}),
    };
    const qs = buildCanonicalQueryString(forwardedQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Get('chatbot/sessions/:id')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotSessionDetail(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Chatbot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok && isOrderStaffStorefrontOnly(user)) {
      const channel = extractSessionChannel(upstream.body);
      if (channel && channel !== ChatChannel.STOREFRONT) {
        res.status(HttpStatus.FORBIDDEN).json(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'ORDER_STAFF chỉ được phép xem phiên Chatbot kênh STOREFRONT (từ chối truy cập ADMIN_MCP / PARTNER).',
            { sessionId: trimmedId, sessionChannel: channel },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  // ============================================================================
  // 2. Human Handover Lifecycle (Takeover, Reply, Release-to-AI, Close)
  // ============================================================================

  @Post('chatbot/sessions/:id/takeover')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async takeoverSession(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Chatbot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/takeover`,
      req,
      body: {
        ...bodyObj,
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_SESSION_TAKEOVER',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            status: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            assignedAgentId: user.sub,
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
          {
            channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
            status: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            assignedAgentId: user.sub,
            assignedAgentName: user.email,
            assignedAgentRole: user.roles[0] ?? Role.ORDER_STAFF,
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('chatbot/sessions/:id/reply')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async replyToSession(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const trimmedId = id.trim();
    const parsed = AdminChatReplySchema.safeParse(asRecord(body) ?? {});
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Nội dung phản hồi của nhân viên tư vấn không được để trống.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const content = (parsed.data.content ?? parsed.data.message ?? '').trim();
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/reply`,
      req,
      body: {
        content,
        message: content,
        ...(parsed.data.internalNote ? { internalNote: parsed.data.internalNote } : {}),
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const createdMessage = asRecord(dataObj?.message) ?? dataObj;
      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_HUMAN_REPLY_SENT',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            messageId: createdMessage?.id ?? null,
            contentLength: content.length,
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.MESSAGE,
          {
            channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
            status: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            message: createdMessage ?? {
              sessionId: trimmedId,
              senderType: 'HUMAN_AGENT',
              senderId: user.sub,
              senderName: user.email,
              contentRedacted: content,
            },
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('chatbot/sessions/:id/release-to-ai')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async releaseSessionToAi(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Chatbot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const reason =
      typeof bodyObj.reason === 'string' && bodyObj.reason.trim().length > 0
        ? bodyObj.reason.trim()
        : undefined;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/release-to-ai`,
      req,
      body: {
        ...(reason ? { reason } : {}),
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_SESSION_RELEASED_TO_AI',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            status: ChatSessionStatus.ACTIVE,
            aiMuted: false,
            ...(reason ? { reason } : {}),
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
          {
            channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ACTIVE,
            aiMuted: false,
            releasedBy: user.sub,
            ...(reason ? { reason } : {}),
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('chatbot/sessions/:id/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async closeSession(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Chatbot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const bodyObj = asRecord(body) ?? {};
    const reason =
      typeof bodyObj.reason === 'string' && bodyObj.reason.trim().length > 0
        ? bodyObj.reason.trim()
        : undefined;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/close`,
      req,
      body: {
        ...(reason ? { reason } : {}),
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_SESSION_CLOSED',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            status: ChatSessionStatus.RESOLVED,
            ...(reason ? { reason } : {}),
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          {
            channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
            status: ChatSessionStatus.RESOLVED,
            closedBy: user.sub,
            ...(reason ? { reason } : {}),
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  // ============================================================================
  // 3. Safety Moderation & 2FA-Gated PII Unmask (SUPER_ADMIN ONLY!)
  // ============================================================================

  @Post('chatbot/sessions/:id/flag-abuse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async flagAbuseSession(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdmin(user, correlationId, 'Chỉ SUPER_ADMIN mới có quyền đánh dấu vi phạm (FLAGGED_ABUSE) phiên Chatbot.');
    this.assertPermission(user, Permission.CHATBOT_SESSION_MODERATE, correlationId);

    const trimmedId = id.trim();
    const parsed = AdminFlagAbuseSchema.safeParse(asRecord(body) ?? {});
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Cần nhập lý do đánh dấu vi phạm (tối thiểu 3 ký tự).',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/flag-abuse`,
      req,
      body: {
        ...parsed.data,
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_SESSION_FLAGGED_ABUSE',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            status: ChatSessionStatus.FLAGGED_ABUSE,
            aiMuted: true,
            reason: parsed.data.reason,
            forceClose: parsed.data.forceClose,
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          {
            channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
            status: ChatSessionStatus.FLAGGED_ABUSE,
            aiMuted: true,
            closedBy: user.sub,
            reason: parsed.data.reason,
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('chatbot/sessions/:id/unmask-pii')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async unmaskSessionPii(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    // HARD SECURITY INVARIANT: SUPER_ADMIN + mfaVerified === true strictly required!
    this.assertSuperAdminWithMfa(
      user,
      correlationId,
      'Chỉ SUPER_ADMIN đã xác thực 2FA (mfaVerified) mới được phép giải che PII tạm thời.',
    );

    const trimmedId = id.trim();
    const parsed = AdminUnmaskPiiSchema.safeParse(asRecord(body) ?? {});
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Bắt buộc cung cấp lý do giải che PII (tối thiểu 5 ký tự) để ghi nhật ký kiểm toán.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // MANDATORY AUDIT BEFORE UNMASK: Write CHATBOT_PII_UNMASKED to auth_db.audit_logs FIRST!
    let recordedAuditId: string | null = null;
    try {
      recordedAuditId = await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'CHATBOT_PII_UNMASKED',
        resourceType: 'chat_session',
        resourceId: trimmedId,
        beforeJsonb: { piiMasked: true },
        afterJsonb: {
          piiUnmasked: true,
          reason: parsed.data.reason,
          messageIds: parsed.data.messageIds ?? null,
          mfaVerified: true,
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          sessionId: trimmedId,
          reason: parsed.data.reason,
          actorRoles: user.roles,
          mfaVerified: true,
        },
        throwOnError: true,
      });
    } catch {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể ghi Audit Log (CHATBOT_PII_UNMASKED) vào auth_db — từ chối giải che PII theo nguyên tắc Zero-Trust.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const auditLogId = recordedAuditId ?? `audit-pii-${correlationId}`;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/unmask-pii`,
      req,
      body: {
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
        mfaVerified: true,
        auditLogId,
        reason: parsed.data.reason,
        ...(parsed.data.messageIds ? { messageIds: parsed.data.messageIds } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const root = asRecord(payload);
      if (!root || !upstream.ok) {
        return payload;
      }
      const dataObj = asRecord(root.data);
      if (dataObj) {
        return {
          ...root,
          data: {
            ...dataObj,
            auditLogId,
            auditAction: 'CHATBOT_PII_UNMASKED',
            unmaskedBy: user.email || user.sub,
          },
        };
      }
      return {
        ...root,
        auditLogId,
        auditAction: 'CHATBOT_PII_UNMASKED',
        unmaskedBy: user.email || user.sub,
      };
    });
  }

  // ============================================================================
  // 4. QA Annotation & 1-Click Promote-to-RAG (SUPER_ADMIN & CATALOG_AI_OPERATOR)
  // ============================================================================

  @Post('chatbot/messages/:msgId/annotate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_ANNOTATE)
  async annotateMessage(
    @Param('msgId') msgId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_ANNOTATE, correlationId);

    const trimmedMsgId = msgId.trim();
    const parsed = AdminAnnotateMessageSchema.safeParse(asRecord(body) ?? {});
    if (!trimmedMsgId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin gán nhãn chất lượng QA (qualityLabel) không hợp lệ.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/messages/${encodeURIComponent(trimmedMsgId)}/annotate`,
      req,
      body: {
        ...parsed.data,
        reviewerId: user.sub,
        reviewerEmail: user.email,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'CHATBOT_MESSAGE_ANNOTATED',
        resourceType: 'chat_message',
        resourceId: trimmedMsgId,
        afterJsonb: {
          qualityLabel: parsed.data.qualityLabel,
          rating: parsed.data.rating ?? null,
          hasSuggestedAnswer: Boolean(parsed.data.suggestedAnswer),
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('chatbot/messages/:msgId/promote-to-rag')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_ANNOTATE)
  async promoteMessageToRag(
    @Param('msgId') msgId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_ANNOTATE, correlationId);

    const trimmedMsgId = msgId.trim();
    const rawBody = asRecord(body) ?? {};
    const normalizedContent =
      typeof rawBody.content === 'string' && rawBody.content.trim().length > 0
        ? rawBody.content
        : typeof rawBody.suggestedAnswer === 'string'
          ? rawBody.suggestedAnswer
          : '';
    const parsed = PromoteMessageToRagSchema.safeParse({
      ...rawBody,
      content: normalizedContent,
    });
    if (!trimmedMsgId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu tiêu đề hoặc nội dung chuẩn hóa để đưa vào Kho Tri thức RAG.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/messages/${encodeURIComponent(trimmedMsgId)}/promote-to-rag`,
      req,
      body: {
        ...parsed.data,
        reviewerId: user.sub,
        updatedBy: user.email || user.sub,
      },
      correlationId,
      timeoutMs: 30_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    let flushedCacheKeys = 0;
    if (upstream.ok) {
      flushedCacheKeys = await this.redis.delByPatternSafe(COPILOT_CACHE_PATTERN);
      const dataObj = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'CHATBOT_MESSAGE_PROMOTED_TO_RAG',
        resourceType: 'rag_document',
        resourceId:
          typeof dataObj?.promotedRagDocId === 'string'
            ? dataObj.promotedRagDocId
            : trimmedMsgId,
        afterJsonb: {
          messageId: trimmedMsgId,
          title: parsed.data.title,
          category: parsed.data.category,
          promotedRagDocId: dataObj?.promotedRagDocId ?? null,
          flushedBffCacheKeys: flushedCacheKeys,
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const redacted = redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles);
      const root = asRecord(redacted);
      if (!root || !upstream.ok) {
        return redacted;
      }
      const existingMeta = asRecord(root.meta) ?? {};
      return {
        ...root,
        meta: {
          ...existingMeta,
          copilotCacheFlushed: true,
          flushedBffCacheKeys: flushedCacheKeys,
        },
      };
    });
  }

  // ============================================================================
  // 5. Chatbot Analytics Summary (`/api/v1/admin/chatbot/analytics/summary`)
  // ============================================================================

  @Get('chatbot/analytics/summary')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotAnalyticsSummary(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);

    const requestedChannel =
      typeof query.channel === 'string' && query.channel.trim().length > 0
        ? query.channel.trim().toUpperCase()
        : undefined;
    const orderStaffOnly = isOrderStaffStorefrontOnly(user);

    if (orderStaffOnly && requestedChannel && requestedChannel !== ChatChannel.STOREFRONT) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép xem thống kê Chatbot kênh STOREFRONT.',
          { requestedChannel, allowedChannel: ChatChannel.STOREFRONT },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const forwardedQuery: Record<string, unknown> = {
      ...query,
      ...(orderStaffOnly ? { channel: ChatChannel.STOREFRONT } : {}),
    };
    const qs = buildCanonicalQueryString(forwardedQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/analytics/summary${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  // ============================================================================
  // 6. Real HITL Approval Endpoint for GARMENT_IMAGE_PROCESSED (Fix B14 / DoD #6)
  // ============================================================================

  @Post('chatbot/hitl/garment-approve')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.CATALOG_MEDIA_PROCESS, Permission.CATALOG_AI_APPROVE)
  async approveGarmentImageHitl(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    const canApproveGarment =
      userHasPermission(user, Permission.CATALOG_MEDIA_PROCESS) ||
      userHasPermission(user, Permission.CATALOG_AI_APPROVE);
    if (!canApproveGarment) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN hoặc CATALOG_AI_OPERATOR (có quyền catalog.media.process / catalog.ai.approve) mới được duyệt HITL ảnh trang phục.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const parsed = GarmentHitlApproveSchema.safeParse(asRecord(body) ?? {});
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu phê duyệt HITL GARMENT_IMAGE_PROCESSED không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const input = parsed.data;
    const decision = input.decision ?? 'APPROVED';
    const targetRef =
      input.entityId ??
      input.draftAssetId ??
      input.jobId ??
      input.traceId ??
      input.cardId ??
      input.sessionId ??
      'garment-hitl';
    const auditAction =
      decision === 'APPROVED'
        ? 'GARMENT_IMAGE_HITL_APPROVED'
        : 'GARMENT_IMAGE_HITL_REJECTED';

    const recordedAuditId = await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: auditAction,
      resourceType: 'garment_hitl_decision',
      resourceId: targetRef,
      beforeJsonb: { hitlStatus: 'PENDING' },
      afterJsonb: {
        hitlStatus: decision,
        sessionId: input.sessionId ?? null,
        messageId: input.messageId ?? null,
        traceId: input.traceId ?? null,
        cardId: input.cardId ?? null,
        jobId: input.jobId ?? null,
        entityId: input.entityId ?? null,
        draftAssetId: input.draftAssetId ?? null,
        productId: input.productId ?? null,
        attachAsTryOnGarment: input.attachAsTryOnGarment,
        note: input.note ?? input.reason ?? null,
      },
      correlationId,
      ipAddress: this.proxy.extractClientIp(req),
      extraMetadata: {
        actionCardType: 'GARMENT_IMAGE_PROCESSED',
        decision,
      },
    });

    const auditLogId = recordedAuditId ?? `audit-garment-${correlationId}`;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/hitl/decision`,
      req,
      body: {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        ...(input.cardId ? { cardId: input.cardId } : {}),
        toolName: 'process_garment_image',
        actionCardType: 'GARMENT_IMAGE_PROCESSED',
        entityId: targetRef,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        ...(input.draftAssetId ? { draftAssetId: input.draftAssetId } : {}),
        ...(input.productId ? { productId: input.productId } : {}),
        decision,
        decidedBy: user.sub,
        decidedByEmail: user.email,
        auditLogId,
        ...(input.note ?? input.reason ? { note: input.note ?? input.reason } : {}),
        attachAsTryOnGarment: input.attachAsTryOnGarment,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (!upstream.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
      );
      return;
    }

    const upstreamData = extractDataObject(upstream.body) ?? {};
    const confirmationPayload = redactBffLayer5Fields(
      stripUnmaskedPiiFields({
        ...upstreamData,
        approved: decision === 'APPROVED',
        decision,
        hitlStatus: decision,
        action: auditAction,
        auditLogId,
        decidedBy: user.sub,
        decidedByEmail: user.email,
        decidedAt: new Date().toISOString(),
        sessionId: input.sessionId ?? upstreamData.sessionId ?? null,
        messageId: input.messageId ?? upstreamData.messageId ?? null,
        traceId: input.traceId ?? upstreamData.traceId ?? null,
        cardId: input.cardId ?? upstreamData.cardId ?? null,
        targetRef,
      }),
      user.roles,
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(confirmationPayload, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  // ============================================================================
  // 7. Admin Copilot Multi-Session Persistence (`/api/v1/admin/copilot/*`)
  // ============================================================================

  @Get('copilot/sessions')
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async listCopilotSessions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

    const qs = buildCanonicalQueryString({
      ...query,
      userId: user.sub,
    });

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('copilot/sessions')
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async createCopilotSession(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

    const parsed = CreateChatSessionSchema.safeParse(asRecord(body) ?? {});
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin tạo phiên Admin Copilot không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions`,
      req,
      body: {
        ...parsed.data,
        channel: ChatChannel.ADMIN_MCP,
        userId: user.sub,
        actorRole: user.roles[0] ?? Role.SUPER_ADMIN,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Get('copilot/sessions/:id')
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async getCopilotSessionById(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Admin Copilot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Delete('copilot/sessions/:id')
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async deleteCopilotSession(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Admin Copilot không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('copilot/sessions/:id/messages')
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async sendCopilotSessionMessage(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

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
          'Tin nhắn gửi tới Admin Copilot cần có từ 1 đến 4000 ký tự.',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // Exact Caller JWT Pass-Through via `req` (NO superuser tokens!)
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions/${encodeURIComponent(trimmedId)}/messages`,
      req,
      body: {
        ...parsed.data,
        portal: 'ADMIN_PORTAL',
        channel: ChatChannel.ADMIN_MCP,
        userId: user.sub,
      },
      correlationId,
      timeoutMs: 65_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  @Post('copilot/sessions/:id/hitl-decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.COPILOT_ACCESS)
  async recordCopilotHitlDecision(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.COPILOT_ACCESS, correlationId);

    const trimmedId = id.trim();
    const parsed = RecordChatHitlDecisionSchema.safeParse(asRecord(body) ?? {});
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin quyết định HITL không hợp lệ (cần decision APPROVED hoặc REJECTED).',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const recordedAuditId = await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: `COPILOT_HITL_${parsed.data.decision}`,
      resourceType: 'chat_tool_trace',
      resourceId:
        parsed.data.traceId ?? parsed.data.entityId ?? parsed.data.cardId ?? trimmedId,
      afterJsonb: {
        sessionId: trimmedId,
        decision: parsed.data.decision,
        toolName: parsed.data.toolName ?? null,
        entityId: parsed.data.entityId ?? null,
        cardId: parsed.data.cardId ?? null,
        note: parsed.data.note ?? null,
      },
      correlationId,
      ipAddress: this.proxy.extractClientIp(req),
    });
    const auditLogId =
      parsed.data.hitlAuditLogId ?? recordedAuditId ?? `audit-hitl-${correlationId}`;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/copilot/sessions/${encodeURIComponent(trimmedId)}/hitl-decision`,
      req,
      body: {
        ...parsed.data,
        sessionId: trimmedId,
        decidedBy: user.sub,
        decidedByEmail: user.email,
        auditLogId,
        hitlAuditLogId: auditLogId,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
    );
  }

  // ============================================================================
  // Shared RBAC, Role-Scope & Realtime Broadcast Helpers
  // ============================================================================

  private isWarehouseReadOnly(user: JwtAccessPayload): boolean {
    return (
      user.roles.includes(Role.WAREHOUSE_MANAGER) &&
      !user.roles.includes(Role.SUPER_ADMIN) &&
      !user.roles.includes(Role.CATALOG_AI_OPERATOR) &&
      !user.roles.includes(Role.ORDER_STAFF)
    );
  }

  private assertPermission(
    user: JwtAccessPayload,
    permission: Permission,
    correlationId: string,
  ): void {
    if (!userHasPermission(user, permission)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Thiếu quyền bắt buộc (${permission}) để thực hiện thao tác quản trị Chatbot.`,
          { missingPermission: permission, roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private assertSuperAdmin(
    user: JwtAccessPayload,
    correlationId: string,
    message: string,
  ): void {
    if (!user.roles.includes(Role.SUPER_ADMIN)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          message,
          { roles: user.roles, requiredRole: Role.SUPER_ADMIN },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private assertSuperAdminWithMfa(
    user: JwtAccessPayload,
    correlationId: string,
    message: string,
  ): void {
    this.assertSuperAdmin(user, correlationId, message);
    if (user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          message,
          { roles: user.roles, mfaVerified: user.mfaVerified },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private async assertSessionChannelPermittedForMutation(
    sessionId: string,
    user: JwtAccessPayload,
    req: Request,
    correlationId: string,
  ): Promise<void> {
    if (!isOrderStaffStorefrontOnly(user)) {
      return;
    }

    const accessRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(sessionId)}/access-check`,
      req,
      correlationId,
      timeoutMs: 3_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (!accessRes.ok) {
      if (accessRes.status === HttpStatus.NOT_FOUND) {
        return;
      }
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép tiếp quản / phản hồi phiên Chatbot kênh STOREFRONT (xác minh kênh thất bại).',
          { sessionId, upstreamStatus: accessRes.status },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
    const channel = extractSessionChannel(accessRes.body);
    if (channel && channel !== ChatChannel.STOREFRONT) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép tiếp quản / phản hồi phiên Chatbot kênh STOREFRONT.',
          { sessionId, sessionChannel: channel },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
  }

  private buildInternalAdminHeaders(
    user: JwtAccessPayload,
    req: Request,
  ): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-user-id': user.sub,
      'x-actor-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-roles': user.roles.join(','),
      'x-mfa-verified': String(user.mfaVerified === true),
      'x-client-ip': this.proxy.extractClientIp(req),
    };
  }

  private async emitChatFallbackIfNeeded(
    sessionId: string,
    event: ChatBroadcastEventName,
    payload: Record<string, unknown>,
    upstreamData: Record<string, unknown> | null,
    notifyAdminQueue: boolean,
  ): Promise<void> {
    if (upstreamData?.realtimeBroadcasted === true) {
      return;
    }
    const eventData = await recordChatEventForReplay(sessionId, event, payload, {
      notifyAdminQueue,
      redisOverride: this.redis,
    });
    this.realtimeGateway.emitChatEvent(sessionId, event, eventData, {
      notifyAdminQueue,
    });
    this.rootRealtimeGateway.emitChatEvent(sessionId, event, eventData, {
      notifyAdminQueue,
    });
  }
}
