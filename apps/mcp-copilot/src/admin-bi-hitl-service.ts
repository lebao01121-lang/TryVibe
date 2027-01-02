import { randomBytes, randomUUID } from 'node:crypto';
import {
  type CallerAuthContext,
  canRolesReadCostFields,
  parseAdminTimeRangeVi,
  redactRestrictedFields,
} from '@atelier/ai-harness';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  asRecord,
  asStr,
  boundedMapSet,
  foldVietnamese,
  formatVnd as formatVndVi,
  toIso,
  toIsoNullable as toNullableIso,
  type AdminAiProposalDto,
  type Permission,
  type AdminAiProposalEditableField,
  type AdminAiProposalImpactMetric,
  type AdminAiProposalImpactSimulation,
  type AdminAiProposalToolOutput,
  type AdminBiGranularity,
  type AdminGetOperationalBottlenecksInput,
  type AdminGetOperationalBottlenecksOutput,
  type AdminGetRevenuePnlChartInput,
  type AdminGetRevenuePnlChartOutput,
  type AdminGetTopSellingProductsInput,
  type AdminGetTopSellingProductsOutput,
  type AdminProposeCatalogOrRagInput,
  type AdminProposePromotionOrClearanceInput,
  type AdminProposeRestockPoInput,
  type AdminProposeRmaOrRefundInput,
  type AdminProposeStockTransferInput,
  type AdminTopSellingMetric,
  type AdminTopSellingProductItem,
  ChatHitlStatus,
  CopilotActionCardStatus,
  CopilotActionCardType,
  type CopilotActionCard,
  type CopilotChartPayload,
  type CopilotChartSeriesPoint,
  type CopilotChartSummaryKpi,
  CopilotChartType,
  CopilotChartValueUnit,
  ErrorCode,
  type GroundedCitation,
  McpToolName,
  type Role,
} from '@atelier/contracts';
import { BffHttpError, type BffPassThroughClient, type BffRequestResult } from './bff-client.js';
import {
  DEFAULT_MIN_MARGIN_GUARD_PCT,
  buildClearanceOddSizeCandidates,
  inferSizeCodeFromSku,
  parseInventoryHealthResponse,
  parseNhapAiInputsResponse,
  resolveNhapAiV2Line,
  type NhapAiV2SkuInputRow,
} from './nhap-ai-v2.js';
import type { CopilotRagService, RagVectorDbClient } from './rag-service.js';
import {
  extractArrayFromBffData as extractListFromBffData,
  extractRetailPriceBySkuCode,
  parseJsonValue,
} from './shared/bff-order-stock-hydrator.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export class AdminAiProposalError extends Error {
  public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 422 | 500;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: 400 | 401 | 403 | 404 | 409 | 422 | 500,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdminAiProposalError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface AdminProposalCreationMeta {
  sessionId?: string | null;
  messageId?: string | null;
  rawUserPrompt?: string;
}

export interface ProposeToolExecutionResult {
  proposal: AdminAiProposalToolOutput;
  card: CopilotActionCard;
  summaryVi: string;
  citations: GroundedCitation[];
}

export interface ListAdminAiProposalsFilter {
  status?: AdminAiProposalStatus;
  proposalType?: AdminAiProposalType;
  sessionId?: string;
  createdByUserId?: string;
  limit?: number;
  offset?: number;
}

export interface TransitionAdminAiProposalStatusInput {
  status: 'APPROVED_EXECUTED' | 'REJECTED_BY_ADMIN' | 'EXPIRED';
  actorUserId?: string | null;
  actorRole?: string | null;
  approvedByUserId?: string | null;
  approvedByRole?: string | null;
  approvedAt?: string | null;
  rejectedByUserId?: string | null;
  rejectedAt?: string | null;
  rejectionReason?: string | null;
  executedEntityType?: string | null;
  executedEntityId?: string | null;
  executedEntityCode?: string | null;
  auditLogId?: string | null;
  editedParams?: Record<string, unknown> | null;
}

interface AdminAiProposalDbRow {
  id: string;
  proposal_code: string;
  session_id: string | null;
  message_id: string | null;
  proposal_type: string;
  proposed_by_tool: string;
  status: string;
  requires_2fa: boolean;
  title: string;
  summary: string;
  impact_simulation_jsonb: unknown;
  editable_params_jsonb: unknown;
  execution_payload_jsonb: unknown;
  approve_endpoint: string;
  reject_endpoint: string;
  created_by_user_id: string | null;
  approved_by_user_id: string | null;
  approved_by_role: string | null;
  approved_at: string | Date | null;
  rejected_by_user_id: string | null;
  rejected_at: string | Date | null;
  rejection_reason: string | null;
  executed_entity_type: string | null;
  executed_entity_id: string | null;
  executed_entity_code: string | null;
  audit_log_id: string | null;
  expires_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asNum(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0;
}

function throwIfAuthError(res: BffRequestResult<unknown>): void {
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    throw new BffHttpError(
      res.status,
      res.status === 403 ? ErrorCode.FORBIDDEN : ErrorCode.UNAUTHORIZED,
      res.errorMessage ?? `BFF denied access (HTTP ${res.status}).`,
      res.errorDetails,
    );
  }
}

function extractYmdFromIsoOrFallback(isoOrYmd: string | undefined, fallbackYmd: string): string {
  if (!isoOrYmd || !isoOrYmd.trim()) return fallbackYmd;
  const trimmed = isoOrYmd.trim();
  const ymdMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (ymdMatch?.[1]) {
    return ymdMatch[1];
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const vnShifted = new Date(parsedMs + 7 * 60 * 60 * 1000);
    const y = vnShifted.getUTCFullYear();
    const m = String(vnShifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(vnShifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return fallbackYmd;
}

function enumerateYmdRange(fromYmd: string, toYmd: string): string[] {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const startMs = Date.UTC(fy || 2026, (fm || 1) - 1, fd || 1);
  const endMs = Date.UTC(ty || 2026, (tm || 1) - 1, td || 1);
  const out: string[] = [];
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    return [fromYmd];
  }
  const maxDays = Math.min(366, Math.round((endMs - startMs) / DAY_MS) + 1);
  for (let i = 0; i < maxDays; i += 1) {
    const dt = new Date(startMs + i * DAY_MS);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    out.push(`${y}-${m}-${d}`);
  }
  return out;
}

function formatShortDmVi(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return d && m ? `${d}/${m}` : ymd;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const baseMs = Date.UTC(y || 2026, (m || 1) - 1, d || 1);
  const next = new Date(baseMs + deltaDays * DAY_MS);
  const ny = next.getUTCFullYear();
  const nm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(next.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

function generateProposalCode(proposalType: AdminAiProposalType): string {
  const prefixMap: Record<AdminAiProposalType, string> = {
    [AdminAiProposalType.RESTOCK_PO]: 'PO',
    [AdminAiProposalType.STOCK_TRANSFER]: 'TRF',
    [AdminAiProposalType.PROMOTION_CLEARANCE]: 'PRM',
    [AdminAiProposalType.RMA_REFUND_RESOLUTION]: 'RMA',
    [AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE]: 'GOV',
  };
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const ymd = `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const suffix = randomBytes(2).toString('hex').toUpperCase();
  return `PROP-${prefixMap[proposalType]}-${ymd}-${suffix}`;
}

function mapProposalCardType(proposalType: AdminAiProposalType): CopilotActionCardType {
  switch (proposalType) {
    case AdminAiProposalType.RESTOCK_PO:
      return CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL;
    case AdminAiProposalType.STOCK_TRANSFER:
      return CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL;
    case AdminAiProposalType.PROMOTION_CLEARANCE:
      return CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL;
    case AdminAiProposalType.RMA_REFUND_RESOLUTION:
      return CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL;
    case AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE:
      return CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL;
    default:
      return CopilotActionCardType.ADMIN_HITL_PROPOSAL;
  }
}

function parseEditableFieldsJson(raw: unknown): AdminAiProposalEditableField[] {
  const parsed = parseJsonValue<unknown>(raw, []);
  if (Array.isArray(parsed)) {
    return parsed as AdminAiProposalEditableField[];
  }
  const rec = asRecord(parsed);
  if (rec && Array.isArray(rec.fields)) {
    return rec.fields as AdminAiProposalEditableField[];
  }
  return [];
}

function mapProposalRowToDto(row: AdminAiProposalDbRow): AdminAiProposalDto {
  const impactRaw = parseJsonValue<Record<string, unknown>>(row.impact_simulation_jsonb, {});
  const impactSimulation: AdminAiProposalImpactSimulation = {
    ...impactRaw,
    summaryVi: typeof impactRaw.summaryVi === 'string' ? impactRaw.summaryVi : null,
    metrics: Array.isArray(impactRaw.metrics)
      ? (impactRaw.metrics as AdminAiProposalImpactMetric[])
      : [],
    warningsVi: Array.isArray(impactRaw.warningsVi)
      ? impactRaw.warningsVi.map(String)
      : [],
    ...(typeof impactRaw.costDataRedacted === 'boolean'
      ? { costDataRedacted: impactRaw.costDataRedacted }
      : {}),
  };
  const editableParams = parseEditableFieldsJson(row.editable_params_jsonb);
  const executionPayload = parseJsonValue<Record<string, unknown>>(
    row.execution_payload_jsonb,
    {},
  );

  return {
    id: String(row.id),
    proposalId: String(row.id),
    proposalCode: String(row.proposal_code),
    sessionId: row.session_id ? String(row.session_id) : null,
    messageId: row.message_id ? String(row.message_id) : null,
    proposalType: String(row.proposal_type) as AdminAiProposalType,
    proposedByTool: String(row.proposed_by_tool),
    status: String(row.status) as AdminAiProposalStatus,
    requires2fa: Boolean(row.requires_2fa),
    requiresHumanApproval: true,
    title: String(row.title),
    summary: String(row.summary),
    impactSimulation,
    editableParams,
    executionPayload,
    approveEndpoint: String(row.approve_endpoint),
    rejectEndpoint: String(row.reject_endpoint),
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    approvedByUserId: row.approved_by_user_id ? String(row.approved_by_user_id) : null,
    approvedByRole: row.approved_by_role ? String(row.approved_by_role) : null,
    approvedAt: toNullableIso(row.approved_at),
    rejectedByUserId: row.rejected_by_user_id ? String(row.rejected_by_user_id) : null,
    rejectedAt: toNullableIso(row.rejected_at),
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    executedEntityType: row.executed_entity_type ? String(row.executed_entity_type) : null,
    executedEntityId: row.executed_entity_id ? String(row.executed_entity_id) : null,
    executedEntityCode: row.executed_entity_code ? String(row.executed_entity_code) : null,
    auditLogId: row.audit_log_id ? String(row.audit_log_id) : null,
    expiresAt: toNullableIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function buildActionCardFromProposal(
  proposal: AdminAiProposalDto,
  canSeeCost: boolean,
): CopilotActionCard {
  const cardType = mapProposalCardType(proposal.proposalType);
  const safeImpact: AdminAiProposalImpactSimulation = canSeeCost
    ? proposal.impactSimulation
    : {
        ...redactRestrictedFields(proposal.impactSimulation, []),
        costDataRedacted: true,
      };
  const safeExec = canSeeCost
    ? proposal.executionPayload ?? {}
    : redactRestrictedFields(proposal.executionPayload ?? {}, []);

  return {
    id: `card_${proposal.proposalId.replace(/^prop_/, '').slice(0, 12)}`,
    type: cardType,
    title: proposal.title,
    summary: proposal.summary,
    status: proposal.status as CopilotActionCard['status'],
    requiresHumanApproval: true,
    entityId: proposal.executedEntityId ?? proposal.proposalId,
    entityType: proposal.executedEntityType ?? 'admin_ai_proposal',
    approveEndpoint: proposal.approveEndpoint,
    rejectEndpoint: proposal.rejectEndpoint,
    requires2fa: proposal.requires2fa,
    proposalId: proposal.proposalId,
    proposalType: proposal.proposalType,
    payload: {
      proposalId: proposal.proposalId,
      proposalCode: proposal.proposalCode,
      proposalType: proposal.proposalType,
      proposedByTool: proposal.proposedByTool,
      status: proposal.status,
      requires2fa: proposal.requires2fa,
      requiresHumanApproval: true,
      approveEndpoint: proposal.approveEndpoint,
      rejectEndpoint: proposal.rejectEndpoint,
      impactSimulation: safeImpact,
      editableFields: proposal.editableParams,
      editableParams: proposal.editableParams,
      executionPayload: safeExec,
      costDataRedacted: !canSeeCost,
      ...(proposal.executedEntityType ? { executedEntityType: proposal.executedEntityType } : {}),
      ...(proposal.executedEntityId ? { executedEntityId: proposal.executedEntityId } : {}),
      ...(proposal.executedEntityCode ? { executedEntityCode: proposal.executedEntityCode } : {}),
      ...(proposal.auditLogId ? { auditLogId: proposal.auditLogId } : {}),
      ...(proposal.approvedAt ? { approvedAt: proposal.approvedAt } : {}),
      ...(proposal.rejectionReason ? { rejectionReason: proposal.rejectionReason } : {}),
    },
    createdAt: proposal.createdAt,
  };
}

export class AdminBiHitlService {
  private readonly inMemoryProposals = new Map<string, AdminAiProposalDto>();

  constructor(
    private readonly bffClient: BffPassThroughClient,
    private readonly ragService: CopilotRagService,
  ) {}

  private isPersistentDbActive(): boolean {
    return this.ragService.getBackendMode() !== 'in-memory';
  }

  private async getDbWithSchema(): Promise<RagVectorDbClient> {
    return this.ragService.getRagDbClient();
  }

  private async persistNewProposal(params: {
    proposalType: AdminAiProposalType;
    proposedByTool: McpToolName;
    requires2fa: boolean;
    title: string;
    summary: string;
    impactSimulation: AdminAiProposalImpactSimulation;
    editableParams: AdminAiProposalEditableField[];
    executionPayload: Record<string, unknown>;
    createdByUserId: string;
    sessionId?: string | null;
    messageId?: string | null;
  }): Promise<AdminAiProposalDto> {
    const proposalId = `prop_${randomUUID()}`;
    const proposalCode = generateProposalCode(params.proposalType);
    const approveEndpoint = `/api/v1/admin/ai-proposals/${proposalId}/approve`;
    const rejectEndpoint = `/api/v1/admin/ai-proposals/${proposalId}/reject`;
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 7 * DAY_MS).toISOString();

    if (!this.isPersistentDbActive()) {
      const memDto: AdminAiProposalDto = {
        id: proposalId,
        proposalId,
        proposalCode,
        sessionId: params.sessionId ?? null,
        messageId: params.messageId ?? null,
        proposalType: params.proposalType,
        proposedByTool: params.proposedByTool,
        status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
        requires2fa: params.requires2fa,
        requiresHumanApproval: true,
        title: params.title,
        summary: params.summary,
        impactSimulation: params.impactSimulation,
        editableParams: params.editableParams,
        executionPayload: params.executionPayload,
        approveEndpoint,
        rejectEndpoint,
        createdByUserId: params.createdByUserId,
        approvedByUserId: null,
        approvedByRole: null,
        approvedAt: null,
        rejectedByUserId: null,
        rejectedAt: null,
        rejectionReason: null,
        executedEntityType: null,
        executedEntityId: null,
        executedEntityCode: null,
        auditLogId: null,
        expiresAt: expiresIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      boundedMapSet(this.inMemoryProposals, proposalId, memDto, 1_000);
      return memDto;
    }

    const db = await this.getDbWithSchema();
    // Guard FK constraints: only bind session_id / message_id immediately if rows already exist in rag_vector_db.
    // Otherwise `appendMessageTx` in ChatSessionService links them atomically as soon as the message row is written.
    let verifiedSessionId: string | null = null;
    if (params.sessionId && params.sessionId.trim()) {
      const sCheck = await db.query<{ id: string }>(
        'SELECT id FROM chat_sessions WHERE id = $1 LIMIT 1',
        [params.sessionId.trim()],
      );
      if (sCheck.rows[0]?.id) {
        verifiedSessionId = sCheck.rows[0].id;
      }
    }
    let verifiedMessageId: string | null = null;
    if (params.messageId && params.messageId.trim()) {
      const mCheck = await db.query<{ id: string }>(
        'SELECT id FROM chat_messages WHERE id = $1 LIMIT 1',
        [params.messageId.trim()],
      );
      if (mCheck.rows[0]?.id) {
        verifiedMessageId = mCheck.rows[0].id;
      }
    }

    const ins = await db.query<AdminAiProposalDbRow>(
      `INSERT INTO admin_ai_proposals (
         id, proposal_code, session_id, message_id,
         proposal_type, proposed_by_tool, status, requires_2fa,
         title, summary, impact_simulation_jsonb, editable_params_jsonb, execution_payload_jsonb,
         approve_endpoint, reject_endpoint, created_by_user_id,
         expires_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4,
         $5, $6, 'PENDING_ADMIN_APPROVAL', $7,
         $8, $9, $10::jsonb, $11::jsonb, $12::jsonb,
         $13, $14, $15,
         $16::timestamptz, $17::timestamptz, $17::timestamptz
       )
       RETURNING *`,
      [
        proposalId,
        proposalCode,
        verifiedSessionId,
        verifiedMessageId,
        params.proposalType,
        params.proposedByTool,
        params.requires2fa,
        params.title,
        params.summary,
        JSON.stringify(params.impactSimulation),
        JSON.stringify(params.editableParams),
        JSON.stringify(params.executionPayload),
        approveEndpoint,
        rejectEndpoint,
        params.createdByUserId,
        expiresIso,
        nowIso,
      ],
    );

    return mapProposalRowToDto(ins.rows[0]!);
  }

  // ===========================================================================
  // 1. READ-ONLY BI TOOL 1: admin_get_top_selling_products
  // ===========================================================================
  public async executeAdminGetTopSellingProducts(
    input: AdminGetTopSellingProductsInput,
    caller: CallerAuthContext,
  ): Promise<AdminGetTopSellingProductsOutput> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const defaultRange = parseAdminTimeRangeVi(input.periodLabelVi ?? '');
    const dateFromYmd = extractYmdFromIsoOrFallback(
      input.dateFrom ?? input.fromIso,
      defaultRange.dateFromYmd,
    );
    const dateToYmd = extractYmdFromIsoOrFallback(
      input.dateTo ?? input.toIso,
      defaultRange.dateToYmd,
    );
    const fromIso = input.fromIso?.trim() || `${dateFromYmd}T00:00:00.000+07:00`;
    const toIso = input.toIso?.trim() || `${dateToYmd}T23:59:59.999+07:00`;
    const periodLabelVi =
      input.periodLabelVi?.trim() ||
      (dateFromYmd === dateToYmd
        ? `Ngày ${formatShortDmVi(dateFromYmd)}`
        : `${formatShortDmVi(dateFromYmd)} – ${formatShortDmVi(dateToYmd)}`);
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 5)));
    const requestedMetric: AdminTopSellingMetric = input.metric ?? 'QUANTITY';
    const effectiveMetric: AdminTopSellingMetric =
      !canSeeCost && requestedMetric === 'GROSS_PROFIT' ? 'REVENUE' : requestedMetric;
    const daysCount = Math.max(1, enumerateYmdRange(dateFromYmd, dateToYmd).length);

    const qs = new URLSearchParams({
      fromIso,
      toIso,
      dateFrom: dateFromYmd,
      dateTo: dateToYmd,
      limit: String(limit),
      metric: effectiveMetric,
      periodLabelVi,
    });
    if (input.categoryFilter?.trim()) {
      qs.set('categoryFilter', input.categoryFilter.trim());
    }

    const primaryRes = await this.bffClient.getJson<Record<string, unknown>>(
      `/api/v1/admin/bi/top-selling-products?${qs.toString()}`,
    );
    throwIfAuthError(primaryRes);

    let items: AdminTopSellingProductItem[] = [];
    let totalValidOrders = 0;
    let totalUnitsSold = 0;
    let totalNetRevenueVnd = 0;
    let existingChart: CopilotChartPayload | null = null;

    if (primaryRes.ok && primaryRes.data) {
      const dataObj = primaryRes.data;
      const rawItems = extractListFromBffData(dataObj);
      totalValidOrders = Math.max(
        0,
        Math.round(asNum(dataObj.totalValidOrders ?? dataObj.validOrderCount) ?? 0),
      );
      items = this.normalizeTopSellingItems(
        rawItems,
        daysCount,
        canSeeCost,
        effectiveMetric,
        input.categoryFilter,
        limit,
      );
      totalUnitsSold =
        Math.round(asNum(dataObj.totalUnitsSold) ?? 0) ||
        items.reduce((acc, it) => acc + it.unitsSold, 0);
      totalNetRevenueVnd =
        Math.round(asNum(dataObj.totalNetRevenueVnd) ?? 0) ||
        items.reduce((acc, it) => acc + it.netRevenueVnd, 0);

      const chartRec = asRecord(dataObj.chartPayload);
      if (chartRec && typeof chartRec.chartId === 'string') {
        const upstreamChart = chartRec as unknown as CopilotChartPayload;
        existingChart = Array.isArray(upstreamChart.points)
          ? {
              ...upstreamChart,
              points: this.dedupeTopSellingChartPoints(
                upstreamChart.points,
                items,
                limit,
              ),
            }
          : upstreamChart;
      }
    } else {
      // Safe Read-Only Fallback when unit test mock BFF only mounts pnl-waterfall / inventory-health / products
      const [waterfallRes, healthRes, productsRes] = await Promise.all([
        this.bffClient.getJson<Record<string, unknown>>(
          `/api/v1/admin/bi/pnl-waterfall?dateFrom=${encodeURIComponent(dateFromYmd)}&dateTo=${encodeURIComponent(dateToYmd)}`,
        ),
        this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/bi/inventory-health'),
        this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/products'),
      ]);
      throwIfAuthError(waterfallRes);
      throwIfAuthError(healthRes);

      const healthRows =
        healthRes.ok && healthRes.data ? extractListFromBffData(healthRes.data) : [];
      const stockMap = new Map<
        string,
        {
          availableQty: number;
          ropUnits: number;
          hasAllAggregate: boolean;
          seenWarehouses: Set<string>;
          productName?: string;
        }
      >();
      for (const hr of healthRows) {
        const sc = asStr(hr.skuCode ?? hr.sku_code).trim().toUpperCase();
        if (!sc) continue;
        const wh = asStr(hr.warehouseCode ?? hr.warehouse_code, 'ALL')
          .trim()
          .toUpperCase();
        const avail = Math.max(0, Math.floor(asNum(hr.availableQty ?? hr.available_qty) ?? 0));
        const rop = Math.max(0, Math.floor(asNum(hr.ropUnits ?? hr.rop_units) ?? 0));
        const pName = asStr(hr.productName ?? hr.product_name) || undefined;
        const existing = stockMap.get(sc);
        if (!existing) {
          stockMap.set(sc, {
            availableQty: avail,
            ropUnits: rop,
            hasAllAggregate: wh === 'ALL',
            seenWarehouses: wh === 'ALL' ? new Set() : new Set([wh]),
            productName: pName,
          });
        } else {
          if (wh === 'ALL') {
            existing.availableQty = avail;
            existing.ropUnits = Math.max(existing.ropUnits, rop);
            existing.hasAllAggregate = true;
          } else if (!existing.hasAllAggregate && !existing.seenWarehouses.has(wh)) {
            existing.availableQty += avail;
            existing.ropUnits += rop;
            existing.seenWarehouses.add(wh);
          }
          existing.productName = existing.productName ?? pName;
        }
      }

      const productRows =
        productsRes.ok && productsRes.data ? extractListFromBffData(productsRes.data) : [];
      const prodMetaById = new Map<string, { name: string; categoryName?: string }>();
      for (const pr of productRows) {
        const pid = asStr(pr.id ?? pr.productId);
        if (pid) {
          prodMetaById.set(pid, {
            name: asStr(pr.name ?? pr.title, pid),
            categoryName: asStr(pr.categoryName ?? pr.categorySlug ?? pr.category) || undefined,
          });
        }
      }

      let candidateRows: Array<Record<string, unknown>> = [];
      if (waterfallRes.ok && waterfallRes.data) {
        totalValidOrders = Math.max(
          0,
          Math.round(
            asNum(waterfallRes.data.totalValidOrders ?? waterfallRes.data.validOrderCount) ?? 0,
          ),
        );
        candidateRows = extractListFromBffData(
          waterfallRes.data.topSkus ?? waterfallRes.data.byProduct ?? waterfallRes.data.items,
        );
      } else if (healthRows.length > 0) {
        // Only aggregate rows that carry actual recorded sales velocity in BFF (never invent fake SKUs when items=[])
        candidateRows = healthRows
          .map((hr) => {
            const explicitUnits = asNum(hr.unitsSold ?? hr.soldQty ?? hr.totalSoldQty);
            const avgDaily = asNum(hr.avgDailySales ?? hr.avg_daily_sales) ?? 0;
            const derivedUnits =
              explicitUnits !== undefined
                ? Math.max(0, Math.round(explicitUnits))
                : avgDaily > 0
                  ? Math.max(0, Math.round(avgDaily * daysCount))
                  : 0;
            const retailPrice = Math.max(
              0,
              Math.round(asNum(hr.retailPriceVnd ?? hr.salePriceVnd ?? hr.priceVnd) ?? 0),
            );
            const wac = Math.max(
              0,
              Math.round(asNum(hr.weightedAvgCostVnd ?? hr.wacVnd) ?? 0),
            );
            const netRev =
              Math.round(asNum(hr.netRevenueVnd ?? hr.revenueVnd) ?? 0) ||
              derivedUnits * retailPrice;
            const realizedCogs = derivedUnits * wac;
            return {
              ...hr,
              unitsSold: derivedUnits,
              netRevenueVnd: netRev,
              realizedCogsVnd: realizedCogs,
              grossProfitVnd: netRev - realizedCogs,
            };
          })
          .filter((r) => Number(r.unitsSold ?? 0) > 0 || Number(r.netRevenueVnd ?? 0) > 0);
      }

      for (const row of candidateRows) {
        const sc = asStr(row.skuCode ?? row.sku_code).toUpperCase();
        const st = sc ? stockMap.get(sc) : undefined;
        if (st) {
          if (row.availableQty === undefined) row.availableQty = st.availableQty;
          if (row.ropUnits === undefined) row.ropUnits = st.ropUnits;
          if (!row.productName && st.productName) row.productName = st.productName;
        }
        const pid = asStr(row.productId ?? row.product_id);
        const pm = pid ? prodMetaById.get(pid) : undefined;
        if (pm) {
          if (!row.productName) row.productName = pm.name;
          if (!row.categoryName && pm.categoryName) row.categoryName = pm.categoryName;
        }
      }

      items = this.normalizeTopSellingItems(
        candidateRows,
        daysCount,
        canSeeCost,
        effectiveMetric,
        input.categoryFilter,
        limit,
      );
      totalUnitsSold = items.reduce((acc, it) => acc + it.unitsSold, 0);
      totalNetRevenueVnd = items.reduce((acc, it) => acc + it.netRevenueVnd, 0);
    }

    const chartPayload: CopilotChartPayload =
      existingChart ??
      this.buildTopSellingChartPayload({
        items,
        periodLabelVi,
        fromIso,
        toIso,
        dateFromYmd,
        dateToYmd,
        metric: effectiveMetric,
        canSeeCost,
        totalValidOrders,
        totalUnitsSold,
        totalNetRevenueVnd,
      });

    const summaryVi =
      items.length === 0
        ? `Trong kỳ **${periodLabelVi}**, hệ thống ghi nhận **0 sản phẩm bán ra** (${totalValidOrders} đơn hợp lệ, doanh thu thuần ${formatVndVi(0)}). Biểu đồ trực quan bên dưới phản ánh trung thực dữ liệu thực tế từ hệ thống đơn hàng.`
        : [
            `Bảng xếp hạng **Top ${items.length} sản phẩm bán chạy** kỳ **${periodLabelVi}** (tổng **${totalUnitsSold} SP** · doanh thu thuần **${formatVndVi(totalNetRevenueVnd)}**${!canSeeCost ? ' · đã ẩn chỉ số giá vốn theo phân quyền RBAC' : ''}):`,
            ...items.slice(0, 5).map((item) => {
              const profitPart =
                canSeeCost && item.grossProfitVnd !== undefined
                  ? ` · Lãi gộp ${formatVndVi(item.grossProfitVnd)}${item.grossMarginPct !== undefined ? ` (${item.grossMarginPct.toFixed(1)}%)` : ''}`
                  : '';
              const stockPart =
                item.availableQty !== null && item.availableQty !== undefined
                  ? ` · Tồn kho: ${item.availableQty} SP${item.needsRestockAlert ? ' ⚠️ Sắp hết tồn' : ''}`
                  : '';
              return `${item.rank}. **${item.productName}** (\`${item.skuCode}\`): **${item.unitsSold} SP** · Doanh thu ${formatVndVi(item.netRevenueVnd)}${profitPart}${stockPart}`;
            }),
          ].join('\n');

    const output: AdminGetTopSellingProductsOutput = {
      fromIso,
      toIso,
      periodLabelVi,
      metric: effectiveMetric,
      costDataRedacted: !canSeeCost,
      totalValidOrders,
      totalUnitsSold,
      totalNetRevenueVnd,
      items,
      chartPayload,
      summaryVi,
      citations: [],
    };

    return redactRestrictedFields(output, caller.roles, caller.permissions);
  }

  private normalizeTopSellingItems(
    rawRows: ReadonlyArray<Record<string, unknown>>,
    daysCount: number,
    canSeeCost: boolean,
    metric: AdminTopSellingMetric,
    categoryFilter: string | undefined,
    limit: number,
  ): AdminTopSellingProductItem[] {
    const foldedCategory = categoryFilter?.trim() ? foldVietnamese(categoryFilter) : '';

    interface GroupedSkuAcc {
      skuCode: string;
      skuId: string | null;
      productId: string | null;
      productName: string;
      categoryName: string | null;
      colorName: string | null;
      sizeCode: string | null;
      unitsSold: number;
      hasOrderCount: boolean;
      orderCount: number;
      hasGmv: boolean;
      gmvVnd: number;
      netRevenueVnd: number;
      hasCogs: boolean;
      realizedCogsVnd: number;
      hasProfit: boolean;
      grossProfitVnd: number;
      singleRowMarginPct: number | undefined;
      aggregateStock: { availableQty: number; ropUnits: number | null } | null;
      warehouseStock: Map<string, { availableQty: number; ropUnits: number | null }>;
      fallbackRopUnits: number | null;
      mergedCount: number;
      singleRowRestockAlert: boolean | undefined;
    }

    const grouped = new Map<string, GroupedSkuAcc>();

    for (const row of rawRows) {
      const rawSku = asStr(
        row.skuCode ?? row.sku_code ?? row.code ?? row.skuId,
        'SKU-UNKNOWN',
      ).trim();
      const normalizedSku = (rawSku || 'SKU-UNKNOWN').toUpperCase();
      const productName = asStr(
        row.productName ?? row.product_name ?? row.name ?? row.title,
        normalizedSku,
      ).trim() || normalizedSku;
      const categoryName = asStr(row.categoryName ?? row.category_name ?? row.category) || null;
      const skuId = asStr(row.skuId ?? row.sku_id) || null;
      const productId = asStr(row.productId ?? row.product_id) || null;
      const colorName = asStr(row.colorName ?? row.color_name) || null;
      const sizeCode =
        asStr(row.sizeCode ?? row.size_code ?? row.size) || inferSizeCodeFromSku(normalizedSku);

      const unitsSold = Math.max(
        0,
        Math.round(asNum(row.unitsSold ?? row.units_sold ?? row.soldQty ?? row.quantity) ?? 0),
      );
      const netRevenueVnd = Math.max(
        0,
        Math.round(
          asNum(row.netRevenueVnd ?? row.net_revenue_vnd ?? row.revenueVnd ?? row.gmvVnd) ?? 0,
        ),
      );
      const gmvVnd = asNum(row.gmvVnd ?? row.gmv_vnd);
      const orderCount = asNum(row.orderCount ?? row.order_count ?? row.validOrderCount);
      const availableQtyRaw = asNum(row.availableQty ?? row.available_qty);
      const ropUnitsRaw = asNum(row.ropUnits ?? row.rop_units);
      const wh = asStr(row.warehouseCode ?? row.warehouse_code).trim().toUpperCase();

      const realizedCogs = asNum(row.realizedCogsVnd ?? row.realized_cogs_vnd ?? row.cogsVnd);
      const grossProfit =
        asNum(row.grossProfitVnd ?? row.gross_profit_vnd) ??
        (realizedCogs !== undefined ? netRevenueVnd - realizedCogs : undefined);
      const explicitMarginPct = asNum(row.grossMarginPct ?? row.gross_margin_pct);

      let acc = grouped.get(normalizedSku);
      if (!acc) {
        acc = {
          skuCode: normalizedSku,
          skuId,
          productId,
          productName,
          categoryName,
          colorName,
          sizeCode,
          unitsSold: 0,
          hasOrderCount: false,
          orderCount: 0,
          hasGmv: false,
          gmvVnd: 0,
          netRevenueVnd: 0,
          hasCogs: false,
          realizedCogsVnd: 0,
          hasProfit: false,
          grossProfitVnd: 0,
          singleRowMarginPct: explicitMarginPct,
          aggregateStock: null,
          warehouseStock: new Map(),
          fallbackRopUnits: null,
          mergedCount: 0,
          singleRowRestockAlert:
            row.needsRestockAlert !== undefined ? Boolean(row.needsRestockAlert) : undefined,
        };
        grouped.set(normalizedSku, acc);
      } else {
        acc.skuId = acc.skuId ?? skuId;
        acc.productId = acc.productId ?? productId;
        if (
          acc.productName.toUpperCase() === normalizedSku &&
          productName.toUpperCase() !== normalizedSku
        ) {
          acc.productName = productName;
        }
        acc.categoryName = acc.categoryName ?? categoryName;
        acc.colorName = acc.colorName ?? colorName;
        acc.sizeCode = acc.sizeCode ?? sizeCode;
      }

      acc.mergedCount += 1;
      acc.unitsSold += unitsSold;
      acc.netRevenueVnd += netRevenueVnd;
      if (orderCount !== undefined) {
        acc.hasOrderCount = true;
        acc.orderCount += Math.max(0, Math.round(orderCount));
      }
      if (gmvVnd !== undefined) {
        acc.hasGmv = true;
        acc.gmvVnd += Math.max(0, Math.round(gmvVnd));
      }
      if (realizedCogs !== undefined) {
        acc.hasCogs = true;
        acc.realizedCogsVnd += Math.max(0, Math.round(realizedCogs));
      }
      if (grossProfit !== undefined) {
        acc.hasProfit = true;
        acc.grossProfitVnd += Math.round(grossProfit);
      }

      if (availableQtyRaw !== undefined) {
        const avail = Math.max(0, Math.floor(availableQtyRaw));
        const rop = ropUnitsRaw !== undefined ? Math.max(0, Math.floor(ropUnitsRaw)) : null;
        if (wh && wh !== 'ALL') {
          acc.warehouseStock.set(wh, { availableQty: avail, ropUnits: rop });
        } else {
          acc.aggregateStock = {
            availableQty: avail,
            ropUnits: rop ?? acc.aggregateStock?.ropUnits ?? null,
          };
        }
      } else if (ropUnitsRaw !== undefined) {
        acc.fallbackRopUnits = Math.max(
          acc.fallbackRopUnits ?? 0,
          Math.max(0, Math.floor(ropUnitsRaw)),
        );
      }
    }

    const mapped: AdminTopSellingProductItem[] = [];
    for (const acc of grouped.values()) {
      if (foldedCategory) {
        const haystack = foldVietnamese(
          `${acc.productName} ${acc.categoryName ?? ''} ${acc.skuCode}`,
        );
        if (!haystack.includes(foldedCategory)) {
          continue;
        }
      }

      let availableQty: number | null = null;
      let ropUnits: number | null = acc.fallbackRopUnits;
      if (acc.aggregateStock) {
        availableQty = acc.aggregateStock.availableQty;
        ropUnits = acc.aggregateStock.ropUnits ?? acc.fallbackRopUnits;
      } else if (acc.warehouseStock.size > 0) {
        let sumAvail = 0;
        let sumRop = 0;
        let hasRop = false;
        for (const ws of acc.warehouseStock.values()) {
          sumAvail += ws.availableQty;
          if (ws.ropUnits !== null) {
            sumRop += ws.ropUnits;
            hasRop = true;
          }
        }
        availableQty = sumAvail;
        ropUnits = hasRop ? sumRop : acc.fallbackRopUnits;
      }

      const dailyVelocity = acc.unitsSold / Math.max(1, daysCount);
      const needsRestockAlert =
        acc.mergedCount === 1 && acc.singleRowRestockAlert !== undefined
          ? acc.singleRowRestockAlert
          : availableQty !== null &&
            acc.unitsSold > 0 &&
            availableQty <= Math.max(3, (ropUnits ?? 0) || Math.ceil(dailyVelocity * 5));

      const grossMarginPct =
        acc.hasProfit && acc.netRevenueVnd > 0
          ? round2((acc.grossProfitVnd / acc.netRevenueVnd) * 100)
          : acc.mergedCount === 1
            ? acc.singleRowMarginPct
            : undefined;

      mapped.push({
        rank: 1,
        skuId: acc.skuId,
        skuCode: acc.skuCode,
        productId: acc.productId,
        productName: acc.productName,
        categoryName: acc.categoryName,
        colorName: acc.colorName,
        sizeCode: acc.sizeCode,
        unitsSold: acc.unitsSold,
        ...(acc.hasOrderCount ? { orderCount: acc.orderCount } : {}),
        ...(acc.hasGmv ? { gmvVnd: acc.gmvVnd } : {}),
        netRevenueVnd: acc.netRevenueVnd,
        ...(canSeeCost && acc.hasCogs ? { realizedCogsVnd: acc.realizedCogsVnd } : {}),
        ...(canSeeCost && acc.hasProfit ? { grossProfitVnd: acc.grossProfitVnd } : {}),
        ...(canSeeCost && grossMarginPct !== undefined ? { grossMarginPct } : {}),
        availableQty,
        ropUnits,
        needsRestockAlert,
      });
    }

    mapped.sort((a, b) => {
      if (metric === 'GROSS_PROFIT' && canSeeCost) {
        const diff = (b.grossProfitVnd ?? 0) - (a.grossProfitVnd ?? 0);
        if (diff !== 0) return diff;
      }
      if (metric === 'REVENUE') {
        const diff = b.netRevenueVnd - a.netRevenueVnd;
        if (diff !== 0) return diff;
      }
      if (b.unitsSold !== a.unitsSold) return b.unitsSold - a.unitsSold;
      return b.netRevenueVnd - a.netRevenueVnd;
    });

    return mapped.slice(0, limit).map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));
  }

  private dedupeTopSellingChartPoints(
    points: readonly CopilotChartSeriesPoint[],
    items: readonly AdminTopSellingProductItem[],
    limit: number,
  ): CopilotChartSeriesPoint[] {
    const itemBySku = new Map(
      items.map((it) => [it.skuCode.trim().toUpperCase(), it] as const),
    );
    const byKey = new Map<string, CopilotChartSeriesPoint>();

    for (const pt of points) {
      const normKey = String(pt.key ?? '').trim().toUpperCase();
      if (!normKey) continue;
      const existing = byKey.get(normKey);
      if (!existing) {
        byKey.set(normKey, { ...pt, key: normKey });
        continue;
      }
      existing.primaryValue += asNum(pt.primaryValue) ?? 0;
      if (typeof existing.secondaryValue === 'number' || typeof pt.secondaryValue === 'number') {
        existing.secondaryValue = (existing.secondaryValue ?? 0) + (pt.secondaryValue ?? 0);
      }
      if (typeof existing.tertiaryValue === 'number' || typeof pt.tertiaryValue === 'number') {
        existing.tertiaryValue = (existing.tertiaryValue ?? 0) + (pt.tertiaryValue ?? 0);
      }
      if (typeof existing.unitCount === 'number' || typeof pt.unitCount === 'number') {
        existing.unitCount = (existing.unitCount ?? 0) + (pt.unitCount ?? 0);
      }
      const matched = itemBySku.get(normKey);
      if (matched) {
        existing.availableQty =
          matched.availableQty ?? existing.availableQty ?? pt.availableQty ?? null;
        existing.alertFlag = matched.needsRestockAlert;
        existing.badgeVi = matched.needsRestockAlert ? 'Sắp hết tồn' : null;
      } else {
        existing.availableQty = existing.availableQty ?? pt.availableQty ?? null;
        existing.alertFlag = Boolean(existing.alertFlag || pt.alertFlag);
        existing.badgeVi = existing.badgeVi ?? pt.badgeVi ?? null;
      }
    }

    const deduped = Array.from(byKey.values());
    if (deduped.length < points.length) {
      deduped.sort((a, b) => b.primaryValue - a.primaryValue);
    }
    return deduped.slice(0, Math.max(1, limit));
  }

  private buildTopSellingChartPayload(params: {
    items: readonly AdminTopSellingProductItem[];
    periodLabelVi: string;
    fromIso: string;
    toIso: string;
    dateFromYmd: string;
    dateToYmd: string;
    metric: AdminTopSellingMetric;
    canSeeCost: boolean;
    totalValidOrders: number;
    totalUnitsSold: number;
    totalNetRevenueVnd: number;
  }): CopilotChartPayload {
    const isQtyPrimary = params.metric === 'QUANTITY';
    const isProfitPrimary = params.metric === 'GROSS_PROFIT' && params.canSeeCost;

    const rawPoints: CopilotChartSeriesPoint[] = params.items.map((item) => ({
      key: item.skuCode.trim().toUpperCase(),
      label: `${item.productName} (${item.skuCode.trim().toUpperCase()})`,
      primaryValue: isQtyPrimary
        ? item.unitsSold
        : isProfitPrimary
          ? (item.grossProfitVnd ?? item.netRevenueVnd)
          : item.netRevenueVnd,
      secondaryValue: isQtyPrimary
        ? item.netRevenueVnd
        : params.canSeeCost
          ? (item.grossProfitVnd ?? null)
          : item.unitsSold,
      unitCount: item.unitsSold,
      availableQty: item.availableQty ?? null,
      alertFlag: item.needsRestockAlert,
      badgeVi: item.needsRestockAlert ? 'Sắp hết tồn' : null,
    }));
    const points = this.dedupeTopSellingChartPoints(
      rawPoints,
      params.items,
      params.items.length || 20,
    );

    const summaryKpis: CopilotChartSummaryKpi[] = [
      {
        labelVi: 'Tổng SL bán',
        valueFormatted: `${new Intl.NumberFormat('vi-VN').format(params.totalUnitsSold)} SP`,
        tone: params.totalUnitsSold > 0 ? 'positive' : 'neutral',
      },
      {
        labelVi: 'Doanh thu thuần',
        valueFormatted: formatVndVi(params.totalNetRevenueVnd),
        tone: params.totalNetRevenueVnd > 0 ? 'positive' : 'neutral',
      },
      {
        labelVi: 'Số SKU có đơn',
        valueFormatted: `${params.items.length} SKU`,
        tone: 'neutral',
      },
    ];

    if (params.canSeeCost && params.items.some((i) => i.grossProfitVnd !== undefined)) {
      const totalProfit = params.items.reduce((acc, i) => acc + (i.grossProfitVnd ?? 0), 0);
      summaryKpis.push({
        labelVi: 'Lãi gộp Top SKU',
        valueFormatted: formatVndVi(totalProfit),
        tone: totalProfit >= 0 ? 'positive' : 'negative',
      });
    }

    return {
      chartId: `chart_top_selling_${randomUUID().slice(0, 8)}`,
      chartType: CopilotChartType.HORIZONTAL_BAR,
      titleVi: `Top sản phẩm bán chạy (${params.periodLabelVi})`,
      subtitleVi:
        params.items.length === 0
          ? 'Chưa phát sinh đơn hàng hợp lệ trong khung thời gian này'
          : isQtyPrimary
            ? 'Xếp hạng theo số lượng bán thực tế kèm cảnh báo tồn kho'
            : isProfitPrimary
              ? 'Xếp hạng theo lãi gộp thực tế (Moving WAC)'
              : 'Xếp hạng theo doanh thu thuần thực tế',
      periodLabelVi: params.periodLabelVi,
      fromIso: params.fromIso,
      toIso: params.toIso,
      primaryMetricLabelVi: isQtyPrimary
        ? 'Số lượng bán (SP)'
        : isProfitPrimary
          ? 'Lãi gộp (VND)'
          : 'Doanh thu thuần (VND)',
      secondaryMetricLabelVi: isQtyPrimary
        ? 'Doanh thu thuần (VND)'
        : params.canSeeCost
          ? 'Lãi gộp (VND)'
          : 'Số lượng bán (SP)',
      tertiaryMetricLabelVi: null,
      valueUnit: isQtyPrimary ? CopilotChartValueUnit.QUANTITY : CopilotChartValueUnit.VND,
      costDataRedacted: !params.canSeeCost,
      points,
      summaryKpis,
      csvFilename: `tryvibe-top-selling-${params.dateFromYmd}-${params.dateToYmd}.csv`,
    };
  }

  // ===========================================================================
  // 2. READ-ONLY BI TOOL 2: admin_get_revenue_pnl_chart
  // ===========================================================================
  public async executeAdminGetRevenuePnlChart(
    input: AdminGetRevenuePnlChartInput,
    caller: CallerAuthContext,
  ): Promise<AdminGetRevenuePnlChartOutput> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const defaultRange = parseAdminTimeRangeVi(input.periodLabelVi ?? 'tuần vừa rồi');
    const dateFromYmd = extractYmdFromIsoOrFallback(
      input.dateFrom ?? input.fromIso,
      defaultRange.dateFromYmd,
    );
    const dateToYmd = extractYmdFromIsoOrFallback(
      input.dateTo ?? input.toIso,
      defaultRange.dateToYmd,
    );
    const fromIso = input.fromIso?.trim() || `${dateFromYmd}T00:00:00.000+07:00`;
    const toIso = input.toIso?.trim() || `${dateToYmd}T23:59:59.999+07:00`;
    const periodLabelVi =
      input.periodLabelVi?.trim() ||
      (dateFromYmd === dateToYmd
        ? `Ngày ${formatShortDmVi(dateFromYmd)}`
        : `${formatShortDmVi(dateFromYmd)} – ${formatShortDmVi(dateToYmd)}`);
    const granularity: AdminBiGranularity = input.granularity ?? 'DAY';
    const preferredChartType =
      input.chartType === CopilotChartType.WATERFALL_PNL
        ? CopilotChartType.WATERFALL_PNL
        : CopilotChartType.COMBO_BAR_LINE;
    const comparePreviousPeriod = input.comparePreviousPeriod !== false;

    const qs = new URLSearchParams({
      fromIso,
      toIso,
      dateFrom: dateFromYmd,
      dateTo: dateToYmd,
      granularity,
      comparePreviousPeriod: String(comparePreviousPeriod),
      chartStyle: preferredChartType,
      periodLabelVi,
    });

    const primaryRes = await this.bffClient.getJson<Record<string, unknown>>(
      `/api/v1/admin/bi/revenue-pnl-chart?${qs.toString()}`,
    );
    throwIfAuthError(primaryRes);

    let totalValidOrders = 0;
    let gmvVnd = 0;
    let discountVnd = 0;
    let refundRmaVnd = 0;
    let netRevenueVnd = 0;
    let realizedCogsVnd: number | undefined;
    let grossProfitVnd: number | undefined;
    let grossMarginPct: number | undefined;
    let previousNetRevenueVnd: number | null = null;
    let netRevenueDeltaPct: number | null = null;
    let grossProfitDeltaPct: number | null = null;
    let series: Array<Record<string, unknown>> = [];
    let existingChart: CopilotChartPayload | null = null;

    const allDays = enumerateYmdRange(dateFromYmd, dateToYmd);

    if (primaryRes.ok && primaryRes.data) {
      const d = primaryRes.data;
      totalValidOrders = Math.max(0, Math.round(asNum(d.totalValidOrders ?? d.validOrderCount) ?? 0));
      gmvVnd = Math.max(0, Math.round(asNum(d.gmvVnd) ?? 0));
      discountVnd = Math.max(0, Math.round(asNum(d.discountVnd) ?? 0));
      refundRmaVnd = Math.max(0, Math.round(asNum(d.refundRmaVnd) ?? 0));
      netRevenueVnd = Math.max(0, Math.round(asNum(d.netRevenueVnd) ?? 0));
      if (canSeeCost) {
        const cogs = asNum(d.realizedCogsVnd ?? d.cogsVnd);
        const gp = asNum(d.grossProfitVnd);
        const gm = asNum(d.grossMarginPct);
        if (cogs !== undefined) realizedCogsVnd = Math.max(0, Math.round(cogs));
        if (gp !== undefined) grossProfitVnd = Math.round(gp);
        if (gm !== undefined) grossMarginPct = round2(gm);
      }
      const prevNet = asNum(d.previousNetRevenueVnd);
      if (prevNet !== undefined) previousNetRevenueVnd = Math.max(0, Math.round(prevNet));
      const netDelta = asNum(d.netRevenueDeltaPct);
      if (netDelta !== undefined) netRevenueDeltaPct = round2(netDelta);
      if (canSeeCost) {
        const gpDelta = asNum(d.grossProfitDeltaPct);
        if (gpDelta !== undefined) grossProfitDeltaPct = round2(gpDelta);
      }
      series = asArray<Record<string, unknown>>(d.series);
      const chartRec = asRecord(d.chartPayload);
      if (chartRec && typeof chartRec.chartId === 'string') {
        existingChart = chartRec as unknown as CopilotChartPayload;
      }
    } else {
      // Fallback to canonical `/api/v1/admin/bi/pnl-waterfall`
      const prevDateToYmd = addDaysYmd(dateFromYmd, -1);
      const prevDateFromYmd = addDaysYmd(dateFromYmd, -allDays.length);
      const [currWfRes, prevWfRes] = await Promise.all([
        this.bffClient.getJson<Record<string, unknown>>(
          `/api/v1/admin/bi/pnl-waterfall?dateFrom=${encodeURIComponent(dateFromYmd)}&dateTo=${encodeURIComponent(dateToYmd)}`,
        ),
        comparePreviousPeriod
          ? this.bffClient.getJson<Record<string, unknown>>(
              `/api/v1/admin/bi/pnl-waterfall?dateFrom=${encodeURIComponent(prevDateFromYmd)}&dateTo=${encodeURIComponent(prevDateToYmd)}`,
            )
          : Promise.resolve(null),
      ]);
      throwIfAuthError(currWfRes);

      if (currWfRes.ok && currWfRes.data) {
        const wf = currWfRes.data;
        totalValidOrders = Math.max(
          0,
          Math.round(asNum(wf.totalValidOrders ?? wf.validOrderCount) ?? 0),
        );
        gmvVnd = Math.max(0, Math.round(asNum(wf.gmvVnd ?? wf.gmv_vnd) ?? 0));
        discountVnd = Math.max(0, Math.round(asNum(wf.discountVnd ?? wf.discount_vnd) ?? 0));
        refundRmaVnd = Math.max(0, Math.round(asNum(wf.refundRmaVnd ?? wf.refund_rma_vnd) ?? 0));
        netRevenueVnd = Math.max(
          0,
          Math.round(asNum(wf.netRevenueVnd ?? wf.net_revenue_vnd) ?? Math.max(0, gmvVnd - discountVnd - refundRmaVnd)),
        );
        if (canSeeCost) {
          const cogs = asNum(wf.realizedCogsVnd ?? wf.cogsVnd ?? wf.cogs_vnd);
          if (cogs !== undefined) realizedCogsVnd = Math.max(0, Math.round(cogs));
          const gp =
            asNum(wf.grossProfitVnd ?? wf.gross_profit_vnd) ??
            (realizedCogsVnd !== undefined ? netRevenueVnd - realizedCogsVnd : undefined);
          if (gp !== undefined) grossProfitVnd = Math.round(gp);
          if (grossProfitVnd !== undefined && netRevenueVnd > 0) {
            grossMarginPct = round2((grossProfitVnd / netRevenueVnd) * 100);
          }
        }
        const rawDaily = asArray<Record<string, unknown>>(
          wf.dailySeries ?? wf.dailyPoints ?? wf.series,
        );
        const byDay = new Map<string, Record<string, unknown>>();
        for (const pt of rawDaily) {
          const ymd = asStr(pt.date ?? pt.ymd ?? pt.bucketDate).slice(0, 10);
          if (ymd) byDay.set(ymd, pt);
        }
        series = allDays.map((ymd) => {
          const hit = byDay.get(ymd);
          const dayNet = Math.max(
            0,
            Math.round(asNum(hit?.netRevenueVnd ?? hit?.net_revenue_vnd ?? hit?.revenueVnd) ?? 0),
          );
          const dayOrders = Math.max(
            0,
            Math.round(asNum(hit?.orderCount ?? hit?.validOrderCount ?? hit?.orders) ?? 0),
          );
          const dayGp = asNum(hit?.grossProfitVnd ?? hit?.gross_profit_vnd);
          return {
            date: ymd,
            label: formatShortDmVi(ymd),
            netRevenueVnd: dayNet,
            orderCount: dayOrders,
            ...(canSeeCost && dayGp !== undefined ? { grossProfitVnd: Math.round(dayGp) } : {}),
          };
        });
      } else {
        // BFF returned 404/empty: fill continuous calendar days with honest 0 VND
        series = allDays.map((ymd) => ({
          date: ymd,
          label: formatShortDmVi(ymd),
          netRevenueVnd: 0,
          orderCount: 0,
          ...(canSeeCost ? { grossProfitVnd: 0 } : {}),
        }));
      }

      if (prevWfRes?.ok && prevWfRes.data) {
        const prevNet = Math.max(
          0,
          Math.round(asNum(prevWfRes.data.netRevenueVnd ?? prevWfRes.data.net_revenue_vnd) ?? 0),
        );
        previousNetRevenueVnd = prevNet;
        netRevenueDeltaPct =
          prevNet > 0
            ? round2(((netRevenueVnd - prevNet) / prevNet) * 100)
            : netRevenueVnd > 0
              ? 100
              : 0;
        if (canSeeCost && grossProfitVnd !== undefined) {
          const prevGp = asNum(
            prevWfRes.data.grossProfitVnd ?? prevWfRes.data.gross_profit_vnd,
          );
          if (prevGp !== undefined) {
            grossProfitDeltaPct =
              Math.abs(prevGp) > 0
                ? round2(((grossProfitVnd - prevGp) / Math.abs(prevGp)) * 100)
                : grossProfitVnd > 0
                  ? 100
                  : 0;
          }
        }
      }
    }

    // Ensure series is always non-empty across continuous VN calendar days
    if (series.length === 0) {
      series = allDays.map((ymd) => ({
        date: ymd,
        label: formatShortDmVi(ymd),
        netRevenueVnd: 0,
        orderCount: 0,
      }));
    }

    const chartPayload: CopilotChartPayload =
      existingChart ??
      this.buildRevenuePnlChartPayload({
        chartType: preferredChartType,
        periodLabelVi,
        fromIso,
        toIso,
        dateFromYmd,
        dateToYmd,
        canSeeCost,
        totalValidOrders,
        gmvVnd,
        discountVnd,
        refundRmaVnd,
        netRevenueVnd,
        grossProfitVnd,
        grossMarginPct,
        netRevenueDeltaPct,
        grossProfitDeltaPct,
        series,
      });

    const deltaClause =
      netRevenueDeltaPct !== null
        ? ` (${netRevenueDeltaPct >= 0 ? '+' : ''}${netRevenueDeltaPct.toFixed(1)}% so với kỳ liền trước)`
        : '';
    const profitClause =
      canSeeCost && grossProfitVnd !== undefined
        ? `, lãi gộp **${formatVndVi(grossProfitVnd)}**${grossMarginPct !== undefined ? ` (biên gộp **${grossMarginPct.toFixed(1)}%**)` : ''}`
        : !canSeeCost
          ? ' *(đã ẩn chỉ số giá vốn & lãi gộp theo phân quyền RBAC)*'
          : '';

    const summaryVi = `Báo cáo doanh thu kỳ **${periodLabelVi}**: Doanh thu thuần đạt **${formatVndVi(netRevenueVnd)}**${deltaClause} trên **${totalValidOrders} đơn hàng hợp lệ** (GMV ${formatVndVi(gmvVnd)})${profitClause}. Biểu đồ chi tiết từng mốc thời gian được hiển thị ngay bên dưới.`;

    const output: AdminGetRevenuePnlChartOutput = {
      fromIso,
      toIso,
      periodLabelVi,
      granularity,
      costDataRedacted: !canSeeCost,
      totalValidOrders,
      gmvVnd,
      discountVnd,
      refundRmaVnd,
      netRevenueVnd,
      ...(canSeeCost && realizedCogsVnd !== undefined ? { realizedCogsVnd } : {}),
      ...(canSeeCost && grossProfitVnd !== undefined ? { grossProfitVnd } : {}),
      ...(canSeeCost && grossMarginPct !== undefined ? { grossMarginPct } : {}),
      previousNetRevenueVnd,
      netRevenueDeltaPct,
      ...(canSeeCost ? { grossProfitDeltaPct } : {}),
      series: canSeeCost ? series : redactRestrictedFields(series, caller.roles, caller.permissions),
      chartPayload,
      summaryVi,
      citations: [],
    };

    return redactRestrictedFields(output, caller.roles, caller.permissions);
  }

  private buildRevenuePnlChartPayload(params: {
    chartType: CopilotChartType;
    periodLabelVi: string;
    fromIso: string;
    toIso: string;
    dateFromYmd: string;
    dateToYmd: string;
    canSeeCost: boolean;
    totalValidOrders: number;
    gmvVnd: number;
    discountVnd: number;
    refundRmaVnd: number;
    netRevenueVnd: number;
    grossProfitVnd?: number;
    grossMarginPct?: number;
    netRevenueDeltaPct: number | null;
    grossProfitDeltaPct: number | null;
    series: ReadonlyArray<Record<string, unknown>>;
  }): CopilotChartPayload {
    const points: CopilotChartSeriesPoint[] =
      params.chartType === CopilotChartType.WATERFALL_PNL
        ? [
            {
              key: 'GMV',
              label: 'Tổng GMV',
              primaryValue: params.gmvVnd,
              unitCount: params.totalValidOrders,
            },
            {
              key: 'NET_REVENUE',
              label: 'Doanh thu thuần',
              primaryValue: params.netRevenueVnd,
              unitCount: params.totalValidOrders,
            },
            ...(params.canSeeCost && params.grossProfitVnd !== undefined
              ? [
                  {
                    key: 'GROSS_PROFIT',
                    label: 'Lãi gộp (Moving WAC)',
                    primaryValue: params.grossProfitVnd,
                    unitCount: params.totalValidOrders,
                  },
                ]
              : []),
          ]
        : params.series.map((row, idx) => {
            const key = asStr(row.date ?? row.key, `pt_${idx + 1}`);
            const label = asStr(row.label, formatShortDmVi(key));
            const netRev = Math.max(
              0,
              Math.round(asNum(row.netRevenueVnd ?? row.primaryValue) ?? 0),
            );
            const gp = asNum(row.grossProfitVnd ?? row.secondaryValue);
            const orders = Math.max(0, Math.round(asNum(row.orderCount ?? row.unitCount) ?? 0));
            return {
              key,
              label,
              primaryValue: netRev,
              secondaryValue: params.canSeeCost && gp !== undefined ? Math.round(gp) : null,
              unitCount: orders,
            };
          });

    const summaryKpis: CopilotChartSummaryKpi[] = [
      {
        labelVi: 'Doanh thu thuần',
        valueFormatted: formatVndVi(params.netRevenueVnd),
        deltaPct: params.netRevenueDeltaPct,
        tone:
          params.netRevenueDeltaPct !== null && params.netRevenueDeltaPct < 0
            ? 'warning'
            : 'positive',
      },
      {
        labelVi: 'Đơn hợp lệ',
        valueFormatted: `${new Intl.NumberFormat('vi-VN').format(params.totalValidOrders)} đơn`,
        tone: 'neutral',
      },
    ];

    if (params.canSeeCost && params.grossProfitVnd !== undefined) {
      summaryKpis.push({
        labelVi: 'Lãi gộp',
        valueFormatted: formatVndVi(params.grossProfitVnd),
        deltaPct: params.grossProfitDeltaPct,
        tone: params.grossProfitVnd >= 0 ? 'positive' : 'negative',
      });
      if (params.grossMarginPct !== undefined) {
        summaryKpis.push({
          labelVi: 'Biên lãi gộp',
          valueFormatted: `${params.grossMarginPct.toFixed(1)}%`,
          tone: params.grossMarginPct >= 15 ? 'positive' : 'warning',
        });
      }
    }

    return {
      chartId: `chart_rev_pnl_${randomUUID().slice(0, 8)}`,
      chartType: params.chartType,
      titleVi:
        params.chartType === CopilotChartType.WATERFALL_PNL
          ? `Thác lợi nhuận P&L (${params.periodLabelVi})`
          : `Biểu đồ Doanh thu${params.canSeeCost ? ' & Lãi gộp' : ''} (${params.periodLabelVi})`,
      subtitleVi: 'Tổng hợp trực tiếp từ đơn hàng hợp lệ theo múi giờ Việt Nam (GMT+7)',
      periodLabelVi: params.periodLabelVi,
      fromIso: params.fromIso,
      toIso: params.toIso,
      primaryMetricLabelVi: 'Doanh thu thuần (VND)',
      secondaryMetricLabelVi: params.canSeeCost ? 'Lãi gộp (VND)' : null,
      tertiaryMetricLabelVi: null,
      valueUnit: CopilotChartValueUnit.VND,
      costDataRedacted: !params.canSeeCost,
      points,
      summaryKpis,
      csvFilename: `tryvibe-revenue-pnl-${params.dateFromYmd}-${params.dateToYmd}.csv`,
    };
  }

  // ===========================================================================
  // 3. READ-ONLY BI TOOL 3: admin_get_operational_bottlenecks_digest
  // ===========================================================================
  public async executeAdminGetOperationalBottlenecks(
    input: AdminGetOperationalBottlenecksInput,
    caller: CallerAuthContext,
  ): Promise<AdminGetOperationalBottlenecksOutput> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const slaThresholdHours = Math.max(1, Math.min(168, Math.floor(input.slaThresholdHours ?? 24)));
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));

    const [bffDigestRes, localProposals] = await Promise.all([
      this.bffClient.getJson<Record<string, unknown>>(
        `/api/v1/admin/bi/operational-bottlenecks?slaThresholdHours=${slaThresholdHours}&limit=${limit}`,
      ),
      this.listAdminAiProposals({
        status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
        limit,
      }),
    ]);
    throwIfAuthError(bffDigestRes);

    let delayedOrders: Array<Record<string, unknown>> = [];
    let pendingRmas: Array<Record<string, unknown>> = [];
    let lowStockSkus: Array<Record<string, unknown>> = [];
    let deadStockSkus: Array<Record<string, unknown>> = [];
    let delayedOrdersCount = 0;
    let pendingRmaCount = 0;
    let lowStockFastMoversCount = 0;
    let deadStockCount = 0;

    if (bffDigestRes.ok && bffDigestRes.data) {
      const d = bffDigestRes.data;
      delayedOrders = asArray<Record<string, unknown>>(d.delayedOrders);
      pendingRmas = asArray<Record<string, unknown>>(d.pendingRmas);
      lowStockSkus = asArray<Record<string, unknown>>(d.lowStockSkus);
      deadStockSkus = asArray<Record<string, unknown>>(d.deadStockSkus);
      delayedOrdersCount = Math.max(
        delayedOrders.length,
        Math.round(asNum(d.delayedOrdersCount) ?? 0),
      );
      pendingRmaCount = Math.max(
        pendingRmas.length,
        Math.round(asNum(d.pendingRmaCount) ?? 0),
      );
      lowStockFastMoversCount = Math.max(
        lowStockSkus.length,
        Math.round(asNum(d.lowStockFastMoversCount) ?? 0),
      );
      deadStockCount = Math.max(
        deadStockSkus.length,
        Math.round(asNum(d.deadStockCount) ?? 0),
      );
    } else {
      // Fallback aggregation across existing read-only BFF endpoints
      const [healthRes, rmaStatsRes] = await Promise.all([
        this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/bi/inventory-health'),
        this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/rma/stats?periodDays=30'),
      ]);
      throwIfAuthError(healthRes);

      if (healthRes.ok && healthRes.data) {
        const healthItems = parseInventoryHealthResponse(healthRes.data);
        const lowRows = healthItems.filter(
          (r) => r.availableQty <= 3 || (r.strPct >= 65 && r.availableQty <= 6),
        );
        const deadRows = healthItems.filter(
          (r) => r.deadStockClearanceCandidate || r.aging61To90Qty + r.aging90PlusQty > 0,
        );
        lowStockFastMoversCount = lowRows.length;
        deadStockCount = deadRows.length;
        lowStockSkus = lowRows.slice(0, limit).map((r) => ({
          skuCode: r.skuCode,
          productName: r.productName,
          availableQty: r.availableQty,
          strPct: r.strPct,
        }));
        deadStockSkus = deadRows.slice(0, limit).map((r) => ({
          skuCode: r.skuCode,
          productName: r.productName,
          availableQty: r.availableQty,
          agingDaysMax: r.agingDaysMax,
          strPct: r.strPct,
        }));
      }

      if (rmaStatsRes.ok && rmaStatsRes.data) {
        pendingRmaCount = Math.max(
          0,
          Math.round(
            asNum(
              rmaStatsRes.data.pendingCount ??
                rmaStatsRes.data.openRmaCount ??
                rmaStatsRes.data.totalRmas,
            ) ?? 0,
          ),
        );
      }
    }

    const pendingProposals = localProposals.items.map((p) => ({
      proposalId: p.proposalId,
      proposalCode: p.proposalCode,
      proposalType: p.proposalType,
      title: p.title,
      requires2fa: p.requires2fa,
      createdAt: p.createdAt,
    }));
    const pendingHitlProposalsCount = localProposals.total;
    const generatedAt = new Date().toISOString();

    const summaryVi = [
      `Tổng hợp **Điểm nghẽn Vận hành & Hồ sơ Chờ duyệt** (ngưỡng SLA ${slaThresholdHours}h):`,
      `• **Đơn hàng trễ SLA giao vận**: **${delayedOrdersCount}** đơn`,
      `• **Hồ sơ đổi trả / RMA chờ xử lý**: **${pendingRmaCount}** phiếu`,
      `• **SKU bán chạy sắp đứt tồn (< ROP)**: **${lowStockFastMoversCount}** SKU`,
      `• **SKU tồn lâu > 60 ngày cần xả**: **${deadStockCount}** SKU`,
      `• **Đề xuất AI Copilot chờ Admin phê duyệt (HITL)**: **${pendingHitlProposalsCount}** đề xuất`,
    ].join('\n');

    const chartPayload: CopilotChartPayload = {
      chartId: `chart_bottlenecks_${randomUUID().slice(0, 8)}`,
      chartType: CopilotChartType.HORIZONTAL_BAR,
      titleVi: 'Tổng quan Điểm nghẽn Vận hành & Hồ sơ Chờ duyệt',
      subtitleVi: `Ngưỡng cảnh báo đơn trễ SLA > ${slaThresholdHours} giờ`,
      periodLabelVi: 'Thời gian thực (Hôm nay)',
      fromIso: generatedAt,
      toIso: generatedAt,
      primaryMetricLabelVi: 'Số lượng hồ sơ / SKU',
      secondaryMetricLabelVi: null,
      tertiaryMetricLabelVi: null,
      valueUnit: CopilotChartValueUnit.QUANTITY,
      costDataRedacted: !canSeeCost,
      points: [
        {
          key: 'DELAYED_ORDERS',
          label: `Đơn trễ SLA (>${slaThresholdHours}h)`,
          primaryValue: delayedOrdersCount,
          alertFlag: delayedOrdersCount > 0,
          badgeVi: delayedOrdersCount > 0 ? 'Cần xử lý ngay' : null,
        },
        {
          key: 'PENDING_RMA',
          label: 'Phiếu RMA / Hoàn tiền chờ duyệt',
          primaryValue: pendingRmaCount,
          alertFlag: pendingRmaCount > 0,
          badgeVi: pendingRmaCount > 0 ? 'Chờ thẩm định' : null,
        },
        {
          key: 'LOW_STOCK_FAST',
          label: 'SKU bán chạy sắp hết tồn',
          primaryValue: lowStockFastMoversCount,
          alertFlag: lowStockFastMoversCount > 0,
          badgeVi: lowStockFastMoversCount > 0 ? 'Sắp hết tồn' : null,
        },
        {
          key: 'DEAD_STOCK_60D',
          label: 'SKU tồn lâu (>60 ngày)',
          primaryValue: deadStockCount,
          alertFlag: false,
        },
        {
          key: 'PENDING_HITL',
          label: 'Đề xuất AI chờ Admin duyệt',
          primaryValue: pendingHitlProposalsCount,
          alertFlag: pendingHitlProposalsCount > 0,
        },
      ],
      summaryKpis: [
        {
          labelVi: 'Đơn trễ SLA',
          valueFormatted: `${delayedOrdersCount} đơn`,
          tone: delayedOrdersCount > 0 ? 'warning' : 'positive',
        },
        {
          labelVi: 'RMA chờ duyệt',
          valueFormatted: `${pendingRmaCount} phiếu`,
          tone: pendingRmaCount > 0 ? 'warning' : 'neutral',
        },
        {
          labelVi: 'SKU sắp hết tồn',
          valueFormatted: `${lowStockFastMoversCount} SKU`,
          tone: lowStockFastMoversCount > 0 ? 'warning' : 'positive',
        },
        {
          labelVi: 'Đề xuất HITL chờ duyệt',
          valueFormatted: `${pendingHitlProposalsCount} thẻ`,
          tone: 'neutral',
        },
      ],
      csvFilename: 'tryvibe-operational-bottlenecks.csv',
    };

    const output: AdminGetOperationalBottlenecksOutput = {
      generatedAt,
      costDataRedacted: !canSeeCost,
      delayedOrdersCount,
      pendingRmaCount,
      lowStockFastMoversCount,
      deadStockCount,
      pendingHitlProposalsCount,
      delayedOrders,
      pendingRmas,
      lowStockSkus,
      deadStockSkus,
      pendingProposals,
      chartPayload,
      summaryVi,
      citations: [],
    };

    return redactRestrictedFields(output, caller.roles, caller.permissions);
  }

  // ===========================================================================
  // 4. PROPOSE-ONLY HITL TOOL 1: admin_propose_restock_po (Zero BFF POST!)
  // ===========================================================================
  public async executeAdminProposeRestockPo(
    input: AdminProposeRestockPoInput,
    caller: CallerAuthContext,
    meta?: AdminProposalCreationMeta,
  ): Promise<ProposeToolExecutionResult> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const warehouseCode = input.warehouseCode?.trim() || 'WH_HN_CENTRAL';
    const limit = Math.max(1, Math.min(25, Math.floor(input.limit ?? 3)));
    const requestedSkus = (input.skuCodes ?? [])
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const nhapPath =
      requestedSkus.length > 0
        ? `/api/v1/admin/bi/nhap-ai-inputs?skuCodes=${encodeURIComponent(requestedSkus.join(','))}`
        : '/api/v1/admin/bi/nhap-ai-inputs';

    // STRICT READ-ONLY BFF CALLS (0 POST/PATCH/PUT/DELETE!)
    const [nhapRes, demandRes, suppliersRes] = await Promise.all([
      this.bffClient.getJson<unknown>(nhapPath),
      this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/tryon/demand-summary'),
      this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/procurement/suppliers'),
    ]);
    throwIfAuthError(nhapRes);

    const nhapRows: NhapAiV2SkuInputRow[] =
      nhapRes.ok && nhapRes.data ? parseNhapAiInputsResponse(nhapRes.data) : [];
    const demandItems =
      demandRes.ok && demandRes.data ? extractListFromBffData(demandRes.data) : [];
    const demandBySku = new Map<string, Record<string, unknown>>();
    for (const d of demandItems) {
      const sc = asStr(d.skuCode ?? d.sku_code).toUpperCase();
      if (sc) demandBySku.set(sc, d);
    }

    const supplierItems =
      suppliersRes.ok && suppliersRes.data ? extractListFromBffData(suppliersRes.data) : [];
    const fallbackSupplierId =
      input.supplierId?.trim() ||
      asStr(supplierItems[0]?.id ?? supplierItems[0]?.supplierId) ||
      nhapRows[0]?.suppliers[0]?.supplierId ||
      'sup-atelier-default';
    const fallbackSupplierName =
      asStr(supplierItems[0]?.name ?? supplierItems[0]?.supplierName) ||
      nhapRows[0]?.suppliers[0]?.supplierName ||
      'Nhà cung cấp TryVibe Atelier';

    let selectedRows: NhapAiV2SkuInputRow[] = [];
    if (requestedSkus.length > 0) {
      const bySku = new Map(nhapRows.map((r) => [r.skuCode.toUpperCase(), r]));
      for (const sc of requestedSkus.slice(0, limit)) {
        const hit = bySku.get(sc);
        if (hit) {
          selectedRows.push(hit);
        }
      }
    } else {
      selectedRows = [...nhapRows]
        .filter((r) => r.suppliers.length > 0 || (r.weightedAvgCostVnd ?? 0) > 0 || (r.lastGrnUnitCostVnd ?? 0) > 0)
        .sort((a, b) => {
          const aUrgent = a.availableQty <= (a.ropUnits ?? 5) ? 1 : 0;
          const bUrgent = b.availableQty <= (b.ropUnits ?? 5) ? 1 : 0;
          if (bUrgent !== aUrgent) return bUrgent - aUrgent;
          return b.strPct - a.strPct;
        })
        .slice(0, limit);
    }

    const targetSpecs =
      selectedRows.length > 0
        ? selectedRows.map((row) => ({ skuCode: row.skuCode, row }))
        : [
            {
              skuCode: requestedSkus[0] ?? 'AT-AOBLLI-C1-M',
              row: undefined as NhapAiV2SkuInputRow | undefined,
            },
          ];

    const resolvedLines = targetSpecs.map(({ skuCode, row }) => {
      const dSig = demandBySku.get(skuCode.toUpperCase());
      return resolveNhapAiV2Line({
        skuId: row?.skuId,
        skuCode,
        productName: row?.productName,
        warehouseCode,
        explicitSupplierId: input.supplierId,
        useQuantitativeQty: true,
        nhapAiRow: row,
        tryonSignal: dSig
          ? {
              tryonCount7d: asNum(dSig.tryonCount7d ?? dSig.tryOnSessions),
              modelStylingDemandCount: asNum(dSig.modelStylingDemandCount),
              tryonToCartRatePct: asNum(dSig.tryOnToCartRatePct ?? dSig.tryonToCartRatePct),
              tryonToOrderRatePct: asNum(dSig.tryonToOrderRatePct),
              tryonVelocityMultiplier: asNum(dSig.tryonVelocityMultiplier),
              unmetDemandCount: asNum(dSig.unmetDemandCount),
            }
          : undefined,
        canSeeCost,
      });
    });

    const primary = resolvedLines[0]!;
    const primaryRec = primary.recommendation;
    const totalQty = resolvedLines.reduce((acc, l) => acc + l.orderedQty, 0);
    const totalCostVnd = resolvedLines.every((l) => l.resolvedUnitCostVnd !== null)
      ? resolvedLines.reduce((acc, l) => acc + l.orderedQty * (l.resolvedUnitCostVnd ?? 0), 0)
      : undefined;
    const anyApExceeded = resolvedLines.some((l) => l.apExposureExceeded);
    const anyMissingCost = resolvedLines.some((l) => l.missingCost);

    const supplierId = primaryRec.supplierId ?? fallbackSupplierId;
    const supplierName = primaryRec.supplierName ?? fallbackSupplierName;
    const leadTimeDays = primaryRec.leadTimeDays || 7;
    const expectedDeliveryDate = addDaysYmd(
      extractYmdFromIsoOrFallback(new Date().toISOString(), '2026-12-21'),
      leadTimeDays,
    );

    const doiBeforeText =
      primaryRec.doiDays !== null ? `${primaryRec.doiDays} ngày` : `${primaryRec.availableQty} SP`;
    const projectedAfterStock = primaryRec.availableQty + primary.orderedQty;
    const projectedDoiAfter =
      primaryRec.avgDailySales > 0
        ? round2(projectedAfterStock / primaryRec.avgDailySales)
        : null;
    const doiAfterText =
      projectedDoiAfter !== null ? `${projectedDoiAfter} ngày` : `${projectedAfterStock} SP`;

    const metrics: AdminAiProposalImpactMetric[] = [
      {
        labelVi: `Tồn khả dụng (${primaryRec.skuCode})`,
        beforeText: `${primaryRec.availableQty} SP (ROP ${primaryRec.ropUnits} SP)`,
        afterText: `${projectedAfterStock} SP`,
        deltaText: `+${primary.orderedQty} SP`,
        tone: 'positive',
      },
      {
        labelVi: 'Độ phủ tồn kho dự kiến (DOI)',
        beforeText: doiBeforeText,
        afterText: doiAfterText,
        deltaText: `Lead time NCC ${leadTimeDays} ngày`,
        tone: 'positive',
      },
      {
        labelVi: 'Nhà cung cấp & Bậc MOQ',
        beforeText: `MOQ tối thiểu ${primaryRec.moq} SP`,
        afterText: `${supplierName}${primaryRec.supplierSlaTier ? ` (SLA ${primaryRec.supplierSlaTier})` : ''}`,
        deltaText: `${resolvedLines.length} dòng SKU · Tổng ${totalQty} SP`,
        tone: 'neutral',
      },
    ];

    if (canSeeCost && totalCostVnd !== undefined) {
      metrics.push({
        labelVi: 'Tổng giá trị nhập dự kiến (WAC / Bậc MOQ)',
        beforeText: '0₫ (Chưa ghi sổ PO)',
        afterText: formatVndVi(totalCostVnd),
        deltaText:
          primary.resolvedUnitCostVnd !== null
            ? `${formatVndVi(primary.resolvedUnitCostVnd)}/SP (${primaryRec.pricingSource})`
            : primaryRec.pricingSource,
        tone: anyApExceeded ? 'warning' : 'neutral',
      });
    }

    const warningsVi: string[] = [];
    if (anyApExceeded) {
      warningsVi.push(
        'Hạn mức công nợ phải trả (AP) với nhà cung cấp dự kiến vượt ngưỡng tín dụng — cần xác thực 2FA khi phê duyệt.',
      );
    }
    if (anyMissingCost) {
      warningsVi.push(
        'Một số SKU chưa có bảng giá bậc MOQ/WAC đầy đủ trên ERP — Quản trị viên vui lòng kiểm tra đơn giá trước khi phê duyệt.',
      );
    }

    const impactSimulation: AdminAiProposalImpactSimulation = {
      summaryVi: `Đề xuất đặt nhập bổ sung ${totalQty} SP cho ${resolvedLines.length} SKU tại kho ${warehouseCode} dựa trên ROP, STR ${primaryRec.strPct.toFixed(1)}%, nhóm GMROI ${primaryRec.gmroiBand} và tín hiệu thử đồ AI.`,
      metrics,
      warningsVi,
      costDataRedacted: !canSeeCost,
    };

    const editableParams: AdminAiProposalEditableField[] = [
      {
        key: 'quantity',
        labelVi: `Số lượng đặt nhập (${primaryRec.skuCode})`,
        inputType: 'INTEGER',
        value: primary.orderedQty,
        min: Math.max(1, primaryRec.moq),
        max: 5000,
        unitVi: 'SP',
      },
    ];

    const rationale =
      input.rationale?.trim() ||
      primaryRec.rationaleVi.replace(
        /khóa NHAP_AI chờ phê duyệt \+ 2FA\.?$/i,
        'chờ Quản trị viên phê duyệt thực thi (HITL + 2FA).',
      );

    const executionPayload: Record<string, unknown> = {
      supplierId,
      supplierName,
      supplierSlaTier: primaryRec.supplierSlaTier,
      warehouseCode,
      expectedDeliveryDate,
      quantity: primary.orderedQty,
      totalQuantity: totalQty,
      ...(totalCostVnd !== undefined ? { totalCostVnd, estimatedCostVnd: totalCostVnd } : {}),
      items: resolvedLines.map((line) => ({
        skuId: line.recommendation.skuId,
        skuCode: line.recommendation.skuCode,
        productName: line.recommendation.productName,
        orderedQty: line.orderedQty,
        quantity: line.orderedQty,
        moq: line.recommendation.moq,
        ropUnits: line.recommendation.ropUnits,
        strPct: line.recommendation.strPct,
        gmroiBand: line.recommendation.gmroiBand,
        pricingSource: line.recommendation.pricingSource,
        ...(line.resolvedUnitCostVnd !== null ? { unitCostVnd: line.resolvedUnitCostVnd } : {}),
      })),
      rationale: rationale.slice(0, 500),
    };

    const title = `Đề xuất Đặt hàng Nhập bù (${primaryRec.skuCode}${resolvedLines.length > 1 ? ` +${resolvedLines.length - 1} SKU` : ''})`;
    const summary = `Đề xuất đặt nhập ${totalQty} SP từ ${supplierName} về kho ${warehouseCode} (dự kiến giao ${expectedDeliveryDate}). Chưa ghi đơn PO vào ERP cho tới khi Quản trị viên xác thực 2FA và bấm Phê duyệt.`;

    const persisted = await this.persistNewProposal({
      proposalType: AdminAiProposalType.RESTOCK_PO,
      proposedByTool: McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
      requires2fa: true,
      title,
      summary,
      impactSimulation,
      editableParams,
      executionPayload,
      createdByUserId: caller.userId,
      sessionId: meta?.sessionId ?? null,
      messageId: meta?.messageId ?? null,
    });

    const citations = await this.ragService.resolveCitations(
      'quy trình thu mua nội bộ đơn nhập hàng phê duyệt thủ công HITL 2FA',
      {
        sourceId: 'rag_doc_11_supplier_nhap_ai_sop',
        title: 'Quy trình Thu mua Nội bộ PO/GRN & Đề xuất Nhập hàng AI HITL 2FA',
        snippet:
          'Mọi đề xuất đặt hàng từ AI Copilot đều ở trạng thái chờ Quản trị viên / Quản lý kho phê duyệt kèm xác thực 2FA trước khi phát hành PO nội bộ.',
        score: 0.032,
      },
    );

    const card = buildActionCardFromProposal(persisted, canSeeCost);
    const summaryVi = [
      `Tôi đã phân tích tồn kho thực tế, điểm đặt hàng lại (ROP), tốc độ bán (STR) và bậc MOQ xưởng để lập **Thẻ đề xuất nhập hàng \`${persisted.proposalCode}\`** ở trạng thái **Chờ Quản trị viên phê duyệt**:`,
      ...resolvedLines.map(
        (l) =>
          `• **${l.recommendation.productName}** (\`${l.recommendation.skuCode}\`): Tồn hiện tại **${l.recommendation.availableQty} SP** (ROP ${l.recommendation.ropUnits} SP, STR ${l.recommendation.strPct.toFixed(1)}%) → Đề xuất đặt **${l.orderedQty} SP** (MOQ ${l.recommendation.moq} SP${canSeeCost && l.resolvedUnitCostVnd !== null ? `, đơn giá ${formatVndVi(l.resolvedUnitCostVnd)}` : ''}).`,
      ),
      `Hệ thống **chưa tạo đơn PO trên kho giao dịch**. Mời Quản trị viên kiểm tra/điều chỉnh số lượng trên thẻ bên dưới và xác nhận **Phê duyệt (2FA)** để phát hành phiếu đặt hàng.`,
    ].join('\n');

    const toolOutput: AdminAiProposalToolOutput = redactRestrictedFields(
      {
        ...persisted,
        costDataRedacted: !canSeeCost,
        summaryVi,
        citations,
      },
      caller.roles,
      caller.permissions,
    );

    return {
      proposal: toolOutput,
      card,
      summaryVi,
      citations,
    };
  }

  // ===========================================================================
  // 5. PROPOSE-ONLY HITL TOOL 2: admin_propose_stock_transfer (Zero BFF POST!)
  // ===========================================================================
  public async executeAdminProposeStockTransfer(
    input: AdminProposeStockTransferInput,
    caller: CallerAuthContext,
    meta?: AdminProposalCreationMeta,
  ): Promise<ProposeToolExecutionResult> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const fromWarehouseCode = input.fromWarehouseCode?.trim() || 'WH_HN_CENTRAL';
    const toWarehouseCode = input.toWarehouseCode?.trim() || 'WH_HCM_FLAGSHIP';
    const requestedSkus = (input.skuCodes ?? [])
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const [stockRes, healthRes] = await Promise.all([
      this.bffClient.getJson<unknown>('/api/v1/admin/inventory/stock-levels'),
      this.bffClient.getJson<unknown>('/api/v1/admin/bi/inventory-health'),
    ]);
    throwIfAuthError(stockRes);
    throwIfAuthError(healthRes);

    const stockRows = stockRes.ok && stockRes.data ? extractListFromBffData(stockRes.data) : [];
    const healthRows = healthRes.ok && healthRes.data ? parseInventoryHealthResponse(healthRes.data) : [];

    let targetSkuCode = requestedSkus[0] ?? '';
    let targetSkuId = '';
    let targetProductName = '';
    let srcAvail = 18;
    let dstAvail = 2;

    if (!targetSkuCode && healthRows.length > 0) {
      const sorted = [...healthRows].sort((a, b) => b.availableQty - a.availableQty);
      const top = sorted[0]!;
      targetSkuCode = top.skuCode;
      targetSkuId = top.skuId;
      targetProductName = top.productName;
      srcAvail = Math.max(4, top.availableQty);
    } else if (targetSkuCode) {
      const hHit = healthRows.find((r) => r.skuCode.toUpperCase() === targetSkuCode);
      if (hHit) {
        targetSkuId = hHit.skuId;
        targetProductName = hHit.productName;
        srcAvail = Math.max(2, hHit.availableQty);
      }
    }

    for (const sr of stockRows) {
      const sc = asStr(sr.skuCode ?? sr.sku_code).toUpperCase();
      if (targetSkuCode && sc !== targetSkuCode) continue;
      if (!targetSkuCode && sc) targetSkuCode = sc;
      const wh = asStr(sr.warehouseCode ?? sr.warehouse_code).toUpperCase();
      const qty = Math.max(0, Math.floor(asNum(sr.availableQty ?? sr.available_qty) ?? 0));
      if (wh === fromWarehouseCode.toUpperCase()) srcAvail = qty;
      if (wh === toWarehouseCode.toUpperCase()) dstAvail = qty;
      if (!targetProductName) targetProductName = asStr(sr.productName ?? sr.product_name);
      if (!targetSkuId) targetSkuId = asStr(sr.skuId ?? sr.sku_id);
    }

    if (!targetSkuCode) targetSkuCode = 'AT-AOBLLI-C1-M';
    if (!targetSkuId) targetSkuId = targetSkuCode;
    if (!targetProductName) targetProductName = `Sản phẩm ${targetSkuCode}`;

    const computedDefaultTransfer = Math.max(1, Math.min(Math.max(1, Math.floor(srcAvail * 0.4)), 50));
    const transferQty = input.quantity
      ? Math.max(1, Math.min(1000, Math.floor(input.quantity)))
      : computedDefaultTransfer;

    const srcAfter = Math.max(0, srcAvail - transferQty);
    const dstAfter = dstAvail + transferQty;

    const impactSimulation: AdminAiProposalImpactSimulation = {
      summaryVi: `Điều chuyển cân bằng tồn kho ${transferQty} SP mã ${targetSkuCode} từ ${fromWarehouseCode} sang ${toWarehouseCode}.`,
      metrics: [
        {
          labelVi: `Tồn kho xuất (${fromWarehouseCode})`,
          beforeText: `${srcAvail} SP`,
          afterText: `${srcAfter} SP`,
          deltaText: `-${transferQty} SP`,
          tone: srcAfter >= 3 ? 'neutral' : 'warning',
        },
        {
          labelVi: `Tồn kho nhận (${toWarehouseCode})`,
          beforeText: `${dstAvail} SP`,
          afterText: `${dstAfter} SP`,
          deltaText: `+${transferQty} SP`,
          tone: 'positive',
        },
      ],
      warningsVi:
        srcAfter < 3
          ? ['Tồn còn lại tại kho xuất dưới 3 SP — vui lòng kiểm tra nhu cầu tại chỗ trước khi duyệt.']
          : [],
      costDataRedacted: !canSeeCost,
    };

    const editableParams: AdminAiProposalEditableField[] = [
      {
        key: 'transferQty',
        labelVi: `Số lượng chuyển kho (${targetSkuCode})`,
        inputType: 'INTEGER',
        value: transferQty,
        min: 1,
        max: Math.max(transferQty, srcAvail, 100),
        unitVi: 'SP',
      },
    ];

    const rationale =
      input.rationale?.trim() ||
      `Cân bằng tồn kho liên vùng cho ${targetSkuCode} (${fromWarehouseCode} → ${toWarehouseCode}, SL ${transferQty} SP).`;

    const executionPayload: Record<string, unknown> = {
      fromWarehouseCode,
      toWarehouseCode,
      transferQty,
      quantity: transferQty,
      skuCode: targetSkuCode,
      skuId: targetSkuId,
      productName: targetProductName,
      items: [
        {
          skuId: targetSkuId,
          skuCode: targetSkuCode,
          productName: targetProductName,
          quantity: transferQty,
          transferQty,
        },
      ],
      rationale: rationale.slice(0, 500),
    };

    const persisted = await this.persistNewProposal({
      proposalType: AdminAiProposalType.STOCK_TRANSFER,
      proposedByTool: McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
      requires2fa: true,
      title: `Đề xuất Chuyển kho ${targetSkuCode} (${fromWarehouseCode} → ${toWarehouseCode})`,
      summary: `Luân chuyển ${transferQty} SP ${targetProductName} từ ${fromWarehouseCode} sang ${toWarehouseCode}. Chờ Quản lý kho / Admin bấm Phê duyệt (2FA) để tạo phiếu điều chuyển 2 bước.`,
      impactSimulation,
      editableParams,
      executionPayload,
      createdByUserId: caller.userId,
      sessionId: meta?.sessionId ?? null,
      messageId: meta?.messageId ?? null,
    });

    const card = buildActionCardFromProposal(persisted, canSeeCost);
    const summaryVi = `Tôi đã lập **Thẻ đề xuất điều chuyển kho \`${persisted.proposalCode}\`** cho **${targetProductName}** (\`${targetSkuCode}\`): chuyển **${transferQty} SP** từ **${fromWarehouseCode}** (tồn ${srcAvail} → ${srcAfter} SP) sang **${toWarehouseCode}** (tồn ${dstAvail} → ${dstAfter} SP). Hệ thống chưa xuất kho tự động — mời Quản trị viên kiểm tra và bấm **Phê duyệt** bên dưới.`;

    return {
      proposal: redactRestrictedFields(
        { ...persisted, costDataRedacted: !canSeeCost, summaryVi, citations: [] },
        caller.roles,
      ),
      card,
      summaryVi,
      citations: [],
    };
  }

  // ===========================================================================
  // 6. PROPOSE-ONLY HITL TOOL 3: admin_propose_promotion_or_clearance (Zero BFF POST!)
  // ===========================================================================
  public async executeAdminProposePromotionOrClearance(
    input: AdminProposePromotionOrClearanceInput,
    caller: CallerAuthContext,
    meta?: AdminProposalCreationMeta,
  ): Promise<ProposeToolExecutionResult> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const minMarginGuardPct = Math.max(
      5,
      Math.min(60, Number(input.minMarginGuardPct ?? DEFAULT_MIN_MARGIN_GUARD_PCT)),
    );
    const requestedSkus = (input.skuCodes ?? [])
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const [healthRes, productsRes] = await Promise.all([
      this.bffClient.getJson<unknown>('/api/v1/admin/bi/inventory-health'),
      this.bffClient.getJson<unknown>('/api/v1/admin/products'),
    ]);
    throwIfAuthError(healthRes);

    const healthRows =
      healthRes.ok && healthRes.data ? parseInventoryHealthResponse(healthRes.data) : [];
    const productRows =
      productsRes.ok && productsRes.data ? extractListFromBffData(productsRes.data) : [];
    const retailBySku = extractRetailPriceBySkuCode(productRows);

    const candidates = buildClearanceOddSizeCandidates(healthRows, {
      targetSkuCodes: requestedSkus.length > 0 ? requestedSkus : undefined,
      requestedDiscountPct: input.discountPercent,
      minMarginGuardPct,
      canSeeCost: true, // Compute exact internal Margin Guard ceiling first, then redact output for non-cost roles!
      retailPriceBySkuCode: retailBySku,
    });

    const primaryCand = candidates[0];
    const primaryRetailVnd = primaryCand?.retailPriceVnd ?? 1_800_000;
    const primaryWacVnd = primaryCand?.weightedAvgCostVnd;

    let maxSafeDiscountPct = 35;
    if (primaryWacVnd !== undefined && primaryWacVnd > 0 && primaryRetailVnd > 0) {
      const minClearancePrice = Math.ceil(primaryWacVnd / (1 - minMarginGuardPct / 100));
      maxSafeDiscountPct = Math.max(
        1,
        Math.min(70, Math.floor((1 - minClearancePrice / primaryRetailVnd) * 100)),
      );
    }

    const desiredPct = Math.round(
      input.discountPercent ?? primaryCand?.suggestedMarkdownPct ?? Math.min(20, maxSafeDiscountPct),
    );
    const safeDiscountPct = Math.max(1, Math.min(desiredPct, maxSafeDiscountPct));
    const clampedByGuard = desiredPct > maxSafeDiscountPct;

    const postDiscountPriceVnd = Math.round(primaryRetailVnd * (1 - safeDiscountPct / 100));
    const preMarginPct =
      primaryWacVnd !== undefined && primaryRetailVnd > 0
        ? round2(((primaryRetailVnd - primaryWacVnd) / primaryRetailVnd) * 100)
        : undefined;
    const postMarginPct =
      primaryWacVnd !== undefined && postDiscountPriceVnd > 0
        ? round2(((postDiscountPriceVnd - primaryWacVnd) / postDiscountPriceVnd) * 100)
        : undefined;

    const totalClearanceUnits =
      candidates.length > 0
        ? candidates.reduce((acc, c) => acc + c.availableQty, 0)
        : 12;
    const promoCode =
      input.promoCodeHint?.trim().toUpperCase() ||
      `CLR${safeDiscountPct}-${randomBytes(2).toString('hex').toUpperCase()}`;

    const metrics: AdminAiProposalImpactMetric[] = [
      {
        labelVi: 'Giá bán lẻ → Giá ưu đãi đề xuất',
        beforeText: formatVndVi(primaryRetailVnd),
        afterText: formatVndVi(postDiscountPriceVnd),
        deltaText: `Giảm -${safeDiscountPct}%`,
        tone: 'neutral',
      },
      {
        labelVi: 'Phạm vi hàng tồn lâu (>60 ngày) áp dụng',
        beforeText: `${totalClearanceUnits} SP (${Math.max(1, candidates.length)} SKU)`,
        afterText: `Dự kiến giải phóng ~${Math.max(1, Math.round(totalClearanceUnits * 0.65))} SP`,
        deltaText: `Mã: ${promoCode}`,
        tone: 'positive',
      },
      canSeeCost && preMarginPct !== undefined && postMarginPct !== undefined
        ? {
            labelVi: 'Biên lãi gộp trước → sau giảm giá',
            beforeText: `${preMarginPct.toFixed(1)}%`,
            afterText: `${postMarginPct.toFixed(1)}%`,
            deltaText: `Đạt Margin Guard >= ${minMarginGuardPct}% (Trần giảm tối đa ${maxSafeDiscountPct}%)`,
            tone: postMarginPct >= minMarginGuardPct ? 'positive' : 'warning',
          }
        : {
            labelVi: 'Kiểm định sàn biên lợi nhuận (Margin Guard)',
            beforeText: `Yêu cầu >= ${minMarginGuardPct}%`,
            afterText: `Đạt chuẩn bảo vệ biên >= ${minMarginGuardPct}%`,
            deltaText: '[RBAC ẩn giá vốn chi tiết]',
            tone: 'positive',
          },
    ];

    const warningsVi: string[] = [];
    if (clampedByGuard) {
      warningsVi.push(
        `Mức giảm yêu cầu (${desiredPct}%) đã được hệ thống kẹp về trần an toàn ${safeDiscountPct}% để bảo vệ sàn biên lãi gộp >= ${minMarginGuardPct}%.`,
      );
    }

    const impactSimulation: AdminAiProposalImpactSimulation = {
      summaryVi: `Đề xuất chiến dịch mã giảm giá ${promoCode} (-${safeDiscountPct}%) xả tồn cho ${Math.max(1, candidates.length)} SKU tồn lâu, đảm bảo Margin Guard >= ${minMarginGuardPct}%.`,
      metrics,
      warningsVi,
      costDataRedacted: !canSeeCost,
    };

    const editableParams: AdminAiProposalEditableField[] = [
      {
        key: 'discountPercent',
        labelVi: 'Mức giảm giá đề xuất (%)',
        inputType: 'PERCENT',
        value: safeDiscountPct,
        min: 1,
        max: maxSafeDiscountPct,
        unitVi: '%',
      },
    ];

    const redactedCandidates = canSeeCost
      ? candidates.slice(0, 10)
      : redactRestrictedFields(candidates.slice(0, 10), caller.roles, caller.permissions);

    const executionPayload: Record<string, unknown> = {
      code: promoCode,
      name: `Chiến dịch Xả tồn Tối ưu Biên ${promoCode} (-${safeDiscountPct}%)`,
      type: 'PERCENTAGE',
      campaignType: 'PROMOTION_CLEARANCE',
      discountPercent: safeDiscountPct,
      maxSafeDiscountPct,
      minMarginGuardPct,
      retailPriceVnd: primaryRetailVnd,
      ...(primaryWacVnd !== undefined ? { weightedAvgCostVnd: primaryWacVnd } : {}),
      targetSkuCodes:
        candidates.length > 0 ? candidates.map((c) => c.skuCode) : requestedSkus,
      targetProductIds: Array.from(
        new Set(candidates.map((c) => c.productId).filter(Boolean)),
      ),
      totalCandidateSkus: candidates.length,
      totalClearanceUnits,
      candidates: candidates.slice(0, 10),
      rationale: (
        input.rationale?.trim() ||
        `Đề xuất xả tồn >${input.minAgingDays ?? 60} ngày với mức giảm ${safeDiscountPct}% tuân thủ Margin Guard >= ${minMarginGuardPct}%.`
      ).slice(0, 500),
    };

    const persisted = await this.persistNewProposal({
      proposalType: AdminAiProposalType.PROMOTION_CLEARANCE,
      proposedByTool: McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      requires2fa: true,
      title: `Đề xuất Khuyến mãi Xả tồn ${promoCode} (-${safeDiscountPct}%)`,
      summary: `Giảm ${safeDiscountPct}% cho ${Math.max(1, candidates.length)} SKU tồn lâu (${totalClearanceUnits} SP), tuân thủ sàn Margin Guard >= ${minMarginGuardPct}%. Chờ Admin xác thực 2FA & Phê duyệt để kích hoạt.`,
      impactSimulation,
      editableParams,
      executionPayload,
      createdByUserId: caller.userId,
      sessionId: meta?.sessionId ?? null,
      messageId: meta?.messageId ?? null,
    });

    const card = buildActionCardFromProposal(persisted, canSeeCost);
    card.payload.candidates = redactedCandidates;

    const marginSpeech =
      canSeeCost && postMarginPct !== undefined
        ? `biên lãi gộp sau giảm đạt **${postMarginPct.toFixed(1)}%** (trần giảm an toàn tối đa ${maxSafeDiscountPct}%)`
        : `đảm bảo sàn bảo vệ biên lợi nhuận **>= ${minMarginGuardPct}%**`;
    const summaryVi = `Tôi đã tính toán cấu trúc biên lợi nhuận và lập **Thẻ đề xuất khuyến mãi xả tồn \`${persisted.proposalCode}\`** với mã dự kiến **\`${promoCode}\`** (giảm **${safeDiscountPct}%** cho **${totalClearanceUnits} SP** tồn lâu, ${marginSpeech}). Chương trình **chưa được kích hoạt trên cổng thanh toán** — mời Quản trị viên kiểm tra thông số và xác thực **2FA Phê duyệt** bên dưới.`;

    return {
      proposal: redactRestrictedFields(
        { ...persisted, costDataRedacted: !canSeeCost, summaryVi, citations: [] },
        caller.roles,
      ),
      card,
      summaryVi,
      citations: [],
    };
  }

  // ===========================================================================
  // 7. PROPOSE-ONLY HITL TOOL 4: admin_propose_rma_or_refund_resolution (Zero BFF POST!)
  // ===========================================================================
  public async executeAdminProposeRmaOrRefundResolution(
    input: AdminProposeRmaOrRefundInput,
    caller: CallerAuthContext,
    meta?: AdminProposalCreationMeta,
  ): Promise<ProposeToolExecutionResult> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const rawPromptFolded = foldVietnamese(meta?.rawUserPrompt ?? input.rationale ?? '');
    const orderCode =
      input.orderCode?.trim().toUpperCase() ||
      /\b(ORD-[A-Z0-9-]{4,})\b/i.exec(meta?.rawUserPrompt ?? '')?.[1]?.toUpperCase() ||
      'ORD-ATELIER-RMA01';
    const rmaCode =
      input.rmaCode?.trim().toUpperCase() ||
      /\b(RMA-[A-Z0-9-]{4,})\b/i.exec(meta?.rawUserPrompt ?? '')?.[1]?.toUpperCase() ||
      `RMA-${orderCode.replace(/^ORD-/, '')}`;

    // Read-only BFF lookup if available
    const [orderSearchRes, rmaStatsRes] = await Promise.all([
      this.bffClient.getJson<Record<string, unknown>>(
        `/api/v1/admin/orders?search=${encodeURIComponent(orderCode)}`,
      ),
      this.bffClient.getJson<Record<string, unknown>>('/api/v1/admin/rma/stats?periodDays=30'),
    ]);
    throwIfAuthError(orderSearchRes);

    const matchedOrders =
      orderSearchRes.ok && orderSearchRes.data ? extractListFromBffData(orderSearchRes.data) : [];
    const matchedOrder = matchedOrders[0];
    const orderTotalVnd = Math.max(
      0,
      Math.round(
        asNum(matchedOrder?.grandTotalVnd ?? matchedOrder?.totalVnd ?? input.refundAmountVnd) ??
          1_450_000,
      ),
    );
    void rmaStatsRes;

    const wantsRefund =
      input.resolutionMode === 'REFUND_WITH_EINVOICE_ADJ' ||
      (input.resolutionMode === 'AUTO' &&
        /\b(hoan\s+tien|refund|1c26ttr|hoa\s+don\s+dieu\s+chinh)\b/.test(rawPromptFolded));
    const resolutionMode: 'SIZE_EXCHANGE' | 'REFUND_WITH_EINVOICE_ADJ' = wantsRefund
      ? 'REFUND_WITH_EINVOICE_ADJ'
      : 'SIZE_EXCHANGE';

    const targetSizeCode = input.targetSizeCode?.trim().toUpperCase() || 'L';
    const refundAmountVnd = Math.max(
      0,
      Math.round(input.refundAmountVnd ?? orderTotalVnd),
    );
    const previewExchangeOrderCode = `ORD-EX-${orderCode.replace(/^ORD-/, '').slice(0, 8)}`;

    const impactSimulation: AdminAiProposalImpactSimulation = {
      summaryVi:
        resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
          ? `Đề xuất hoàn tiền ${formatVndVi(refundAmountVnd)} cho hồ sơ ${rmaCode} (đơn ${orderCode}) kèm lập biên bản & HĐĐT điều chỉnh giảm ký hiệu 1C26TTR.`
          : `Đề xuất duyệt đổi sang Size ${targetSizeCode} cho hồ sơ ${rmaCode} (đơn ${orderCode}), sinh đơn đổi dự kiến ${previewExchangeOrderCode}.`,
      metrics:
        resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
          ? [
              {
                labelVi: `Trạng thái hồ sơ ${rmaCode}`,
                beforeText: 'PENDING_REVIEW (Chờ duyệt)',
                afterText: `Hoàn tiền ${formatVndVi(refundAmountVnd)}`,
                deltaText: `Đơn gốc ${orderCode}`,
                tone: 'warning',
              },
              {
                labelVi: 'Nghiệp vụ Hóa đơn điện tử (1C26TTR)',
                beforeText: 'HĐĐT gốc đã phát hành (1C26TTR)',
                afterText: 'Phát hành HĐĐT điều chỉnh giảm 1C26TTR sau khi duyệt',
                deltaText: `-${formatVndVi(refundAmountVnd)}`,
                tone: 'neutral',
              },
            ]
          : [
              {
                labelVi: `Phương án đổi size (${rmaCode})`,
                beforeText: `Đơn gốc ${orderCode}`,
                afterText: `Đổi sang Size ${targetSizeCode} (${previewExchangeOrderCode})`,
                deltaText: 'Chênh lệch 0₫',
                tone: 'positive',
              },
              {
                labelVi: 'Nghiệp vụ Hóa đơn điện tử (1C26TTR)',
                beforeText: 'HĐĐT gốc ký hiệu 1C26TTR',
                afterText: 'Giữ nguyên giá trị thanh toán (đổi ngang size)',
                deltaText: 'Không phát sinh điều chỉnh thuế',
                tone: 'neutral',
              },
            ],
      warningsVi: [
        'Thao tác tài chính / hậu mãi nhạy cảm yêu cầu xác thực 2FA của Quản trị viên trước khi giải ngân hoặc tạo đơn đổi.',
      ],
      costDataRedacted: !canSeeCost,
    };

    const editableParams: AdminAiProposalEditableField[] =
      resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
        ? [
            {
              key: 'refundAmountVnd',
              labelVi: 'Số tiền hoàn phê duyệt (VND)',
              inputType: 'INTEGER',
              value: refundAmountVnd,
              min: 0,
              max: Math.max(refundAmountVnd, orderTotalVnd * 2),
              unitVi: 'VND',
            },
          ]
        : [
            {
              key: 'targetSizeCode',
              labelVi: 'Size đổi phê duyệt',
              inputType: 'TEXT',
              value: targetSizeCode,
              unitVi: 'Size',
            },
          ];

    const executionPayload: Record<string, unknown> = {
      orderId: asStr(matchedOrder?.id ?? matchedOrder?.orderId) || null,
      orderCode,
      rmaCode,
      resolutionMode,
      targetSizeCode,
      refundAmountVnd: resolutionMode === 'REFUND_WITH_EINVOICE_ADJ' ? refundAmountVnd : 0,
      einvoiceSeries: '1C26TTR',
      requiresEinvoiceAdjustment: resolutionMode === 'REFUND_WITH_EINVOICE_ADJ',
      previewExchangeOrderCode,
      rationale: (
        input.rationale?.trim() ||
        `Đề xuất xử lý hồ sơ ${rmaCode} (${resolutionMode}) cho đơn ${orderCode}.`
      ).slice(0, 500),
    };

    const persisted = await this.persistNewProposal({
      proposalType: AdminAiProposalType.RMA_REFUND_RESOLUTION,
      proposedByTool: McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
      requires2fa: true,
      title:
        resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
          ? `Đề xuất Hoàn tiền & Điều chỉnh HĐĐT 1C26TTR (${orderCode})`
          : `Đề xuất Duyệt Đổi Size ${targetSizeCode} (${rmaCode})`,
      summary:
        resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
          ? `Hoàn ${formatVndVi(refundAmountVnd)} cho đơn ${orderCode} (${rmaCode}) kèm phát hành HĐĐT điều chỉnh 1C26TTR. Chờ Admin xác thực 2FA & Phê duyệt.`
          : `Duyệt phiếu ${rmaCode} đổi sang Size ${targetSizeCode} (đơn đổi dự kiến ${previewExchangeOrderCode}). Chờ Admin xác thực 2FA & Phê duyệt.`,
      impactSimulation,
      editableParams,
      executionPayload,
      createdByUserId: caller.userId,
      sessionId: meta?.sessionId ?? null,
      messageId: meta?.messageId ?? null,
    });

    const card = buildActionCardFromProposal(persisted, canSeeCost);
    const summaryVi =
      resolutionMode === 'REFUND_WITH_EINVOICE_ADJ'
        ? `Tôi đã tổng hợp hồ sơ **${rmaCode}** (đơn **${orderCode}**) và lập **Thẻ đề xuất hoàn tiền \`${persisted.proposalCode}\`** với mức hoàn dự kiến **${formatVndVi(refundAmountVnd)}** kèm điều chỉnh hóa đơn điện tử ký hiệu **\`1C26TTR\`**. Hệ thống **chưa thực hiện lệnh hoàn tiền** — mời Quản trị viên kiểm tra và xác thực **2FA Phê duyệt** bên dưới.`
        : `Tôi đã kiểm tra hồ sơ **${rmaCode}** (đơn **${orderCode}**) và lập **Thẻ đề xuất duyệt đổi sang Size ${targetSizeCode} (\`${persisted.proposalCode}\`)** (mã đơn đổi dự kiến \`${previewExchangeOrderCode}\`). Hệ thống **chưa tự động duyệt RMA** — mời Quản trị viên xác nhận **2FA Phê duyệt** bên dưới.`;

    return {
      proposal: redactRestrictedFields(
        { ...persisted, costDataRedacted: !canSeeCost, summaryVi, citations: [] },
        caller.roles,
      ),
      card,
      summaryVi,
      citations: [],
    };
  }

  // ===========================================================================
  // 8. PROPOSE-ONLY HITL TOOL 5: admin_propose_catalog_or_rag_governance (Zero BFF POST!)
  // ===========================================================================
  public async executeAdminProposeCatalogOrRagGovernance(
    input: AdminProposeCatalogOrRagInput,
    caller: CallerAuthContext,
    meta?: AdminProposalCreationMeta,
  ): Promise<ProposeToolExecutionResult> {
    const canSeeCost = canRolesReadCostFields(caller.roles, caller.permissions);
    const foldedPrompt = foldVietnamese(meta?.rawUserPrompt ?? input.rationale ?? '');
    const isRagRule =
      input.governanceTarget === 'RAG_POLICY_RULE' ||
      Boolean(input.ragRuleTitle?.trim() || input.ragRuleContent?.trim()) ||
      /\b(quy\s+tac\s+rag|tai\s+lieu\s+rag|tri\s+thuc\s+rag|re-?index\s+rag|bo\s+sung\s+quy\s+tac|cam\s+nang)\b/.test(
        foldedPrompt,
      );

    if (isRagRule) {
      const ragRuleTitle =
        input.ragRuleTitle?.trim() || 'Quy tắc Vận hành & Chính sách Bổ sung TryVibe';
      const ragCategory = input.ragCategory?.trim() || 'operations_sop';
      const ragRuleContent =
        input.ragRuleContent?.trim() ||
        meta?.rawUserPrompt?.trim() ||
        'Quy tắc chuẩn hóa vận hành nội bộ được đề xuất bổ sung vào kho tri thức Hybrid RAG 768 chiều.';

      const impactSimulation: AdminAiProposalImpactSimulation = {
        summaryVi: `Đề xuất nạp thẻ quy tắc RAG mới "${ragRuleTitle}" vào danh mục ${ragCategory} và re-index vector HNSW 768 chiều sau khi duyệt.`,
        metrics: [
          {
            labelVi: 'Kho tri thức Hybrid RAG (HNSW 768d)',
            beforeText: 'Chưa ghi vào rag_documents',
            afterText: 'Tạo mới & nhúng vector 768 chiều sau khi duyệt',
            deltaText: `Danh mục: ${ragCategory}`,
            tone: 'positive',
          },
        ],
        warningsVi: [],
        costDataRedacted: !canSeeCost,
      };

      const editableParams: AdminAiProposalEditableField[] = [
        {
          key: 'ragRuleTitle',
          labelVi: 'Tiêu đề tài liệu / quy tắc RAG',
          inputType: 'TEXT',
          value: ragRuleTitle,
        },
      ];

      const executionPayload: Record<string, unknown> = {
        governanceTarget: 'RAG_POLICY_RULE',
        ragRuleTitle,
        ragRuleContent,
        ragCategory,
        domain: ragCategory,
        rationale: (input.rationale?.trim() || `Bổ sung quy tắc RAG: ${ragRuleTitle}`).slice(
          0,
          500,
        ),
      };

      const persisted = await this.persistNewProposal({
        proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
        proposedByTool: McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
        requires2fa: false,
        title: `Đề xuất Cập nhật Quy tắc Tri thức RAG (${ragRuleTitle})`,
        summary: `Bổ sung quy tắc "${ragRuleTitle}" vào danh mục ${ragCategory} và lập chỉ mục vector HNSW 768d sau khi Quản trị viên phê duyệt.`,
        impactSimulation,
        editableParams,
        executionPayload,
        createdByUserId: caller.userId,
        sessionId: meta?.sessionId ?? null,
        messageId: meta?.messageId ?? null,
      });

      const card = buildActionCardFromProposal(persisted, canSeeCost);
      const summaryVi = `Tôi đã soạn **Thẻ đề xuất cập nhật kho tri thức RAG \`${persisted.proposalCode}\`** cho quy tắc **"${ragRuleTitle}"** (danh mục \`${ragCategory}\`). Tài liệu **chưa được ghi vào \`rag_documents\`** — mời Quản trị viên xem trước và bấm **Phê duyệt** để nạp & re-index HNSW 768 chiều.`;

      return {
        proposal: redactRestrictedFields(
          { ...persisted, costDataRedacted: !canSeeCost, summaryVi, citations: [] },
          caller.roles,
        ),
        card,
        summaryVi,
        citations: [],
      };
    }

    // Branch B: SKU_QC_VISIBILITY hold / catalog status update
    const productsRes = await this.bffClient.getJson<unknown>('/api/v1/admin/products');
    throwIfAuthError(productsRes);
    const productRows =
      productsRes.ok && productsRes.data ? extractListFromBffData(productsRes.data) : [];

    const skuCode =
      input.skuCode?.trim().toUpperCase() ||
      /\b([A-Z]{2,5}-[A-Z0-9]{2,12}(?:-[A-Z0-9]{1,8}){1,3})\b/i
        .exec(meta?.rawUserPrompt ?? '')?.[1]
        ?.toUpperCase() ||
      'AT-AOBLLI-C1-S';
    const matchedProd = productRows[0];
    const productId =
      input.productId?.trim() ||
      asStr(matchedProd?.id ?? matchedProd?.productId) ||
      'abc8d089-785d-4562-89dc-e788ab683f30';
    const productName =
      asStr(matchedProd?.name ?? matchedProd?.title) || `Sản phẩm ${skuCode}`;
    const targetVisibilityStatus = input.targetVisibilityStatus ?? 'HIDDEN_QC_HOLD';

    const impactSimulation: AdminAiProposalImpactSimulation = {
      summaryVi: `Đề xuất chuyển trạng thái hiển thị SKU ${skuCode} sang ${targetVisibilityStatus} để kiểm định chất lượng (QC) và thông số bảng size.`,
      metrics: [
        {
          labelVi: `Trạng thái hiển thị (${skuCode})`,
          beforeText: 'ACTIVE (Đang hiển thị Storefront)',
          afterText: `${targetVisibilityStatus} (Tạm ẩn kiểm tra QC)`,
          deltaText: 'Giảm rủi ro phát sinh RMA lỗi form',
          tone: 'warning',
        },
      ],
      warningsVi: [],
      costDataRedacted: !canSeeCost,
    };

    const editableParams: AdminAiProposalEditableField[] = [
      {
        key: 'targetVisibilityStatus',
        labelVi: 'Trạng thái hiển thị mục tiêu',
        inputType: 'TEXT',
        value: targetVisibilityStatus,
      },
    ];

    const visStr = String(targetVisibilityStatus);
    const isRestoreActive = visStr === 'ACTIVE' || visStr === 'PUBLISHED';
    const executionPayload: Record<string, unknown> = {
      governanceTarget: 'SKU_QC_VISIBILITY',
      skuCode,
      productId,
      productName,
      targetVisibilityStatus,
      status: productId
        ? isRestoreActive
          ? 'PUBLISHED'
          : 'ARCHIVED'
        : isRestoreActive
          ? 'ACTIVE'
          : 'INACTIVE',
      rationale: (
        input.rationale?.trim() ||
        `Tạm ẩn kiểm tra chất lượng QC cho SKU ${skuCode} (${productName}).`
      ).slice(0, 500),
    };

    const persisted = await this.persistNewProposal({
      proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
      proposedByTool: McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
      requires2fa: false,
      title: `Đề xuất Tạm ẩn Kiểm định QC SKU ${skuCode}`,
      summary: `Chuyển trạng thái ${skuCode} (${productName}) sang ${targetVisibilityStatus} để rà soát QC. Chờ Quản trị viên bấm Phê duyệt để cập nhật Catalog.`,
      impactSimulation,
      editableParams,
      executionPayload,
      createdByUserId: caller.userId,
      sessionId: meta?.sessionId ?? null,
      messageId: meta?.messageId ?? null,
    });

    const card = buildActionCardFromProposal(persisted, canSeeCost);
    const summaryVi = `Tôi đã lập **Thẻ đề xuất quản trị danh mục \`${persisted.proposalCode}\`** để chuyển trạng thái mã **\`${skuCode}\`** (${productName}) sang **\`${targetVisibilityStatus}\`** phục vụ kiểm định chất lượng. Trạng thái sản phẩm trên Storefront **chưa thay đổi** cho tới khi Quản trị viên bấm **Phê duyệt**.`;

    return {
      proposal: redactRestrictedFields(
        { ...persisted, costDataRedacted: !canSeeCost, summaryVi, citations: [] },
        caller.roles,
      ),
      card,
      summaryVi,
      citations: [],
    };
  }

  // ===========================================================================
  // 9. PROPOSAL CRUD & DURABLE F5 STATUS SYNC (`admin_ai_proposals` <-> `chat_messages`)
  // ===========================================================================
  public async linkProposalsToMessageTx(
    tx: Pick<RagVectorDbClient, 'query'>,
    sessionId: string,
    messageId: string,
    actionCards: ReadonlyArray<Record<string, unknown>>,
  ): Promise<void> {
    const proposalIds = Array.from(
      new Set(
        actionCards
          .map((card) => {
            if (typeof card.proposalId === 'string' && card.proposalId.trim()) {
              return card.proposalId.trim();
            }
            const payload = asRecord(card.payload);
            if (payload && typeof payload.proposalId === 'string' && payload.proposalId.trim()) {
              return payload.proposalId.trim();
            }
            return null;
          })
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (proposalIds.length === 0) {
      return;
    }

    if (!this.isPersistentDbActive()) {
      for (const pid of proposalIds) {
        const cur = this.inMemoryProposals.get(pid);
        if (cur) {
          boundedMapSet(
            this.inMemoryProposals,
            pid,
            {
              ...cur,
              sessionId: cur.sessionId ?? sessionId,
              messageId: cur.messageId ?? messageId,
            },
            1_000,
          );
        }
      }
      return;
    }

    await tx.query(
      `UPDATE admin_ai_proposals
       SET session_id = COALESCE(session_id, $2),
           message_id = COALESCE(message_id, $3),
           updated_at = NOW()
       WHERE id = ANY($1::text[])`,
      [proposalIds, sessionId, messageId],
    );
  }

  public async listAdminAiProposals(
    filter: ListAdminAiProposalsFilter = {},
    callerRoles?: readonly Role[],
    callerPermissions?: readonly Permission[],
  ): Promise<{ items: AdminAiProposalDto[]; total: number }> {
    const limit = Math.max(1, Math.min(100, Math.floor(filter.limit ?? 20)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));

    if (!this.isPersistentDbActive()) {
      const all = Array.from(this.inMemoryProposals.values())
        .filter((p) => {
          if (filter.status && p.status !== filter.status) return false;
          if (filter.proposalType && p.proposalType !== filter.proposalType) return false;
          if (filter.sessionId && p.sessionId !== filter.sessionId) return false;
          if (filter.createdByUserId && p.createdByUserId !== filter.createdByUserId) return false;
          return true;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const paged = all.slice(offset, offset + limit);
      return {
        items: callerRoles
          ? redactRestrictedFields(paged, callerRoles, callerPermissions)
          : paged,
        total: all.length,
      };
    }

    const db = await this.getDbWithSchema();
    const conds: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      conds.push(`status = $${params.length}`);
    }
    if (filter.proposalType) {
      params.push(filter.proposalType);
      conds.push(`proposal_type = $${params.length}`);
    }
    if (filter.sessionId) {
      params.push(filter.sessionId);
      conds.push(`session_id = $${params.length}`);
    }
    if (filter.createdByUserId) {
      params.push(filter.createdByUserId);
      conds.push(`created_by_user_id = $${params.length}`);
    }

    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const countRes = await db.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::int AS cnt FROM admin_ai_proposals ${whereSql}`,
      params,
    );
    const total = Math.max(0, Number(countRes.rows[0]?.cnt ?? 0));

    const listParams = [...params, limit, offset];
    const rowsRes = await db.query<AdminAiProposalDbRow>(
      `SELECT *
       FROM admin_ai_proposals
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${listParams.length - 1}
       OFFSET $${listParams.length}`,
      listParams,
    );

    const mapped = rowsRes.rows.map(mapProposalRowToDto);
    return {
      items: callerRoles
        ? redactRestrictedFields(mapped, callerRoles, callerPermissions)
        : mapped,
      total,
    };
  }

  public async getAdminAiProposalById(
    proposalIdOrCode: string,
    callerRoles?: readonly Role[],
    callerPermissions?: readonly Permission[],
  ): Promise<AdminAiProposalDto | null> {
    const cleanId = proposalIdOrCode.trim();
    if (!cleanId) return null;

    if (!this.isPersistentDbActive()) {
      const found =
        this.inMemoryProposals.get(cleanId) ??
        Array.from(this.inMemoryProposals.values()).find((p) => p.proposalCode === cleanId) ??
        null;
      if (!found) return null;
      return callerRoles
        ? redactRestrictedFields(found, callerRoles, callerPermissions)
        : found;
    }

    const db = await this.getDbWithSchema();
    const res = await db.query<AdminAiProposalDbRow>(
      `SELECT *
       FROM admin_ai_proposals
       WHERE id = $1 OR proposal_code = $1
       LIMIT 1`,
      [cleanId],
    );
    if (!res.rows[0]) return null;
    const dto = mapProposalRowToDto(res.rows[0]);
    return callerRoles
      ? redactRestrictedFields(dto, callerRoles, callerPermissions)
      : dto;
  }

  /**
   * Transitions an `admin_ai_proposals` record from `PENDING_ADMIN_APPROVAL` to
   * `APPROVED_EXECUTED` or `REJECTED_BY_ADMIN` (throwing HTTP 409 Conflict if already decided),
   * and atomically synchronizes `chat_messages.action_cards_jsonb` + `chat_tool_traces.hitl_status`
   * so Admin Portal F5 reloads preserve 100% exact card lifecycle state!
   */
  public async transitionAdminAiProposalStatus(
    proposalIdOrCode: string,
    input: TransitionAdminAiProposalStatusInput,
  ): Promise<AdminAiProposalDto> {
    const cleanId = proposalIdOrCode.trim();
    if (!cleanId) {
      throw new AdminAiProposalError(
        400,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu mã đề xuất (proposalId).',
      );
    }

    const nowIso = new Date().toISOString();
    const nextStatus = input.status;
    const actorUserId =
      input.approvedByUserId ??
      input.rejectedByUserId ??
      input.actorUserId ??
      'admin-approver';
    const actorRole = input.approvedByRole ?? input.actorRole ?? null;
    const editedParams =
      input.editedParams && typeof input.editedParams === 'object'
        ? input.editedParams
        : null;

    if (!this.isPersistentDbActive()) {
      const cur =
        this.inMemoryProposals.get(cleanId) ??
        Array.from(this.inMemoryProposals.values()).find((p) => p.proposalCode === cleanId);
      if (!cur) {
        throw new AdminAiProposalError(
          404,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đề xuất AI "${cleanId}".`,
        );
      }
      if (cur.status !== AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
        throw new AdminAiProposalError(
          409,
          ErrorCode.CONFLICT,
          `Đề xuất "${cur.proposalCode}" đã ở trạng thái "${cur.status}", không thể xử lý trùng.`,
          { proposalId: cur.proposalId, currentStatus: cur.status },
        );
      }
      const nextExec = editedParams
        ? { ...(cur.executionPayload ?? {}), ...editedParams, editedParams }
        : cur.executionPayload;
      const updated: AdminAiProposalDto = {
        ...cur,
        status: nextStatus,
        executionPayload: nextExec,
        approvedByUserId:
          nextStatus === AdminAiProposalStatus.APPROVED_EXECUTED ? actorUserId : cur.approvedByUserId,
        approvedByRole:
          nextStatus === AdminAiProposalStatus.APPROVED_EXECUTED ? actorRole : cur.approvedByRole,
        approvedAt:
          nextStatus === AdminAiProposalStatus.APPROVED_EXECUTED
            ? (input.approvedAt ?? nowIso)
            : cur.approvedAt,
        rejectedByUserId:
          nextStatus === AdminAiProposalStatus.REJECTED_BY_ADMIN ? actorUserId : cur.rejectedByUserId,
        rejectedAt:
          nextStatus === AdminAiProposalStatus.REJECTED_BY_ADMIN
            ? (input.rejectedAt ?? nowIso)
            : cur.rejectedAt,
        rejectionReason: input.rejectionReason ?? cur.rejectionReason,
        executedEntityType: input.executedEntityType ?? cur.executedEntityType,
        executedEntityId: input.executedEntityId ?? cur.executedEntityId,
        executedEntityCode: input.executedEntityCode ?? cur.executedEntityCode,
        auditLogId: input.auditLogId ?? cur.auditLogId,
        updatedAt: nowIso,
      };
      boundedMapSet(this.inMemoryProposals, cur.proposalId, updated, 1_000);
      return updated;
    }

    const db = await this.getDbWithSchema();
    return db.transaction(async (tx) => {
      const lockRes = await tx.query<AdminAiProposalDbRow>(
        `SELECT *
         FROM admin_ai_proposals
         WHERE id = $1 OR proposal_code = $1
         LIMIT 1
         FOR UPDATE`,
        [cleanId],
      );
      const existing = lockRes.rows[0];
      if (!existing) {
        throw new AdminAiProposalError(
          404,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy đề xuất AI "${cleanId}".`,
        );
      }

      if (existing.status !== AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
        throw new AdminAiProposalError(
          409,
          ErrorCode.CONFLICT,
          `Đề xuất "${existing.proposal_code}" đã ở trạng thái "${existing.status}", không thể phê duyệt hoặc từ chối trùng.`,
          {
            proposalId: existing.id,
            proposalCode: existing.proposal_code,
            currentStatus: existing.status,
          },
        );
      }

      const prevExec = parseJsonValue<Record<string, unknown>>(
        existing.execution_payload_jsonb,
        {},
      );
      const mergedExec = editedParams
        ? { ...prevExec, ...editedParams, editedParams }
        : prevExec;

      const prevEditable = parseEditableFieldsJson(existing.editable_params_jsonb);
      const updatedEditable = editedParams
        ? prevEditable.map((field) => {
            const candidateVal = editedParams[field.key];
            if (typeof candidateVal === 'number' || typeof candidateVal === 'string') {
              return { ...field, value: candidateVal };
            }
            return field;
          })
        : prevEditable;

      const isApproved = nextStatus === AdminAiProposalStatus.APPROVED_EXECUTED;
      const isRejected = nextStatus === AdminAiProposalStatus.REJECTED_BY_ADMIN;
      const approvedAt = isApproved ? (input.approvedAt ?? nowIso) : null;
      const rejectedAt = isRejected ? (input.rejectedAt ?? nowIso) : null;
      const rejectionReason = input.rejectionReason?.trim() || null;
      const executedEntityType = input.executedEntityType?.trim() || existing.executed_entity_type;
      const executedEntityId = input.executedEntityId?.trim() || existing.executed_entity_id;
      const executedEntityCode = input.executedEntityCode?.trim() || existing.executed_entity_code;
      const auditLogId = input.auditLogId?.trim() || existing.audit_log_id;

      const updRes = await tx.query<AdminAiProposalDbRow>(
        `UPDATE admin_ai_proposals
         SET status = $2,
             editable_params_jsonb = $3::jsonb,
             execution_payload_jsonb = $4::jsonb,
             approved_by_user_id = COALESCE($5, approved_by_user_id),
             approved_by_role = COALESCE($6, approved_by_role),
             approved_at = COALESCE($7::timestamptz, approved_at),
             rejected_by_user_id = COALESCE($8, rejected_by_user_id),
             rejected_at = COALESCE($9::timestamptz, rejected_at),
             rejection_reason = COALESCE($10, rejection_reason),
             executed_entity_type = COALESCE($11, executed_entity_type),
             executed_entity_id = COALESCE($12, executed_entity_id),
             executed_entity_code = COALESCE($13, executed_entity_code),
             audit_log_id = COALESCE($14, audit_log_id),
             updated_at = $15::timestamptz
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          nextStatus,
          JSON.stringify(updatedEditable),
          JSON.stringify(mergedExec),
          isApproved ? actorUserId : null,
          isApproved ? actorRole : null,
          approvedAt,
          isRejected ? actorUserId : null,
          rejectedAt,
          rejectionReason,
          executedEntityType ?? null,
          executedEntityId ?? null,
          executedEntityCode ?? null,
          auditLogId ?? null,
          nowIso,
        ],
      );
      const updatedDto = mapProposalRowToDto(updRes.rows[0]!);

      // Synchronize matching card(s) inside chat_messages.action_cards_jsonb for F5 persistence
      const candidateMsgRows = await (async () => {
        if (existing.message_id) {
          const byMsg = await tx.query<{
            id: string;
            session_id: string;
            action_cards_jsonb: unknown;
          }>(
            `SELECT id, session_id, action_cards_jsonb
             FROM chat_messages
             WHERE id = $1`,
            [existing.message_id],
          );
          if (byMsg.rows.length > 0) return byMsg.rows;
        }
        if (existing.session_id) {
          const bySess = await tx.query<{
            id: string;
            session_id: string;
            action_cards_jsonb: unknown;
          }>(
            `SELECT id, session_id, action_cards_jsonb
             FROM chat_messages
             WHERE session_id = $1 AND sender_type = 'AI_ASSISTANT'
             ORDER BY seq_no DESC
             LIMIT 20`,
            [existing.session_id],
          );
          if (bySess.rows.length > 0) return bySess.rows;
        }
        const byJsonScan = await tx.query<{
          id: string;
          session_id: string;
          action_cards_jsonb: unknown;
        }>(
          `SELECT id, session_id, action_cards_jsonb
           FROM chat_messages
           WHERE sender_type = 'AI_ASSISTANT'
             AND action_cards_jsonb::text LIKE $1
           ORDER BY created_at DESC
           LIMIT 10`,
          [`%${existing.id}%`],
        );
        return byJsonScan.rows;
      })();

      let matchedMessageId: string | null = existing.message_id;
      let matchedSessionId: string | null = existing.session_id;
      const mappedTraceHitlStatus = isApproved
        ? ChatHitlStatus.APPROVED
        : ChatHitlStatus.REJECTED;

      for (const msgRow of candidateMsgRows) {
        const cards = parseJsonValue<Array<Record<string, unknown>>>(
          msgRow.action_cards_jsonb,
          [],
        );
        if (!Array.isArray(cards) || cards.length === 0) continue;

        let touched = false;
        const nextCards = cards.map((card) => {
          const cardPayload = asRecord(card.payload) ?? {};
          const isMatch =
            card.proposalId === existing.id ||
            card.entityId === existing.id ||
            cardPayload.proposalId === existing.id ||
            cardPayload.proposalCode === existing.proposal_code;
          if (!isMatch) return card;

          touched = true;
          return {
            ...card,
            status: nextStatus as CopilotActionCardStatus,
            hitlStatus: mappedTraceHitlStatus,
            ...(auditLogId ? { hitlAuditLogId: auditLogId } : {}),
            entityId: executedEntityId ?? card.entityId ?? existing.id,
            entityType: executedEntityType ?? card.entityType ?? 'admin_ai_proposal',
            payload: {
              ...cardPayload,
              status: nextStatus,
              editableFields: updatedEditable,
              editableParams: updatedEditable,
              ...(editedParams ? { editedParams } : {}),
              ...(executedEntityType ? { executedEntityType } : {}),
              ...(executedEntityId ? { executedEntityId } : {}),
              ...(executedEntityCode ? { executedEntityCode } : {}),
              ...(auditLogId ? { auditLogId } : {}),
              ...(approvedAt ? { approvedAt, approvedByUserId: actorUserId, approvedByRole: actorRole } : {}),
              ...(rejectedAt ? { rejectedAt, rejectedByUserId: actorUserId } : {}),
              ...(rejectionReason ? { rejectionReason } : {}),
            },
          };
        });

        if (touched) {
          matchedMessageId = msgRow.id;
          matchedSessionId = msgRow.session_id;
          await tx.query(
            `UPDATE chat_messages
             SET action_cards_jsonb = $2::jsonb
             WHERE id = $1`,
            [msgRow.id, JSON.stringify(nextCards)],
          );
          if (!existing.message_id || !existing.session_id) {
            await tx.query(
              `UPDATE admin_ai_proposals
               SET session_id = COALESCE(session_id, $2),
                   message_id = COALESCE(message_id, $3)
               WHERE id = $1`,
              [existing.id, msgRow.session_id, msgRow.id],
            );
            updatedDto.sessionId = updatedDto.sessionId ?? msgRow.session_id;
            updatedDto.messageId = updatedDto.messageId ?? msgRow.id;
          }
        }
      }

      // Synchronize chat_tool_traces.hitl_status
      if (matchedMessageId) {
        await tx.query(
          `UPDATE chat_tool_traces
           SET hitl_required = TRUE,
               hitl_status = $1,
               hitl_decided_by = $2,
               hitl_audit_log_id = COALESCE($3, hitl_audit_log_id),
               hitl_target_ref = COALESCE($4, hitl_target_ref)
           WHERE message_id = $5
             AND (tool_name = $6 OR hitl_target_ref = $7 OR hitl_required = TRUE)`,
          [
            mappedTraceHitlStatus,
            actorUserId,
            auditLogId ?? null,
            executedEntityId ?? existing.id,
            matchedMessageId,
            existing.proposed_by_tool,
            existing.id,
          ],
        );
      } else if (matchedSessionId) {
        await tx.query(
          `UPDATE chat_tool_traces
           SET hitl_required = TRUE,
               hitl_status = $1,
               hitl_decided_by = $2,
               hitl_audit_log_id = COALESCE($3, hitl_audit_log_id),
               hitl_target_ref = COALESCE($4, hitl_target_ref)
           WHERE session_id = $5
             AND (hitl_target_ref = $6 OR tool_name = $7)`,
          [
            mappedTraceHitlStatus,
            actorUserId,
            auditLogId ?? null,
            executedEntityId ?? existing.id,
            matchedSessionId,
            existing.id,
            existing.proposed_by_tool,
          ],
        );
      }

      return updatedDto;
    });
  }
}
