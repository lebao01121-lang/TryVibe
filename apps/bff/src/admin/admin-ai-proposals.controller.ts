import {
  Body,
  Controller,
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
import {
  asRecord,
  AdminAiProposalStatus,
  AdminAiProposalType,
  ApproveAdminAiProposalRequestSchema,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  RejectAdminAiProposalRequestSchema,
  Role,
  type AdminAiProposalType as AdminAiProposalTypeValue,
  type ApproveAdminAiProposalRequest,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  sanitizeMarginGuardResponse,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import { CurrentUser } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';

const PROPOSAL_READ_ELIGIBLE_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.WAREHOUSE_MANAGER,
  Role.CATALOG_AI_OPERATOR,
]);

const PROPOSAL_APPROVAL_ROLES_BY_TYPE: Readonly<
  Record<AdminAiProposalTypeValue, readonly Role[]>
> = {
  [AdminAiProposalType.RESTOCK_PO]: [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER],
  [AdminAiProposalType.STOCK_TRANSFER]: [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER],
  [AdminAiProposalType.PROMOTION_CLEARANCE]: [
    Role.SUPER_ADMIN,
    Role.CATALOG_AI_OPERATOR,
  ],
  [AdminAiProposalType.RMA_REFUND_RESOLUTION]: [Role.SUPER_ADMIN],
  [AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE]: [
    Role.SUPER_ADMIN,
    Role.CATALOG_AI_OPERATOR,
  ],
};


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  if (root.data !== undefined) {
    return asRecord(root.data) ?? root;
  }
  return root;
}

function extractDataList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));
  }
  const root = asRecord(body);
  if (!root) return [];
  const data = root.data !== undefined ? root.data : root;
  if (Array.isArray(data)) {
    return data.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));
  }
  const dataObj = asRecord(data);
  if (dataObj) {
    const candidate = dataObj.items ?? dataObj.proposals ?? dataObj.rows;
    if (Array.isArray(candidate)) {
      return candidate.filter((entry): entry is Record<string, unknown> =>
        Boolean(asRecord(entry)),
      );
    }
  }
  return [];
}

function toFiniteNumber(value: unknown, fallback = Number.NaN): number {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

interface NormalizedAdminProposal {
  proposalId: string;
  proposalCode: string;
  proposalType: AdminAiProposalTypeValue;
  status: string;
  requires2fa: boolean;
  title: string;
  summary: string;
  editableParams: Array<Record<string, unknown>>;
  executionPayload: Record<string, unknown>;
  impactSimulation: Record<string, unknown>;
  raw: Record<string, unknown>;
}

function normalizeProposalRecord(rawInput: Record<string, unknown>): NormalizedAdminProposal {
  const inner = asRecord(rawInput.proposal) ?? rawInput;
  const proposalId = String(inner.proposalId ?? inner.id ?? '').trim();
  const proposalCode = String(
    inner.proposalCode ?? inner.proposal_code ?? proposalId,
  ).trim();
  const rawType = String(
    inner.proposalType ?? inner.proposal_type ?? AdminAiProposalType.RESTOCK_PO,
  )
    .trim()
    .toUpperCase() as AdminAiProposalTypeValue;
  const proposalType: AdminAiProposalTypeValue =
    rawType in PROPOSAL_APPROVAL_ROLES_BY_TYPE
      ? rawType
      : AdminAiProposalType.RESTOCK_PO;
  const status = String(
    inner.status ?? AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
  )
    .trim()
    .toUpperCase();
  const requires2fa =
    proposalType === AdminAiProposalType.STOCK_TRANSFER
      ? true
      : typeof inner.requires2fa === 'boolean'
        ? inner.requires2fa
        : typeof inner.requires_2fa === 'boolean'
          ? inner.requires_2fa
          : proposalType !== AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE;

  const rawEditable =
    inner.editableParams ?? inner.editableFields ?? inner.editable_params_jsonb;
  const editableParams: Array<Record<string, unknown>> = Array.isArray(rawEditable)
    ? rawEditable.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
    : [];

  const executionPayload =
    asRecord(inner.executionPayload) ??
    asRecord(inner.execution_payload_jsonb) ??
    {};
  const impactSimulation =
    asRecord(inner.impactSimulation) ??
    asRecord(inner.impact_simulation_jsonb) ??
    {};

  return {
    proposalId,
    proposalCode: proposalCode || proposalId,
    proposalType,
    status,
    requires2fa,
    title: String(inner.title ?? 'Đề xuất quản trị AI').trim(),
    summary: String(inner.summary ?? '').trim(),
    editableParams,
    executionPayload,
    impactSimulation,
    raw: inner,
  };
}

interface DownstreamExecutionOutcome {
  ok: true;
  executedEntityType: string;
  executedEntityId: string;
  executedEntityCode: string;
  extraResponseFields?: Record<string, unknown>;
  downstreamData: Record<string, unknown> | null;
}

interface DownstreamExecutionFailure {
  ok: false;
  status: number;
  errorCode: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

@Controller(['api/v1/admin/ai-proposals', 'bff/v1/admin/ai-proposals'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminAiProposalsController {
  private readonly inFlightProposals = new Set<string>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional()
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation?: CacheInvalidationService,
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
  ) {}

  private get mcpCopilotBaseUrl(): string {
    return (
      this.config.upstreams?.mcpCopilotUrl ||
      this.config.mcpCopilotUrl ||
      'http://127.0.0.1:4010'
    );
  }

  private resolvePrimaryRole(user: JwtAccessPayload): Role {
    if (user.roles.includes(Role.SUPER_ADMIN)) return Role.SUPER_ADMIN;
    if (user.roles.includes(Role.WAREHOUSE_MANAGER)) return Role.WAREHOUSE_MANAGER;
    if (user.roles.includes(Role.CATALOG_AI_OPERATOR)) return Role.CATALOG_AI_OPERATOR;
    return user.roles[0] ?? Role.CUSTOMER;
  }

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    const primaryRole = this.resolvePrimaryRole(user);
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-role': primaryRole,
      'x-mfa-verified': user.mfaVerified === true ? 'true' : 'false',
    };
  }

  private ensureProposalEligibleCaller(
    user: JwtAccessPayload,
    res: Response,
    correlationId: string,
  ): boolean {
    if (
      user.roles.includes(Role.CUSTOMER) &&
      !user.roles.some((r) => PROPOSAL_READ_ELIGIBLE_ROLES.has(r))
    ) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Khách hàng không được phép truy cập hoặc phê duyệt đề xuất quản trị AI.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }

    const hasEligibleAdminRole = user.roles.some((role) =>
      PROPOSAL_READ_ELIGIBLE_ROLES.has(role),
    );
    if (!hasEligibleAdminRole) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Vai trò hiện tại không có quyền xem hoặc phê duyệt đề xuất quyết định quản trị AI (chỉ cho phép SUPER_ADMIN, WAREHOUSE_MANAGER, CATALOG_AI_OPERATOR).',
          {
            roles: user.roles,
            allowedRoles: Array.from(PROPOSAL_READ_ELIGIBLE_ROLES),
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }
    return true;
  }

  private canCallerActOnProposalType(
    user: JwtAccessPayload,
    proposalType: AdminAiProposalTypeValue,
  ): boolean {
    const allowedRoles = PROPOSAL_APPROVAL_ROLES_BY_TYPE[proposalType] ?? [
      Role.SUPER_ADMIN,
    ];
    return user.roles.some((role) => allowedRoles.includes(role));
  }

  private async fetchProposalFromMcp(
    proposalId: string,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<
    | { found: true; proposal: NormalizedAdminProposal }
    | { found: false; status: number; upstreamBody: unknown }
  > {
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.mcpCopilotBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}`,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalHeaders(user),
    });

    if (!upstream.ok) {
      return {
        found: false,
        status: upstream.status === 404 ? HttpStatus.NOT_FOUND : upstream.status,
        upstreamBody: upstream.body,
      };
    }

    const dataObj = extractDataObject(upstream.body);
    if (!dataObj) {
      return {
        found: false,
        status: HttpStatus.NOT_FOUND,
        upstreamBody: upstream.body,
      };
    }

    const normalized = normalizeProposalRecord(dataObj);
    if (!normalized.proposalId) {
      normalized.proposalId = proposalId;
    }
    return { found: true, proposal: normalized };
  }

  private async verifyInlineStepUpOtp(
    otpCode: string,
    otpMethod: 'TOTP' | 'EMAIL_OTP' | undefined,
    req: Request,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<boolean> {
    const method = otpMethod === 'EMAIL_OTP' ? 'EMAIL_OTP' : 'TOTP';
    const primaryPath =
      method === 'EMAIL_OTP'
        ? '/v1/auth/2fa/email-otp/verify'
        : '/v1/auth/2fa/totp/verify';
    const fallbackPath =
      method === 'EMAIL_OTP'
        ? '/v1/2fa/email-otp/verify'
        : '/v1/2fa/totp/verify';

    const authHeader =
      typeof req.headers?.authorization === 'string'
        ? req.headers.authorization
        : undefined;

    const extraHeaders: Record<string, string | undefined> = {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      ...(authHeader ? { authorization: authHeader } : {}),
    };

    const payload = { code: otpCode.trim(), method };

    let verifyRes: ProxyResponseResult = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}${primaryPath}`,
      req,
      body: payload,
      correlationId,
      timeoutMs: 8_000,
      extraHeaders,
    });

    if (verifyRes.status === 404) {
      verifyRes = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.authCustomerUrl}${fallbackPath}`,
        req,
        body: payload,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders,
      });
    }

    if (!verifyRes.ok) {
      return false;
    }
    const root = asRecord(verifyRes.body);
    if (root && root.success === false) {
      return false;
    }
    const dataObj = extractDataObject(verifyRes.body);
    if (dataObj && dataObj.verified === false) {
      return false;
    }
    return true;
  }

  // ============================================================================
  // 1. GET /api/v1/admin/ai-proposals — List Proposals Scoped by Role + Layer 5
  // ============================================================================

  @Get()
  async listProposals(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureProposalEligibleCaller(user, res, correlationId)) {
      return;
    }

    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.mcpCopilotBaseUrl}/internal/admin/ai-proposals${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(user),
    });

    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        redactBffLayer5Fields(payload, user.roles),
      );
      return;
    }

    const allItems = extractDataList(upstream.body);
    const scopedItems = user.roles.includes(Role.SUPER_ADMIN)
      ? allItems
      : allItems.filter((item) => {
          const norm = normalizeProposalRecord(item);
          return this.canCallerActOnProposalType(user, norm.proposalType);
        });

    const envelope = createApiResponse(
      {
        items: scopedItems,
        total: scopedItems.length,
      },
      { correlationId, service: this.config.serviceName },
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
  }

  // ============================================================================
  // 2. GET /api/v1/admin/ai-proposals/:proposalId — Inspect Single Proposal
  // ============================================================================

  @Get(':proposalId')
  async getProposalById(
    @Param('proposalId') proposalId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureProposalEligibleCaller(user, res, correlationId)) {
      return;
    }

    const trimmedId = (proposalId ?? '').trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đề xuất (proposalId) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const fetched = await this.fetchProposalFromMcp(trimmedId, user, correlationId);
    if (!fetched.found) {
      res.status(fetched.status).json(
        createApiErrorResponse(
          fetched.status === HttpStatus.NOT_FOUND
            ? ErrorCode.NOT_FOUND
            : ErrorCode.DEPENDENCY_UNAVAILABLE,
          `Không tìm thấy đề xuất quản trị AI "${trimmedId}".`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (!this.canCallerActOnProposalType(user, fetched.proposal.proposalType)) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Vai trò hiện tại không thuộc phạm vi quản trị loại đề xuất ${fetched.proposal.proposalType}.`,
          {
            proposalType: fetched.proposal.proposalType,
            allowedRoles:
              PROPOSAL_APPROVAL_ROLES_BY_TYPE[fetched.proposal.proposalType],
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const envelope = createApiResponse(fetched.proposal.raw, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
  }

  // ============================================================================
  // 3. POST /api/v1/admin/ai-proposals/:proposalId/approve — 2FA + RBAC + Execute
  // ============================================================================

  @Post(':proposalId/approve')
  @HttpCode(HttpStatus.OK)
  async approveProposal(
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureProposalEligibleCaller(user, res, correlationId)) {
      return;
    }

    const trimmedId = (proposalId ?? '').trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đề xuất (proposalId) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsedBody = ApproveAdminAiProposalRequestSchema.safeParse(body ?? {});
    if (!parsedBody.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu phê duyệt đề xuất không hợp lệ.',
          { issues: parsedBody.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const lockKey = `lock:bff:ai-proposal:${trimmedId}`;
    if (this.inFlightProposals.has(trimmedId)) {
      res.status(HttpStatus.CONFLICT).json(
        createApiErrorResponse(
          ErrorCode.CONFLICT,
          'Đề xuất này đang được xử lý đồng thời, không thể phê duyệt trùng.',
          { proposalId: trimmedId },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    this.inFlightProposals.add(trimmedId);
    let redisLocked: boolean | null = null;
    try {
      redisLocked =
        typeof this.redis?.setNxWithTtlSafe === 'function'
          ? await this.redis.setNxWithTtlSafe(lockKey, correlationId, 60)
          : null;
      if (redisLocked === false) {
        res.status(HttpStatus.CONFLICT).json(
          createApiErrorResponse(
            ErrorCode.CONFLICT,
            'Đề xuất này đang được xử lý đồng thời trên một tiến trình khác.',
            { proposalId: trimmedId },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      const fetched = await this.fetchProposalFromMcp(trimmedId, user, correlationId);
      if (!fetched.found) {
        res.status(fetched.status).json(
          createApiErrorResponse(
            fetched.status === HttpStatus.NOT_FOUND
              ? ErrorCode.NOT_FOUND
              : ErrorCode.DEPENDENCY_UNAVAILABLE,
            `Không tìm thấy đề xuất quản trị AI "${trimmedId}".`,
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      const { proposal } = fetched;

      // 1. Strict RBAC per proposalType
      if (!this.canCallerActOnProposalType(user, proposal.proposalType)) {
        res.status(HttpStatus.FORBIDDEN).json(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            `Vai trò hiện tại không có quyền phê duyệt đề xuất ${proposal.proposalType}.`,
            {
              proposalType: proposal.proposalType,
              roles: user.roles,
              allowedRoles: PROPOSAL_APPROVAL_ROLES_BY_TYPE[proposal.proposalType],
            },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      // 2. Idempotency / Double-Approval Guard -> 409 Conflict
      if (proposal.status !== AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
        res.status(HttpStatus.CONFLICT).json(
          createApiErrorResponse(
            ErrorCode.CONFLICT,
            'Đề xuất này đã được xử lý trước đó, không thể phê duyệt trùng.',
            {
              proposalId: trimmedId,
              currentStatus: proposal.status,
            },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      // 3. Mandatory 2FA Verification when proposal.requires2fa === true
      let mfaSatisfied = user.mfaVerified === true;
      if (proposal.requires2fa && !mfaSatisfied) {
        const otpCode = parsedBody.data.otpCode;
        if (!otpCode) {
          res.status(HttpStatus.FORBIDDEN).json(
            createApiErrorResponse(
              ErrorCode.MFA_REQUIRED,
              'Phê duyệt đề xuất quản trị này yêu cầu xác thực 2 lớp (2FA). Vui lòng nhập mã xác thực 6 số.',
              {
                proposalId: trimmedId,
                proposalType: proposal.proposalType,
                requires2fa: true,
              },
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }

        const otpVerified = await this.verifyInlineStepUpOtp(
          otpCode,
          parsedBody.data.otpMethod,
          req,
          user,
          correlationId,
        );
        if (!otpVerified) {
          res.status(HttpStatus.FORBIDDEN).json(
            createApiErrorResponse(
              ErrorCode.MFA_REQUIRED,
              'Mã xác thực 2FA (TOTP / Email OTP) không hợp lệ hoặc đã hết hạn.',
              {
                proposalId: trimmedId,
                proposalType: proposal.proposalType,
                requires2fa: true,
              },
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }
        mfaSatisfied = true;
      }

      const effectiveUser: JwtAccessPayload =
        mfaSatisfied && user.mfaVerified !== true
          ? { ...user, mfaVerified: true }
          : user;

      // 4. Merge editedParams & Validate Business Constraints (Margin Guard / Quantities)
      const mergeCheck = this.mergeAndValidateExecutionPayload(
        proposal,
        parsedBody.data,
      );
      if (!mergeCheck.ok) {
        const errResp = createApiErrorResponse(
          mergeCheck.errorCode,
          mergeCheck.message,
          mergeCheck.details,
          { correlationId, service: this.config.serviceName },
        );
        res
          .status(mergeCheck.status)
          .json(
            proposal.proposalType === AdminAiProposalType.PROMOTION_CLEARANCE
              ? sanitizeMarginGuardResponse(errResp, user.roles)
              : redactBffLayer5Fields(errResp, user.roles),
          );
        return;
      }

      // 5. Execute Real Downstream Transactional Write via HttpProxyService
      const execution = await this.executeDownstreamMutation(
        proposal,
        mergeCheck.mergedPayload,
        parsedBody.data,
        req,
        effectiveUser,
        correlationId,
      );

      if (!execution.ok) {
        const errResp = createApiErrorResponse(
          execution.errorCode,
          execution.message,
          execution.details,
          { correlationId, service: this.config.serviceName },
        );
        res
          .status(execution.status)
          .json(
            proposal.proposalType === AdminAiProposalType.PROMOTION_CLEARANCE
              ? sanitizeMarginGuardResponse(errResp, user.roles)
              : redactBffLayer5Fields(errResp, user.roles),
          );
        return;
      }

      const approvedAt = new Date().toISOString();
      const approvedByRole = this.resolvePrimaryRole(user);

      // 6. Mandatory Audit Log Recording
      const auditLogId = await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'ADMIN_AI_PROPOSAL_APPROVED',
        resourceType: 'admin_ai_proposal',
        resourceId: trimmedId,
        beforeJsonb: proposal.raw,
        afterJsonb: {
          proposalId: trimmedId,
          proposalCode: proposal.proposalCode,
          proposalType: proposal.proposalType,
          status: AdminAiProposalStatus.APPROVED_EXECUTED,
          approvedByUserId: user.sub,
          approvedByRole,
          approvedAt,
          editedParams: parsedBody.data.editedParams ?? null,
          executedEntityType: execution.executedEntityType,
          executedEntityId: execution.executedEntityId,
          executedEntityCode: execution.executedEntityCode,
          downstreamData: execution.downstreamData,
        },
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
      });

      // 7. Lock Proposal Status to APPROVED_EXECUTED in mcp-copilot (:4010)
      const lockRes = await this.proxy.request({
        method: 'PATCH',
        url: `${this.mcpCopilotBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(trimmedId)}/status`,
        body: {
          status: AdminAiProposalStatus.APPROVED_EXECUTED,
          approvedByUserId: user.sub,
          approvedByRole,
          approvedAt,
          executedEntityType: execution.executedEntityType,
          executedEntityId: execution.executedEntityId,
          executedEntityCode: execution.executedEntityCode,
          auditLogId,
          ...(parsedBody.data.editedParams
            ? { editedParams: parsedBody.data.editedParams }
            : {}),
          ...(parsedBody.data.note ? { note: parsedBody.data.note } : {}),
        },
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: this.buildInternalHeaders(effectiveUser),
      });

      if (lockRes.status === HttpStatus.CONFLICT) {
        res.status(HttpStatus.CONFLICT).json(
          createApiErrorResponse(
            ErrorCode.CONFLICT,
            'Đề xuất này đã được xử lý trước đó, không thể phê duyệt trùng.',
            { proposalId: trimmedId },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      const lockedData = lockRes.ok ? extractDataObject(lockRes.body) : null;
      const responseData: Record<string, unknown> = {
        ...proposal.raw,
        ...(lockedData ?? {}),
        proposalId: trimmedId,
        proposalCode: proposal.proposalCode,
        proposalType: proposal.proposalType,
        status: AdminAiProposalStatus.APPROVED_EXECUTED,
        approvedByUserId: user.sub,
        approvedByRole,
        approvedAt,
        executedEntityType: execution.executedEntityType,
        executedEntityId: execution.executedEntityId,
        executedEntityCode: execution.executedEntityCode,
        auditLogId,
        ...(parsedBody.data.editedParams
          ? { editedParams: parsedBody.data.editedParams }
          : {}),
        ...(execution.extraResponseFields ?? {}),
        executionResult: execution.downstreamData,
      };

      const envelope = createApiResponse(responseData, {
        correlationId,
        service: this.config.serviceName,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
    } finally {
      this.inFlightProposals.delete(trimmedId);
      if (redisLocked === true && typeof this.redis?.delSafe === 'function') {
        await this.redis.delSafe(lockKey);
      }
    }
  }

  // ============================================================================
  // 4. POST /api/v1/admin/ai-proposals/:proposalId/reject — Audit + Zero Mutation
  // ============================================================================

  @Post(':proposalId/reject')
  @HttpCode(HttpStatus.OK)
  async rejectProposal(
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureProposalEligibleCaller(user, res, correlationId)) {
      return;
    }

    const trimmedId = (proposalId ?? '').trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đề xuất (proposalId) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsedBody = RejectAdminAiProposalRequestSchema.safeParse(body ?? {});
    if (!parsedBody.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu từ chối đề xuất không hợp lệ.',
          { issues: parsedBody.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const fetched = await this.fetchProposalFromMcp(trimmedId, user, correlationId);
    if (!fetched.found) {
      res.status(fetched.status).json(
        createApiErrorResponse(
          fetched.status === HttpStatus.NOT_FOUND
            ? ErrorCode.NOT_FOUND
            : ErrorCode.DEPENDENCY_UNAVAILABLE,
          `Không tìm thấy đề xuất quản trị AI "${trimmedId}".`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { proposal } = fetched;

    if (!this.canCallerActOnProposalType(user, proposal.proposalType)) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Vai trò hiện tại không có quyền từ chối đề xuất ${proposal.proposalType}.`,
          {
            proposalType: proposal.proposalType,
            roles: user.roles,
            allowedRoles: PROPOSAL_APPROVAL_ROLES_BY_TYPE[proposal.proposalType],
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (proposal.status !== AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
      res.status(HttpStatus.CONFLICT).json(
        createApiErrorResponse(
          ErrorCode.CONFLICT,
          'Đề xuất này đã được xử lý trước đó, không thể thao tác lại.',
          {
            proposalId: trimmedId,
            currentStatus: proposal.status,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // ZERO downstream transactional mutation — record audit & close proposal on :4010
    const rejectedAt = new Date().toISOString();
    const rejectionReason =
      parsedBody.data.reason?.trim() || 'Quản trị viên từ chối đề xuất.';

    const auditLogId = await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'ADMIN_AI_PROPOSAL_REJECTED',
      resourceType: 'admin_ai_proposal',
      resourceId: trimmedId,
      beforeJsonb: proposal.raw,
      afterJsonb: {
        proposalId: trimmedId,
        proposalCode: proposal.proposalCode,
        proposalType: proposal.proposalType,
        status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
        rejectedByUserId: user.sub,
        rejectedAt,
        rejectionReason,
      },
      correlationId,
      ipAddress: this.proxy.extractClientIp(req),
    });

    const lockRes = await this.proxy.request({
      method: 'PATCH',
      url: `${this.mcpCopilotBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(trimmedId)}/status`,
      body: {
        status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
        rejectedByUserId: user.sub,
        rejectedByRole: this.resolvePrimaryRole(user),
        rejectedAt,
        rejectionReason,
        auditLogId,
      },
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalHeaders(user),
    });

    if (lockRes.status === HttpStatus.CONFLICT) {
      res.status(HttpStatus.CONFLICT).json(
        createApiErrorResponse(
          ErrorCode.CONFLICT,
          'Đề xuất này đã được xử lý trước đó, không thể thao tác lại.',
          { proposalId: trimmedId },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const lockedData = lockRes.ok ? extractDataObject(lockRes.body) : null;
    const responseData: Record<string, unknown> = {
      ...proposal.raw,
      ...(lockedData ?? {}),
      proposalId: trimmedId,
      proposalCode: proposal.proposalCode,
      proposalType: proposal.proposalType,
      status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
      rejectedByUserId: user.sub,
      rejectedAt,
      rejectionReason,
      auditLogId,
    };

    const envelope = createApiResponse(responseData, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
  }

  // ============================================================================
  // Validation & Downstream Execution Engine
  // ============================================================================

  private mergeAndValidateExecutionPayload(
    proposal: NormalizedAdminProposal,
    approveInput: ApproveAdminAiProposalRequest,
  ):
    | { ok: true; mergedPayload: Record<string, unknown> }
    | DownstreamExecutionFailure {
    const edited = asRecord(approveInput.editedParams) ?? {};
    const merged: Record<string, unknown> = {
      ...proposal.executionPayload,
      ...edited,
    };

    if (proposal.proposalType === AdminAiProposalType.PROMOTION_CLEARANCE) {
      const minMarginGuardPct = Math.max(
        5,
        toFiniteNumber(
          merged.minMarginGuardPct ?? proposal.executionPayload.minMarginGuardPct,
          15,
        ),
      );

      const rawDiscount =
        edited.discountPercent ??
        edited.discountValue ??
        merged.discountPercent ??
        merged.discountValue ??
        15;
      const discountPercent = toFiniteNumber(rawDiscount, Number.NaN);

      if (!Number.isFinite(discountPercent) || discountPercent <= 0) {
        return {
          ok: false,
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errorCode: ErrorCode.VALIDATION_ERROR,
          message: 'Mức giảm giá (discountPercent) phải lớn hơn 0%.',
          details: { minMarginGuardPct },
        };
      }

      // Compute safe discount ceiling from explicit max, editable field max, and SKU price vs WAC
      let maxSafeDiscountPct = 100 - minMarginGuardPct;
      const explicitMax = toFiniteNumber(
        proposal.executionPayload.maxSafeDiscountPct ??
          proposal.executionPayload.maxAllowedDiscountPct,
        Number.NaN,
      );
      if (Number.isFinite(explicitMax) && explicitMax > 0) {
        maxSafeDiscountPct = Math.min(maxSafeDiscountPct, explicitMax);
      }

      const discountField = proposal.editableParams.find(
        (f) => f.key === 'discountPercent' || f.key === 'discountValue',
      );
      const fieldMax = toFiniteNumber(discountField?.max, Number.NaN);
      if (Number.isFinite(fieldMax) && fieldMax > 0) {
        maxSafeDiscountPct = Math.min(maxSafeDiscountPct, fieldMax);
      }

      // Price/Cost based Margin Guard: (netRev - cost) / netRev >= minMarginGuardPct / 100
      const candidateItems = Array.isArray(merged.items)
        ? (merged.items as unknown[])
        : Array.isArray(merged.skus)
          ? (merged.skus as unknown[])
          : [merged];

      let grossRev = 0;
      let totalCost = 0;
      for (const rawItem of candidateItems) {
        const it = asRecord(rawItem);
        if (!it) continue;
        const qty = Math.max(
          1,
          Math.round(toFiniteNumber(it.qty ?? it.quantity ?? it.availableQty, 1)),
        );
        const price = toFiniteNumber(
          it.unitPriceVnd ?? it.retailPriceVnd ?? it.salePriceVnd ?? it.priceVnd,
          Number.NaN,
        );
        const cost = toFiniteNumber(
          it.unitCostVnd ?? it.weightedAvgCostVnd ?? it.wacVnd ?? it.costPriceVnd,
          Number.NaN,
        );
        if (Number.isFinite(price) && price > 0 && Number.isFinite(cost) && cost > 0) {
          grossRev += qty * price;
          totalCost += qty * cost;
        }
      }

      if (grossRev > 0 && totalCost > 0) {
        const marginRetentionRatio = 1 - minMarginGuardPct / 100;
        const costDerivedCeiling =
          marginRetentionRatio > 0
            ? Number(
                Math.max(
                  0,
                  (1 - totalCost / (grossRev * marginRetentionRatio)) * 100,
                ).toFixed(2),
              )
            : 0;
        maxSafeDiscountPct = Math.min(maxSafeDiscountPct, costDerivedCeiling);
      } else {
        maxSafeDiscountPct = Math.min(maxSafeDiscountPct, 70);
      }

      maxSafeDiscountPct = Number(maxSafeDiscountPct.toFixed(2));

      if (discountPercent > maxSafeDiscountPct + 1e-6) {
        return {
          ok: false,
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          errorCode: ErrorCode.VALIDATION_ERROR,
          message: `Mức giảm giá ${discountPercent}% vượt trần bảo vệ biên lợi nhuận tối thiểu (Margin Guard >= ${minMarginGuardPct}%). Mức giảm tối đa an toàn là ${maxSafeDiscountPct}%.`,
          details: {
            marginGuardPassed: false,
            code: 'MARGIN_GUARD_BLOCKED',
            minMarginGuardPct,
            maxSafeDiscountPct,
            requestedDiscountPercent: discountPercent,
          },
        };
      }

      merged.discountPercent = discountPercent;
      merged.discountValue = discountPercent;
      merged.minMarginGuardPct = minMarginGuardPct;
    }

    if (
      proposal.proposalType === AdminAiProposalType.RESTOCK_PO ||
      proposal.proposalType === AdminAiProposalType.STOCK_TRANSFER
    ) {
      const editedQtyRaw =
        edited.quantity ??
        edited.orderedQty ??
        edited.requestedQty ??
        edited.transferQty;
      if (editedQtyRaw !== undefined) {
        const qty = Math.round(toFiniteNumber(editedQtyRaw, Number.NaN));
        if (!Number.isFinite(qty) || qty < 1) {
          return {
            ok: false,
            status: HttpStatus.UNPROCESSABLE_ENTITY,
            errorCode: ErrorCode.VALIDATION_ERROR,
            message: 'Số lượng đặt hàng / chuyển kho phải là số nguyên >= 1.',
            details: { requestedQuantity: editedQtyRaw },
          };
        }
        merged.quantity = qty;
        merged.orderedQty = qty;
        merged.requestedQty = qty;
        merged.transferQty = qty;
      }

      if (Array.isArray(merged.items)) {
        const rawLines = merged.items as unknown[];
        const overridePrimaryQty =
          editedQtyRaw !== undefined
            ? Math.round(toFiniteNumber(editedQtyRaw, 1))
            : null;
        const nextItems: Record<string, unknown>[] = [];
        for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
          const line = asRecord(rawLines[lineIdx]);
          if (!line) continue;
          const skuCode = String(line.skuCode ?? line.sku ?? line.skuId ?? '').trim();
          const perSkuEdited =
            skuCode && edited[`quantity_${skuCode}`] !== undefined
              ? Math.round(toFiniteNumber(edited[`quantity_${skuCode}`], Number.NaN))
              : null;
          if (perSkuEdited !== null && (!Number.isFinite(perSkuEdited) || perSkuEdited < 1)) {
            return {
              ok: false,
              status: HttpStatus.UNPROCESSABLE_ENTITY,
              errorCode: ErrorCode.VALIDATION_ERROR,
              message: `Số lượng cho SKU ${skuCode} phải >= 1.`,
              details: { skuCode },
            };
          }
          const applyPrimaryOverride =
            overridePrimaryQty !== null && (rawLines.length === 1 || lineIdx === 0);
          const resolvedLineQty =
            perSkuEdited ??
            (applyPrimaryOverride ? overridePrimaryQty : null) ??
            Math.max(
              1,
              Math.round(
                toFiniteNumber(
                  line.orderedQty ??
                    line.requestedQty ??
                    line.transferQty ??
                    line.quantity,
                  1,
                ),
              ),
            );
          nextItems.push({
            ...line,
            quantity: resolvedLineQty,
            orderedQty: resolvedLineQty,
            requestedQty: resolvedLineQty,
            transferQty: resolvedLineQty,
          });
        }
        merged.items = nextItems;
      }
    }

    return { ok: true, mergedPayload: merged };
  }

  private async executeDownstreamMutation(
    proposal: NormalizedAdminProposal,
    mergedPayload: Record<string, unknown>,
    approveInput: ApproveAdminAiProposalRequest,
    req: Request,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<DownstreamExecutionOutcome | DownstreamExecutionFailure> {
    const internalHeaders = this.buildInternalHeaders(user);

    switch (proposal.proposalType) {
      case AdminAiProposalType.RESTOCK_PO: {
        let supplierId =
          typeof mergedPayload.supplierId === 'string' && mergedPayload.supplierId.trim()
            ? mergedPayload.supplierId.trim()
            : '';
        if (!supplierId) {
          const supRes = await this.proxy
            .request({
              method: 'GET',
              url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers?limit=1`,
              correlationId,
              timeoutMs: 5_000,
              extraHeaders: internalHeaders,
            })
            .catch(() => null);
          const firstSup = supRes?.ok ? extractDataList(supRes.body)[0] : null;
          supplierId =
            typeof firstSup?.id === 'string' && firstSup.id.trim()
              ? firstSup.id.trim()
              : 'sup-atelier-default';
        }

        const warehouseCode =
          (typeof mergedPayload.warehouseCode === 'string' &&
            mergedPayload.warehouseCode.trim()) ||
          (typeof mergedPayload.warehouseId === 'string' &&
            mergedPayload.warehouseId.trim()) ||
          'WH_HN_CENTRAL';

        const defaultDeliveryDate = new Date(Date.now() + 7 * 86_400_000)
          .toISOString()
          .slice(0, 10);
        const expectedDeliveryDate =
          typeof mergedPayload.expectedDeliveryDate === 'string' &&
          mergedPayload.expectedDeliveryDate.trim()
            ? mergedPayload.expectedDeliveryDate.trim()
            : defaultDeliveryDate;

        const rawItems = Array.isArray(mergedPayload.items)
          ? (mergedPayload.items as unknown[])
          : [];
        const items =
          rawItems.length > 0
            ? rawItems
                .map((entry) => {
                  const rec = asRecord(entry);
                  if (!rec) return null;
                  const skuCode = String(
                    rec.skuCode ?? rec.sku ?? rec.skuId ?? '',
                  ).trim();
                  const skuId = String(rec.skuId ?? skuCode).trim();
                  if (!skuId) return null;
                  const qty = Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(rec.orderedQty ?? rec.quantity, 10),
                    ),
                  );
                  const unitCostVnd = Math.max(
                    0,
                    Math.round(
                      toFiniteNumber(
                        rec.unitCostVnd ?? rec.weightedAvgCostVnd ?? 0,
                        0,
                      ),
                    ),
                  );
                  return {
                    skuId,
                    skuCode: skuCode || skuId,
                    ...(typeof rec.productName === 'string'
                      ? { productName: rec.productName }
                      : {}),
                    orderedQty: qty,
                    quantity: qty,
                    unitCostVnd,
                  };
                })
                .filter((x): x is NonNullable<typeof x> => x !== null)
            : [
                {
                  skuId: String(
                    mergedPayload.skuId ??
                      mergedPayload.skuCode ??
                      (Array.isArray(mergedPayload.skuCodes)
                        ? mergedPayload.skuCodes[0]
                        : 'SKU-RESTOCK-01'),
                  ),
                  skuCode: String(
                    mergedPayload.skuCode ??
                      (Array.isArray(mergedPayload.skuCodes)
                        ? mergedPayload.skuCodes[0]
                        : 'SKU-RESTOCK-01'),
                  ),
                  orderedQty: Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(
                        mergedPayload.orderedQty ?? mergedPayload.quantity,
                        20,
                      ),
                    ),
                  ),
                  quantity: Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(
                        mergedPayload.orderedQty ?? mergedPayload.quantity,
                        20,
                      ),
                    ),
                  ),
                  unitCostVnd: Math.max(
                    0,
                    Math.round(toFiniteNumber(mergedPayload.unitCostVnd, 0)),
                  ),
                },
              ];

        const createRes = await this.proxy.request({
          method: 'POST',
          url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders`,
          req,
          body: {
            supplierId,
            warehouseCode,
            expectedDeliveryDate,
            rationale:
              (typeof mergedPayload.rationale === 'string' &&
                mergedPayload.rationale.trim()) ||
              proposal.summary ||
              proposal.title,
            note: approveInput.note ?? mergedPayload.note ?? proposal.title,
            createdSource: 'ADMIN_HITL_APPROVED',
            items,
          },
          correlationId,
          timeoutMs: 15_000,
          extraHeaders: internalHeaders,
        });

        if (!createRes.ok) {
          return this.mapUpstreamFailure(
            createRes,
            'Không thể khởi tạo Đơn mua hàng (PO) tại dịch vụ Kho.',
          );
        }

        let poObj = extractDataObject(createRes.body) ?? {};
        const poId = String(
          poObj.id ?? poObj.poId ?? poObj.poNumber ?? poObj.poCode ?? proposal.proposalCode,
        ).trim();

        const poStatus = String(poObj.status ?? '').toUpperCase();
        if (poId && (poStatus === 'DRAFT' || poStatus === 'NHAP_AI')) {
          const submitRes = await this.proxy
            .request({
              method: 'POST',
              url: `${this.config.inventoryServiceUrl}/v1/procurement/purchase-orders/${encodeURIComponent(poId)}/submit`,
              body: { approvedByUserId: user.sub },
              correlationId,
              timeoutMs: 10_000,
              extraHeaders: internalHeaders,
            })
            .catch(() => null);
          if (submitRes?.ok) {
            poObj = { ...poObj, ...(extractDataObject(submitRes.body) ?? {}) };
          }
        }

        const poNumber = String(
          poObj.poNumber ?? poObj.poCode ?? poObj.code ?? poId,
        ).trim();

        return {
          ok: true,
          executedEntityType: 'purchase_order',
          executedEntityId: poId,
          executedEntityCode: poNumber,
          extraResponseFields: {
            poId,
            poNumber,
            zaloPdfEndpoint: `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(poId)}/zalo-sheet?format=pdf`,
            zaloPngEndpoint: `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(poId)}/zalo-sheet?format=png`,
          },
          downstreamData: poObj,
        };
      }

      case AdminAiProposalType.STOCK_TRANSFER: {
        const fromWarehouseCode =
          (typeof mergedPayload.fromWarehouseCode === 'string' &&
            mergedPayload.fromWarehouseCode.trim()) ||
          'WH_HN_CENTRAL';
        const toWarehouseCode =
          (typeof mergedPayload.toWarehouseCode === 'string' &&
            mergedPayload.toWarehouseCode.trim()) ||
          'WH_HCM_FLAGSHIP';
        const rawItems = Array.isArray(mergedPayload.items)
          ? (mergedPayload.items as unknown[])
          : [];
        const items =
          rawItems.length > 0
            ? rawItems
                .map((entry) => {
                  const rec = asRecord(entry);
                  if (!rec) return null;
                  const skuCode = String(
                    rec.skuCode ?? rec.sku ?? rec.skuId ?? '',
                  ).trim();
                  if (!skuCode) return null;
                  const qty = Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(
                        rec.requestedQty ?? rec.transferQty ?? rec.quantity,
                        5,
                      ),
                    ),
                  );
                  return {
                    ...(typeof rec.skuId === 'string' ? { skuId: rec.skuId } : {}),
                    sku: skuCode,
                    skuCode,
                    requestedQty: qty,
                    quantity: qty,
                  };
                })
                .filter((x): x is NonNullable<typeof x> => x !== null)
            : [
                {
                  sku: String(
                    mergedPayload.skuCode ??
                      (Array.isArray(mergedPayload.skuCodes)
                        ? mergedPayload.skuCodes[0]
                        : 'SKU-TRANSFER-01'),
                  ),
                  skuCode: String(
                    mergedPayload.skuCode ??
                      (Array.isArray(mergedPayload.skuCodes)
                        ? mergedPayload.skuCodes[0]
                        : 'SKU-TRANSFER-01'),
                  ),
                  requestedQty: Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(
                        mergedPayload.requestedQty ??
                          mergedPayload.transferQty ??
                          mergedPayload.quantity,
                        5,
                      ),
                    ),
                  ),
                  quantity: Math.max(
                    1,
                    Math.round(
                      toFiniteNumber(
                        mergedPayload.requestedQty ??
                          mergedPayload.transferQty ??
                          mergedPayload.quantity,
                        5,
                      ),
                    ),
                  ),
                },
              ];

        const transferBody = {
          fromWarehouseCode,
          toWarehouseCode,
          note:
            approveInput.note ??
            (typeof mergedPayload.rationale === 'string'
              ? mergedPayload.rationale
              : proposal.title),
          status: 'IN_TRANSIT',
          actorId: user.sub,
          actorEmail: user.email,
          items,
        };

        const createRes = await this.proxy.request({
          method: 'POST',
          url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders`,
          req,
          body: transferBody,
          correlationId,
          timeoutMs: 15_000,
          extraHeaders: internalHeaders,
        });

        if (!createRes.ok) {
          return this.mapUpstreamFailure(
            createRes,
            'Không thể tạo phiếu điều chuyển kho tại dịch vụ Kho.',
          );
        }

        let trfObj = extractDataObject(createRes.body) ?? {};
        const transferId = String(
          trfObj.id ?? trfObj.transferId ?? trfObj.transferNumber ?? proposal.proposalCode,
        ).trim();

        const curStatus = String(trfObj.status ?? '').toUpperCase();
        if (transferId && curStatus === 'DRAFT') {
          const appRes = await this.proxy
            .request({
              method: 'POST',
              url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(transferId)}/approve`,
              body: { actorId: user.sub },
              correlationId,
              timeoutMs: 8_000,
              extraHeaders: internalHeaders,
            })
            .catch(() => null);
          if (appRes?.ok) {
            trfObj = { ...trfObj, ...(extractDataObject(appRes.body) ?? {}) };
          }
        }
        if (
          transferId &&
          ['DRAFT', 'APPROVED'].includes(String(trfObj.status ?? '').toUpperCase())
        ) {
          const dispRes = await this.proxy
            .request({
              method: 'POST',
              url: `${this.config.inventoryServiceUrl}/v1/inventory/transfer-orders/${encodeURIComponent(transferId)}/dispatch`,
              body: { actorId: user.sub, note: approveInput.note },
              correlationId,
              timeoutMs: 8_000,
              extraHeaders: internalHeaders,
            })
            .catch(() => null);
          if (dispRes?.ok) {
            trfObj = { ...trfObj, ...(extractDataObject(dispRes.body) ?? {}) };
          }
        }

        const transferCode = String(
          trfObj.transferNumber ?? trfObj.transferRef ?? trfObj.code ?? transferId,
        ).trim();

        return {
          ok: true,
          executedEntityType: 'warehouse_transfer_order',
          executedEntityId: transferId,
          executedEntityCode: transferCode,
          downstreamData: trfObj,
        };
      }

      case AdminAiProposalType.PROMOTION_CLEARANCE: {
        const rawCode = String(
          mergedPayload.code ??
            mergedPayload.promoCode ??
            mergedPayload.promoCodeHint ??
            `CLR${proposal.proposalCode.replace(/[^A-Z0-9]/gi, '').slice(-8)}`,
        )
          .trim()
          .toUpperCase();
        const discountPercent = Math.round(
          toFiniteNumber(
            mergedPayload.discountPercent ?? mergedPayload.discountValue,
            15,
          ),
        );
        const minMarginGuardPct = toFiniteNumber(
          mergedPayload.minMarginGuardPct,
          15,
        );
        const skuCodes = Array.isArray(mergedPayload.skuCodes)
          ? mergedPayload.skuCodes.map((s) => String(s).trim()).filter(Boolean)
          : Array.isArray(mergedPayload.targetSkuCodes)
            ? mergedPayload.targetSkuCodes
                .map((s) => String(s).trim())
                .filter(Boolean)
            : [];

        const nowMs = Date.now();
        const promoBody: Record<string, unknown> = {
          code: rawCode,
          name:
            (typeof mergedPayload.name === 'string' && mergedPayload.name.trim()) ||
            proposal.title,
          description:
            (typeof mergedPayload.description === 'string' &&
              mergedPayload.description.trim()) ||
            proposal.summary,
          promoType:
            typeof mergedPayload.promoType === 'string'
              ? mergedPayload.promoType
              : 'CLEARANCE_ODD_SIZE',
          discountType: 'PERCENTAGE',
          discountValue: discountPercent,
          discountPercent,
          minMarginGuardPct,
          targetSkuCodes: skuCodes,
          applicableSkus: skuCodes,
          usageLimit: Math.max(
            1,
            Math.round(toFiniteNumber(mergedPayload.usageLimit, 200)),
          ),
          perUserLimit: 1,
          status: 'ACTIVE',
          strictBlockOnMarginBreach: true,
          startAt:
            typeof mergedPayload.startAt === 'string'
              ? mergedPayload.startAt
              : new Date(nowMs).toISOString(),
          endAt:
            typeof mergedPayload.endAt === 'string'
              ? mergedPayload.endAt
              : new Date(nowMs + 14 * 86_400_000).toISOString(),
          createdBy: user.sub,
        };

        const createRes = await this.proxy.request({
          method: 'POST',
          url: `${this.config.paymentPromoServiceUrl}/v1/promotions`,
          req,
          body: promoBody,
          correlationId,
          timeoutMs: 15_000,
          extraHeaders: internalHeaders,
        });

        if (!createRes.ok) {
          return this.mapUpstreamFailure(
            createRes,
            'Không thể tạo chương trình khuyến mãi tại dịch vụ Thanh toán & Khuyến mãi.',
          );
        }

        let promoObj = extractDataObject(createRes.body) ?? {};
        const promoId = String(promoObj.id ?? rawCode).trim();
        const promoStatus = String(promoObj.status ?? '').toUpperCase();
        if (
          promoId &&
          ['NHAP_AI', 'DRAFT', 'PENDING_HITL_APPROVAL'].includes(promoStatus)
        ) {
          const activateRes = await this.proxy
            .request({
              method: 'POST',
              url: `${this.config.paymentPromoServiceUrl}/v1/promotions/${encodeURIComponent(promoId)}/approve-draft`,
              body: { approvedBy: user.sub, approvedByEmail: user.email },
              correlationId,
              timeoutMs: 10_000,
              extraHeaders: internalHeaders,
            })
            .catch(() => null);
          if (activateRes?.ok) {
            const actObj = extractDataObject(activateRes.body);
            promoObj = {
              ...promoObj,
              ...(asRecord(actObj?.after) ?? actObj ?? {}),
            };
          }
        }

        if (this.cacheInvalidation) {
          await this.cacheInvalidation
            .invalidatePromotionsAndRevalidate(correlationId)
            .catch(() => null);
        }

        const promoCode = String(promoObj.code ?? rawCode).trim();
        return {
          ok: true,
          executedEntityType: 'promotion',
          executedEntityId: promoId,
          executedEntityCode: promoCode,
          downstreamData: promoObj,
        };
      }

      case AdminAiProposalType.RMA_REFUND_RESOLUTION: {
        const rmaId = String(
          mergedPayload.rmaId ?? mergedPayload.rmaCode ?? '',
        ).trim();
        const orderCode = String(mergedPayload.orderCode ?? '').trim();
        const resolutionMode = String(
          mergedPayload.resolutionMode ?? 'AUTO',
        )
          .trim()
          .toUpperCase();
        const refundAmountVnd = Math.max(
          0,
          Math.round(toFiniteNumber(mergedPayload.refundAmountVnd, 0)),
        );

        let rmaResultObj: Record<string, unknown> | null = null;
        if (rmaId) {
          let rmaRes = await this.proxy.request({
            method: 'POST',
            url: `${this.config.orderRmaServiceUrl}/v1/admin/rma/${encodeURIComponent(rmaId)}/approve`,
            req,
            body: {
              resolutionMode,
              targetSizeCode: mergedPayload.targetSizeCode,
              refundAmountVnd: refundAmountVnd > 0 ? refundAmountVnd : undefined,
              note: approveInput.note ?? mergedPayload.rationale ?? proposal.title,
              approvedBy: user.sub,
            },
            correlationId,
            timeoutMs: 15_000,
            extraHeaders: internalHeaders,
          });
          if (rmaRes.status === 404) {
            rmaRes = await this.proxy.request({
              method: 'POST',
              url: `${this.config.orderRmaServiceUrl}/v1/rma/${encodeURIComponent(rmaId)}/approve`,
              req,
              body: {
                resolutionMode,
                targetSizeCode: mergedPayload.targetSizeCode,
                approvedBy: user.sub,
              },
              correlationId,
              timeoutMs: 15_000,
              extraHeaders: internalHeaders,
            });
          }
          if (!rmaRes.ok && !(orderCode && resolutionMode === 'REFUND_WITH_EINVOICE_ADJ')) {
            return this.mapUpstreamFailure(
              rmaRes,
              `Không thể phê duyệt hồ sơ đổi trả RMA "${rmaId}".`,
            );
          }
          if (rmaRes.ok) {
            rmaResultObj = extractDataObject(rmaRes.body) ?? {};
          }
        }

        let refundResultObj: Record<string, unknown> | null = null;
        if (
          (resolutionMode === 'REFUND_WITH_EINVOICE_ADJ' || !rmaId) &&
          (orderCode || refundAmountVnd > 0)
        ) {
          const refundRes = await this.proxy.request({
            method: 'POST',
            url: `${this.config.paymentPromoServiceUrl}/v1/payments/refunds`,
            req,
            body: {
              orderCode: orderCode || undefined,
              rmaId: rmaId || undefined,
              amountVnd: refundAmountVnd > 0 ? refundAmountVnd : undefined,
              reason:
                approveInput.note ??
                (typeof mergedPayload.rationale === 'string'
                  ? mergedPayload.rationale
                  : proposal.title),
              adjustEinvoice: true,
              einvoiceSeriesSymbol: '1C26TTR',
              actorId: user.sub,
              actorEmail: user.email,
            },
            correlationId,
            timeoutMs: 15_000,
            extraHeaders: internalHeaders,
          });
          if (!refundRes.ok && !rmaResultObj) {
            return this.mapUpstreamFailure(
              refundRes,
              `Không thể thực thi hoàn tiền cho đơn "${orderCode || rmaId}".`,
            );
          }
          if (refundRes.ok) {
            refundResultObj = extractDataObject(refundRes.body) ?? {};
          }
        }

        const primaryObj = refundResultObj ?? rmaResultObj ?? {};
        const entityId = String(
          primaryObj.id ??
            primaryObj.refundTxId ??
            primaryObj.rmaId ??
            (rmaId || orderCode || proposal.proposalCode),
        ).trim();
        const entityCode = String(
          primaryObj.rmaCode ??
            primaryObj.refundCode ??
            (rmaId || orderCode || entityId),
        ).trim();

        return {
          ok: true,
          executedEntityType: refundResultObj ? 'payment_refund' : 'rma_request',
          executedEntityId: entityId,
          executedEntityCode: entityCode,
          downstreamData: {
            ...(rmaResultObj ? { rma: rmaResultObj } : {}),
            ...(refundResultObj ? { refund: refundResultObj } : {}),
          },
        };
      }

      case AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE: {
        const governanceTarget = String(
          mergedPayload.governanceTarget ??
            (mergedPayload.ragRuleContent || mergedPayload.ragRuleTitle
              ? 'RAG_POLICY_RULE'
              : 'SKU_QC_VISIBILITY'),
        )
          .trim()
          .toUpperCase();

        if (governanceTarget === 'RAG_POLICY_RULE') {
          const title = String(
            mergedPayload.ragRuleTitle ?? mergedPayload.title ?? proposal.title,
          ).trim();
          const content = String(
            mergedPayload.ragRuleContent ??
              mergedPayload.content ??
              proposal.summary,
          ).trim();

          const ragRes = await this.proxy.request({
            method: 'POST',
            url: `${this.mcpCopilotBaseUrl}/internal/rag/documents`,
            req,
            body: {
              title,
              content,
              category:
                typeof mergedPayload.ragCategory === 'string'
                  ? mergedPayload.ragCategory
                  : 'OPERATIONS_POLICY',
              updatedBy: user.email || user.sub,
            },
            correlationId,
            timeoutMs: 25_000,
            extraHeaders: internalHeaders,
          });

          if (!ragRes.ok) {
            return this.mapUpstreamFailure(
              ragRes,
              'Không thể ghi nhận tài liệu quy tắc mới vào kho tri thức RAG.',
            );
          }

          if (this.redis) {
            await this.redis
              .delByPatternSafe('copilot:cache:*')
              .catch(() => 0);
          }

          const ragObj = extractDataObject(ragRes.body) ?? {};
          const docObj = asRecord(ragObj.document) ?? ragObj;
          const docId = String(docObj.id ?? proposal.proposalCode).trim();
          return {
            ok: true,
            executedEntityType: 'rag_document',
            executedEntityId: docId,
            executedEntityCode: docId,
            downstreamData: docObj,
          };
        }

        // SKU_QC_VISIBILITY
        const productId = String(mergedPayload.productId ?? '').trim();
        const skuId = String(
          mergedPayload.skuId ?? mergedPayload.skuCode ?? '',
        ).trim();
        const targetVisibilityStatus = String(
          mergedPayload.targetVisibilityStatus ?? 'HIDDEN_QC_HOLD',
        )
          .trim()
          .toUpperCase();

        const isRestoreActive =
          targetVisibilityStatus === 'ACTIVE' ||
          targetVisibilityStatus === 'PUBLISHED';
        const targetUrl = productId
          ? `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(productId)}`
          : `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/skus/${encodeURIComponent(skuId || proposal.proposalCode)}`;

        const patchBody: Record<string, unknown> = productId
          ? {
              status: isRestoreActive ? 'PUBLISHED' : 'ARCHIVED',
            }
          : {
              status: isRestoreActive ? 'ACTIVE' : 'INACTIVE',
            };

        const catRes = await this.proxy.request({
          method: 'PATCH',
          url: targetUrl,
          req,
          body: patchBody,
          correlationId,
          timeoutMs: 12_000,
          extraHeaders: internalHeaders,
        });

        if (!catRes.ok) {
          return this.mapUpstreamFailure(
            catRes,
            'Không thể cập nhật trạng thái hiển thị / QC sản phẩm trên Catalog.',
          );
        }

        const catObj = extractDataObject(catRes.body) ?? {};
        let resolvedSlug = [
          catObj.productSlug,
          catObj.slug,
          mergedPayload.productSlug,
          mergedPayload.slug,
        ].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? null;

        const lookupProdId =
          productId ||
          (typeof catObj.productId === 'string' ? catObj.productId.trim() : '');
        if (!resolvedSlug && lookupProdId) {
          const prodRes = await Promise.resolve(
            this.proxy.request({
              method: 'GET',
              url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(lookupProdId)}`,
              req,
              correlationId,
              timeoutMs: 2_500,
              extraHeaders: internalHeaders,
            }),
          ).catch(() => null);
          const prodData = prodRes?.ok ? extractDataObject(prodRes.body) : null;
          if (typeof prodData?.slug === 'string' && prodData.slug.trim()) {
            resolvedSlug = prodData.slug.trim();
          }
        }

        if (this.cacheInvalidation) {
          await this.cacheInvalidation
            .invalidateAndRevalidate(
              [
                'storefront',
                'products',
                'catalog',
                'rack',
                ...(resolvedSlug ? [`product:${resolvedSlug}`] : []),
              ],
              [
                '/',
                '/bo-suu-tap',
                ...(resolvedSlug ? [`/san-pham/${resolvedSlug}`] : []),
              ],
              correlationId,
            )
            .catch(() => null);
        }

        const entityId = String(
          catObj.id ?? (productId || skuId || proposal.proposalCode),
        ).trim();
        const entityCode = String(
          catObj.skuCode ?? catObj.slug ?? (skuId || productId || entityId),
        ).trim();

        return {
          ok: true,
          executedEntityType: productId ? 'product' : 'sku',
          executedEntityId: entityId,
          executedEntityCode: entityCode,
          downstreamData: catObj,
        };
      }
    }
  }

  private mapUpstreamFailure(
    upstream: ProxyResponseResult,
    fallbackMessage: string,
  ): DownstreamExecutionFailure {
    const root = asRecord(upstream.body);
    const errObj = asRecord(root?.error) ?? root;
    const message =
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      fallbackMessage;
    const status =
      upstream.status >= 400 && upstream.status < 600
        ? upstream.status
        : HttpStatus.BAD_GATEWAY;
    const errorCode =
      status === HttpStatus.CONFLICT
        ? ErrorCode.CONFLICT
        : status === HttpStatus.NOT_FOUND
          ? ErrorCode.NOT_FOUND
          : status === HttpStatus.UNPROCESSABLE_ENTITY ||
              status === HttpStatus.BAD_REQUEST
            ? ErrorCode.VALIDATION_ERROR
            : ErrorCode.DEPENDENCY_UNAVAILABLE;
    return {
      ok: false,
      status,
      errorCode,
      message,
      details: asRecord(errObj?.details) ?? undefined,
    };
  }
}
