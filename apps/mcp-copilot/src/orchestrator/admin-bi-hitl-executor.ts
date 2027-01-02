import {
  type AdminCopilotIntentClassification,
  assertNoMutatingToolInUntrustedTurn,
  authorizeToolCall,
  type CallerAuthContext,
  enforceAdminProposalSpeechGuard,
  normalizeAdminVietnameseQuery,
  parseAdminTimeRangeVi,
} from '@atelier/ai-harness';
import {
  CopilotChartType,
  CopilotGroundingStatus,
  McpToolName,
  type AdminTopSellingMetric,
  type CopilotActionCard,
  type GroundedCitation,
  type Permission,
  type ToolExecutionTrace,
} from '@atelier/contracts';
import type { AdminBiHitlService } from '../admin-bi-hitl-service.js';
import { extractSkuCodesFromPrompt } from '../nhap-ai-v2.js';
import type {
  BuildAdminSuccessPayloadParams,
  CopilotChatExecutionResult,
  ExtendedCopilotChatRequest,
  ExtendedCopilotChatResponse,
  PlannedAction,
} from './orchestrator-response-builders.js';

export type AdminBiOrHitlPlan =
  | 'ADMIN_TOP_SELLING_PRODUCTS'
  | 'ADMIN_REVENUE_PNL_CHART'
  | 'ADMIN_OPERATIONAL_BOTTLENECKS'
  | 'ADMIN_PROPOSE_RESTOCK_PO'
  | 'ADMIN_PROPOSE_STOCK_TRANSFER'
  | 'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE'
  | 'ADMIN_PROPOSE_RMA_OR_REFUND'
  | 'ADMIN_PROPOSE_CATALOG_OR_RAG';

const ADMIN_BI_OR_HITL_PLANS: ReadonlySet<string> = new Set([
  'ADMIN_TOP_SELLING_PRODUCTS',
  'ADMIN_REVENUE_PNL_CHART',
  'ADMIN_OPERATIONAL_BOTTLENECKS',
  'ADMIN_PROPOSE_RESTOCK_PO',
  'ADMIN_PROPOSE_STOCK_TRANSFER',
  'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE',
  'ADMIN_PROPOSE_RMA_OR_REFUND',
  'ADMIN_PROPOSE_CATALOG_OR_RAG',
]);

export function isAdminBiOrHitlPlan(plan: PlannedAction): plan is AdminBiOrHitlPlan {
  return ADMIN_BI_OR_HITL_PLANS.has(plan);
}

export async function executeAdminBiAndHitlPlan(params: {
  plan: AdminBiOrHitlPlan;
  adminBiHitl: AdminBiHitlService;
  request: ExtendedCopilotChatRequest;
  caller: CallerAuthContext;
  contextObj: Record<string, unknown>;
  adminClassified: AdminCopilotIntentClassification;
  maskedMessage: string;
  sessionId: string;
  startedAt: number;
  embedModel: string;
  toolTraces: ToolExecutionTrace[];
  actionCards: CopilotActionCard[];
  costFieldsRedacted: boolean;
  promptInjectionDetected: boolean;
  mutatingToolsBlocked: number;
  sanitizedUntrustedNotes: string[];
  matchedPatterns: string[];
  untrustedTurnActive: boolean;
  buildForbiddenResponse: (
    toolName: string,
    mode: 'READ_ONLY' | 'MUTATING_DRAFT',
    reason: string,
    missingPermissions: readonly Permission[],
    caller: CallerAuthContext,
    startedAt: number,
    toolTraces: ToolExecutionTrace[],
  ) => CopilotChatExecutionResult;
  buildSuccessPayload: (p: BuildAdminSuccessPayloadParams) => ExtendedCopilotChatResponse;
}): Promise<CopilotChatExecutionResult> {
  const {
    plan,
    adminBiHitl,
    request,
    caller,
    contextObj,
    adminClassified,
    maskedMessage,
    sessionId,
    startedAt,
    embedModel,
    toolTraces,
    actionCards,
    costFieldsRedacted,
    promptInjectionDetected,
    mutatingToolsBlocked,
    sanitizedUntrustedNotes,
    matchedPatterns,
    untrustedTurnActive,
    buildForbiddenResponse,
    buildSuccessPayload,
  } = params;

  const normalizedAdminQuery = normalizeAdminVietnameseQuery(request.message);
  const resolvedTimeRange =
    adminClassified.timeRange ?? parseAdminTimeRangeVi(request.message);
  const promptSkus = extractSkuCodesFromPrompt(request.message);
  const ctxSkus = Array.isArray(contextObj.skuCodes)
    ? contextObj.skuCodes
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim().toUpperCase())
    : typeof contextObj.skuCode === 'string' && contextObj.skuCode.trim()
      ? [contextObj.skuCode.trim().toUpperCase()]
      : [];
  const mergedSkus = Array.from(new Set([...ctxSkus, ...promptSkus]));

  if (plan === 'ADMIN_TOP_SELLING_PRODUCTS') {
    const auth = authorizeToolCall(McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS, caller);
    if (!auth.allowed) {
      return buildForbiddenResponse(
        McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
        'READ_ONLY',
        auth.reason,
        auth.missingPermissions,
        caller,
        startedAt,
        toolTraces,
      );
    }
    const tBi = Date.now();
    const topNMatch = /\btop\s+(\d{1,2})\b/.exec(normalizedAdminQuery.folded);
    const limit =
      typeof contextObj.limit === 'number'
        ? Math.max(1, Math.min(20, Math.floor(contextObj.limit)))
        : topNMatch?.[1]
          ? Math.max(1, Math.min(20, Number(topNMatch[1])))
          : 5;
    const metric: AdminTopSellingMetric = /\b(lai\s+gop|loi\s+nhuan)\b/.test(
      normalizedAdminQuery.folded,
    )
      ? 'GROSS_PROFIT'
      : /\bdoanh\s+thu\b/.test(normalizedAdminQuery.folded)
        ? 'REVENUE'
        : 'QUANTITY';

    const biRes = await adminBiHitl.executeAdminGetTopSellingProducts(
      {
        fromIso: typeof contextObj.fromIso === 'string' ? contextObj.fromIso : resolvedTimeRange.fromIso,
        toIso: typeof contextObj.toIso === 'string' ? contextObj.toIso : resolvedTimeRange.toIso,
        dateFrom: resolvedTimeRange.dateFromYmd,
        dateTo: resolvedTimeRange.dateToYmd,
        periodLabelVi: resolvedTimeRange.labelVi,
        limit,
        metric,
        categoryFilter:
          typeof contextObj.categoryFilter === 'string' ? contextObj.categoryFilter : undefined,
      },
      caller,
    );

    toolTraces.push({
      toolName: McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
      mode: 'READ_ONLY',
      tier: 1,
      authorized: true,
      cacheHit: false,
      latencyMs: Date.now() - tBi,
      promptTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      errorCode: null,
      executedAt: new Date().toISOString(),
    });

    return {
      ok: true,
      statusCode: 200,
      data: buildSuccessPayload({
        reply: biRes.summaryVi,
        sessionId,
        metrics: {
          aiProvider: 'rule_fallback',
          llmBackend: 'rule_fallback',
          modelUsed: 'admin-bi-top-selling-engine',
          fallbackUsed: false,
          tierUsed: 1,
          promptEvalCount: 0,
          evalCount: 0,
          totalDurationMs: Date.now() - startedAt,
          tokensPerSec: 0,
        },
        embedModel,
        actionCards: [],
        toolTraces,
        citations: biRes.citations ?? [],
        caller,
        startedAt,
        costFieldsRedacted,
        promptInjectionDetected,
        mutatingToolsBlocked,
        sanitizedUntrustedNotes,
        matchedPatterns,
        detectedIntent: 'ADMIN_TOP_SELLING_PRODUCTS',
        confidenceScore: 0.96,
        chartPayload: biRes.chartPayload ?? null,
        groundingStatus: CopilotGroundingStatus.TOOL_GROUNDED,
      }),
    };
  }

  if (plan === 'ADMIN_REVENUE_PNL_CHART') {
    const auth = authorizeToolCall(McpToolName.ADMIN_GET_REVENUE_PNL_CHART, caller);
    if (!auth.allowed) {
      return buildForbiddenResponse(
        McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
        'READ_ONLY',
        auth.reason,
        auth.missingPermissions,
        caller,
        startedAt,
        toolTraces,
      );
    }
    const tBi = Date.now();
    const wantsWaterfall = /\b(waterfall|thac\s+loi\s+nhuan|4\s+tang)\b/.test(
      normalizedAdminQuery.folded,
    );
    const biRes = await adminBiHitl.executeAdminGetRevenuePnlChart(
      {
        fromIso: typeof contextObj.fromIso === 'string' ? contextObj.fromIso : resolvedTimeRange.fromIso,
        toIso: typeof contextObj.toIso === 'string' ? contextObj.toIso : resolvedTimeRange.toIso,
        dateFrom: resolvedTimeRange.dateFromYmd,
        dateTo: resolvedTimeRange.dateToYmd,
        periodLabelVi: resolvedTimeRange.labelVi,
        granularity: resolvedTimeRange.granularity,
        chartType: wantsWaterfall
          ? CopilotChartType.WATERFALL_PNL
          : CopilotChartType.COMBO_BAR_LINE,
        comparePreviousPeriod: true,
      },
      caller,
    );

    toolTraces.push({
      toolName: McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
      mode: 'READ_ONLY',
      tier: 1,
      authorized: true,
      cacheHit: false,
      latencyMs: Date.now() - tBi,
      promptTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      errorCode: null,
      executedAt: new Date().toISOString(),
    });

    return {
      ok: true,
      statusCode: 200,
      data: buildSuccessPayload({
        reply: biRes.summaryVi,
        sessionId,
        metrics: {
          aiProvider: 'rule_fallback',
          llmBackend: 'rule_fallback',
          modelUsed: 'admin-bi-revenue-pnl-engine',
          fallbackUsed: false,
          tierUsed: 1,
          promptEvalCount: 0,
          evalCount: 0,
          totalDurationMs: Date.now() - startedAt,
          tokensPerSec: 0,
        },
        embedModel,
        actionCards: [],
        toolTraces,
        citations: biRes.citations ?? [],
        caller,
        startedAt,
        costFieldsRedacted,
        promptInjectionDetected,
        mutatingToolsBlocked,
        sanitizedUntrustedNotes,
        matchedPatterns,
        detectedIntent: 'ADMIN_REVENUE_PNL_CHART',
        confidenceScore: 0.96,
        chartPayload: biRes.chartPayload ?? null,
        groundingStatus: CopilotGroundingStatus.TOOL_GROUNDED,
      }),
    };
  }

  if (plan === 'ADMIN_OPERATIONAL_BOTTLENECKS') {
    const auth = authorizeToolCall(
      McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
      caller,
    );
    if (!auth.allowed) {
      return buildForbiddenResponse(
        McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
        'READ_ONLY',
        auth.reason,
        auth.missingPermissions,
        caller,
        startedAt,
        toolTraces,
      );
    }
    const tBi = Date.now();
    const digest = await adminBiHitl.executeAdminGetOperationalBottlenecks(
      {
        slaThresholdHours:
          typeof contextObj.slaThresholdHours === 'number'
            ? Math.max(1, Math.min(168, Math.floor(contextObj.slaThresholdHours)))
            : 24,
        limit:
          typeof contextObj.limit === 'number'
            ? Math.max(1, Math.min(50, Math.floor(contextObj.limit)))
            : 10,
      },
      caller,
    );

    toolTraces.push({
      toolName: McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
      mode: 'READ_ONLY',
      tier: 1,
      authorized: true,
      cacheHit: false,
      latencyMs: Date.now() - tBi,
      promptTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      errorCode: null,
      executedAt: new Date().toISOString(),
    });

    return {
      ok: true,
      statusCode: 200,
      data: buildSuccessPayload({
        reply: digest.summaryVi,
        sessionId,
        metrics: {
          aiProvider: 'rule_fallback',
          llmBackend: 'rule_fallback',
          modelUsed: 'admin-bi-bottlenecks-engine',
          fallbackUsed: false,
          tierUsed: 1,
          promptEvalCount: 0,
          evalCount: 0,
          totalDurationMs: Date.now() - startedAt,
          tokensPerSec: 0,
        },
        embedModel,
        actionCards: [],
        toolTraces,
        citations: digest.citations ?? [],
        caller,
        startedAt,
        costFieldsRedacted,
        promptInjectionDetected,
        mutatingToolsBlocked,
        sanitizedUntrustedNotes,
        matchedPatterns,
        detectedIntent: 'ADMIN_OPERATIONAL_BOTTLENECKS',
        confidenceScore: 0.95,
        chartPayload: digest.chartPayload ?? null,
        groundingStatus: CopilotGroundingStatus.TOOL_GROUNDED,
      }),
    };
  }

  const proposalToolMap = {
    ADMIN_PROPOSE_RESTOCK_PO: McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
    ADMIN_PROPOSE_STOCK_TRANSFER: McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
    ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE: McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    ADMIN_PROPOSE_RMA_OR_REFUND: McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
    ADMIN_PROPOSE_CATALOG_OR_RAG: McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
  } as const;

  const targetProposalTool = proposalToolMap[plan];
  const propAuth = authorizeToolCall(targetProposalTool, caller);
  if (!propAuth.allowed) {
    return buildForbiddenResponse(
      targetProposalTool,
      'MUTATING_DRAFT',
      propAuth.reason,
      propAuth.missingPermissions,
      caller,
      startedAt,
      toolTraces,
    );
  }

  assertNoMutatingToolInUntrustedTurn(
    untrustedTurnActive,
    targetProposalTool,
    'MUTATING_DRAFT',
  );

  const tProp = Date.now();
  const proposalMeta = { sessionId, rawUserPrompt: maskedMessage };

  let propResult: {
    card: CopilotActionCard;
    summaryVi: string;
    citations: GroundedCitation[];
  };
  if (plan === 'ADMIN_PROPOSE_RESTOCK_PO') {
    propResult = await adminBiHitl.executeAdminProposeRestockPo(
      {
        ...(mergedSkus.length > 0 ? { skuCodes: mergedSkus } : {}),
        supplierId:
          typeof contextObj.supplierId === 'string' && contextObj.supplierId.trim()
            ? contextObj.supplierId.trim()
            : undefined,
        warehouseCode:
          typeof contextObj.warehouseCode === 'string' && contextObj.warehouseCode.trim()
            ? contextObj.warehouseCode.trim()
            : 'WH_HN_CENTRAL',
        limit:
          typeof contextObj.limit === 'number'
            ? Math.max(1, Math.min(25, Math.floor(contextObj.limit)))
            : 3,
        rationale: maskedMessage.slice(0, 500),
      },
      caller,
      proposalMeta,
    );
  } else if (plan === 'ADMIN_PROPOSE_STOCK_TRANSFER') {
    const qtyMatch = /\b(\d{1,4})\s*(?:sp|san\s+pham|ao|quan|dam|chiec|cai)\b/.exec(
      normalizedAdminQuery.folded,
    );
    const fromHcmToHn = /\b(?:tu\s+(?:kho\s+)?hcm|wh_hcm).*(?:ra\s+ha\s+noi|wh_hn)\b/.test(
      normalizedAdminQuery.folded,
    );
    propResult = await adminBiHitl.executeAdminProposeStockTransfer(
      {
        ...(mergedSkus.length > 0 ? { skuCodes: mergedSkus } : {}),
        fromWarehouseCode:
          typeof contextObj.fromWarehouseCode === 'string'
            ? contextObj.fromWarehouseCode
            : fromHcmToHn
              ? 'WH_HCM_FLAGSHIP'
              : 'WH_HN_CENTRAL',
        toWarehouseCode:
          typeof contextObj.toWarehouseCode === 'string'
            ? contextObj.toWarehouseCode
            : fromHcmToHn
              ? 'WH_HN_CENTRAL'
              : 'WH_HCM_FLAGSHIP',
        quantity:
          typeof contextObj.quantity === 'number'
            ? Math.max(1, Math.floor(contextObj.quantity))
            : qtyMatch?.[1]
              ? Math.max(1, Number(qtyMatch[1]))
              : undefined,
        rationale: maskedMessage.slice(0, 500),
      },
      caller,
      proposalMeta,
    );
  } else if (plan === 'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE') {
    const pctMatch = /\bgiam(?:\s+gia)?\s*(\d{1,2})\s*%/.exec(normalizedAdminQuery.folded);
    const marginMatch = /(?:bien|margin)[^\d]{0,20}(\d{1,2})\s*%/.exec(
      normalizedAdminQuery.folded,
    );
    propResult = await adminBiHitl.executeAdminProposePromotionOrClearance(
      {
        ...(mergedSkus.length > 0 ? { skuCodes: mergedSkus } : {}),
        discountPercent:
          typeof contextObj.discountPercent === 'number'
            ? contextObj.discountPercent
            : pctMatch?.[1]
              ? Number(pctMatch[1])
              : undefined,
        minMarginGuardPct:
          typeof contextObj.minMarginGuardPct === 'number'
            ? contextObj.minMarginGuardPct
            : marginMatch?.[1]
              ? Number(marginMatch[1])
              : 15,
        promoCodeHint: typeof contextObj.code === 'string' ? contextObj.code : undefined,
        minAgingDays: 60,
        rationale: maskedMessage.slice(0, 500),
      },
      caller,
      proposalMeta,
    );
  } else if (plan === 'ADMIN_PROPOSE_RMA_OR_REFUND') {
    const szMatch = /\bsize\s*(xs|s|m|l|xl|xxl)\b/i.exec(request.message);
    propResult = await adminBiHitl.executeAdminProposeRmaOrRefundResolution(
      {
        orderCode: typeof contextObj.orderCode === 'string' ? contextObj.orderCode : undefined,
        rmaCode: typeof contextObj.rmaCode === 'string' ? contextObj.rmaCode : undefined,
        resolutionMode: 'AUTO',
        refundAmountVnd:
          typeof contextObj.refundAmountVnd === 'number'
            ? Math.max(0, Math.round(contextObj.refundAmountVnd))
            : undefined,
        targetSizeCode: szMatch?.[1]?.toUpperCase(),
        rationale: maskedMessage.slice(0, 500),
      },
      caller,
      proposalMeta,
    );
  } else {
    const wantsRag =
      /\b(quy\s+tac\s+rag|tai\s+lieu\s+rag|tri\s+thuc\s+rag|re-?index\s+rag|bo\s+sung\s+quy\s+tac)\b/.test(
        normalizedAdminQuery.folded,
      );
    propResult = await adminBiHitl.executeAdminProposeCatalogOrRagGovernance(
      {
        governanceTarget: wantsRag ? 'RAG_POLICY_RULE' : 'SKU_QC_VISIBILITY',
        skuCode: mergedSkus[0],
        productId: typeof contextObj.productId === 'string' ? contextObj.productId : undefined,
        targetVisibilityStatus: 'HIDDEN_QC_HOLD',
        ragRuleTitle:
          typeof contextObj.ragRuleTitle === 'string' ? contextObj.ragRuleTitle : undefined,
        ragRuleContent:
          typeof contextObj.ragRuleContent === 'string' ? contextObj.ragRuleContent : undefined,
        rationale: maskedMessage.slice(0, 500),
      },
      caller,
      proposalMeta,
    );
  }

  toolTraces.push({
    toolName: targetProposalTool,
    mode: 'MUTATING_DRAFT',
    tier: 2,
    authorized: true,
    cacheHit: false,
    latencyMs: Date.now() - tProp,
    promptTokens: 0,
    completionTokens: 0,
    estimatedCostUsd: 0,
    errorCode: null,
    executedAt: new Date().toISOString(),
  });

  actionCards.push(propResult.card);
  const citations = propResult.citations;
  const speechGuarded = enforceAdminProposalSpeechGuard(propResult.summaryVi, true);

  return {
    ok: true,
    statusCode: 200,
    data: buildSuccessPayload({
      reply: speechGuarded.reply,
      sessionId,
      metrics: {
        aiProvider: 'rule_fallback',
        llmBackend: 'rule_fallback',
        modelUsed: 'admin-hitl-proposal-engine',
        fallbackUsed: false,
        tierUsed: 2,
        promptEvalCount: 0,
        evalCount: 0,
        totalDurationMs: Date.now() - startedAt,
        tokensPerSec: 0,
      },
      embedModel,
      actionCards,
      toolTraces,
      citations,
      caller,
      startedAt,
      costFieldsRedacted,
      promptInjectionDetected: false,
      mutatingToolsBlocked: 0,
      sanitizedUntrustedNotes: [],
      matchedPatterns: [],
      ragStatus: citations.length > 0 ? 'HIT' : 'SKIPPED',
      topRagRrfScore: citations[0]?.score ?? null,
      detectedIntent: plan,
      confidenceScore: 0.95,
      groundingStatus: CopilotGroundingStatus.TOOL_GROUNDED,
    }),
  };
}
