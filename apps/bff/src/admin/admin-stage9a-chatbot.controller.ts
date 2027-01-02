import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  type OnModuleDestroy,
} from '@nestjs/common';
import { formatOutboundReplyForPlatform } from '@atelier/ai-harness';
import {
  asRecord,
  AdminAnnotateMessageSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatReplySchema,
  AdminFlagAbuseSchema,
  AdminUnmaskPiiSchema,
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentPresenceUpdateRequestSchema,
  ChatChannel,
  ChatChannelSchema,
  ChatMessageVisibility,
  ChatResolvedByRole,
  ChatSessionStatus,
  ClaimNextPrioritySessionRequestSchema,
  createApiErrorResponse,
  createApiResponse,
  CreateChatSessionSchema,
  ErrorCode,
  EXTERNAL_MARKETPLACE_PLATFORMS,
  GarmentHitlApproveSchema,
  MirrorExternalOrderRequestSchema,
  normalizeOmnichannelPlatform,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  Permission,
  PromoteMessageToRagSchema,
  RecordChatHitlDecisionSchema,
  ResolveChatSessionRequestSchema,
  Role,
  SendChatSessionMessageSchema,
  type ChatBroadcastEventName,
  type JwtAccessPayload,
  type MentionableOrdersResponse,
  type WhisperOrderSnapshotCard,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  type HeaderBag,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import { CacheInvalidationService } from '../common/cache-invalidation.service';
import {
  isWhisperOrInternalCskhMessage,
  resolveAndDispatchCskhSupportEmailNonFatal,
} from '../common/cskh-support-email.helper';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  buildAdminAttachmentImageUrl,
  buildAdminAttachmentOriginalImageUrl,
  maskStaffAddressWardDistrictProvince,
  maskStaffBankAccountLast4,
  maskStaffEmailMiddle,
  maskStaffPhoneMiddle,
  maskStaffTaxCodeMiddle,
  projectChatProofAndOrderByRole,
  SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE,
  stripUnmaskedPiiFields,
} from '../common/pii-projection';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  LivePlatformConnectorsService,
} from '../omnichannel/live-platform-connectors.service';
import {
  OutboundDeliveryService,
  type DeliverOutboundReplyOutcome,
} from '../omnichannel/outbound-delivery.service';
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
import {
  executeAdminChatbotCompensation,
  type AdminChatbotCompensationContext,
} from './admin-chatbot-compensation.helper';
import {
  enrichSessionDetailWithOrderDossier,
  executeCryptoShredSessionPii,
  extractDataObject,
  extractSessionChannel,
  extractSessionOwnerUserId,
  extractWhisperExternalOrderReferences,
  fetchAuthoritativeOrderDossier,
  filterOutAdminMcpFromSessionsPayload,
  handleBindOrderToSession,
  handleGetMentionableOrders,
  handleInvokeWhisperAiAssist,
  inspectSessionOrderProofState,
  isSuperAdminWithVerifiedMfa,
  recordDebouncedOrderProofViewAudit,
  streamVerifiedOriginalProofFromMetadata,
  type AdminChatbotDossierContext,
} from './admin-chatbot-dossier.helper';
import {
  isInternalWhisperCommandText,
  MentionableOrdersLruCache,
} from './whisper-mentionable-orders.helper';

const COPILOT_CACHE_PATTERN = 'copilot:cache:*';
const SANDBOX_SIMULATION_THREAD_RE = /^(?:sbx-|sandbox-)/i;
const SAFE_CHAT_RECEIPT_OBJECT_KEY_RE =
  /^(?:chat-receipts|chat-proofs\/redacted)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:png|webp)$/;

export function isSandboxSimulationSessionItem(
  raw: unknown,
  isSandboxChecker?: (platform: string, externalThreadId: string) => boolean,
): boolean {
  const rec = asRecord(raw);
  if (!rec) return false;
  if (rec.isSandboxSimulation === true || rec.is_sandbox_simulation === true) {
    return true;
  }
  const handover = asRecord(rec.handoverSummary ?? rec.handover_summary_jsonb);
  if (handover?.isSandboxSimulation === true) {
    return true;
  }
  const rawThread = rec.externalThreadId ?? rec.external_thread_id;
  if (typeof rawThread === 'string' && rawThread.trim().length > 0) {
    const cleanThread = rawThread.trim();
    if (SANDBOX_SIMULATION_THREAD_RE.test(cleanThread)) {
      return true;
    }
    const rawPlat = rec.sourcePlatform ?? rec.source_platform;
    const platStr = typeof rawPlat === 'string' ? rawPlat : '';
    if (isSandboxChecker?.(platStr, cleanThread)) {
      return true;
    }
  }
  return false;
}
export {
  buildAdminAttachmentImageUrl,
  buildAdminAttachmentOriginalImageUrl,
  maskStaffAddressWardDistrictProvince,
  maskStaffBankAccountLast4,
  maskStaffEmailMiddle,
  maskStaffPhoneMiddle,
  maskStaffTaxCodeMiddle,
  projectChatProofAndOrderByRole,
  SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE,
};
function normalizeOmnichannelSessionItemFields(
  raw: unknown,
  isSandboxChecker?: (platform: string, externalThreadId: string) => boolean,
): unknown {
  const rec = asRecord(raw);
  if (!rec) {
    return raw;
  }
  const next: Record<string, unknown> = { ...rec };
  if (next.sourcePlatform === undefined && next.source_platform !== undefined) {
    next.sourcePlatform = next.source_platform;
  }
  if (typeof next.sourcePlatform === 'string' && next.sourcePlatform.trim().length > 0) {
    next.sourcePlatform = normalizeOmnichannelPlatform(
      next.sourcePlatform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
  }
  if (next.externalThreadId === undefined && next.external_thread_id !== undefined) {
    next.externalThreadId = next.external_thread_id;
  }
  if (
    next.isSandboxSimulation === undefined &&
    next.is_sandbox_simulation !== undefined
  ) {
    next.isSandboxSimulation = Boolean(next.is_sandbox_simulation);
  }
  if (isSandboxSimulationSessionItem(next, isSandboxChecker)) {
    next.isSandboxSimulation = true;
  } else if (
    next.isSandboxSimulation === undefined &&
    typeof next.externalThreadId === 'string' &&
    next.externalThreadId.trim().length > 0
  ) {
    next.isSandboxSimulation = false;
  }
  if (next.externalOrderSn === undefined && next.external_order_sn !== undefined) {
    next.externalOrderSn = next.external_order_sn;
  }
  if (
    next.replyWindowExpiresAt === undefined &&
    next.reply_window_expires_at !== undefined
  ) {
    next.replyWindowExpiresAt = next.reply_window_expires_at;
  }
  if (next.frustrationScore === undefined && next.frustration_score !== undefined) {
    next.frustrationScore = next.frustration_score;
  }
  if (next.frustrationLevel === undefined && next.frustration_level !== undefined) {
    next.frustrationLevel = next.frustration_level;
  }
  if (next.fraudClusterRisk === undefined && next.fraud_cluster_risk !== undefined) {
    next.fraudClusterRisk = next.fraud_cluster_risk;
  }
  return next;
}

export function normalizeAdminSessionsListPayload<T>(
  payload: T,
  isSandboxChecker?: (platform: string, externalThreadId: string) => boolean,
): T {
  const root = asRecord(payload);
  if (!root) {
    return payload;
  }
  const mapAndFilterList = (arr: unknown[]): { filtered: unknown[]; removedCount: number; removedEscalated: number } => {
    const filtered: unknown[] = [];
    let removedCount = 0;
    let removedEscalated = 0;
    for (const rawItem of arr) {
      const normalized = normalizeOmnichannelSessionItemFields(rawItem, isSandboxChecker);
      if (isSandboxSimulationSessionItem(normalized, isSandboxChecker)) {
        removedCount += 1;
        const rec = asRecord(normalized);
        if (String(rec?.status ?? '').toUpperCase() === ChatSessionStatus.ESCALATED_TO_HUMAN) {
          removedEscalated += 1;
        }
        continue;
      }
      filtered.push(normalized);
    }
    return { filtered, removedCount, removedEscalated };
  };
  const normalizeContainer = (obj: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...obj };
    let removedCount = 0;
    let removedEscalated = 0;
    if (Array.isArray(next.sessions)) {
      const res = mapAndFilterList(next.sessions);
      next.sessions = res.filtered;
      removedCount = Math.max(removedCount, res.removedCount);
      removedEscalated = Math.max(removedEscalated, res.removedEscalated);
    }
    if (Array.isArray(next.items)) {
      const res = mapAndFilterList(next.items);
      next.items = res.filtered;
      removedCount = Math.max(removedCount, res.removedCount);
      removedEscalated = Math.max(removedEscalated, res.removedEscalated);
    }
    if (Array.isArray(next.sessions) && !Array.isArray(next.items)) {
      next.items = next.sessions;
    } else if (Array.isArray(next.items) && !Array.isArray(next.sessions)) {
      next.sessions = next.items;
    }
    if (removedCount > 0 && typeof next.total === 'number' && Number.isFinite(next.total)) {
      next.total = Math.max((next.sessions as unknown[] | undefined)?.length ?? 0, next.total - removedCount);
    }
    if (
      removedEscalated > 0 &&
      typeof next.escalatedCount === 'number' &&
      Number.isFinite(next.escalatedCount)
    ) {
      next.escalatedCount = Math.max(0, next.escalatedCount - removedEscalated);
    }
    return next;
  };
  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: normalizeContainer(dataObj),
    } as T;
  }
  return normalizeContainer(root) as T;
}

function userHasPermission(user: JwtAccessPayload, permission: Permission): boolean {
  if (user.roles.includes(Role.SUPER_ADMIN)) {
    return true;
  }
  return Array.isArray(user.permissions) && user.permissions.includes(permission);
}

export { extractWhisperExternalOrderReferences, isInternalWhisperCommandText };

@Controller('api/v1/admin')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage9aChatbotController implements OnModuleDestroy {
  private readonly logger = createLogger('bff:admin-chatbot');
  private readonly fallbackProofAuditDebounce = new Map<string, number>();
  private readonly mentionableOrdersCache = new MentionableOrdersLruCache<MentionableOrdersResponse>();
  private readonly externalSnapshotCardCache =
    new MentionableOrdersLruCache<WhisperOrderSnapshotCard>();

  private readonly inFlightCompensations = new Set<string>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Inject(RealtimeGateway) private readonly realtimeGateway: RealtimeGateway,
    @Inject(RootRealtimeGateway) private readonly rootRealtimeGateway: RootRealtimeGateway,
    @Optional()
    @Inject(OutboundDeliveryService)
    private readonly outboundDelivery?: OutboundDeliveryService,
    @Optional()
    @Inject(LivePlatformConnectorsService)
    private readonly liveConnectors?: LivePlatformConnectorsService,
    @Optional()
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  onModuleDestroy(): void {
    this.mentionableOrdersCache.clear();
    this.externalSnapshotCardCache.clear();
    this.fallbackProofAuditDebounce.clear();
    this.inFlightCompensations.clear();
  }

  // ============================================================================
  // 1. Chatbot Session Governance — List & Detail (`/api/v1/admin/{chat,chatbot}/*`)
  // ============================================================================

  @Get('chat/sessions')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async listChatSessions(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.listChatbotSessions(query, req, res, user);
  }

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

    const rawSourcePlatform =
      typeof query.sourcePlatform === 'string'
        ? query.sourcePlatform.trim().toUpperCase()
        : undefined;
    const rawPriorityTier =
      typeof query.priorityTier === 'string'
        ? query.priorityTier.trim().toUpperCase()
        : undefined;
    const criticalPriorityRequested = rawPriorityTier === 'CRITICAL';

    const normalizedQuery: Record<string, unknown> = {
      ...query,
      ...(typeof query.tab === 'string' && query.tab.trim()
        ? { tab: query.tab.trim().toUpperCase() }
        : {}),
      ...(typeof query.riskLevel === 'string' && query.riskLevel.trim()
        ? { riskLevel: query.riskLevel.trim().toUpperCase() }
        : {}),
      ...(rawPriorityTier && !criticalPriorityRequested
        ? { priorityTier: rawPriorityTier }
        : {}),
      ...(typeof query.sortBy === 'string' && query.sortBy.trim()
        ? { sortBy: query.sortBy.trim().toLowerCase() }
        : {}),
      ...(rawSourcePlatform && rawSourcePlatform !== 'ALL'
        ? { sourcePlatform: rawSourcePlatform }
        : {}),
    };
    if (rawSourcePlatform === '' || rawSourcePlatform === 'ALL') {
      delete normalizedQuery.sourcePlatform;
    }
    if (criticalPriorityRequested || rawPriorityTier === '') {
      delete normalizedQuery.priorityTier;
    }

    const parsed = AdminChatbotSessionsQuerySchema.safeParse(normalizedQuery);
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
    const superAdminMfa = isSuperAdminWithVerifiedMfa(user);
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

    if (!superAdminMfa && parsed.data.channel === ChatChannel.ADMIN_MCP) {
      const errorCode =
        user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified !== true
          ? ErrorCode.MFA_REQUIRED
          : ErrorCode.FORBIDDEN;
      throw new HttpException(
        createApiErrorResponse(
          errorCode,
          'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phép liệt kê các phiên Admin Copilot (ADMIN_MCP) trên hộp thư CSKH.',
          { requestedChannel: parsed.data.channel },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const rawAllowed =
      typeof query.allowedChannels === 'string' ? query.allowedChannels.trim() : '';
    const requestedAllowedChannels = rawAllowed
      ? rawAllowed
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter((s): s is ChatChannel => ChatChannelSchema.safeParse(s).success)
      : [];
    const explicitAdminMcpRequested =
      parsed.data.channel === ChatChannel.ADMIN_MCP ||
      (superAdminMfa && requestedAllowedChannels.includes(ChatChannel.ADMIN_MCP));

    let effectiveAllowedChannels: string | undefined;
    if (!orderStaffOnly) {
      const nonAdminMcpCeiling: readonly ChatChannel[] = [
        ChatChannel.STOREFRONT,
        ChatChannel.PARTNER,
      ];
      if (!superAdminMfa && rawAllowed) {
        const clamped = requestedAllowedChannels.filter((ch) => nonAdminMcpCeiling.includes(ch));
        if (requestedAllowedChannels.length > 0 && clamped.length === 0) {
          const errorCode =
            user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified !== true
              ? ErrorCode.MFA_REQUIRED
              : ErrorCode.FORBIDDEN;
          throw new HttpException(
            createApiErrorResponse(
              errorCode,
              'Không được phép yêu cầu kênh ADMIN_MCP trên hộp thư CSKH khi không phải SUPER_ADMIN đã xác thực 2FA.',
              { requestedAllowedChannels },
              { correlationId, service: this.config.serviceName },
            ),
            HttpStatus.FORBIDDEN,
          );
        }
        effectiveAllowedChannels =
          clamped.length > 0 ? clamped.join(',') : nonAdminMcpCeiling.join(',');
      } else if (explicitAdminMcpRequested) {
        effectiveAllowedChannels =
          requestedAllowedChannels.length > 0 ? requestedAllowedChannels.join(',') : undefined;
      } else {
        const clamped = requestedAllowedChannels.filter((ch) => nonAdminMcpCeiling.includes(ch));
        effectiveAllowedChannels =
          clamped.length > 0 ? clamped.join(',') : nonAdminMcpCeiling.join(',');
      }
    }

    const isWarehouseOnly = this.isWarehouseReadOnly(user);
    const forwardedQuery: Record<string, unknown> = {
      ...parsed.data,
      ...(parsed.data.tab !== undefined ? { tab: parsed.data.tab } : {}),
      ...(parsed.data.sourcePlatform !== undefined
        ? { sourcePlatform: parsed.data.sourcePlatform }
        : {}),
      actorId: user.sub,
      ...(parsed.data.riskLevel !== undefined ? { riskLevel: parsed.data.riskLevel } : {}),
      ...(criticalPriorityRequested
        ? { priorityTier: 'CRITICAL' }
        : parsed.data.priorityTier !== undefined
          ? { priorityTier: parsed.data.priorityTier }
          : {}),
      ...(parsed.data.issueCategory !== undefined
        ? { issueCategory: parsed.data.issueCategory }
        : {}),
      ...(parsed.data.slaBreached !== undefined ? { slaBreached: parsed.data.slaBreached } : {}),
      ...(parsed.data.unassignedOnly !== undefined
        ? { unassignedOnly: parsed.data.unassignedOnly }
        : {}),
      ...(parsed.data.sortBy !== undefined ? { sortBy: parsed.data.sortBy } : {}),
      ...(orderStaffOnly
        ? { channel: ChatChannel.STOREFRONT, allowedChannels: ChatChannel.STOREFRONT }
        : effectiveAllowedChannels
          ? { allowedChannels: effectiveAllowedChannels }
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
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const normalized = normalizeAdminSessionsListPayload(payload, (plat, thread) =>
        Boolean(this.liveConnectors?.isKnownSandboxThreadSync(plat, thread)),
      );
      const clampedPayload = explicitAdminMcpRequested
        ? normalized
        : filterOutAdminMcpFromSessionsPayload(normalized);
      return this.redactSessionResponse(clampedPayload, user.roles);
    });
  }

  // ============================================================================
  // 1B. P2.7 Agent Workload, Presence & Atomic Claim-Next Priority Session
  // ============================================================================

  @Get('chat/agents/workload')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatAgentWorkloadAlias(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.getChatbotAgentWorkload(query, req, res, user);
  }

  @Get('chatbot/agents/workload')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotAgentWorkload(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);

    const rawChannel =
      typeof query.channel === 'string' && query.channel.trim().length > 0
        ? query.channel.trim().toUpperCase()
        : undefined;
    const orderStaffOnly = isOrderStaffStorefrontOnly(user);

    let validatedChannel: ChatChannel | undefined;
    if (rawChannel !== undefined) {
      const parsedChannel = ChatChannelSchema.safeParse(rawChannel);
      if (!parsedChannel.success) {
        res.status(HttpStatus.BAD_REQUEST).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Tham số kênh lọc tải nhân viên (channel) không hợp lệ.',
            { issues: parsedChannel.error.issues },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      validatedChannel = parsedChannel.data;
    }

    if (orderStaffOnly && validatedChannel && validatedChannel !== ChatChannel.STOREFRONT) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép xem tải đội ngũ CSKH kênh STOREFRONT (từ chối truy cập ADMIN_MCP / PARTNER).',
          { requestedChannel: validatedChannel, allowedChannel: ChatChannel.STOREFRONT },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const forwardedQuery: Record<string, unknown> = orderStaffOnly
      ? { channel: ChatChannel.STOREFRONT }
      : validatedChannel !== undefined
        ? { channel: validatedChannel }
        : {};
    const qs = buildCanonicalQueryString(forwardedQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/workload${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactSessionResponse(payload, user.roles),
    );
  }

  @Post('chat/agents/presence')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async updateChatAgentPresenceAlias(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.updateChatbotAgentPresence(body, req, res, user);
  }

  @Post('chatbot/agents/presence')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async updateChatbotAgentPresence(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const rawBody = asRecord(body) ?? {};
    const normalizedBody: Record<string, unknown> = {
      ...rawBody,
      ...(typeof rawBody.status === 'string' && rawBody.status.trim().length > 0
        ? { status: rawBody.status.trim().toUpperCase() }
        : {}),
    };
    const parsed = ChatAgentPresenceUpdateRequestSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin cập nhật trạng thái trực tuyến hoặc trần tải WIP (1..20) không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // Zero-Trust: derive agent identity, role & channelScope strictly from authenticated JWT
    const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
    const orderStaffOnly = isOrderStaffStorefrontOnly(user);
    const derivedRole = isSuperAdmin ? Role.SUPER_ADMIN : (user.roles[0] ?? Role.ORDER_STAFF);
    const derivedChannelScope: ChatAgentChannelScope = orderStaffOnly
      ? ChatAgentChannelScope.STOREFRONT_ONLY
      : isSuperAdmin || user.roles.includes(Role.CATALOG_AI_OPERATOR)
        ? ChatAgentChannelScope.ALL_CHANNELS
        : ChatAgentChannelScope.STOREFRONT_ONLY;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/presence`,
      req,
      body: {
        status: parsed.data.status,
        ...(parsed.data.wipCap !== undefined ? { wipCap: parsed.data.wipCap } : {}),
        ...(parsed.data.autoDrainQueue !== undefined
          ? { autoDrainQueue: parsed.data.autoDrainQueue }
          : {}),
        agentId: user.sub,
        agentName: parsed.data.agentName ?? (user.email || user.sub),
        agentEmail: user.email,
        role: derivedRole,
        actorRoles: user.roles,
        channelScope: derivedChannelScope,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactBffLayer5Fields(
        stripUnmaskedPiiFields(this.redactSessionResponse(payload, user.roles)),
        user.roles,
      ),
    );
  }

  @Post('chatbot/sessions/claim-next')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async claimNextPriorityChatbotSession(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const rawBody = asRecord(body) ?? {};
    const normalizedBody: Record<string, unknown> = {
      ...rawBody,
      ...(typeof rawBody.channel === 'string' && rawBody.channel.trim().length > 0
        ? { channel: rawBody.channel.trim().toUpperCase() }
        : {}),
      ...(typeof rawBody.priorityTier === 'string' && rawBody.priorityTier.trim().length > 0
        ? { priorityTier: rawBody.priorityTier.trim().toUpperCase() }
        : {}),
    };

    const parsed = ClaimNextPrioritySessionRequestSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin yêu cầu nhận phiên ưu tiên tiếp theo không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const orderStaffOnly = isOrderStaffStorefrontOnly(user);
    if (
      orderStaffOnly &&
      parsed.data.channel !== undefined &&
      parsed.data.channel !== ChatChannel.STOREFRONT
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép nhận phiên Chatbot kênh STOREFRONT (từ chối truy cập ADMIN_MCP / PARTNER).',
          {
            requestedChannel: parsed.data.channel,
            allowedChannel: ChatChannel.STOREFRONT,
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
    const effectiveChannel = orderStaffOnly ? ChatChannel.STOREFRONT : parsed.data.channel;
    const effectiveBypassWipCap = isSuperAdmin ? Boolean(parsed.data.bypassWipCap) : false;
    const agentRole = isSuperAdmin ? Role.SUPER_ADMIN : (user.roles[0] ?? Role.ORDER_STAFF);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/claim-next`,
      req,
      body: {
        agentId: user.sub,
        agentName: user.email || user.sub,
        agentEmail: user.email,
        agentRole,
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
        ...(effectiveChannel !== undefined ? { channel: effectiveChannel } : {}),
        ...(parsed.data.priorityTier !== undefined
          ? { priorityTier: parsed.data.priorityTier }
          : {}),
        bypassWipCap: effectiveBypassWipCap,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.status === HttpStatus.CONFLICT) {
      const root = asRecord(upstream.body);
      const errObj = asRecord(root?.error);
      const errDetails = asRecord(errObj?.details) ?? asRecord(root?.details);
      const conflictCode =
        (typeof errObj?.code === 'string' && errObj.code.trim()) ||
        (typeof root?.code === 'string' && root.code.trim()) ||
        (typeof errDetails?.reason === 'string' && errDetails.reason.trim()) ||
        ErrorCode.CONFLICT;

      if (conflictCode === 'WIP_CAP_REACHED') {
        const conflictMessage =
          (typeof errObj?.message === 'string' && errObj.message.trim()) ||
          (typeof root?.message === 'string' && root.message.trim()) ||
          'Bạn đã đạt giới hạn trần tải WIP hiện tại. Vui lòng hoàn tất bớt phiên trước khi nhận thêm.';
        const rawDetails: Record<string, unknown> = {
          ...(errDetails ?? {}),
          claimed: false,
          session: null,
          reason: 'WIP_CAP_REACHED',
          ...(errDetails?.agentWorkload !== undefined
            ? { agentWorkload: errDetails.agentWorkload }
            : root?.agentWorkload !== undefined
              ? { agentWorkload: root.agentWorkload }
              : {}),
        };
        const redactedDetails = this.redactSessionResponse(rawDetails, user.roles);
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.CONFLICT).json({
          code: 'WIP_CAP_REACHED',
          ...createApiErrorResponse(
            'WIP_CAP_REACHED' as ErrorCode,
            conflictMessage,
            redactedDetails,
            { correlationId, service: this.config.serviceName },
          ),
        });
        return;
      }
    }

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const claimed = dataObj?.claimed === true;
      const claimedSession = asRecord(dataObj?.session);
      const claimedSessionId =
        typeof claimedSession?.id === 'string' && claimedSession.id.trim().length > 0
          ? claimedSession.id.trim()
          : null;

      if (claimed && claimedSessionId) {
        const claimedChannel =
          extractSessionChannel(upstream.body) ?? effectiveChannel ?? ChatChannel.STOREFRONT;
        await Promise.all([
          this.audit.record({
            actorId: user.sub,
            actorEmail: user.email,
            action: 'CHATBOT_SESSION_CLAIM_NEXT',
            resourceType: 'chat_session',
            resourceId: claimedSessionId,
            afterJsonb: {
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              assignedAgentId: user.sub,
              channel: claimedChannel,
              bypassWipCap: effectiveBypassWipCap,
            },
            correlationId,
            ipAddress: this.proxy.extractClientIp(req),
          }),
          this.emitChatFallbackIfNeeded(
            claimedSessionId,
            CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
            {
              channel: claimedChannel,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              assignedAgentId: user.sub,
              assignedAgentName: user.email || user.sub,
              assignedAgentRole: agentRole,
              ...(typeof claimedSession?.sessionCode === 'string'
                ? { sessionCode: claimedSession.sessionCode }
                : {}),
              timestamp: new Date().toISOString(),
            },
            dataObj,
            true,
          ),
        ]);
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactSessionResponse(payload, user.roles),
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

    if (upstream.ok) {
      const channel = extractSessionChannel(upstream.body);
      if (isOrderStaffStorefrontOnly(user) && channel && channel !== ChatChannel.STOREFRONT) {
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

      if (channel === ChatChannel.ADMIN_MCP && !isSuperAdminWithVerifiedMfa(user)) {
        const ownerUserId = extractSessionOwnerUserId(upstream.body);
        if (!ownerUserId || ownerUserId !== user.sub) {
          const errorCode =
            user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified !== true
              ? ErrorCode.MFA_REQUIRED
              : ErrorCode.FORBIDDEN;
          res.status(HttpStatus.FORBIDDEN).json(
            createApiErrorResponse(
              errorCode,
              'Không được phép đọc phiên Admin Copilot (ADMIN_MCP) của nhân sự khác nếu không phải SUPER_ADMIN đã xác thực 2FA.',
              { sessionId: trimmedId, sessionChannel: channel },
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }
      }
    }

    let responseBody: unknown = upstream.body;
    if (upstream.ok) {
      const inspection = inspectSessionOrderProofState(this.getDossierContext(), upstream.body);
      if (inspection.matchedOrderCode) {
        responseBody = await enrichSessionDetailWithOrderDossier(this.getDossierContext(), 
          upstream.body,
          inspection.matchedOrderCode,
          inspection.ocrAmountVnd,
          user,
          req,
          correlationId,
        );
      }
      if (user.roles.includes(Role.SUPER_ADMIN) && inspection.hasOrderProof) {
        await recordDebouncedOrderProofViewAudit(this.getDossierContext(), {
          user,
          sessionId: trimmedId,
          req,
          correlationId,
          extraMetadata: {
            source: 'SESSION_DETAIL',
            matchedOrderCode: inspection.matchedOrderCode,
            hasUnredactedOriginal: inspection.hasUnredactedOriginal,
          },
        });
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(
      res,
      { ...upstream, body: responseBody },
      (payload) =>
        projectChatProofAndOrderByRole(payload, user, {
          sessionId: trimmedId,
        }),
    );
  }

  @Get('chatbot/sessions/:id/reconciled-order')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotReconciledOrder(
    @Param('id') id: string,
    @Query('orderCode') queryOrderCode: string | undefined,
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

    if (typeof queryOrderCode === 'string' && queryOrderCode.trim().length > 0) {
      this.assertPermission(user, Permission.ORDER_READ, correlationId);
    }

    const sessionRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (!sessionRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, sessionRes, (payload) =>
        projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedId }),
      );
      return;
    }

    if (isOrderStaffStorefrontOnly(user)) {
      const channel = extractSessionChannel(sessionRes.body);
      if (channel && channel !== ChatChannel.STOREFRONT) {
        res.status(HttpStatus.FORBIDDEN).json(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'ORDER_STAFF chỉ được phép xem phiên Chatbot kênh STOREFRONT.',
            { sessionId: trimmedId, sessionChannel: channel },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    }

    const inspection = inspectSessionOrderProofState(this.getDossierContext(), sessionRes.body);
    const targetOrderCode =
      (typeof queryOrderCode === 'string' && queryOrderCode.trim().toUpperCase()) ||
      inspection.matchedOrderCode;

    if (!targetOrderCode) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.OK).json(
        createApiResponse(
          projectChatProofAndOrderByRole(
            {
              sessionId: trimmedId,
              matched: false,
              orderCode: null,
              orderDossier: null,
            },
            user,
            { sessionId: trimmedId },
          ),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const dossier = await fetchAuthoritativeOrderDossier(this.getDossierContext(), 
      targetOrderCode,
      inspection.ocrAmountVnd,
      user,
      req,
      correlationId,
    );

    if (user.roles.includes(Role.SUPER_ADMIN) && inspection.hasOrderProof) {
      await recordDebouncedOrderProofViewAudit(this.getDossierContext(), {
        user,
        sessionId: trimmedId,
        req,
        correlationId,
        extraMetadata: {
          source: 'RECONCILED_ORDER',
          matchedOrderCode: targetOrderCode,
        },
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(
        projectChatProofAndOrderByRole(
          {
            sessionId: trimmedId,
            matched: Boolean(dossier),
            orderCode: targetOrderCode,
            orderDossier: dossier,
          },
          user,
          { sessionId: trimmedId },
        ),
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Get('chatbot/sessions/:id/attachments/:attId/original-image')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async getChatbotAttachmentOriginalImage(
    @Param('id') id: string,
    @Param('attId') attId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdmin(
      user,
      correlationId,
      'Chỉ SUPER_ADMIN mới được phép xem ảnh chứng từ gốc chưa che PII.',
    );

    const trimmedId = id.trim();
    const trimmedAttId = attId.trim();
    if (!trimmedId || !trimmedAttId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên hoặc mã ảnh đính kèm không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const metaRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/attachments/${encodeURIComponent(trimmedAttId)}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (!metaRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, metaRes, (payload) =>
        projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedId }),
      );
      return;
    }

    await streamVerifiedOriginalProofFromMetadata(this.getDossierContext(), {
      metaBody: metaRes.body,
      sessionId: trimmedId,
      attachmentId: trimmedAttId,
      user,
      req,
      res,
      correlationId,
    });
  }

  @Get('chat/attachments/:messageId/:attachmentIdx/original-image')
  @RequirePermissions(Permission.ADMIN_RBAC_MANAGE)
  async getChatMessageAttachmentOriginalImage(
    @Param('messageId') messageId: string,
    @Param('attachmentIdx') attachmentIdx: string,
    @Query('sessionId') querySessionId: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdmin(
      user,
      correlationId,
      'Chỉ SUPER_ADMIN mới được phép xem ảnh chứng từ gốc chưa che PII.',
    );

    const trimmedMsgId = messageId.trim();
    const trimmedIdxRaw = attachmentIdx.trim();
    const parsedIdx = /^\d+$/.test(trimmedIdxRaw)
      ? Number.parseInt(trimmedIdxRaw, 10)
      : null;

    if (!trimmedMsgId || !trimmedIdxRaw || (parsedIdx !== null && parsedIdx < 0)) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số messageId hoặc attachmentIdx không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const adminHeaders = this.buildInternalAdminHeaders(user, req);

    // 1. Try direct message-attachment internal lookup on mcp-copilot if supported
    const directRes = await this.proxy
      .request({
        method: 'GET',
        url: `${this.config.upstreams.mcpCopilotUrl}/internal/chat/messages/${encodeURIComponent(trimmedMsgId)}/attachments/${encodeURIComponent(trimmedIdxRaw)}`,
        req,
        correlationId,
        timeoutMs: 6_000,
        extraHeaders: adminHeaders,
      })
      .catch(() => null);

    if (directRes && directRes.ok) {
      const directData = extractDataObject(directRes.body);
      const directAtt = asRecord(directData?.attachment) ?? directData;
      const resolvedSessId =
        (typeof directData?.sessionId === 'string' && directData.sessionId.trim()) ||
        (typeof directAtt?.sessionId === 'string' && directAtt.sessionId.trim()) ||
        querySessionId?.trim() ||
        trimmedMsgId;
      const resolvedAttId =
        (typeof directAtt?.id === 'string' && directAtt.id.trim()) ||
        (typeof directAtt?.attachmentId === 'string' && directAtt.attachmentId.trim()) ||
        trimmedIdxRaw;

      await streamVerifiedOriginalProofFromMetadata(this.getDossierContext(), {
        metaBody: directRes.body,
        sessionId: resolvedSessId,
        attachmentId: resolvedAttId,
        user,
        req,
        res,
        correlationId,
      });
      return;
    }

    // 2. Fallback: resolve (sessionId, attId) from session detail (via ?sessionId=... or admin session scan)
    const candidateSessionIds: string[] = [];
    if (querySessionId?.trim()) {
      candidateSessionIds.push(querySessionId.trim());
    }
    if (!candidateSessionIds.length) {
      const listRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions?limit=50`,
          req,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: adminHeaders,
        })
        .catch(() => null);
      if (listRes && listRes.ok) {
        const listData = extractDataObject(listRes.body);
        const sessionsArr = Array.isArray(listData?.sessions)
          ? listData.sessions
          : Array.isArray(listData?.items)
            ? listData.items
            : [];
        for (const entry of sessionsArr) {
          const sRec = asRecord(entry);
          const sid = typeof sRec?.id === 'string' ? sRec.id.trim() : '';
          if (sid && !candidateSessionIds.includes(sid)) {
            candidateSessionIds.push(sid);
          }
        }
      }
    }

    for (const candidateSid of candidateSessionIds) {
      const detailRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(candidateSid)}`,
          req,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: adminHeaders,
        })
        .catch(() => null);
      if (!detailRes || !detailRes.ok) {
        continue;
      }
      const detailData = extractDataObject(detailRes.body) ?? {};
      const messagesArr = Array.isArray(detailData.messages) ? detailData.messages : [];
      const matchedMsg = messagesArr
        .map((m) => asRecord(m))
        .find((m) => m && String(m.id ?? '').trim() === trimmedMsgId);

      let targetAtt: Record<string, unknown> | null = null;
      if (matchedMsg && Array.isArray(matchedMsg.attachments)) {
        if (parsedIdx !== null) {
          targetAtt = asRecord(matchedMsg.attachments[parsedIdx]);
        } else {
          targetAtt =
            matchedMsg.attachments
              .map((a) => asRecord(a))
              .find(
                (a) =>
                  a &&
                  (String(a.id ?? '').trim() === trimmedIdxRaw ||
                    String(a.attachmentId ?? '').trim() === trimmedIdxRaw),
              ) ?? null;
        }
      }
      if (!targetAtt && Array.isArray(detailData.attachments)) {
        const msgAttachments = detailData.attachments
          .map((a) => asRecord(a))
          .filter(
            (a): a is Record<string, unknown> =>
              Boolean(a && String(a.messageId ?? a.message_id ?? '').trim() === trimmedMsgId),
          );
        if (parsedIdx !== null) {
          targetAtt = msgAttachments[parsedIdx] ?? null;
        } else {
          targetAtt =
            msgAttachments.find(
              (a) =>
                String(a.id ?? '').trim() === trimmedIdxRaw ||
                String(a.attachmentId ?? '').trim() === trimmedIdxRaw,
            ) ?? null;
        }
      }

      if (!targetAtt) {
        continue;
      }

      const resolvedAttId =
        (typeof targetAtt.id === 'string' && targetAtt.id.trim()) ||
        (typeof targetAtt.attachmentId === 'string' && targetAtt.attachmentId.trim()) ||
        '';
      const hasInlineKey = Boolean(
        (typeof targetAtt.originalPrivateObjectKey === 'string' &&
          targetAtt.originalPrivateObjectKey.trim()) ||
          (typeof targetAtt.original_private_object_key === 'string' &&
            targetAtt.original_private_object_key.trim()),
      );

      if (!hasInlineKey && resolvedAttId) {
        const attMetaRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(candidateSid)}/attachments/${encodeURIComponent(resolvedAttId)}`,
          req,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: adminHeaders,
        });
        if (attMetaRes.ok) {
          await streamVerifiedOriginalProofFromMetadata(this.getDossierContext(), {
            metaBody: attMetaRes.body,
            sessionId: candidateSid,
            attachmentId: resolvedAttId,
            user,
            req,
            res,
            correlationId,
          });
          return;
        }
      }

      await streamVerifiedOriginalProofFromMetadata(this.getDossierContext(), {
        metaBody: { attachment: targetAtt },
        sessionId: candidateSid,
        attachmentId: resolvedAttId || trimmedIdxRaw,
        user,
        req,
        res,
        correlationId,
      });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        'Không tìm thấy ảnh chứng từ gốc tương ứng với tin nhắn được yêu cầu.',
        { messageId: trimmedMsgId, attachmentIdx: trimmedIdxRaw },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Get('chatbot/sessions/:id/attachments/:attId/image')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotAttachmentImage(
    @Param('id') id: string,
    @Param('attId') attId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);

    const trimmedId = id.trim();
    const trimmedAttId = attId.trim();
    if (!trimmedId || !trimmedAttId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên hoặc mã ảnh đính kèm không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const metaRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/attachments/${encodeURIComponent(trimmedAttId)}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (!metaRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, metaRes, (payload) =>
        redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
      );
      return;
    }

    const metaData = extractDataObject(metaRes.body);
    const attachmentObj = asRecord(metaData?.attachment);
    const rawKey =
      (typeof metaData?.minioObjectKey === 'string' && metaData.minioObjectKey.trim()) ||
      (typeof metaData?.minio_object_key === 'string' && metaData.minio_object_key.trim()) ||
      (typeof attachmentObj?.minioObjectKey === 'string' && attachmentObj.minioObjectKey.trim()) ||
      (typeof attachmentObj?.minio_object_key === 'string' &&
        attachmentObj.minio_object_key.trim()) ||
      '';

    if (!SAFE_CHAT_RECEIPT_OBJECT_KEY_RE.test(rawKey)) {
      res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy đường dẫn lưu trữ hợp lệ cho ảnh biên lai.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawBucket =
      (typeof metaData?.minioBucket === 'string' && metaData.minioBucket.trim()) ||
      (typeof metaData?.minio_bucket === 'string' && metaData.minio_bucket.trim()) ||
      (typeof attachmentObj?.minioBucket === 'string' && attachmentObj.minioBucket.trim()) ||
      (typeof attachmentObj?.minio_bucket === 'string' && attachmentObj.minio_bucket.trim()) ||
      'atelier-private-tryon';
    const safeRedactedBucket =
      rawBucket === CHAT_PRIVATE_DOCUMENTS_BUCKET || rawBucket === 'atelier-private-tryon'
        ? rawBucket
        : 'atelier-private-tryon';

    const fetchFromMediaPipeline = () =>
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(safeRedactedBucket)}&objectKey=${encodeURIComponent(rawKey)}`,
        binary: true,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
    const fetchFromAiTryon = () =>
      this.proxy.request({
        method: 'GET',
        url: `${this.config.aiTryonServiceUrl}/internal/forensics/receipt-object?key=${encodeURIComponent(rawKey)}`,
        binary: true,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });

    const preferMediaFirst = rawKey.startsWith('chat-proofs/redacted/');
    let imgRes = await (preferMediaFirst ? fetchFromMediaPipeline() : fetchFromAiTryon()).catch(
      () => null,
    );
    if (!imgRes || !imgRes.ok) {
      const fallbackRes = await (preferMediaFirst
        ? fetchFromAiTryon()
        : fetchFromMediaPipeline()
      ).catch(() => null);
      if (fallbackRes && (fallbackRes.ok || !imgRes)) {
        imgRes = fallbackRes;
      }
    }

    if (!imgRes || !imgRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      if (imgRes) {
        this.proxy.sendProxyResponse(res, imgRes);
      } else {
        res.status(HttpStatus.NOT_FOUND).json(
          createApiErrorResponse(
            ErrorCode.NOT_FOUND,
            'Không tìm thấy ảnh biên lai đã che PII trong kho lưu trữ.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
      }
      return;
    }

    const pngBuffer =
      imgRes.rawBuffer ??
      (Buffer.isBuffer(imgRes.body) ? imgRes.body : Buffer.from(String(imgRes.body ?? ''), 'binary'));
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(HttpStatus.OK).send(pngBuffer);
  }

  @Get('chatbot/sessions/:id/policy-suggestions')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotPolicySuggestions(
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

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/policy-suggestions`,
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
  // 1B-2. Storage Encryption & Hash-Chain Integrity Audit (SUPER_ADMIN ONLY)
  //       `GET /api/v1/admin/chat/sessions/:sessionId/integrity-audit`
  //       `GET /api/v1/admin/chatbot/sessions/:sessionId/integrity-audit`
  // ============================================================================

  @Get('chat/sessions/:sessionId/integrity-audit')
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async getChatSessionIntegrityAudit(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleGetSessionIntegrityAudit(sessionId, req, res, user);
  }

  @Get('chatbot/sessions/:sessionId/integrity-audit')
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async getChatbotSessionIntegrityAuditAlias(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleGetSessionIntegrityAudit(sessionId, req, res, user);
  }

  private async handleGetSessionIntegrityAudit(
    sessionId: string,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertSuperAdmin(
      user,
      correlationId,
      'Chỉ SUPER_ADMIN mới được phép kiểm định chuỗi băm toàn vẹn (Integrity Audit) của phiên Chatbot.',
    );

    const trimmedId = sessionId.trim();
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
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/integrity-audit`,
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
  // 1C. In-Thread Whisper AI Assist (@TryVibe AI) & @-Mentionable Orders
  //     (`/api/v1/admin/chat/sessions/:sessionId/*` + `chatbot/sessions/*` alias)
  // ============================================================================

  @Post('orders/mirror-external')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.ORDER_MANAGE)
  async mirrorExternalMarketplaceOrder(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.ORDER_MANAGE, correlationId);

    const allowedRole =
      user.roles.includes(Role.SUPER_ADMIN) || user.roles.includes(Role.ORDER_STAFF);
    if (!allowedRole) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN hoặc ORDER_STAFF mới được phép đồng bộ đơn hàng sàn TMĐT vào order_db.',
          { roles: user.roles, allowedRoles: [Role.SUPER_ADMIN, Role.ORDER_STAFF] },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const rawObj = asRecord(body) ?? {};
    const normalizedCandidate: Record<string, unknown> = { ...rawObj };
    if (
      typeof rawObj.orderChannel === 'string' &&
      rawObj.orderChannel.trim().length > 0
    ) {
      const normPlatform = normalizeOmnichannelPlatform(rawObj.orderChannel);
      const rawUpper = rawObj.orderChannel.trim().toUpperCase();
      if (
        (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(normPlatform) &&
        rawUpper !== 'WEB_STOREFRONT' &&
        rawUpper !== 'STOREFRONT' &&
        rawUpper !== 'WEB' &&
        rawUpper !== 'WEBSITE'
      ) {
        normalizedCandidate.orderChannel = normPlatform;
      }
    }

    const parsed = MirrorExternalOrderRequestSchema.safeParse(normalizedCandidate);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu đồng bộ đơn hàng sàn TMĐT không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/internal/orders/mirror-external`,
      req,
      body: parsed.data,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      this.mentionableOrdersCache.clear();
      this.externalSnapshotCardCache.clear();
      const upstreamData = extractDataObject(upstream.body);
      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_MIRROR_EXTERNAL_ORDER',
        resourceType: 'order',
        resourceId:
          (typeof upstreamData?.orderId === 'string' && upstreamData.orderId) ||
          parsed.data.externalOrderSn,
        afterJsonb: {
          orderChannel: parsed.data.orderChannel,
          externalOrderSn: parsed.data.externalOrderSn,
          orderCode: upstreamData?.orderCode ?? null,
          wasCreated: upstreamData?.wasCreated ?? null,
          status: upstreamData?.status ?? parsed.data.status,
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

  @Get('chat/sessions/:sessionId/mentionable-orders')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatSessionMentionableOrders(
    @Param('sessionId') sessionId: string,
    @Query('q') query: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleGetMentionableOrders(this.getDossierContext(), sessionId, query, req, res, user);
  }

  @Get('chatbot/sessions/:sessionId/mentionable-orders')
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async getChatbotSessionMentionableOrdersAlias(
    @Param('sessionId') sessionId: string,
    @Query('q') query: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleGetMentionableOrders(this.getDossierContext(), sessionId, query, req, res, user);
  }

  @Post('chat/sessions/:id/bind-order')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.CHATBOT_SESSION_HANDOVER, Permission.CHATBOT_SESSION_READ)
  async bindChatSessionOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleBindOrderToSession(this.getDossierContext(), id, body, req, res, user);
  }

  @Post('chatbot/sessions/:id/bind-order')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.CHATBOT_SESSION_HANDOVER, Permission.CHATBOT_SESSION_READ)
  async bindChatbotSessionOrder(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleBindOrderToSession(this.getDossierContext(), id, body, req, res, user);
  }

  @Post('chat/sessions/:sessionId/whisper-ai')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async invokeChatSessionWhisperAi(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleInvokeWhisperAiAssist(this.getDossierContext(), sessionId, body, req, res, user);
  }

  @Post('chatbot/sessions/:sessionId/whisper-ai')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_READ)
  async invokeChatbotSessionWhisperAiAlias(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await handleInvokeWhisperAiAssist(this.getDossierContext(), sessionId, body, req, res, user);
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

  @Post('chat/sessions/:id/reply')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async replyToChatSessionAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.replyToSession(id, body, req, res, user);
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

    const content = (parsed.data.content ?? parsed.data.message ?? '').trim();
    if (isInternalWhisperCommandText(content)) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Nội dung bắt đầu bằng lệnh gọi trợ lý nội bộ (@TryVibe AI / @AI / @troly) không thể gửi trực tiếp sang khách hàng. Vui lòng dùng chế độ Hỏi TryVibe AI nội bộ (POST /whisper-ai).',
          {
            reason: 'INTERNAL_WHISPER_MISROUTE_BLOCKED',
            suggestedEndpoint: `/api/v1/admin/chat/sessions/${encodeURIComponent(trimmedId)}/whisper-ai`,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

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

    let outboundDeliverySummary: Record<string, unknown> | null = null;

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const sessionObj = asRecord(dataObj?.session);
      const createdMessage = asRecord(dataObj?.message) ?? dataObj;

      const rawSourcePlatform =
        (typeof sessionObj?.sourcePlatform === 'string' && sessionObj.sourcePlatform.trim()) ||
        (typeof sessionObj?.source_platform === 'string' && sessionObj.source_platform.trim()) ||
        (typeof dataObj?.sourcePlatform === 'string' && dataObj.sourcePlatform.trim()) ||
        null;
      const resolvedPlatform = rawSourcePlatform
        ? normalizeOmnichannelPlatform(rawSourcePlatform, OmnichannelPlatform.WEB_STOREFRONT)
        : OmnichannelPlatform.WEB_STOREFRONT;
      const messageVisibility =
        typeof createdMessage?.visibility === 'string' && createdMessage.visibility.trim()
          ? createdMessage.visibility.trim().toUpperCase()
          : ChatMessageVisibility.PUBLIC;

      if (
        (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(resolvedPlatform) &&
        messageVisibility === ChatMessageVisibility.PUBLIC
      ) {
        const externalThreadId =
          (typeof sessionObj?.externalThreadId === 'string' &&
            sessionObj.externalThreadId.trim()) ||
          (typeof sessionObj?.external_thread_id === 'string' &&
            sessionObj.external_thread_id.trim()) ||
          (typeof dataObj?.externalThreadId === 'string' &&
            dataObj.externalThreadId.trim()) ||
          `omni-thread-${trimmedId}`;
        const replyWindowExpiresAt =
          (typeof sessionObj?.replyWindowExpiresAt === 'string' &&
            sessionObj.replyWindowExpiresAt.trim()) ||
          (typeof sessionObj?.reply_window_expires_at === 'string' &&
            sessionObj.reply_window_expires_at.trim()) ||
          (typeof dataObj?.replyWindowExpiresAt === 'string' &&
            dataObj.replyWindowExpiresAt.trim()) ||
          null;
        const messageId =
          typeof createdMessage?.id === 'string' && createdMessage.id.trim()
            ? createdMessage.id.trim()
            : null;

        if (this.outboundDelivery) {
          const knownSandbox = this.liveConnectors
            ? await this.liveConnectors.isKnownSandboxThread(
                resolvedPlatform,
                externalThreadId,
              )
            : false;
          const isSandboxSimulation =
            sessionObj?.isSandboxSimulation === true ||
            sessionObj?.is_sandbox_simulation === true ||
            dataObj?.isSandboxSimulation === true ||
            SANDBOX_SIMULATION_THREAD_RE.test(externalThreadId) ||
            knownSandbox;

          const outcome: DeliverOutboundReplyOutcome =
            await this.outboundDelivery.deliverReply({
              sessionId: trimmedId,
              messageId,
              platform: resolvedPlatform,
              externalThreadId,
              text: content,
              visibility: ChatMessageVisibility.PUBLIC,
              replyWindowExpiresAt,
              isSandboxSimulation,
              correlationId,
            });
          outboundDeliverySummary = {
            status: outcome.status,
            delivered: outcome.delivered,
            platform: resolvedPlatform,
            externalThreadId,
            formattedText: outcome.formatted.formattedText,
            policySanitized: outcome.formatted.policySanitized,
            removedUrlCount: outcome.formatted.removedUrlCount,
            removedPhoneCount: outcome.formatted.removedPhoneCount,
            policyViolationsStripped: outcome.formatted.policyViolationsStripped,
            windowExpiredRequiresTemplate: outcome.formatted.windowExpiredRequiresTemplate,
            remainingWindowSeconds: outcome.formatted.remainingWindowSeconds,
            attemptCount: outcome.attemptCount,
            providerMessageId: outcome.providerMessageId,
            lastError: outcome.lastError,
            jobId: outcome.job?.jobId ?? null,
          };
        } else {
          const formatted = formatOutboundReplyForPlatform({
            platform: resolvedPlatform,
            text: content,
            visibility: ChatMessageVisibility.PUBLIC,
            replyWindowExpiresAt,
            storefrontBaseUrl: this.config.storefrontUrl,
          });
          outboundDeliverySummary = {
            status: formatted.deliveryStatus,
            delivered:
              formatted.allowedToDeliver &&
              formatted.deliveryStatus === OutboundDeliveryStatus.DELIVERED,
            platform: resolvedPlatform,
            externalThreadId,
            formattedText: formatted.formattedText,
            policySanitized: formatted.policySanitized,
            removedUrlCount: formatted.removedUrlCount,
            removedPhoneCount: formatted.removedPhoneCount,
            policyViolationsStripped: formatted.policyViolationsStripped,
            windowExpiredRequiresTemplate: formatted.windowExpiredRequiresTemplate,
            remainingWindowSeconds: formatted.remainingWindowSeconds,
            attemptCount: formatted.allowedToDeliver ? 1 : 0,
            providerMessageId: null,
            lastError: formatted.blockReason,
            jobId: null,
          };
        }
      }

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
            ...(rawSourcePlatform ? { sourcePlatform: resolvedPlatform } : {}),
            ...(outboundDeliverySummary
              ? {
                  outboundDeliveryStatus: outboundDeliverySummary.status,
                  policyViolationsStripped:
                    outboundDeliverySummary.policyViolationsStripped,
                }
              : {}),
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
            ...(outboundDeliverySummary
              ? { outboundDelivery: outboundDeliverySummary }
              : {}),
            timestamp: new Date().toISOString(),
          },
          dataObj,
          true,
        ),
        ...(messageVisibility === ChatMessageVisibility.PUBLIC &&
        !isWhisperOrInternalCskhMessage(content, messageVisibility)
          ? [
              resolveAndDispatchCskhSupportEmailNonFatal(
                { config: this.config, proxy: this.proxy, redis: this.redis },
                {
                  sessionId: trimmedId,
                  correlationId,
                  eventType: 'AGENT_REPLIED',
                  visibility: messageVisibility,
                  agentName:
                    (typeof createdMessage?.senderName === 'string' &&
                      createdMessage.senderName.trim()) ||
                    user.email,
                  messagePreview: content.slice(0, 280),
                  sessionPayload: upstream.body,
                },
              ).then(() => undefined),
            ]
          : []),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const redacted = redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles);
      if (!outboundDeliverySummary) {
        return redacted;
      }
      const root = asRecord(redacted);
      if (!root) {
        return redacted;
      }
      const innerData = asRecord(root.data);
      if (innerData) {
        return {
          ...root,
          data: {
            ...innerData,
            outboundDelivery: outboundDeliverySummary,
          },
        };
      }
      return {
        ...root,
        outboundDelivery: outboundDeliverySummary,
      };
    });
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

  @Post('chat/sessions/:sessionId/mark-read')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async markChatSessionRead(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleMarkSessionRead(sessionId, req, res, user);
  }

  @Post('chatbot/sessions/:sessionId/mark-read')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async markChatbotSessionRead(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleMarkSessionRead(sessionId, req, res, user);
  }

  private async handleMarkSessionRead(
    sessionId: string,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    this.assertPermission(user, Permission.CHATBOT_SESSION_HANDOVER, correlationId);

    const trimmedId = sessionId.trim();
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

    const actorRole = user.roles.includes(Role.SUPER_ADMIN)
      ? ChatResolvedByRole.SUPER_ADMIN
      : ChatResolvedByRole.ORDER_STAFF;
    const orderStaffOnly = isOrderStaffStorefrontOnly(user);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/mark-read`,
      req,
      body: {
        actorId: user.sub,
        actorEmail: user.email,
        actorRole,
        actorRoles: user.roles,
        ...(orderStaffOnly ? { allowedChannels: [ChatChannel.STOREFRONT] } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const sessionObj = asRecord(dataObj?.session);
      const tabCounts = asRecord(dataObj?.tabCounts);
      const nowIso = new Date().toISOString();
      await this.emitChatFallbackIfNeeded(
        trimmedId,
        CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
        {
          channel: extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT,
          ...(typeof sessionObj?.sessionCode === 'string'
            ? { sessionCode: sessionObj.sessionCode }
            : {}),
          ...(typeof sessionObj?.status === 'string' ? { status: sessionObj.status } : {}),
          unreadStaffCount:
            typeof sessionObj?.unreadStaffCount === 'number'
              ? Math.max(0, Math.floor(sessionObj.unreadStaffCount))
              : 0,
          awaitingStaffReply: Boolean(sessionObj?.awaitingStaffReply ?? false),
          lastCustomerMessageAt:
            typeof sessionObj?.lastCustomerMessageAt === 'string'
              ? sessionObj.lastCustomerMessageAt
              : null,
          lastStaffReadAt:
            typeof sessionObj?.lastStaffReadAt === 'string'
              ? sessionObj.lastStaffReadAt
              : nowIso,
          lastMessagePreview:
            typeof sessionObj?.lastMessagePreview === 'string'
              ? sessionObj.lastMessagePreview
              : null,
          ...(tabCounts ? { tabCounts } : {}),
          timestamp: nowIso,
        },
        dataObj,
        true,
        false,
      );
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactSessionResponse(payload, user.roles),
    );
  }

  @Post('chat/sessions/:sessionId/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async resolveChatSession(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleResolveOrCloseSession(sessionId, body, req, res, user);
  }

  @Post('chatbot/sessions/:id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_HANDOVER)
  async resolveChatbotSession(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleResolveOrCloseSession(id, body, req, res, user);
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
    await this.handleResolveOrCloseSession(id, body, req, res, user);
  }

  private async handleResolveOrCloseSession(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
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

    const bodyObj = asRecord(body) ?? {};
    const parsedResolve = ResolveChatSessionRequestSchema.safeParse({
      ...(bodyObj.reason !== undefined ? { reason: bodyObj.reason } : {}),
    });
    if (!parsedResolve.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Lý do hoàn tất phiên Chatbot không hợp lệ (tối đa 500 ký tự).',
          { issues: parsedResolve.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.assertSessionChannelPermittedForMutation(trimmedId, user, req, correlationId);

    const reason =
      parsedResolve.data.reason && parsedResolve.data.reason.length > 0
        ? parsedResolve.data.reason
        : undefined;
    const resolvedByRole = user.roles.includes(Role.SUPER_ADMIN)
      ? ChatResolvedByRole.SUPER_ADMIN
      : ChatResolvedByRole.ORDER_STAFF;
    const orderStaffOnly = isOrderStaffStorefrontOnly(user);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedId)}/resolve`,
      req,
      body: {
        ...(reason ? { reason } : {}),
        ...(typeof bodyObj.forceClose === 'boolean' ? { forceClose: bodyObj.forceClose } : {}),
        actorId: user.sub,
        agentId: user.sub,
        actorEmail: user.email,
        actorRole: resolvedByRole,
        resolvedByRole,
        actorRoles: user.roles,
        ...(orderStaffOnly ? { allowedChannels: [ChatChannel.STOREFRONT] } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalAdminHeaders(user, req),
    });

    if (upstream.ok) {
      const dataObj = extractDataObject(upstream.body);
      const sessionObj = asRecord(dataObj?.session);
      const tabCounts = asRecord(dataObj?.tabCounts);
      const nowIso = new Date().toISOString();
      const effectiveChannel = extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT;
      const resolvedAt =
        (typeof dataObj?.resolvedAt === 'string' && dataObj.resolvedAt) ||
        (typeof sessionObj?.resolvedAt === 'string' && sessionObj.resolvedAt) ||
        (typeof sessionObj?.closedAt === 'string' && sessionObj.closedAt) ||
        nowIso;
      const effectiveResolvedByUserId =
        (typeof dataObj?.resolvedByUserId === 'string' && dataObj.resolvedByUserId) ||
        (typeof sessionObj?.resolvedByUserId === 'string' && sessionObj.resolvedByUserId) ||
        user.sub;
      const effectiveResolvedByRole =
        (typeof dataObj?.resolvedByRole === 'string' && dataObj.resolvedByRole) ||
        (typeof sessionObj?.resolvedByRole === 'string' && sessionObj.resolvedByRole) ||
        resolvedByRole;
      const sessionCode =
        typeof sessionObj?.sessionCode === 'string' ? sessionObj.sessionCode : undefined;

      await Promise.all([
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'CHATBOT_SESSION_RESOLVED',
          resourceType: 'chat_session',
          resourceId: trimmedId,
          afterJsonb: {
            status: ChatSessionStatus.RESOLVED,
            resolvedAt,
            resolvedByUserId: effectiveResolvedByUserId,
            resolvedByRole: effectiveResolvedByRole,
            unreadStaffCount: 0,
            awaitingStaffReply: false,
            ...(reason ? { reason } : {}),
          },
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
        }),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
          {
            ...(sessionCode ? { sessionCode } : {}),
            channel: effectiveChannel,
            status: ChatSessionStatus.RESOLVED,
            resolvedAt,
            closedAt: resolvedAt,
            resolvedByUserId: effectiveResolvedByUserId,
            resolvedByRole: effectiveResolvedByRole,
            unreadStaffCount: 0,
            awaitingStaffReply: false,
            hasPendingManualReconciliation: false,
            ...(reason ? { reason } : {}),
            ...(tabCounts ? { tabCounts } : {}),
            timestamp: nowIso,
          },
          dataObj,
          true,
          false,
        ),
        this.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.SESSION_CLOSED,
          {
            ...(sessionCode ? { sessionCode } : {}),
            channel: effectiveChannel,
            status: ChatSessionStatus.RESOLVED,
            closedBy: user.sub,
            ...(reason ? { reason } : {}),
            timestamp: nowIso,
          },
          dataObj,
          true,
          true,
        ),
        resolveAndDispatchCskhSupportEmailNonFatal(
          { config: this.config, proxy: this.proxy, redis: this.redis },
          {
            sessionId: trimmedId,
            correlationId,
            eventType: 'SESSION_RESOLVED',
            agentName: user.email,
            messagePreview: reason ? reason.slice(0, 280) : undefined,
            sessionPayload: upstream.body,
          },
        ).then(() => undefined),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactSessionResponse(payload, user.roles),
    );
  }

  // ============================================================================
  // 2B. 1-Tap Compound Compensation Resolution (`execute-compensation`)
  // ============================================================================

  @Post('chat/sessions/:id/execute-compensation')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.ORDER_EDIT)
  async executeChatCompensationAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await executeAdminChatbotCompensation(this.getCompensationContext(), { id, body, req, res, user });
  }

  @Post('chatbot/sessions/:id/execute-compensation')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.ORDER_EDIT)
  async executeCompensation(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await executeAdminChatbotCompensation(this.getCompensationContext(), { id, body, req, res, user });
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

  @Post('chat/sessions/:id/crypto-shred')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async cryptoShredChatSessionAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.cryptoShredSessionPii(id, body, req, res, user);
  }

  @Post('chatbot/sessions/:id/crypto-shred')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.CHATBOT_SESSION_MODERATE)
  async cryptoShredSessionPii(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await executeCryptoShredSessionPii(this.getDossierContext(), id, body, req, res, user);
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

  private assertWhisperAgentAccess(
    user: JwtAccessPayload,
    correlationId: string,
  ): void {
    this.assertPermission(user, Permission.CHATBOT_SESSION_READ, correlationId);
    const allowedRole =
      user.roles.includes(Role.SUPER_ADMIN) || user.roles.includes(Role.ORDER_STAFF);
    if (!allowedRole) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN hoặc ORDER_STAFF (CSKH) mới được phép truy cập gợi ý đơn hàng & tham mưu nội bộ @TryVibe AI.',
          { roles: user.roles, allowedRoles: [Role.SUPER_ADMIN, Role.ORDER_STAFF] },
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

  async cryptoShredChatbotSession(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    await this.cryptoShredSessionPii(id, body, req, res, user);
  }

  private getCompensationContext(): AdminChatbotCompensationContext {
    return {
      config: this.config,
      proxy: this.proxy,
      redis: this.redis,
      audit: this.audit,
      cacheInvalidation: this.cacheInvalidation,
      inFlightCompensations: this.inFlightCompensations,
      userHasPermission,
      buildInternalAdminHeaders: (u, r) => this.buildInternalAdminHeaders(u, r),
      assertSuperAdminWithMfa: (u, cid, msg) => this.assertSuperAdminWithMfa(u, cid, msg),
      emitChatFallbackIfNeeded: (sid, ev, payload, up, notifyQ, toRoom) =>
        this.emitChatFallbackIfNeeded(sid, ev, payload, up, notifyQ, toRoom),
    };
  }

  private getDossierContext(): AdminChatbotDossierContext {
    return {
      config: this.config,
      proxy: this.proxy,
      redis: this.redis,
      audit: this.audit,
      logger: this.logger,
      realtimeGateway: this.realtimeGateway,
      rootRealtimeGateway: this.rootRealtimeGateway,
      mentionableOrdersCache: this.mentionableOrdersCache,
      externalSnapshotCardCache: this.externalSnapshotCardCache,
      fallbackProofAuditDebounce: this.fallbackProofAuditDebounce,
      buildInternalAdminHeaders: (u, r) => this.buildInternalAdminHeaders(u, r),
      assertWhisperAgentAccess: (u, cid) => this.assertWhisperAgentAccess(u, cid),
      assertSuperAdmin: (u, cid, msg) => this.assertSuperAdmin(u, cid, msg),
      assertSuperAdminWithMfa: (u, cid, msg) => this.assertSuperAdminWithMfa(u, cid, msg),
      assertSessionChannelPermittedForMutation: (sid, u, r, cid) =>
        this.assertSessionChannelPermittedForMutation(sid, u, r, cid),
    };
  }

  private redactSessionResponse<T>(payload: T, roles: readonly Role[]): T {
    return projectChatProofAndOrderByRole(payload, roles);
  }

  private async emitChatFallbackIfNeeded(
    sessionId: string,
    event: ChatBroadcastEventName,
    payload: Record<string, unknown>,
    upstreamData: Record<string, unknown> | null,
    notifyAdminQueue: boolean,
    broadcastToSessionRoom?: boolean,
  ): Promise<void> {
    if (upstreamData?.realtimeBroadcasted === true) {
      return;
    }
    const eventData = await recordChatEventForReplay(sessionId, event, payload, {
      notifyAdminQueue,
      ...(broadcastToSessionRoom !== undefined ? { broadcastToSessionRoom } : {}),
      redisOverride: this.redis,
    });
    this.realtimeGateway.emitChatEvent(sessionId, event, eventData, {
      notifyAdminQueue,
      ...(broadcastToSessionRoom !== undefined ? { broadcastToSessionRoom } : {}),
    });
    this.rootRealtimeGateway.emitChatEvent(sessionId, event, eventData, {
      notifyAdminQueue,
      ...(broadcastToSessionRoom !== undefined ? { broadcastToSessionRoom } : {}),
    });
  }
}
