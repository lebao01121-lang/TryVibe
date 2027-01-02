import {
  AdminCopilotIntent,
  type AdminCopilotIntentClassification,
  type AiSecurityHarness,
  type CallerAuthContext,
  HONEST_ABSTENTION_REPLY_VI,
  type OllamaChatMessage,
  type PromptRoleScope,
  canRolesReadCostFields,
  classifyAdminCopilotIntent,
  enforceAdminProposalSpeechGuard,
  type evaluateBodyMetricOutlier,
  maskPii,
  redactRestrictedFields,
  redactStorefrontPayload,
} from '@atelier/ai-harness';
import {
  ChatModelRoutingTier,
  CopilotGroundingStatus,
  CustomerLegitimacyVerdict,
  ErrorCode,
  foldVietnamese,
  McpToolName,
  Permission,
  Role,
  type ChatAmbientViewingProduct,
  type CopilotActionCard,
  type CopilotChartPayload,
  type CopilotChatRequestDTO,
  type CopilotChatResponseDTO,
  type CustomerOrderProfile,
  type GroundedCitation,
  type OllamaAiProvider,
  type OllamaTelemetry,
  type SizeExchangeCandidateCard,
  type ToolExecutionTrace,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import { BffHttpError } from '../bff-client.js';
import {
  type ConversationalTurnAnalysis,
  extractRealMeasurementsFromText,
} from '../contextual-nlu-rewriter.js';
import { extractSkuCodesFromPrompt } from '../nhap-ai-v2.js';
import type {
  EnrichedDemandAnalytics,
  EnrichedVerifiedSizeResult,
  LiveDemandSignalEntry,
  LiveToolExecutors,
  StorefrontRecommendedProduct,
} from '../tools.js';

export const RAG_GROUNDED_RRF_THRESHOLD = 0.025;
export const SLIDING_HISTORY_MAX_TURNS = 12;
export const SLIDING_HISTORY_MAX_MESSAGES = SLIDING_HISTORY_MAX_TURNS * 2;
/** Storefront single-shot LLM context budget: 6 recent turns (12 messages) inside 4096-token ctx. */
export const STOREFRONT_HISTORY_MAX_TURNS = 6;
export const STOREFRONT_HISTORY_MAX_MESSAGES = STOREFRONT_HISTORY_MAX_TURNS * 2;
export const STOREFRONT_SINGLE_SHOT_TIMEOUT_MS = 28_000;
export const STOREFRONT_STREAM_BATCH_MS = 70;
export const MAX_RECOMMENDED_CONCURRENT_OLLAMA_STREAMS = 6 as const;
export const GARMENT_HITL_APPROVE_ENDPOINT = '/api/v1/admin/chatbot/hitl/garment-approve';

export interface OmnichannelLlmLoadStatus {
  activeOllamaStreams: number;
  maxRecommendedConcurrentStreams: number;
  backpressureRecommended: boolean;
  localZeroCostMode: true;
}

export interface CopilotChatStreamHooks {
  onStage?: (label: string) => void | Promise<void>;
  onDelta?: (delta: string, accumulated: string) => void | Promise<void>;
}

export const ADMIN_TURN_LLM_BUDGET_MS = 16_000;
export const ADMIN_STEP_LLM_TIMEOUT_MS = 8_000;
export const ADMIN_SYNTH_LLM_TIMEOUT_MS = 7_000;
export const ADMIN_MIN_REMAINING_LLM_MS = 4_000;

const RAG_COVERAGE_STOP_WORDS: ReadonlySet<string> = new Set([
  'chinh', 'sach', 'quy', 'dinh', 'huong', 'dan', 'cho', 'toi', 'hoi', 'cua',
  'la', 'gi', 'co', 'khong', 'nhu', 'the', 'nao', 'tai', 'trong', 've', 'duoc',
  'bao', 'nhieu', 'voi', 'cac', 'mot', 'nay', 'kia', 'khi', 'thi', 'hay', 'va',
  'hoac', 'ban', 'khach', 'hang', 'tryvibe', 'atelier', 'shop', 'bang', 'tren',
  'duoi', 'ngoai', 'nhung', 'can', 'muon', 'biet', 'xin', 'vui', 'long', 'mau',
  'do', 'ao', 'vay', 'dam', 'quan', 'chat', 'lieu', 'nhan', 'what', 'is', 'are',
  'how', 'policy', 'about', 'for', 'the', 'and', 'can',
]);

const ACCENTED_VI_COVERAGE_STOP_WORDS: ReadonlySet<string> = new Set([
  'chính', 'sách', 'quy', 'định', 'hướng', 'dẫn', 'cho', 'tôi', 'mình', 'em',
  'chị', 'anh', 'hỏi', 'của', 'là', 'gì', 'có', 'không', 'như', 'thế', 'nào',
  'tại', 'trong', 'về', 'được', 'bao', 'nhiêu', 'với', 'các', 'một', 'này',
  'kia', 'đó', 'ấy', 'khi', 'thì', 'hay', 'và', 'hoặc', 'bạn', 'khách', 'hàng',
  'tryvibe', 'atelier', 'shop', 'cửa', 'bằng', 'trên', 'dưới', 'ngoài', 'nhưng',
  'cần', 'muốn', 'biết', 'xin', 'vui', 'lòng', 'mẫu', 'chiếc', 'cái', 'đồ',
  'áo', 'váy', 'đầm', 'quần', 'sơ', 'mi', 'chất', 'liệu', 'nhận', 'what', 'is',
  'are', 'how', 'policy', 'about', 'for', 'the', 'and', 'can',
]);

const VI_DIACRITIC_DETECT_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

function normalizeAccentedViTokens(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/\[redacted_[a-z0-9_]+\]/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

export function hasGroundedRagCoverage(
  query: string,
  fusedHits: ReadonlyArray<{ title: string; snippet: string; score: number }>,
): boolean {
  const topScore = fusedHits[0]?.score ?? 0;
  if (fusedHits.length === 0 || topScore < RAG_GROUNDED_RRF_THRESHOLD) {
    return false;
  }

  const cleanQuery = query.replace(/\[REDACTED_[A-Z_]+\]/g, ' ');

  if (VI_DIACRITIC_DETECT_RE.test(cleanQuery)) {
    const accentedDistinctive = Array.from(
      new Set(
        normalizeAccentedViTokens(cleanQuery).filter(
          (t) => !ACCENTED_VI_COVERAGE_STOP_WORDS.has(t),
        ),
      ),
    );
    if (accentedDistinctive.length >= 3) {
      const topTwoDocText = fusedHits
        .slice(0, 2)
        .map((h) => `${h.title} ${h.snippet}`)
        .join(' ');
      const accentedDocTokens = new Set(normalizeAccentedViTokens(topTwoDocText));
      const matchedAccented = accentedDistinctive.filter((tok) =>
        accentedDocTokens.has(tok),
      ).length;
      if (matchedAccented / accentedDistinctive.length < 0.45) {
        return false;
      }
    }
  }

  const foldedQuery = foldVietnamese(cleanQuery).replace(/[^a-z0-9\s]/g, ' ');
  const distinctiveTokens = Array.from(
    new Set(
      foldedQuery
        .split(/\s+/)
        .filter((t) => t.length >= 2 && !RAG_COVERAGE_STOP_WORDS.has(t)),
    ),
  );

  if (distinctiveTokens.length <= 2) {
    return true;
  }

  const groundedTokenSet = new Set(
    foldVietnamese(
      fusedHits
        .slice(0, 2)
        .map((h) => `${h.title} ${h.snippet}`)
        .join(' '),
    )
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  );

  const matched = distinctiveTokens.filter((tok) => groundedTokenSet.has(tok)).length;
  return matched / distinctiveTokens.length >= 0.45;
}

export type ExtendedCopilotChatRequest = Omit<CopilotChatRequestDTO, 'portal'> & {
  portal?: 'ADMIN_PORTAL' | 'STOREFRONT' | 'PARTNER_PORTAL';
  channel?: 'STOREFRONT' | 'ADMIN_MCP' | 'PARTNER';
  guestSessionId?: string;
  guestOrderToken?: string;
  verifiedOrderCode?: string;
  history?: Array<{
    role: string;
    content: string;
    detectedIntent?: string | null;
    matchedSecurityRules?: readonly string[];
  }>;
  bodyProfile?: Record<string, unknown>;
  savedBodyProfile?: Record<string, unknown> | null;
  ambientViewingProduct?: ChatAmbientViewingProduct | null;
  customerDisplayName?: string | null;
  previousTurnRatedDown?: boolean;
  complaintCategory?: string;
  erpContext?: Record<string, unknown>;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  legitimacyVerdictExplicitOnTurn?: boolean;
};

export type CopilotLlmBackend = 'ollama' | 'rule_fallback';

export interface CopilotSafetyReport {
  promptInjectionDetected: boolean;
  mutatingToolsBlocked: number;
  untrustedNotesWrapped: number;
  costFieldsRedacted: boolean;
  matchedPatterns: string[];
}

export interface CopilotSecurityFlags {
  blocked: boolean;
  blockedLayer: string | null;
  matchedRules: string[];
  promptInjectionDetected: boolean;
  mutatingToolsBlocked: number;
  userId: string;
  sessionId: string;
  promptRedacted?: string;
}

export type ExtendedCopilotActionCard =
  | CopilotActionCard
  | SizeExchangeCandidateCard;

export interface ExtendedCopilotChatResponse
  extends Omit<CopilotChatResponseDTO, 'actionCards'> {
  actionCards: ExtendedCopilotActionCard[];
  traceId: string;
  recommendedProducts?: StorefrontRecommendedProduct[];
  toolCalls?: string[];
  tier?: string;
  model?: string;
  blockedInjection?: boolean;
  safetyReport: CopilotSafetyReport;
  promptInjectionDetected: boolean;
  sanitizedUntrustedNotes: string[];
  latencyMs: number;
  ollamaTelemetry: OllamaTelemetry;
  aiProvider: OllamaAiProvider;
  llmBackend: CopilotLlmBackend;
  geminiConfigured: boolean;
  embedModel: string;
  promptEvalCount: number;
  evalCount: number;
  tokensPerSec: number;
  totalDurationMs: number;
  costUsd: 0;
  ragStatus?: 'HIT' | 'MISS' | 'SKIPPED';
  topRagRrfScore?: number | null;
  detectedIntent?: string;
  confidenceScore?: number;
  requiresOrderVerification?: boolean;
  securityFlags?: CopilotSecurityFlags;
  routingTier?: ChatModelRoutingTier;
  complexityReasons?: string[];
  conversationalIntent?: string;
}

export type CopilotChatExecutionResult =
  | { ok: true; statusCode: 200; data: ExtendedCopilotChatResponse }
  | {
      ok: false;
      statusCode: 400 | 401 | 403 | 422 | 500;
      code: ErrorCode;
      message: string;
      details?: Record<string, unknown>;
    };

export type PlannedAction =
  | 'DEMAND_AND_PO_DRAFT'
  | 'DEMAND_SIGNALS_ONLY'
  | 'PO_DRAFT_ONLY'
  | 'ANALYZE_REFUND_AND_SIZING'
  | 'VALIDATE_GARMENT_IMAGE'
  | 'CLEARANCE_CAMPAIGN_DRAFT'
  | 'CALCULATE_VERIFIED_SIZE'
  | 'ADMIN_TOP_SELLING_PRODUCTS'
  | 'ADMIN_REVENUE_PNL_CHART'
  | 'ADMIN_OPERATIONAL_BOTTLENECKS'
  | 'ADMIN_PROPOSE_RESTOCK_PO'
  | 'ADMIN_PROPOSE_STOCK_TRANSFER'
  | 'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE'
  | 'ADMIN_PROPOSE_RMA_OR_REFUND'
  | 'ADMIN_PROPOSE_CATALOG_OR_RAG'
  | 'POLICY_RAG_QA';

export interface OllamaTurnAccumulatedMetrics {
  aiProvider: OllamaAiProvider;
  llmBackend: CopilotLlmBackend;
  modelUsed: string;
  fallbackUsed: boolean;
  tierUsed: 0 | 1 | 2;
  promptEvalCount: number;
  evalCount: number;
  totalDurationMs: number;
  tokensPerSec: number;
}

export function collectUntrustedContextNotes(contextObj: Record<string, unknown>): string[] {
  const collected: string[] = [];
  const pushText = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0) {
      collected.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim().length > 0) {
          collected.push(item.trim());
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          for (const key of ['comment', 'note', 'customerNote', 'customer_note', 'text', 'review']) {
            if (typeof rec[key] === 'string' && (rec[key] as string).trim().length > 0) {
              collected.push((rec[key] as string).trim());
            }
          }
        }
      }
    }
  };
  for (const key of [
    'customerNote', 'customer_note', 'customerNotes', 'customer_notes',
    'untrustedNote', 'review', 'reviews', 'customerReview', 'customerReviews', 'feedbackNotes',
  ]) {
    if (key in contextObj) pushText(contextObj[key]);
  }
  return collected;
}

export function extractBodyMeasurementsFromMessage(
  message: string,
  contextObj: Record<string, unknown>,
  bodyProfile?: Record<string, unknown>,
): {
  heightCm: number | null;
  weightKg: number | null;
  productSlug?: string;
  productId?: string;
} {
  const parsed = extractRealMeasurementsFromText(message);
  const rawCtxH = contextObj.heightCm ?? bodyProfile?.heightCm ?? parsed.heightCm;
  const rawCtxW = contextObj.weightKg ?? bodyProfile?.weightKg ?? parsed.weightKg;
  const hNum = rawCtxH !== null && rawCtxH !== undefined && rawCtxH !== '' ? Number(rawCtxH) : Number.NaN;
  const wNum = rawCtxW !== null && rawCtxW !== undefined && rawCtxW !== '' ? Number(rawCtxW) : Number.NaN;
  const productSlug =
    typeof contextObj.productSlug === 'string' && contextObj.productSlug.trim()
      ? contextObj.productSlug.trim()
      : undefined;
  const productId =
    typeof contextObj.productId === 'string' && contextObj.productId.trim()
      ? contextObj.productId.trim()
      : undefined;
  return {
    heightCm: Number.isFinite(hNum) && hNum >= 120 && hNum <= 230 ? hNum : null,
    weightKg: Number.isFinite(wNum) && wNum >= 25 && wNum <= 200 ? wNum : null,
    productSlug,
    productId,
  };
}

export function extractRequestedSize(message: string): string | null {
  const match = /\b(?:size|co|kich co)\s*(xs|xl|xxl|s|m|l)\b/i.exec(foldVietnamese(message));
  return match?.[1] ? match[1].toUpperCase() : null;
}

/**
 * Quantity and unit price written in a purchase request, e.g. "12 Quần Culottes size M, đơn giá 500.000đ".
 * Two different numbers are asked about, not guessed.
 */
export function parsePurchaseNumbers(
  message: string,
  products: readonly string[] = [],
): { quantity?: number; requestedUnitCostVnd?: number } {
  const number = '(\\d+(?:[.,]\\d+)*)';
  const alone = '(?<![\\w.,-])';
  const money = '\\s*(?:(k|nghin|ngan|trieu|tr)(\\d{1,3})?|d|dong|vnd)\\b';
  const piece =
    '\\s*(?:cai|chiec|bo|sp|san pham|mon|ao|quan|chan vay|vay|dam|khan|vi|that lung|tui)\\b';

  let text = products
    .reduce(
      (rest, product) => rest.replaceAll(foldVietnamese(product), ' sp '),
      foldVietnamese(message),
    )
    // Stock, sales, selling price and budget are not the order: "còn 3 cái", "2 sp/ngày", "giá bán 1.550.000", "tổng 6 triệu"
    .replace(/\b(?:con|ton|ban|duoi)(?: (?:lai|kho|con|duoc|hien tai|khoang))*[ :]+\d[\d.,]*/g, ' ')
    .replace(/\d[\d.,]*\s*[a-z]+\s*\/\s*(?:ngay|tuan|thang)\b/g, ' ')
    .replace(/\bgia (?:ban|tri|le|goc|niem yet)\b[^\d]{0,12}\d[\d.,]*/g, ' ')
    .replace(new RegExp(`\\b(?:tong|ngan sach)\\b[^\\d]{0,12}${number}${money}`, 'g'), ' ');

  const take = (pattern: string, min: number): number[] => {
    const values: number[] = [];
    for (const [match, digits = '', unit = '', decimals] of text.matchAll(
      new RegExp(pattern, 'g'),
    )) {
      const grouped = /[.,]\d{3}(?!\d)/.test(digits);
      const base = Number(
        decimals ? `${digits}.${decimals}` : digits.replace(/[.,]/g, grouped ? '' : '.'),
      );
      const value = Math.round(
        base * (unit.startsWith('tr') ? 1_000_000 : unit ? 1_000 : 1),
      );
      if (value >= min) {
        values.push(value);
        text = text.replace(match, ' ');
      }
    }
    return values;
  };
  const only = (what: string, values: number[]): number | undefined => {
    const distinct = Array.from(new Set(values));
    if (distinct.length > 1) {
      const shown = distinct
        .map((v) => new Intl.NumberFormat('vi-VN').format(v))
        .join(' và ');
      throw new BffHttpError(
        422,
        ErrorCode.VALIDATION_ERROR,
        `Câu này có nhiều ${what} khác nhau (${shown}). Hãy gửi lại, mỗi lần một sản phẩm và một ${what}.`,
      );
    }
    return distinct[0];
  };

  const minCostVnd = 10_000;
  const unitPrices = take(`\\bgia\\b[^\\d]{0,12}${number}(?:${money})?`, minCostVnd);
  const otherPrices = take(`${alone}${number}${money}`, minCostVnd);
  const requestedUnitCostVnd = only(
    'đơn giá',
    unitPrices.length > 0 ? unitPrices : otherPrices,
  );
  const quantity = only('số lượng', [
    ...take(`\\b(?:so luong|sl|x)\\s*:?\\s*${number}`, 1),
    ...take(`${alone}${number}${piece}`, 1),
  ]);

  return {
    ...(quantity ? { quantity } : {}),
    ...(requestedUnitCostVnd ? { requestedUnitCostVnd } : {}),
  };
}

export function collectRequestedSkuCodes(
  message: string,
  contextObj: Record<string, unknown>,
): string[] {
  const codes = [
    contextObj.skuCode,
    ...(Array.isArray(contextObj.skuCodes) ? contextObj.skuCodes : []),
  ]
    .filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    .map((c) => c.trim().toUpperCase());
  return Array.from(new Set([...codes, ...extractSkuCodesFromPrompt(message)]));
}

export type PoDraftItem =
  Parameters<LiveToolExecutors['createPurchaseOrderDraft']>[0]['items'][number];

export function resolvePromptRoleScope(roles: readonly Role[]): PromptRoleScope {
  if (roles.includes(Role.WAREHOUSE_MANAGER)) return 'WAREHOUSE_COPILOT';
  if (roles.includes(Role.CATALOG_AI_OPERATOR)) return 'CATALOG_COPILOT';
  if (roles.includes(Role.CUSTOMER)) return 'CUSTOMER_STYLIST';
  return 'ADMIN_COPILOT';
}

export function planActionFromRequest(
  message: string,
  context?: Record<string, unknown>,
  preClassified?: AdminCopilotIntentClassification,
): PlannedAction {
  const folded = foldVietnamese(message);
  const preferredTool =
    typeof context?.preferredTool === 'string'
      ? context.preferredTool.trim().toLowerCase()
      : '';
  // "Quy trình đơn nhập hàng như thế nào?" asks for the rules; an order names a code or a number
  const asksHowItWorks =
    !preferredTool &&
    /\b(?:nhu the nao|the nao|ra sao|la gi)\b|(?<!theo |dung )\b(?:quy trinh|huong dan|quy dinh|chinh sach)\b/.test(
      folded,
    ) &&
    !/\d/.test(folded);
  if (asksHowItWorks) {
    return 'POLICY_RAG_QA';
  }

  const isDirectPoDraftRequest =
    preferredTool !== McpToolName.ADMIN_PROPOSE_RESTOCK_PO &&
    /\b(?:tao don nhap hang|lap nhap|don nhap hang nhap|nhap_ai|create_purchase_order_draft|tao po|lap po|po draft|dat nhap)\b/.test(
      folded,
    );

  const classified = preClassified ?? classifyAdminCopilotIntent(message, context);
  if (
    !classified.isLegacyDirectDraftCommand &&
    classified.intent !== AdminCopilotIntent.NONE
  ) {
    switch (classified.intent) {
      case AdminCopilotIntent.ADMIN_TOP_SELLING_PRODUCTS:
        return 'ADMIN_TOP_SELLING_PRODUCTS';
      case AdminCopilotIntent.ADMIN_REVENUE_PNL_CHART:
        return 'ADMIN_REVENUE_PNL_CHART';
      case AdminCopilotIntent.ADMIN_OPERATIONAL_BOTTLENECKS:
        return 'ADMIN_OPERATIONAL_BOTTLENECKS';
      case AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO:
        if (!isDirectPoDraftRequest) {
          return 'ADMIN_PROPOSE_RESTOCK_PO';
        }
        break;
      case AdminCopilotIntent.ADMIN_PROPOSE_STOCK_TRANSFER:
        return 'ADMIN_PROPOSE_STOCK_TRANSFER';
      case AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE:
        return 'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE';
      case AdminCopilotIntent.ADMIN_PROPOSE_RMA_OR_REFUND:
        return 'ADMIN_PROPOSE_RMA_OR_REFUND';
      case AdminCopilotIntent.ADMIN_PROPOSE_CATALOG_OR_RAG:
        return 'ADMIN_PROPOSE_CATALOG_OR_RAG';
      default:
        break;
    }
  }

  if (preferredTool === McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE) return 'VALIDATE_GARMENT_IMAGE';
  if (preferredTool === McpToolName.GET_TRYON_DEMAND_SIGNALS) return 'DEMAND_SIGNALS_ONLY';
  if (preferredTool === McpToolName.CREATE_PURCHASE_ORDER_DRAFT) return 'PO_DRAFT_ONLY';
  if (preferredTool === McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES) return 'ANALYZE_REFUND_AND_SIZING';
  if (preferredTool === 'create_clearance_campaign_draft' || preferredTool === 'clearance_campaign_draft') {
    return 'CLEARANCE_CAMPAIGN_DRAFT';
  }
  if (preferredTool === McpToolName.CALCULATE_VERIFIED_SIZE) return 'CALCULATE_VERIFIED_SIZE';

  const adminSpecs = extractBodyMeasurementsFromMessage(message, context ?? {});
  if (
    /\b(calculate_verified_size|tinh size|tu van size|chon size|goi y size)\b/.test(folded) &&
    adminSpecs.heightCm !== null &&
    adminSpecs.weightKg !== null
  ) {
    return 'CALCULATE_VERIFIED_SIZE';
  }
  if (
    /\b(validate_and_process_garment_image|kiem dinh anh|kiem tra anh|tach nen|anh phang|flat[\s-]?lay|768x1024|garment image|anh thu do 3:4|chuan hoa anh)\b/.test(
      folded,
    )
  ) {
    return 'VALIDATE_GARMENT_IMAGE';
  }
  if (
    /\b(analyze_refund_and_sizing_issues|phan tich hoan|hoan tra|hoan tien|do vua|kich co|doi size|rma|sizing issue|loi form|ty le doi tra|tra hang)\b/.test(
      folded,
    ) &&
    !/\b(chinh sach|quy dinh|bao nhieu ngay|policy|huong dan)\b/.test(folded)
  ) {
    return 'ANALYZE_REFUND_AND_SIZING';
  }
  if (
    /\b(xa hang|xa kho|le size|clearance|clearance_odd_size|odd[\s_-]?size|khuyen mai xa|giam gia le size|ton lau|dead[\s_-]?stock)\b/.test(
      folded,
    )
  ) {
    return 'CLEARANCE_CAMPAIGN_DRAFT';
  }

  const mentionsTryOnDemand =
    /\b(get_tryon_demand_signals|thu do(?: ai)? nhieu|tin hieu thu do|nhu cau thu do|try[\s-]?on demand|demand signal|sap het|sap chay hang|luot thu do)\b/.test(
      folded,
    );
  const mentionsPoDraft =
    !asksHowItWorks &&
    /\b(create_purchase_order_draft|nhap_ai|nhap ai|lap nhap|don nhap hang|tao po|lap po|po draft|purchase order|dat nhap|nhap kho|bo sung ton kho|nhap them)\b/.test(
      folded,
    );
  if (mentionsTryOnDemand && mentionsPoDraft) return 'DEMAND_AND_PO_DRAFT';
  if (mentionsPoDraft) return 'PO_DRAFT_ONLY';
  if (mentionsTryOnDemand) return 'DEMAND_SIGNALS_ONLY';
  return 'POLICY_RAG_QA';
}

export function buildPoItemsFromDemand(
  message: string,
  contextObj: Record<string, unknown>,
  namedItem: PoDraftItem | null,
  demandAnalytics: EnrichedDemandAnalytics | null,
): PoDraftItem[] {
  const directSkuCodes = collectRequestedSkuCodes(message, contextObj);
  const explicitItems = Array.isArray(contextObj.items)
    ? (contextObj.items as Array<Record<string, unknown>>)
    : [];

  if (explicitItems.length > 0) {
    const validExplicit = explicitItems
      .filter((it) => it && typeof it.skuCode === 'string' && it.skuCode.trim())
      .map((it) => {
        const rawQty = it.orderedQty ?? it.quantity;
        const parsedQty =
          rawQty !== undefined && Number.isFinite(Number(rawQty)) && Number(rawQty) > 0
            ? Math.max(1, Math.min(10_000, Math.floor(Number(rawQty))))
            : undefined;
        return {
          skuId: typeof it.skuId === 'string' && it.skuId.trim() ? it.skuId.trim() : undefined,
          skuCode: String(it.skuCode).trim(),
          productName: typeof it.productName === 'string' ? it.productName : undefined,
          ...(parsedQty !== undefined ? { quantity: parsedQty } : {}),
          useQuantitativeQty:
            it.useQuantitativeQty !== undefined
              ? Boolean(it.useQuantitativeQty)
              : parsedQty === undefined,
          unitCostVnd:
            it.unitCostVnd !== undefined && Number.isFinite(Number(it.unitCostVnd))
              ? Number(it.unitCostVnd)
              : undefined,
        };
      });
    if (validExplicit.length > 0) return validExplicit;
  }

  if (directSkuCodes.length > 0) {
    const numbers = parsePurchaseNumbers(message, directSkuCodes);
    return directSkuCodes.slice(0, 5).map((skuCode) => {
      const suggested = foldVietnamese(message)
        .split(skuCode.toLowerCase())[1]
        ?.match(/^[^;]*de xuat \+(\d+)/)?.[1];
      const quantity = numbers.quantity ?? (suggested ? Number(suggested) : undefined);
      return {
        skuId:
          directSkuCodes.length === 1 && typeof contextObj.skuId === 'string' && contextObj.skuId.trim()
            ? contextObj.skuId.trim()
            : undefined,
        skuCode,
        productName:
          directSkuCodes.length === 1 && typeof contextObj.productName === 'string'
            ? contextObj.productName
            : undefined,
        ...numbers,
        quantity,
        useQuantitativeQty: quantity === undefined,
      };
    });
  }
  if (namedItem) {
    return [namedItem];
  }

  const requestedSize = extractRequestedSize(message);
  const candidates: LiveDemandSignalEntry[] =
    demandAnalytics?.highDemandLowStock && demandAnalytics.highDemandLowStock.length > 0
      ? [...demandAnalytics.highDemandLowStock]
      : demandAnalytics?.signals && demandAnalytics.signals.length > 0
        ? [...demandAnalytics.signals]
        : [];

  candidates.sort((a, b) => {
    const aMatch = requestedSize && a.size.toUpperCase() === requestedSize ? 1 : 0;
    const bMatch = requestedSize && b.size.toUpperCase() === requestedSize ? 1 : 0;
    if (bMatch !== aMatch) return bMatch - aMatch;
    if (a.currentAvailableQty !== b.currentAvailableQty) {
      return a.currentAvailableQty - b.currentAvailableQty;
    }
    return b.tryOnSessions - a.tryOnSessions;
  });

  const { quantity } = parsePurchaseNumbers(message);
  return candidates.slice(0, 2).map((sig) => ({
    skuId: sig.skuId || undefined,
    skuCode: sig.skuCode,
    productName: sig.productName,
    quantity,
    useQuantitativeQty: quantity === undefined,
    ...(sig.cost_price !== undefined && sig.cost_price > 0
      ? { unitCostVnd: sig.cost_price }
      : {}),
  }));
}

export function buildSlidingHistoryMessages(
  history: ReadonlyArray<{ role: string; content: string }> | undefined,
  maxMessages = SLIDING_HISTORY_MAX_MESSAGES,
): OllamaChatMessage[] {
  if (!Array.isArray(history) || history.length === 0) return [];
  return history
    .slice(-maxMessages)
    .filter(
      (h) =>
        (h.role === 'user' || h.role === 'assistant') &&
        typeof h.content === 'string' &&
        h.content.trim().length > 0,
    )
    .map((h) => ({
      role: h.role === 'assistant' ? ('assistant' as const) : ('user' as const),
      content: maskPii(h.content.trim()).slice(0, 800),
    }));
}

export function buildStorefrontTier0Payload(params: {
  traceId: string;
  sessionId: string;
  correlationId: string;
  embedModel: string;
  latencyMs: number;
  reply: string;
  modelUsed: string;
  detectedIntent: string;
  confidenceScore: number;
  citations?: GroundedCitation[];
  recommendedProducts?: StorefrontRecommendedProduct[];
  includeRecommendedProducts?: boolean;
  toolCalls?: string[];
  actionCards?: ExtendedCopilotActionCard[];
  toolTraces?: ToolExecutionTrace[];
  blockedInjection?: boolean;
  guardrailBlocked?: boolean;
  guardrailReason?: string | null;
  promptInjectionDetected?: boolean;
  mutatingToolsBlocked?: number;
  matchedPatterns?: string[];
  ragStatus?: 'HIT' | 'MISS' | 'SKIPPED';
  topRagRrfScore?: number | null;
  routingTier?: ChatModelRoutingTier;
  complexityReasons?: string[];
  conversationalIntent?: string;
  requiresOrderVerification?: boolean;
  securityFlags?: CopilotSecurityFlags;
}): ExtendedCopilotChatResponse {
  return redactStorefrontPayload<ExtendedCopilotChatResponse>({
    traceId: params.traceId,
    reply: params.reply,
    citations: params.citations ?? [],
    ...(params.includeRecommendedProducts !== false
      ? { recommendedProducts: params.recommendedProducts ?? [] }
      : {}),
    toolCalls: params.toolCalls ?? [],
    tier: 'TIER_0',
    model: params.modelUsed,
    blockedInjection: params.blockedInjection ?? false,
    sessionId: params.sessionId,
    tierUsed: 0,
    modelUsed: params.modelUsed,
    fallbackUsed: false,
    cacheHit: false,
    guardrailBlocked: params.guardrailBlocked ?? false,
    guardrailReason: params.guardrailReason ?? null,
    actionCards: params.actionCards ?? [],
    toolTraces: params.toolTraces ?? [],
    correlationId: params.correlationId,
    createdAt: new Date().toISOString(),
    safetyReport: {
      promptInjectionDetected: params.promptInjectionDetected ?? false,
      mutatingToolsBlocked: params.mutatingToolsBlocked ?? 0,
      untrustedNotesWrapped: 0,
      costFieldsRedacted: true,
      matchedPatterns: params.matchedPatterns ?? [],
    },
    promptInjectionDetected: params.promptInjectionDetected ?? false,
    sanitizedUntrustedNotes: [],
    latencyMs: params.latencyMs,
    aiProvider: 'ollama',
    llmBackend: 'rule_fallback',
    geminiConfigured: false,
    embedModel: params.embedModel,
    promptEvalCount: 0,
    evalCount: 0,
    tokensPerSec: 0,
    totalDurationMs: params.latencyMs,
    costUsd: 0,
    ragStatus: params.ragStatus ?? 'SKIPPED',
    topRagRrfScore: params.topRagRrfScore ?? null,
    detectedIntent: params.detectedIntent,
    confidenceScore: params.confidenceScore,
    ...(params.routingTier !== undefined ? { routingTier: params.routingTier } : {}),
    ...(params.complexityReasons !== undefined
      ? { complexityReasons: params.complexityReasons }
      : {}),
    ...(params.conversationalIntent !== undefined
      ? { conversationalIntent: params.conversationalIntent }
      : {}),
    ...(params.requiresOrderVerification ? { requiresOrderVerification: true } : {}),
    ...(params.securityFlags ? { securityFlags: params.securityFlags } : {}),
    ollamaTelemetry: {
      aiProvider: 'ollama',
      modelUsed: params.modelUsed,
      embedModel: params.embedModel,
      promptEvalCount: 0,
      evalCount: 0,
      tokensPerSec: 0,
      totalDurationMs: params.latencyMs,
      costUsd: 0,
    },
  });
}

export function buildStorefrontOfflineAndEvidenceSummary(params: {
  maskedMessage: string;
  nlu: ConversationalTurnAnalysis;
  noMatchingCatalogProduct: boolean;
  honestNoMatchingProductReplyVi: string;
  wantsSizeAdvice: boolean;
  sizeResult: EnrichedVerifiedSizeResult | null;
  citations: readonly GroundedCitation[];
  deterministicNotes: readonly string[];
  isRagGroundedHit: boolean;
  wantsDamageOrComplaintIntake: boolean;
  hasToolBackedAnswer: boolean;
  realHeightCm: number | null;
  realWeightKg: number | null;
  shouldConfirmSavedProfileMeasurements: boolean;
  isOutlierSizeQuery: boolean;
  outlierAssessment: ReturnType<typeof evaluateBodyMetricOutlier>;
}): { offlineGroundedReply: string; verifiedEvidenceBlock: string } {
  const {
    maskedMessage,
    nlu,
    noMatchingCatalogProduct,
    honestNoMatchingProductReplyVi,
    wantsSizeAdvice,
    sizeResult,
    citations,
    deterministicNotes,
    isRagGroundedHit,
    wantsDamageOrComplaintIntake,
    hasToolBackedAnswer,
    realHeightCm,
    realWeightKg,
    shouldConfirmSavedProfileMeasurements,
    isOutlierSizeQuery,
    outlierAssessment,
  } = params;

  let offlineGroundedReply: string;
  if (noMatchingCatalogProduct && !sizeResult) {
    offlineGroundedReply = honestNoMatchingProductReplyVi;
  } else if (wantsSizeAdvice && nlu.missingSlots.length > 0 && !sizeResult) {
    const needsH = nlu.missingSlots.includes('heightCm');
    const needsW = nlu.missingSlots.includes('weightKg');
    const missingAskVi =
      needsH && needsW
        ? '**chiều cao (cm)** và **cân nặng (kg)**'
        : needsH
          ? '**chiều cao (cm)**'
          : '**cân nặng (kg)**';
    const subjectPart = nlu.state.activeProductName
      ? ` cho **${nlu.state.activeProductName}**`
      : '';
    const sizeChartCitation = citations.find(
      (c) =>
        c.sourceId.includes('size_chart') ||
        foldVietnamese(c.title).includes('bang size'),
    );
    const chartLine = sizeChartCitation
      ? `\n• **${sizeChartCitation.title}**: ${sizeChartCitation.snippet}`
      : '';
    offlineGroundedReply =
      `Dạ, để TryVibe AI tư vấn kích cỡ vừa vặn nhất${subjectPart} theo đúng số đo thực tế (không ước tính bằng số đo mặc định), Quý khách vui lòng cho em xin ${missingAskVi} của mình nhé ạ!${chartLine}`;
  } else if (deterministicNotes.length > 0 && isRagGroundedHit && citations.length > 0) {
    const topPolicy = citations
      .slice(0, 2)
      .map((c) => `• **${c.title}**: ${c.snippet}`)
      .join('\n');
    offlineGroundedReply = `${deterministicNotes.join('\n\n')}\n\nTheo tài liệu chính thức của TryVibe Fashion Store:\n${topPolicy}`;
  } else if (deterministicNotes.length > 0) {
    offlineGroundedReply = deterministicNotes.join('\n\n');
  } else if (isRagGroundedHit && citations.length > 0) {
    const subjectIntro =
      nlu.anaphoraResolved && nlu.state.activeProductName
        ? `Dạ, đối với **${nlu.state.activeProductName}**, theo hướng dẫn chính thức của TryVibe Fashion Store:\n`
        : 'Dạ, theo thông tin chính thức tại TryVibe Fashion Store:\n';
    const policyLines = citations
      .slice(0, 2)
      .map((c) => `• **${c.title}**: ${c.snippet}`)
      .join('\n');
    offlineGroundedReply = `${subjectIntro}${policyLines}`;
  } else if (wantsDamageOrComplaintIntake) {
    offlineGroundedReply =
      'TryVibe Fashion Store rất tiếc về sự cố Quý khách gặp phải. Để trợ lý kiểm tra nhanh điều kiện hỗ trợ, Quý khách vui lòng cung cấp **mã đơn hàng (VD: ORD-...)** hoặc gửi kèm **ảnh biên lai (BL-...) / ảnh chụp rõ vị trí lỗi trên sản phẩm** ngay tại khung chat này nhé ạ.';
  } else {
    offlineGroundedReply = HONEST_ABSTENTION_REPLY_VI;
  }

  const groundingStatusForEvidence =
    isRagGroundedHit || hasToolBackedAnswer || nlu.missingSlots.length > 0
      ? 'GROUNDED'
      : 'NO_GROUNDED_EVIDENCE';

  const verifiedEvidenceBlock = [
    '<VERIFIED_RAG_AND_STORE_EVIDENCE>',
    '(1) NGỮ CẢNH HỘI THOẠI & PHÂN TÍCH NLP:',
    `- Câu hỏi gốc của khách: ${maskedMessage}`,
    `- Câu hỏi chuẩn hóa viết tắt & giải tham chiếu: ${nlu.normalizedMessage || maskedMessage}`,
    nlu.state.activeProductName
      ? `- Sản phẩm/Chủ đề đang trao đổi: ${nlu.state.activeProductName}${nlu.state.activeFabric ? ` (chất liệu: ${nlu.state.activeFabric})` : ''}`
      : '',
    realHeightCm !== null || realWeightKg !== null
      ? `- Số đo thực tế khách đã cung cấp: ${realHeightCm !== null ? `${realHeightCm}cm` : 'chưa có chiều cao'} · ${realWeightKg !== null ? `${realWeightKg}kg` : 'chưa có cân nặng'}`
      : '',
    shouldConfirmSavedProfileMeasurements
      ? '- LƯU Ý XÁC NHẬN SỐ ĐO ĐÃ LƯU: Đây là lần đầu sử dụng số đo từ hồ sơ trong phiên, hãy nhắc nhẹ khách xác nhận xem số đo hiện tại có thay đổi không.'
      : '',
    isOutlierSizeQuery
      ? `- CẢNH BÁO TỶ LỆ NGOẠI LỆ (${outlierAssessment.kind} · BMI ${outlierAssessment.bmi ?? 'n/a'} · chênh ${outlierAssessment.tierDelta} bậc): ${outlierAssessment.guidanceSummaryVi}`
      : '',
    nlu.missingSlots.length > 0
      ? `- Tham số còn thiếu (missingSlots): ${nlu.missingSlots.join(', ')} -> TUYỆT ĐỐI KHÔNG tự gán 162cm hay 52kg; hãy hỏi lịch sự số đo còn thiếu.`
      : '',
    `- Trạng thái bằng chứng (groundingStatus): ${groundingStatusForEvidence}`,
    '',
    '(2) TÀI LIỆU CHÍNH THỨC & THẺ QUY TẮC CỬA HÀNG:',
    citations.length > 0
      ? citations
          .slice(0, 3)
          .map((c) => `- [${c.sourceId}] ${c.title}: ${c.snippet}`)
          .join('\n')
      : '- KHÔNG CÓ TÀI LIỆU KHỚP TRONG KHO TRI THỨC (Nếu mục 3 cũng trống, BẮT BUỘC trả lời trung thực rằng hiện tại trong tài liệu chính thức của cửa hàng chưa có thông tin/chính sách này; CẤM bịa khuyến mãi, giá tiền hay đòi mã ORD-...).',
    '',
    '(3) DỮ LIỆU HỆ THỐNG THỜI GIAN THỰC:',
    deterministicNotes.length > 0
      ? deterministicNotes.join('\n')
      : '- Không có dữ liệu tra cứu đơn hàng/tồn kho bổ sung ở lượt này.',
    '</VERIFIED_RAG_AND_STORE_EVIDENCE>',
  ]
    .filter(Boolean)
    .join('\n');

  return { offlineGroundedReply, verifiedEvidenceBlock };
}

export function buildAdminForbiddenResult(
  harness: AiSecurityHarness,
  toolName: string,
  mode: 'READ_ONLY' | 'MUTATING_DRAFT',
  reason: string,
  missingPermissions: readonly Permission[],
  caller: CallerAuthContext,
  startedAt: number,
  toolTraces: ToolExecutionTrace[],
): CopilotChatExecutionResult {
  const latencyMs = Date.now() - startedAt;
  toolTraces.push({
    toolName,
    mode,
    tier: 0,
    authorized: false,
    cacheHit: false,
    latencyMs,
    promptTokens: 0,
    completionTokens: 0,
    estimatedCostUsd: 0,
    errorCode: ErrorCode.FORBIDDEN,
    executedAt: new Date().toISOString(),
  });

  harness.telemetry.record({
    userId: caller.userId,
    roles: caller.roles,
    toolName,
    tier: 0,
    latencyMs,
    aiProvider: 'ollama',
    modelUsed: harness.ollamaClient.getMainModel(),
    correlationId: caller.correlationId,
    status: 'BLOCKED_RBAC',
    metadata: { reason, missingPermissions },
  });

  return {
    ok: false,
    statusCode: 403,
    code: ErrorCode.FORBIDDEN,
    message: reason,
    details: {
      selectedTool: toolName,
      missingPermissions,
      toolTraces,
      costFieldsRedacted: !canRolesReadCostFields(caller.roles, caller.permissions),
    },
  };
}

export interface BuildAdminSuccessPayloadParams {
  reply: string;
  sessionId: string;
  metrics: OllamaTurnAccumulatedMetrics;
  embedModel: string;
  actionCards: CopilotActionCard[];
  toolTraces: ToolExecutionTrace[];
  citations: GroundedCitation[];
  caller: CallerAuthContext;
  startedAt: number;
  costFieldsRedacted: boolean;
  promptInjectionDetected: boolean;
  mutatingToolsBlocked: number;
  sanitizedUntrustedNotes: string[];
  matchedPatterns: string[];
  ragStatus?: 'HIT' | 'MISS' | 'SKIPPED';
  topRagRrfScore?: number | null;
  detectedIntent?: string;
  confidenceScore?: number;
  securityFlags?: CopilotSecurityFlags;
  routingTier?: ChatModelRoutingTier;
  complexityReasons?: string[];
  conversationalIntent?: string;
  chartPayload?: CopilotChartPayload | null;
  groundingStatus?: CopilotGroundingStatus;
}

export function buildAdminSuccessPayload(
  harness: AiSecurityHarness,
  params: BuildAdminSuccessPayloadParams,
): ExtendedCopilotChatResponse {
  const latencyMs = Date.now() - params.startedAt;
  const totalDurationMs =
    params.metrics.totalDurationMs > 0
      ? params.metrics.totalDurationMs
      : latencyMs;
  const hasPendingApprovalCard = params.actionCards.some(
    (c) => c.status === 'PENDING_ADMIN_APPROVAL',
  );
  const guardedReply = hasPendingApprovalCard
    ? enforceAdminProposalSpeechGuard(params.reply, true).reply
    : params.reply;
  const hasAuthorizedDataTool = params.toolTraces.some(
    (t) => t.authorized && t.toolName !== 'hybrid_rag_policy_lookup',
  );
  const resolvedGroundingStatus: CopilotGroundingStatus =
    params.groundingStatus ??
    (hasAuthorizedDataTool
      ? CopilotGroundingStatus.TOOL_GROUNDED
      : params.citations.length > 0
        ? CopilotGroundingStatus.RAG_GROUNDED
        : CopilotGroundingStatus.UNGROUNDED);
  const derivedAdminRoutingTier =
    params.routingTier ??
    (params.actionCards.length > 0 ||
    params.detectedIntent === 'CLEARANCE_CAMPAIGN_DRAFT' ||
    params.detectedIntent === 'DEMAND_AND_PO_DRAFT' ||
    params.detectedIntent === 'PO_DRAFT_ONLY' ||
    params.detectedIntent === 'ANALYZE_REFUND_AND_SIZING'
      ? ChatModelRoutingTier.TIER_2_REASONING
      : ChatModelRoutingTier.TIER_1_FAST);
  const derivedAdminReasons =
    params.complexityReasons ??
    (derivedAdminRoutingTier === ChatModelRoutingTier.TIER_2_REASONING
      ? ['COMPLEX_RMA_OR_ADMIN_ANALYSIS']
      : []);

  harness.telemetry.record({
    userId: params.caller.userId,
    roles: params.caller.roles,
    toolName: params.toolTraces[0]?.toolName ?? 'copilot_chat',
    tier: params.metrics.tierUsed,
    latencyMs,
    aiProvider: params.metrics.aiProvider,
    modelUsed: params.metrics.modelUsed,
    promptEvalCount: params.metrics.promptEvalCount,
    evalCount: params.metrics.evalCount,
    totalDurationMs,
    tokensPerSec: params.metrics.tokensPerSec,
    cacheHit: false,
    correlationId: params.caller.correlationId,
    traceId: params.caller.correlationId,
    portal: 'ADMIN_PORTAL',
    status: 'SUCCESS',
    usedFallback: params.metrics.fallbackUsed,
    metadata: {
      sessionId: params.sessionId,
      userId: params.caller.userId,
      ...(params.detectedIntent ? { intent: params.detectedIntent } : {}),
      ...(params.ragStatus ? { ragStatus: params.ragStatus } : {}),
    },
  });

  const ollamaTelemetry: OllamaTelemetry = {
    aiProvider: params.metrics.aiProvider,
    modelUsed: params.metrics.modelUsed,
    embedModel: params.embedModel,
    promptEvalCount: params.metrics.promptEvalCount,
    evalCount: params.metrics.evalCount,
    tokensPerSec: params.metrics.tokensPerSec,
    totalDurationMs,
    costUsd: 0,
  };

  const rawPayload: ExtendedCopilotChatResponse = {
    traceId: params.caller.correlationId,
    tier: `TIER_${params.metrics.tierUsed}`,
    model: params.metrics.modelUsed,
    blockedInjection: false,
    toolCalls: params.toolTraces
      .filter((t) => t.authorized)
      .map((t) => t.toolName),
    reply: guardedReply,
    sessionId: params.sessionId,
    tierUsed: params.metrics.tierUsed,
    modelUsed: params.metrics.modelUsed,
    fallbackUsed: params.metrics.fallbackUsed,
    cacheHit: false,
    guardrailBlocked: false,
    guardrailReason: null,
    actionCards: params.actionCards,
    toolTraces: params.toolTraces,
    citations: params.citations,
    ...(params.chartPayload !== undefined
      ? { chartPayload: params.chartPayload }
      : {}),
    groundingStatus: resolvedGroundingStatus,
    correlationId: params.caller.correlationId,
    createdAt: new Date().toISOString(),
    safetyReport: {
      promptInjectionDetected: params.promptInjectionDetected,
      mutatingToolsBlocked: params.mutatingToolsBlocked,
      untrustedNotesWrapped: params.sanitizedUntrustedNotes.length,
      costFieldsRedacted: params.costFieldsRedacted,
      matchedPatterns: params.matchedPatterns,
    },
    promptInjectionDetected: params.promptInjectionDetected,
    sanitizedUntrustedNotes: params.sanitizedUntrustedNotes,
    latencyMs,
    ollamaTelemetry,
    aiProvider: params.metrics.aiProvider,
    llmBackend: params.metrics.llmBackend,
    geminiConfigured: false,
    embedModel: params.embedModel,
    promptEvalCount: params.metrics.promptEvalCount,
    evalCount: params.metrics.evalCount,
    tokensPerSec: params.metrics.tokensPerSec,
    totalDurationMs,
    costUsd: 0,
    ragStatus: params.ragStatus ?? 'SKIPPED',
    topRagRrfScore: params.topRagRrfScore ?? null,
    detectedIntent: params.detectedIntent ?? 'ADMIN_COPILOT',
    confidenceScore: params.confidenceScore ?? 0.9,
    routingTier: derivedAdminRoutingTier,
    complexityReasons: derivedAdminReasons,
    conversationalIntent:
      params.conversationalIntent ?? params.detectedIntent ?? 'ADMIN_COPILOT',
    ...(params.securityFlags ? { securityFlags: params.securityFlags } : {}),
  };

  return redactRestrictedFields(
    rawPayload,
    params.caller.roles,
    params.caller.permissions,
  );
}
