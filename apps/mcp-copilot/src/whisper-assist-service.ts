import { randomUUID } from 'node:crypto';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATELIER_RAG_KNOWLEDGE_DOCS,
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
  enforceFactConsistencyGuard,
  evaluateFrustrationTrajectory,
  recommendGoodwillDeescalationVoucher,
  redactRestrictedFields,
  redactStorefrontPayload,
  sanitizeBrandAndTechOutput,
  stripThinkingBlocks,
  stripUntaggedReasoningPreamble,
  type AiSecurityHarness,
  type CallerAuthContext,
  type GoodwillDeescalationVoucherRecommendation,
  type VerifiedOrderContextLike,
} from '@atelier/ai-harness';
import {
  ChatChannel,
  asNullableStr as asStr,
  ChatMessageVisibility,
  ChatModelRoutingTier,
  ChatProofViewLevel,
  DamageProofElaAdvisoryFlag,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  ErrorCode,
  foldVietnamese as foldVi,
  formatVnd as formatVndContract,
  FrustrationLevel,
  Role,
  WhisperAssistMetadataSchema,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  extractExternalMarketplaceOrderSns,
  extractPurchaseReferences,
  type ChatMessageDTO,
  type ChatRagCitationDTO,
  type ChatSessionDetailDTO,
  type CustomerOrderMentionItem,
  type DamageProofForensicsReport,
  type SizeExchangeSessionContext,
  type WhisperAiAssistResponse,
  type WhisperAssistMetadata,
  type WhisperOrderSnapshotCard,
  type WhisperPolicyCheckResult,
  type WhisperStockAvailabilityItem,
} from '@atelier/contracts';
import type { Logger } from '@atelier/observability';
import {
  DEEP_REASONING_VERIFICATION_INSTRUCTION_VI,
  evaluateQueryComplexity,
} from './adaptive-model-router.js';
import { ChatSessionError, type ChatSessionService } from './chat-session-service.js';
import type { CopilotRagService } from './rag-service.js';
import {
  STANDARD_RETURN_WINDOW_DAYS,
  VIP_LOYALTY_TIERS as VIP_TIERS,
  collectCustomerOrdersForWhisper,
  fetchAndHydratePrimaryOrderDossierViaBff,
  fetchCustomerOrdersListViaBff,
  fetchLiveStockAvailabilityViaBff,
  formatDateVi,
  isOrderDeliveredStatus,
  resolveOrderReturnWindowDays,
  type OrderStockBffClientLike,
} from './shared/bff-order-stock-hydrator.js';

/**
 * Architectural invariant: `apps/mcp-copilot` NEVER opens transactional PostgreSQL
 * connections (`svc_order`, `svc_payment`, `svc_inventory`, `svc_catalog`).
 * Every order, receipt, RMA, and stock lookup goes through `BffPassThroughClient`
 * using Caller JWT Pass-Through (`transactionalDbConnections === 0`).
 */
export const WHISPER_TRANSACTIONAL_DB_CONNECTIONS = 0 as const;

export const WHISPER_POLICY_RULE_IDS: readonly string[] = [
  'RULE_RETURN_EXCHANGE_POLICY',
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
  'RULE_PROOF_VALIDATION',
  'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
  'RULE_HUMAN_HANDOVER_SOP',
] as const;

const POLICY_CACHE_TTL_MS = 5 * 60 * 1000;
const BFF_WHISPER_TIMEOUT_MS = 3_500;
const OLLAMA_WHISPER_TIMEOUT_MS = 12_000;

const FORBIDDEN_CUSTOMER_INTERNAL_LEAK_RE =
  /\b(?:qwen(?:[\w.:-]*)?|ollama|local\s*ai|mcp|rag|hnsw|pgvector|pglite|postgresql|meilisearch|qdrant|ai_muted|no_grounded_evidence|internal_whisper|rule_[a-z0-9_]+|rag_doc_[a-z0-9_]+|cost_?price(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|unit_?cost(?:_?vnd)?|moving_?wac(?:_?vnd)?|wac|cogs|gmroi|quarantine|localized_seam_anomaly_hitl_review|localized_paste_review_hitl)\b/i;

const WHISPER_PREFIX_RE =
  /^@(?:tryvibe(?:\s*ai)?|tryvbie(?:\s*ai)?|tryvib(?:\s*ai)?|ai|troly|tro\s+ly|trợ\s*lý)\b[\s,:-]*/iu;

const INTERNAL_SOP_DOC_IDS: ReadonlySet<string> = new Set([
  'rag_doc_10_dual_media_sop',
  'rag_doc_11_supplier_nhap_ai_sop',
]);

const ORDER_CODE_RE = /#?\b((?:ORD|AT|TX|SHP|TTS|ZLO|ZOA|FBM)-[A-Z0-9]{2,}(?:-[A-Z0-9]+)*)\b/gi;
const RECEIPT_NO_RE = /\b(BL-[A-Z0-9]{2,}(?:-[A-Z0-9]+)*)\b/gi;
const EINVOICE_NO_RE = /\b(1C\d{2}T[A-Z]{2}[-/]?\d{3,10})\b/gi;
const SKU_CODE_RE = /\b((?!ORD-|AT-|TX-|SHP-|TTS-|ZLO-|ZOA-|FBM-|BL-|CHT-|PO-|GRN-|RMA-)[A-Z]{2,5}-[A-Z0-9]{2,}(?:-[A-Z0-9]+)+)\b/gi;

interface PolicyCardCacheEntry {
  citations: ChatRagCitationDTO[];
  policySummaryText: string;
  expiresAtMs: number;
}

let policyRamCache: PolicyCardCacheEntry | null = null;

export function clearWhisperPolicyRamCache(): void {
  policyRamCache = null;
}

export type WhisperBffClientLike = OrderStockBffClientLike;

export interface WhisperAssistDependencies {
  chatSessionService: ChatSessionService;
  ragService: CopilotRagService;
  harness: AiSecurityHarness;
  bffClient: WhisperBffClientLike;
  onTrackOllamaStream?: <T>(fn: () => Promise<T>) => Promise<T>;
  logger: Logger;
  nowMs?: () => number;
}

export interface WhisperAssistInput {
  sessionId: string;
  promptText: string;
  mentionedOrderCodes?: readonly string[];
  actorId: string;
  actorRoles: readonly Role[];
  actorName?: string | null;
  allowedChannels?: readonly ChatChannel[];
  callerContext?: CallerAuthContext | null;
  mentionableOrdersHint?: readonly CustomerOrderMentionItem[];
  orderDossierHint?: WhisperOrderSnapshotCard | null;
  correlationId?: string;
}

export interface ExtractedWhisperEntities {
  orderCodes: string[];
  externalOrderSns: string[];
  receiptNumbers: string[];
  einvoiceNumbers: string[];
  skuCodes: string[];
  targetSize: string | null;
  targetColor: string | null;
  asksReturnExchange: boolean;
  asksPaymentReceipt: boolean;
  asksStockExchange: boolean;
}

function formatVnd(amount: number | null | undefined): string {
  return formatVndContract(amount, 'chưa rõ');
}

/**
 * Extracts mentioned order codes, receipts, SKUs, target size/color, and intent flags
 * from the agent's internal `@TryVibe AI` whisper prompt.
 */
export function extractWhisperEntities(
  promptText: string,
  mentionedOrderCodes: readonly string[] = [],
): ExtractedWhisperEntities {
  const orderCodeSet = new Set<string>();
  const externalOrderSnSet = new Set<string>();

  const addOrder = (raw: string | null | undefined) => {
    if (!raw) return;
    const normalized = raw.trim().replace(/^#/, '').toUpperCase();
    if (/^(?:ORD|AT|TX|SHP|TTS|ZLO|ZOA|FBM)-[A-Z0-9-]{2,}$/.test(normalized)) {
      orderCodeSet.add(normalized);
      if (/^(?:SHP|TTS|ZLO|ZOA|FBM)-/.test(normalized)) {
        externalOrderSnSet.add(normalized);
      }
      return;
    }
    // Accept explicit external marketplace SN passed via mentionedOrderCodes
    // (17..20 digit TikTok snowflake or 8..24 char mixed alphanumeric Shopee/Zalo SN)
    if (
      (/^\d{17,20}$/.test(normalized) &&
        !normalized.startsWith('0') &&
        !normalized.startsWith('84')) ||
      (/^[A-Z0-9-]{8,24}$/.test(normalized) &&
        /[A-Z]/.test(normalized) &&
        (normalized.match(/\d/g)?.length ?? 0) >= 2 &&
        !/^(?:BL|1[CK]|2[CK])/.test(normalized))
    ) {
      externalOrderSnSet.add(normalized);
    }
  };

  for (const m of mentionedOrderCodes) {
    addOrder(m);
  }
  for (const match of promptText.matchAll(ORDER_CODE_RE)) {
    addOrder(match[1]);
  }

  const purchaseRefs = extractPurchaseReferences(promptText);
  for (const extSn of purchaseRefs.externalOrderSns ?? []) {
    const cleanSn = extSn.trim().toUpperCase();
    if (cleanSn) {
      externalOrderSnSet.add(cleanSn);
    }
  }
  for (const extSn of extractExternalMarketplaceOrderSns(promptText)) {
    const cleanSn = extSn.trim().toUpperCase();
    if (cleanSn) {
      externalOrderSnSet.add(cleanSn);
    }
  }

  const receiptNumbers = Array.from(
    new Set(Array.from(promptText.matchAll(RECEIPT_NO_RE), (m) => m[1].toUpperCase())),
  );
  const einvoiceNumbers = Array.from(
    new Set(Array.from(promptText.matchAll(EINVOICE_NO_RE), (m) => m[1].toUpperCase())),
  );
  const skuCodes = Array.from(
    new Set(Array.from(promptText.matchAll(SKU_CODE_RE), (m) => m[1].toUpperCase())),
  );

  const folded = foldVi(promptText);

  // Extract requested target size (prioritize "doi sang size L" / "sang size XL" over generic "size M")
  let targetSize: string | null = null;
  const exchangeSizeMatch =
    /(?:doi|chuyen|len|xuong|sang|qua)\s*(?:sang|qua|thanh)?\s*(?:size|co|sz)\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|freesize|\d{2})\b/i.exec(
      folded,
    ) ??
    /(?:ton\s*kho|con\s*hang|con\s*khong|con|check|kiem\s*tra)\s*(?:size|co|sz)\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|freesize|\d{2})\b/i.exec(
      folded,
    ) ??
    /\b(?:size|co|sz)\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|freesize|\d{2})\b/i.exec(folded);
  if (exchangeSizeMatch?.[1]) {
    targetSize = exchangeSizeMatch[1].toUpperCase();
  }

  // Extract optional target color mention
  let targetColor: string | null = null;
  const colorMatch =
    /(?:doi\s*(?:sang|qua)\s*)?mau\s+([a-z0-9\s]{2,20}?)(?=\s*(?:size|co|sz|con|khong|cho|don|#|,|\.|$))/i.exec(
      folded,
    );
  if (colorMatch?.[1]) {
    const cleaned = colorMatch[1].trim();
    if (cleaned.length >= 2 && cleaned !== 'nay' && cleaned !== 'do') {
      targetColor = cleaned;
    }
  }

  const asksReturnExchange =
    /\b(?:doi\s*tra|doi\s*size|doi\s*hang|tra\s*hang|hoan\s*tien|rma|han\s*doi|dieu\s*kien\s*doi|qua\s*han|bao\s*hanh)\b/.test(
      folded,
    );
  const asksPaymentReceipt =
    /\b(?:bien\s*lai|hoa\s*don|vat|thanh\s*toan|chuyen\s*khoan|doi\s*soat|sepay|tien|bl-|1c\d{2})\b/.test(
      folded,
    );
  const asksStockExchange =
    Boolean(targetSize) ||
    Boolean(targetColor) ||
    /\b(?:ton\s*kho|con\s*hang|con\s*size|het\s*hang|doi\s*size|doi\s*mau|kho|available|sku)\b/.test(
      folded,
    );

  return {
    orderCodes: Array.from(orderCodeSet),
    externalOrderSns: Array.from(externalOrderSnSet),
    receiptNumbers,
    einvoiceNumbers,
    skuCodes,
    targetSize,
    targetColor,
    asksReturnExchange,
    asksPaymentReceipt,
    asksStockExchange,
  };
}

export function stripWhisperCommandPrefix(promptText: string): string {
  return (promptText ?? '').trim().replace(WHISPER_PREFIX_RE, '').trim();
}

/**
 * Classifies staff's `@TryVibe AI` whisper prompt into one of the 4 canonical modes:
 * - `ORDER_LOOKUP`: checking whether the customer has orders, listing orders, purchase history
 * - `CONVERSATION_ASSIST`: summarizing the public chat transcript, understanding customer intent, handling/reply advice
 * - `GENERAL_QA`: general TryVibe policy, shipping, sizing, fabric care, warranty, showroom, or product Q&A via Hybrid RAG
 * - `POLICY_RETURN_CHECK`: deterministic 7d/14d VIP + Flash Sale + RMA + live size stock / receipt check on a specific order
 */
export function classifyWhisperIntentMode(
  promptText: string,
  entities: ExtractedWhisperEntities,
): WhisperIntentMode {
  const stripped = stripWhisperCommandPrefix(promptText);
  const folded = foldVi(stripped);

  const hasExplicitOrderRef =
    entities.orderCodes.length > 0 ||
    (entities.externalOrderSns?.length ?? 0) > 0 ||
    entities.receiptNumbers.length > 0 ||
    entities.einvoiceNumbers.length > 0 ||
    entities.skuCodes.length > 0;

  const asksConversationAssist =
    /\b(?:tom\s*tat|doan\s*chat|cuoc\s*(?:hoi\s*thoai|tro\s*chuyen)|lich\s*su\s*(?:chat|tin\s*nhan)|noi\s*dung\s*(?:chat|phien)|khach\s*(?:dang\s*)?(?:muon|can|hoi|noi|phan\s*nan|khieu\s*nai)\s*gi|van\s*de\s*cua\s*khach|xu\s*ly\s*(?:ca|truong\s*hop|tinh\s*huong)\s*nay|xu\s*ly\s*(?:the\s*nao|ra\s*sao|sao)|nen\s*(?:tra\s*loi|phan\s*hoi|xu\s*ly)\s*(?:the\s*nao|sao)|goi\s*y\s*(?:tra\s*loi|phan\s*hoi|xu\s*ly)|soan\s*(?:cau\s*tra\s*loi|phan\s*hoi|tin\s*nhan)|cach\s*(?:xu\s*ly|tra\s*loi)|phan\s*tich\s*(?:cuoc|phien|doan\s*chat)|summarize|summary|what\s+does\s+the\s+customer\s+want|how\s+to\s+handle|draft\s+reply)\b/.test(
      folded,
    );

  const asksOrderExistenceOrList =
    /(?:co|dat|da\s*dat|da\s*mua|tung\s*mua)\s+(?:don\s*hang|don)\s*(?:nao\s*)?(?:khong|ko|k\b|chua|chua\s*a|khong\s*a|ko\s*a)/.test(
      folded,
    ) ||
    /\b(?:kiem\s*tra|check|tra\s*cuu|xem)\s*(?:xem|giup|thu|lai)?\s*(?:khach(?:\s*nay)?\s*)?(?:co|dat|da\s*dat|da\s*mua)\s*(?:don\s*hang|don)\b/.test(
      folded,
    ) ||
    /\b(?:khach(?:\s*nay)?|nguoi\s*nay|tai\s*khoan\s*nay|phien\s*nay)\s*(?:co|da\s*dat|da\s*mua|dat|mua)\s*(?:may\s*don|bao\s*nhieu\s*don|don\s*(?:hang\s*)?nao|don\s*(?:hang\s*)?chua)\b/.test(
      folded,
    ) ||
    /\b(?:liet\s*ke|danh\s*sach|tat\s*ca|cac\s*don|lich\s*su\s*(?:mua|dat)\s*hang|don\s*(?:hang\s*)?(?:gan\s*nhat|moi\s*nhat)|kiem\s*tra\s*(?:xem\s*)?don\s*(?:hang\s*)?(?:cua\s*)?khach|xem\s*don\s*(?:hang\s*)?(?:cua\s*)?khach|check\s*don\s*(?:hang\s*)?(?:cua\s*)?khach)\b/.test(
      folded,
    ) ||
    /\b(?:any\s+orders?|has\s+orders?|check\s+(?:customer\s+)?orders?|list\s+orders?|order\s+history|latest\s+order)\b/.test(
      folded,
    );

  const mentionsSpecificThisOrder =
    /\b(?:don\s*(?:hang\s*)?nay|don\s*cua\s*khach|don\s*tren)\b/.test(folded);

  const asksPolicyOrGeneralInfo =
    /\b(?:chinh\s*sach|quy\s*dinh|huong\s*dan|thong\s*tin|giao\s*hang|van\s*chuyen|phi\s*ship|freeship|hoa\s*toc|bao\s*quan|giat\s*(?:tay|may|kho)|la\s*hoi|chat\s*lieu|lua|satin|organza|linen|merino|tweed|denim|gabardine|bang\s*size|chon\s*size|tu\s*van\s*size|so\s*do|co\s*gian|bao\s*hanh|sua\s*gau|showroom|cua\s*hang|dia\s*chi\s*shop|gio\s*mo\s*cua|hang\s*(?:thanh\s*vien|vip)|loyalty|tich\s*diem|combo|hop\s*qua|dong\s*goi|thu\s*do\s*ai|rieng\s*tu|15\s*phut|cod|vietqr|phuong\s*thuc\s*thanh\s*toan)\b/.test(
      folded,
    );

  const isSpecificOrderPolicyCheck =
    hasExplicitOrderRef ||
    Boolean(entities.targetSize) ||
    Boolean(entities.targetColor) ||
    ((entities.asksReturnExchange || entities.asksPaymentReceipt || entities.asksStockExchange) &&
      (mentionsSpecificThisOrder ||
        /\b(?:kiem\s*tra\s*(?:dieu\s*kien|han)\s*doi\s*tra|doi\s*soat\s*bien\s*lai|kiem\s*tra\s*ton\s*kho\s*doi\s*size|doi\s*sang\s*size|con\s*han\s*doi|qua\s*han\s*doi)\b/.test(
          folded,
        )));

  if (asksConversationAssist && !hasExplicitOrderRef) {
    return WhisperIntentMode.CONVERSATION_ASSIST;
  }

  if (asksOrderExistenceOrList && !isSpecificOrderPolicyCheck) {
    return WhisperIntentMode.ORDER_LOOKUP;
  }

  if (isSpecificOrderPolicyCheck && !asksOrderExistenceOrList) {
    return WhisperIntentMode.POLICY_RETURN_CHECK;
  }

  if (asksOrderExistenceOrList) {
    return WhisperIntentMode.ORDER_LOOKUP;
  }

  if (asksConversationAssist) {
    return WhisperIntentMode.CONVERSATION_ASSIST;
  }

  if (asksPolicyOrGeneralInfo) {
    return WhisperIntentMode.GENERAL_QA;
  }

  if (/\b(?:don\s*hang|kiem\s*tra\s*don|check\s*don|tra\s*don)\b/.test(folded)) {
    return WhisperIntentMode.ORDER_LOOKUP;
  }

  return WhisperIntentMode.GENERAL_QA;
}

function buildPublicTranscriptForWhisper(
  sessionDetail: ChatSessionDetailDTO,
  maxMessages = 10,
): {
  publicMessages: ChatMessageDTO[];
  transcriptText: string;
} {
  const publicMessages = (sessionDetail.messages ?? [])
    .filter(
      (m) =>
        (m.visibility ?? ChatMessageVisibility.PUBLIC) === ChatMessageVisibility.PUBLIC &&
        typeof m.contentRedacted === 'string' &&
        m.contentRedacted.trim().length > 0,
    )
    .slice(-maxMessages);

  const lines = publicMessages.map((m) => {
    const roleLabel =
      m.senderType === 'USER'
        ? 'Khách hàng'
        : m.senderType === 'HUMAN_AGENT'
          ? 'Nhân viên CSKH'
          : m.senderType === 'AI_ASSISTANT'
            ? 'TryVibe AI'
            : 'Hệ thống';
    return `[${roleLabel}]: ${m.contentRedacted.trim().slice(0, 420)}`;
  });

  return {
    publicMessages,
    transcriptText: lines.join('\n'),
  };
}

/**
 * Retrieves the 4 atomic TryVibe policy rule cards (`RULE_*`) from `CopilotRagService`
 * with a lightweight 5-minute RAM cache (0 MB extra VRAM).
 */
async function retrieveWhisperPolicyCitations(
  ragService: CopilotRagService,
  query: string,
  nowMs: number,
): Promise<{ citations: ChatRagCitationDTO[]; policySummaryText: string }> {
  let baseCitations: ChatRagCitationDTO[] = [];
  let policySummaryText = '';

  if (policyRamCache && policyRamCache.expiresAtMs > nowMs) {
    baseCitations = [...policyRamCache.citations];
    policySummaryText = policyRamCache.policySummaryText;
  } else {
    // Load canonical atomic policy cards (including RULE_SIZE_EXCHANGE_POLICY) from ATELIER_RAG_KNOWLEDGE_DOCS first (always deterministic & 0ms)
    const ruleDocs = ALL_POLICY_RAG_RULE_CARD_IDS.map((ruleId) =>
      ATELIER_RAG_KNOWLEDGE_DOCS.find((d) => d.id === ruleId),
    ).filter((d): d is (typeof ATELIER_RAG_KNOWLEDGE_DOCS)[number] => Boolean(d));

    baseCitations = ruleDocs.map((doc) => ({
      sourceId: doc.id,
      docId: doc.id,
      title: doc.title,
      snippet: doc.content.slice(0, 260),
      score: 0.9,
      category: doc.category,
      sourceType: 'policy',
    }));
    policySummaryText = ruleDocs
      .map((doc) => `[${doc.id}] ${doc.title}: ${doc.content.slice(0, 320)}`)
      .join('\n');

    policyRamCache = {
      citations: baseCitations,
      policySummaryText,
      expiresAtMs: nowMs + POLICY_CACHE_TTL_MS,
    };
  }

  // Supplement with live Hybrid RAG retrieval from rag_vector_db (non-fatal)
  const merged = new Map<string, ChatRagCitationDTO>();
  for (const c of baseCitations) {
    merged.set(c.sourceId, c);
  }

  try {
    const ragRes = await ragService.retrieve(query, 4);
    for (const hit of ragRes.citations) {
      if (!hit?.sourceId) continue;
      merged.set(hit.sourceId, {
        sourceId: hit.sourceId,
        docId: hit.sourceId,
        title: hit.title,
        snippet: hit.snippet.slice(0, 280),
        score: hit.score,
        rrfScore: hit.score,
        category: 'policy',
        sourceType: 'rag',
      });
    }
  } catch {
    // Non-fatal: RAM-cached atomic policy cards already cover all 4 RULE_* cards
  }

  return {
    citations: Array.from(merged.values()).slice(0, 6),
    policySummaryText,
  };
}

const GENERAL_QA_STOPWORDS: ReadonlySet<string> = new Set([
  'chinh',
  'sach',
  'quy',
  'dinh',
  'huong',
  'dan',
  'thong',
  'tin',
  'cua',
  'shop',
  'tryvibe',
  'ai',
  'cho',
  'hoi',
  'xem',
  'giup',
  'toi',
  'minh',
  'the',
  'nao',
  'la',
  'gi',
  'va',
  'voi',
  'hay',
  'hoac',
  'co',
  'khong',
  'ko',
  'duoc',
  'khach',
  'hang',
  'nay',
]);

function splitGeneralQaSubQueries(cleanQuery: string): string[] {
  const out: string[] = [];
  const pushUnique = (q: string) => {
    const trimmed = q.trim();
    if (trimmed.length >= 3 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  };

  pushUnique(cleanQuery);

  const rawParts = cleanQuery
    .split(/\s*(?:\/|;|\||\n|,|\bvà\b|\bva\b)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4);

  if (rawParts.length >= 2) {
    for (const part of rawParts.slice(0, 3)) {
      pushUnique(part);
    }
  }

  return out.slice(0, 4);
}

function computeKeywordOverlapBonus(query: string, title: string, snippet: string): number {
  const qTokens = foldVi(query)
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !GENERAL_QA_STOPWORDS.has(t));
  if (qTokens.length === 0) return 0;
  const hay = foldVi(`${title} ${snippet}`);
  let hits = 0;
  for (const tok of qTokens) {
    if (hay.includes(tok)) {
      hits += 1;
    }
  }
  return hits / qTokens.length;
}

/**
 * Runs real Hybrid RAG retrieval across ALL documents in `rag_vector_db`
 * (shipping, sizing, fabric care, warranty, payment/VAT, VIP loyalty, Try-On privacy, RMA, etc.),
 * supporting multi-topic queries like `"chính sách giao hàng / bảo quản lụa"`.
 */
async function retrieveWhisperGeneralRagCitations(
  ragService: CopilotRagService,
  rawQuery: string,
): Promise<{
  citations: ChatRagCitationDTO[];
  policySummaryText: string;
}> {
  const cleanQuery = stripWhisperCommandPrefix(rawQuery) || rawQuery.trim();
  const subQueries = splitGeneralQaSubQueries(cleanQuery);
  const foldedAll = foldVi(cleanQuery);
  const asksInternalSop =
    /\b(?:sop|nhap_ai|magic\s*bytes|flat-lay|partner\s*portal|supplier_id)\b/.test(foldedAll);

  const mergedByParent = new Map<
    string,
    { citation: ChatRagCitationDTO; rankScore: number }
  >();

  const registerHit = (
    hit: { sourceId: string; title: string; snippet: string; score: number },
    queryUsed: string,
  ) => {
    const parentId = hit.sourceId.replace(/::chunk_\d+$/, '');
    if (!asksInternalSop && INTERNAL_SOP_DOC_IDS.has(parentId)) {
      return;
    }
    const overlapBonus = computeKeywordOverlapBonus(queryUsed, hit.title, hit.snippet);
    const rankScore = hit.score + overlapBonus * 0.5;
    const prev = mergedByParent.get(parentId);
    if (!prev || rankScore > prev.rankScore) {
      mergedByParent.set(parentId, {
        rankScore,
        citation: {
          sourceId: hit.sourceId,
          docId: parentId,
          title: hit.title,
          snippet: hit.snippet.slice(0, 600),
          score: Number(Math.max(0, hit.score).toFixed(4)),
          rrfScore: Number(Math.max(0, hit.score).toFixed(4)),
          category: 'knowledge',
          sourceType: 'rag',
        },
      });
    }
  };

  // Run Hybrid RAG search across ALL docs in rag_vector_db
  await Promise.all(
    subQueries.map(async (subQ) => {
      try {
        const ragRes = await ragService.retrieve(subQ, 5);
        for (const hit of ragRes.citations) {
          if (!hit?.sourceId) continue;
          registerHit(hit, subQ);
        }
      } catch {
        // Non-fatal; fallback below handles transient retrieval errors
      }
    }),
  );

  // If DB was empty/unseeded OR a sub-topic had 0 overlapping hits in retrieved candidates,
  // supplement from canonical ATELIER_RAG_KNOWLEDGE_DOCS without overriding higher-ranked live DB docs.
  for (const subQ of subQueries) {
    const hasStrongMatchForSubQ = Array.from(mergedByParent.values()).some(
      (entry) =>
        computeKeywordOverlapBonus(subQ, entry.citation.title, entry.citation.snippet) >= 0.45,
    );
    if (hasStrongMatchForSubQ) continue;

    for (const doc of ATELIER_RAG_KNOWLEDGE_DOCS) {
      if (!asksInternalSop && (INTERNAL_SOP_DOC_IDS.has(doc.id) || doc.domain === 'operations_sop')) {
        continue;
      }
      const keywordsText = Array.isArray(doc.metadata?.keywords)
        ? doc.metadata.keywords.map((k) => String(k)).join(' ')
        : '';
      const overlap = computeKeywordOverlapBonus(subQ, doc.title, `${doc.content} ${keywordsText}`);
      if (overlap >= 0.45) {
        registerHit(
          {
            sourceId: doc.id,
            title: doc.title,
            snippet: doc.content,
            score: Number((0.03 + overlap * 0.05).toFixed(4)),
          },
          subQ,
        );
      }
    }
  }

  // Pick top citations ensuring every sub-query with a relevant doc gets represented
  const sortedEntries = Array.from(mergedByParent.values()).sort(
    (a, b) => b.rankScore - a.rankScore,
  );
  const selected: ChatRagCitationDTO[] = [];
  const selectedIds = new Set<string>();

  if (subQueries.length > 1) {
    for (const subQ of subQueries.slice(1)) {
      const bestForSub = sortedEntries.find(
        (e) =>
          !selectedIds.has(e.citation.sourceId) &&
          computeKeywordOverlapBonus(subQ, e.citation.title, e.citation.snippet) >= 0.34,
      );
      if (bestForSub) {
        selected.push(bestForSub.citation);
        selectedIds.add(bestForSub.citation.sourceId);
      }
    }
  }

  for (const entry of sortedEntries) {
    if (selected.length >= 5) break;
    if (selectedIds.has(entry.citation.sourceId)) continue;
    selected.push(entry.citation);
    selectedIds.add(entry.citation.sourceId);
  }

  const policySummaryText = selected
    .map((c) => `[${c.title}]: ${c.snippet}`)
    .join('\n');

  return {
    citations: selected,
    policySummaryText,
  };
}

/**
 * Deterministic TryVibe Return / Exchange / Payment Reconciliation Policy Evaluator.
 * Guarantees 100% factual accuracy for both Part A (internal staff analysis) and Part B
 * (customer draft guardrails).
 */
export function evaluateWhisperReturnPolicy(params: {
  orderSnapshot: WhisperOrderSnapshotCard | null;
  stockItems: readonly WhisperStockAvailabilityItem[];
  entities: ExtractedWhisperEntities;
  amountMatched?: boolean | null;
  amountDiffVnd?: number | null;
  verifiedReturnWindowDays?: number | null;
}): WhisperPolicyCheckResult {
  const {
    orderSnapshot,
    stockItems,
    entities,
    amountMatched,
    amountDiffVnd,
    verifiedReturnWindowDays,
  } = params;

  const { isVip, returnWindowDays } = resolveOrderReturnWindowDays(
    orderSnapshot?.loyaltyTier,
    verifiedReturnWindowDays,
  );

  const matchedRuleCodes = new Set<string>(['RULE_RETURN_EXCHANGE_POLICY']);
  if (entities.asksPaymentReceipt || orderSnapshot?.receiptNumber || amountMatched === false) {
    matchedRuleCodes.add('RULE_PROOF_VALIDATION');
    matchedRuleCodes.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
  }
  matchedRuleCodes.add('RULE_HUMAN_HANDOVER_SOP');

  if (!orderSnapshot) {
    return {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: null,
      returnWindowDays,
      summaryVi:
        'Chưa xác định được hồ sơ đơn hàng tương ứng để chốt điều kiện đổi trả tự động — cần chọn mã đơn hoặc xác minh thêm.',
      reasonsVi: [
        'Không tìm thấy mã đơn hợp lệ trong câu hỏi hoặc bối cảnh phiên hiện tại.',
        'Đề nghị nhân viên gõ @ để chọn đơn gần nhất của khách hoặc yêu cầu khách cung cấp mã đơn #ORD-... / biên lai BL-....',
      ],
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  const reasonsVi: string[] = [];
  const statusUpper = orderSnapshot.orderStatus.toUpperCase();
  const days = orderSnapshot.daysSinceDelivery ?? null;

  // Check payment discrepancy first
  if (amountMatched === false || (typeof amountDiffVnd === 'number' && amountDiffVnd !== 0)) {
    matchedRuleCodes.add('RULE_PROOF_VALIDATION');
    reasonsVi.push(
      `Phát hiện chênh lệch số tiền thanh toán (${formatVnd(Math.abs(amountDiffVnd ?? 0))}) cần đối soát sổ thu chi trước khi chốt xử lý.`,
    );
  }

  if (statusUpper === 'CANCELLED' || statusUpper === 'REFUNDED' || statusUpper === 'REJECTED') {
    reasonsVi.push(
      `Đơn hàng ${orderSnapshot.orderCode} đang ở trạng thái ${statusUpper} nên không áp dụng quy trình đổi trả thông thường.`,
    );
    if (orderSnapshot.paymentStatus === 'PAID') {
      matchedRuleCodes.add('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
      reasonsVi.push(
        'Lưu ý: Đơn đã ghi nhận thanh toán nhưng trạng thái đơn là CANCELLED — cần kiểm tra quy trình hoàn tiền thanh toán trễ / khôi phục đơn.',
      );
      return {
        status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
        daysSinceDelivery: days,
        returnWindowDays,
        summaryVi: `Đơn ${orderSnapshot.orderCode} ở trạng thái ${statusUpper} nhưng đã thanh toán (PAID) — cần đối soát hoàn tiền/khôi phục thủ công.`,
        reasonsVi,
        matchedRuleCodes: Array.from(matchedRuleCodes),
      };
    }
    return {
      status: WhisperPolicyCheckStatus.INELIGIBLE,
      daysSinceDelivery: days,
      returnWindowDays,
      summaryVi: `Đơn ${orderSnapshot.orderCode} đã ${statusUpper}, không đủ điều kiện đổi trả.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  const isDelivered = isOrderDeliveredStatus(statusUpper) || Boolean(orderSnapshot.deliveredAt);

  if (!isDelivered) {
    reasonsVi.push(
      `Đơn hàng ${orderSnapshot.orderCode} đang ở trạng thái ${statusUpper} (chưa giao hàng thành công).`,
    );
    reasonsVi.push(
      'Chưa bắt đầu tính hạn đổi trả sau giao; nếu khách muốn đổi size trước khi đóng gói/xuất kho, nhân viên có thể kiểm tra điều chỉnh đơn hoặc hỗ trợ hủy đặt lại.',
    );
    return {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: null,
      returnWindowDays,
      summaryVi: `Đơn ${orderSnapshot.orderCode} chưa giao thành công (${statusUpper}) — cần kiểm tra khả năng sửa đơn trước xuất kho hoặc đợi giao hàng.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  if (days === null) {
    reasonsVi.push(
      `Đơn ${orderSnapshot.orderCode} ghi nhận trạng thái ${statusUpper} nhưng thiếu mốc thời gian giao hàng (deliveredAt) — cần kiểm tra vận đơn thực tế.`,
    );
    return {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: null,
      returnWindowDays,
      summaryVi: `Thiếu mốc ngày giao hàng thực tế của đơn ${orderSnapshot.orderCode} — cần đối chiếu vận đơn trước khi xác nhận hạn ${returnWindowDays} ngày.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  // Expired return window
  if (days > returnWindowDays) {
    const overdueDays = days - returnWindowDays;
    const remainingWarrantyDays = Math.max(0, 365 - days);
    reasonsVi.push(
      `Đơn ${orderSnapshot.orderCode} giao cách đây ${days} ngày${orderSnapshot.deliveredAt ? ` (ngày ${formatDateVi(orderSnapshot.deliveredAt)})` : ''}, vượt quá hạn đổi trả ${returnWindowDays} ngày (${isVip ? 'hạng VIP 14 ngày' : 'tiêu chuẩn 7 ngày'}) là ${overdueDays} ngày.`,
    );
    reasonsVi.push(
      remainingWarrantyDays > 0
        ? `Không được hứa đổi size/trả hàng vượt hạn ${returnWindowDays} ngày; tuy nhiên đơn vẫn CÒN ${remainingWarrantyDays} NGÀY BẢO HÀNH SỬA CHỮA 365 NGÀY MIỄN PHÍ (WARRANTY_REPAIR) cho lỗi đường may, khóa kéo, cúc và phụ kiện kim loại — hướng dẫn khách gửi yêu cầu Bảo hành 365 ngày tại /don-hang/${orderSnapshot.orderCode} hoặc hỗ trợ tạo phiếu bảo hành.`
        : 'Không được hứa đổi trả miễn phí vượt chính sách (đơn cũng đã quá hạn bảo hành 365 ngày); chỉ tư vấn chỉnh sửa dịch vụ hoặc mẫu mới.',
    );
    return {
      status: WhisperPolicyCheckStatus.INELIGIBLE,
      daysSinceDelivery: days,
      returnWindowDays,
      summaryVi:
        remainingWarrantyDays > 0
          ? `Đơn ${orderSnapshot.orderCode} đã quá hạn đổi trả ${overdueDays} ngày (${days}/${returnWindowDays} ngày) — KHÔNG đổi trả thường, nhưng CÒN ${remainingWarrantyDays} ngày Bảo hành sửa chữa 365 ngày (WARRANTY_REPAIR).`
          : `Đơn ${orderSnapshot.orderCode} đã quá hạn đổi trả ${overdueDays} ngày (${days}/${returnWindowDays} ngày) — KHÔNG đủ điều kiện đổi trả miễn phí.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  // Flash Sale / Final Sale restriction
  if (orderSnapshot.isFlashSaleOrFinalSale) {
    reasonsVi.push(
      `Đơn ${orderSnapshot.orderCode} thuộc nhóm Flash Sale / xả kho giảm sâu: không áp dụng đổi size/trả hàng theo nhu cầu cá nhân (trừ trường hợp lỗi sản xuất có ảnh đối chứng).`,
    );
    return {
      status: WhisperPolicyCheckStatus.INELIGIBLE,
      daysSinceDelivery: days,
      returnWindowDays,
      summaryVi: `Đơn ${orderSnapshot.orderCode} thuộc nhóm Flash Sale/Final Sale — KHÔNG áp dụng đổi trả thường (chỉ hỗ trợ nếu có lỗi nhà sản xuất).`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  // Existing RMA check
  if ((orderSnapshot.existingRmaCount ?? 0) > 0) {
    const rmaLabel = orderSnapshot.existingRmaStatus
      ? ` (trạng thái: ${orderSnapshot.existingRmaStatus})`
      : '';
    reasonsVi.push(
      `Đơn ${orderSnapshot.orderCode} đã tồn tại ${orderSnapshot.existingRmaCount} phiếu RMA${rmaLabel} — cần rà soát tránh tạo trùng phiếu đổi trả.`,
    );
    return {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: days,
      returnWindowDays,
      summaryVi: `Đơn ${orderSnapshot.orderCode} còn hạn (${days}/${returnWindowDays} ngày) nhưng đã có phiếu RMA hiện hữu${rmaLabel} — cần kiểm tra phiếu cũ trước khi duyệt.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  // Eligible! Add clear reasons + live stock signal
  const remainingDays = Math.max(0, returnWindowDays - days);
  reasonsVi.push(
    `Đơn ${orderSnapshot.orderCode} đã giao cách đây ${days} ngày${orderSnapshot.deliveredAt ? ` (ngày ${formatDateVi(orderSnapshot.deliveredAt)})` : ''} — còn ${remainingDays} ngày trong hạn đổi trả ${returnWindowDays} ngày (${isVip ? 'hạng VIP' : 'tiêu chuẩn'}).`,
  );
  reasonsVi.push(
    'Điều kiện áp dụng: sản phẩm còn nguyên tem mác, chưa qua giặt ủi/sử dụng và có ảnh/mã đơn xác thực.',
  );

  if (entities.targetSize && stockItems.length > 0) {
    const targetMatch = stockItems.find(
      (s) => s.isRequestedTarget || s.sizeCode?.toUpperCase() === entities.targetSize,
    );
    if (targetMatch) {
      if (targetMatch.inStock && targetMatch.availableQty > 0) {
        reasonsVi.push(
          `Tồn kho trực tiếp: Size ${entities.targetSize} (${targetMatch.skuCode}) hiện CÒN HÀNG (${targetMatch.availableQty} sản phẩm khả dụng).`,
        );
      } else {
        const altInStock = stockItems.filter((s) => s.inStock && s.availableQty > 0);
        reasonsVi.push(
          `Tồn kho trực tiếp: Size ${entities.targetSize} (${targetMatch.skuCode}) hiện HẾT HÀNG (tồn khả dụng: 0).${
            altInStock.length > 0
              ? ` Các lựa chọn còn hàng: ${altInStock
                  .slice(0, 4)
                  .map((s) => `${s.sizeCode ?? s.skuCode}${s.colorName ? `/${s.colorName}` : ''} (${s.availableQty} sp)`)
                  .join(', ')}.`
              : ' Hiện chưa ghi nhận biến thể thay thế còn tồn — đề xuất hoàn tiền hoặc voucher.'
          }`,
        );
      }
    }
  }

  if (amountMatched === false || (typeof amountDiffVnd === 'number' && amountDiffVnd !== 0)) {
    return {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: days,
      returnWindowDays,
      summaryVi: `Đơn ${orderSnapshot.orderCode} còn hạn đổi trả (${days}/${returnWindowDays} ngày) nhưng có chênh lệch thanh toán — cần đối soát trước khi xác nhận.`,
      reasonsVi,
      matchedRuleCodes: Array.from(matchedRuleCodes),
    };
  }

  return {
    status: WhisperPolicyCheckStatus.ELIGIBLE,
    daysSinceDelivery: days,
    returnWindowDays,
    summaryVi: `Đơn ${orderSnapshot.orderCode} ĐỦ ĐIỀU KIỆN đổi trả/đổi size (${days}/${returnWindowDays} ngày kể từ ngày giao).`,
    reasonsVi,
    matchedRuleCodes: Array.from(matchedRuleCodes),
  };
}

function formatSizeExchangeContextBulletVi(
  ctx: SizeExchangeSessionContext,
): string {
  const parts: string[] = [];
  if (ctx.orderCode) {
    parts.push(`Đơn #${ctx.orderCode.trim().replace(/^#/, '').toUpperCase()}`);
  }
  if (ctx.productName) {
    parts.push(
      ctx.colorName ? `${ctx.productName} (${ctx.colorName})` : ctx.productName,
    );
  }
  if (ctx.currentSize || ctx.targetSize) {
    parts.push(
      `Đổi Size ${ctx.currentSize ?? '?'} → Size ${ctx.targetSize ?? '?'}`,
    );
  }
  if (
    ctx.targetAvailableQty !== null &&
    ctx.targetAvailableQty !== undefined
  ) {
    parts.push(`Tồn mục tiêu: ${ctx.targetAvailableQty} sp`);
  }
  parts.push(`Trạng thái: ${ctx.resolutionStatus}`);
  if (ctx.rmaCode) {
    parts.push(
      ctx.rmaStatus ? `Mã RMA: ${ctx.rmaCode} (${ctx.rmaStatus})` : `Mã RMA: ${ctx.rmaCode}`,
    );
  }
  return `• Hồ sơ đổi size của khách: ${parts.join(' · ')}.`;
}

function buildDeterministicPartA(params: {
  orderSnapshot: WhisperOrderSnapshotCard | null;
  policyResult: WhisperPolicyCheckResult;
  stockItems: readonly WhisperStockAvailabilityItem[];
  entities: ExtractedWhisperEntities;
  sizeExchangeContext?: SizeExchangeSessionContext | null;
}): string {
  const { orderSnapshot, policyResult, stockItems, entities, sizeExchangeContext } = params;
  const lines: string[] = [];

  if (sizeExchangeContext) {
    lines.push(formatSizeExchangeContextBulletVi(sizeExchangeContext));
  }

  if (orderSnapshot) {
    const orderSummaryParts = [
      `Đơn ${orderSnapshot.orderCode}`,
      `Trạng thái: ${orderSnapshot.orderStatus}`,
      orderSnapshot.paymentStatus ? `Thanh toán: ${orderSnapshot.paymentStatus}` : null,
      orderSnapshot.totalVnd !== null ? `Tổng tiền: ${formatVnd(orderSnapshot.totalVnd)}` : null,
      orderSnapshot.receiptNumber ? `Biên lai: ${orderSnapshot.receiptNumber}` : null,
      orderSnapshot.einvoiceNumber ? `HĐ VAT: ${orderSnapshot.einvoiceNumber}` : null,
    ].filter(Boolean);
    lines.push(`• Hồ sơ đơn hàng: ${orderSummaryParts.join(' · ')}.`);
    if (orderSnapshot.itemsSummary && orderSnapshot.itemsSummary.length > 0) {
      lines.push(`• Sản phẩm trong đơn: ${orderSnapshot.itemsSummary.slice(0, 3).join('; ')}.`);
    }
  } else {
    lines.push('• Hồ sơ đơn hàng: Chưa gắn mã đơn cụ thể trong yêu cầu hoặc phiên hiện tại.');
  }

  const verdictLabel =
    policyResult.status === WhisperPolicyCheckStatus.ELIGIBLE
      ? 'ĐỦ ĐIỀU KIỆN'
      : policyResult.status === WhisperPolicyCheckStatus.INELIGIBLE
        ? 'KHÔNG ĐỦ ĐIỀU KIỆN'
        : 'CẦN KIỂM TRA THỦ CÔNG';
  lines.push(`• Kết luận chính sách [${verdictLabel}]: ${policyResult.summaryVi}`);
  for (const reason of policyResult.reasonsVi.slice(0, 3)) {
    lines.push(`  - ${reason}`);
  }

  if (stockItems.length > 0) {
    const targetItem = entities.targetSize
      ? stockItems.find(
          (s) => s.isRequestedTarget || s.sizeCode?.toUpperCase() === entities.targetSize,
        )
      : null;
    if (targetItem) {
      lines.push(
        `• Kiểm tra tồn kho mục tiêu (Size ${entities.targetSize}): ${targetItem.skuCode} — ${
          targetItem.inStock
            ? `CÒN HÀNG (${targetItem.availableQty} sản phẩm khả dụng)`
            : 'HẾT HÀNG (0 sản phẩm khả dụng)'
        }.`,
      );
    }
    const inStockList = stockItems
      .filter((s) => s.inStock)
      .slice(0, 5)
      .map(
        (s) =>
          `${s.sizeCode ?? s.skuCode}${s.colorName ? ` (${s.colorName})` : ''}: ${s.availableQty} sp`,
      );
    if (inStockList.length > 0) {
      lines.push(`• Biến thể còn hàng hiện tại: ${inStockList.join(', ')}.`);
    } else {
      lines.push('• Tồn kho: Hiện không còn biến thể khả dụng nào trong danh sách đối chiếu.');
    }
  } else if (entities.asksStockExchange) {
    lines.push(
      '• Tồn kho: Chưa ghi nhận dữ liệu tồn kho khớp SKU từ hệ thống kho — nhân viên kiểm tra thêm tại mục Tồn kho trước khi chốt đổi.',
    );
  }

  return lines.join('\n');
}

function buildDeterministicCustomerReplyVi(params: {
  orderSnapshot: WhisperOrderSnapshotCard | null;
  policyResult: WhisperPolicyCheckResult;
  stockItems: readonly WhisperStockAvailabilityItem[];
  entities: ExtractedWhisperEntities;
}): string {
  const { orderSnapshot, policyResult, stockItems, entities } = params;
  const orderLabel = orderSnapshot ? `đơn hàng ${orderSnapshot.orderCode}` : 'đơn hàng của quý khách';
  const targetSize = entities.targetSize;

  if (!orderSnapshot) {
    return 'Dạ TryVibe Fashion Store rất sẵn lòng hỗ trợ kiểm tra ngay ạ. Quý khách vui lòng gửi giúp em mã đơn hàng (ví dụ ORD-...) hoặc mã biên lai thanh toán để bên em đối chiếu chính xác tình trạng đơn và tồn kho cho mình nhé ạ.';
  }

  if (policyResult.status === WhisperPolicyCheckStatus.INELIGIBLE) {
    const statusUpper = orderSnapshot.orderStatus.toUpperCase();
    if (statusUpper === 'CANCELLED' || statusUpper === 'REFUNDED' || statusUpper === 'REJECTED') {
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} hiện đang ở trạng thái đã hủy/hoàn tất, nên rất tiếc không áp dụng đổi trả cho đơn này ạ. Nếu quý khách cần hỗ trợ đặt lại sản phẩm mới hoặc kiểm tra giao dịch liên quan, bên em sẵn sàng hỗ trợ ngay ạ.`;
    }
    if (orderSnapshot.isFlashSaleOrFinalSale) {
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách thuộc chương trình ưu đãi đặc biệt/xả kho, nên rất tiếc chưa áp dụng đổi trả theo nhu cầu cá nhân theo quy định hiện hành ạ. Trường hợp sản phẩm phát sinh lỗi từ nhà sản xuất, quý khách vui lòng gửi ảnh chi tiết để bên em ưu tiên hỗ trợ kiểm tra ngay ạ.`;
    }
    const days = policyResult.daysSinceDelivery ?? 0;
    const overdue = Math.max(1, days - policyResult.returnWindowDays);
    if (days > 0 && days <= 365) {
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách được giao cách đây ${days} ngày (đã quá hạn đổi trả ${overdue} ngày so với quy định ${policyResult.returnWindowDays} ngày kể từ ngày nhận hàng). Rất tiếc bên em chưa thể hỗ trợ đổi trả miễn phí theo nhu cầu cho đơn này ạ; tuy nhiên sản phẩm vẫn còn trong **thời hạn Bảo hành sửa chữa miễn phí 365 ngày** — nếu sản phẩm gặp vấn đề về đường may, khóa kéo, cúc hoặc phụ kiện, quý khách có thể bấm gửi yêu cầu **Bảo hành 365 ngày** trực tiếp tại trang đơn hàng hoặc gửi ảnh chi tiết để bên em hỗ trợ sửa chữa miễn phí ngay ạ.`;
    }
    return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách được giao cách đây ${days} ngày (đã quá hạn đổi trả ${overdue} ngày so với quy định ${policyResult.returnWindowDays} ngày kể từ ngày nhận hàng). Rất tiếc bên em chưa thể hỗ trợ đổi trả miễn phí cho đơn này ạ; nếu quý khách cần tư vấn chỉnh sửa phom dáng hoặc chọn mẫu mới phù hợp hơn, bên em rất sẵn lòng hỗ trợ ngay ạ.`;
  }

  if (policyResult.status === WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW) {
    const statusUpper = orderSnapshot.orderStatus.toUpperCase();
    if (
      statusUpper !== 'DELIVERED' &&
      statusUpper !== 'COMPLETED' &&
      statusUpper !== 'CANCELLED'
    ) {
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} hiện đang ở trạng thái xử lý/vận chuyển (${statusUpper}) và chưa giao thành công. Bên em đang kiểm tra khả năng hỗ trợ điều chỉnh giúp quý khách sớm nhất; quý khách vui lòng xác nhận thêm size/màu mong muốn để bên em xử lý kịp thời ạ.`;
    }
    if ((orderSnapshot.existingRmaCount ?? 0) > 0) {
      return `Dạ TryVibe Fashion Store ghi nhận ${orderLabel} của quý khách đã có yêu cầu đổi trả trước đó trên hệ thống. Bên em đang rà soát lại tiến độ phiếu hiện tại và sẽ phản hồi chi tiết ngay cho quý khách ạ.`;
    }
    return `Dạ TryVibe Fashion Store đã tiếp nhận thông tin về ${orderLabel} và đang đối soát chi tiết chứng từ/thời gian giao nhận để đảm bảo quyền lợi chính xác nhất cho quý khách. Em sẽ cập nhật kết quả cụ thể ngay trong ít phút nữa ạ.`;
  }

  // ELIGIBLE path
  const remainingDays =
    policyResult.daysSinceDelivery !== null
      ? Math.max(0, policyResult.returnWindowDays - policyResult.daysSinceDelivery)
      : null;
  const windowPhrase =
    remainingDays !== null
      ? `vẫn còn trong thời hạn đổi trả ${policyResult.returnWindowDays} ngày (còn ${remainingDays} ngày)`
      : `đủ điều kiện đổi trả trong hạn ${policyResult.returnWindowDays} ngày`;

  if (targetSize) {
    const targetItem = stockItems.find(
      (s) => s.isRequestedTarget || s.sizeCode?.toUpperCase() === targetSize,
    );
    if (targetItem && targetItem.inStock && targetItem.availableQty > 0) {
      const colorNote = targetItem.colorName ? ` màu ${targetItem.colorName}` : '';
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách ${windowPhrase} và mẫu ${targetItem.productName}${colorNote} size ${targetSize} hiện đang còn sẵn hàng ạ. Quý khách giữ nguyên tem mác, chưa qua sử dụng và xác nhận lại địa chỉ nhận hàng để bên em tạo yêu cầu đổi sang size ${targetSize} cho mình ngay nhé ạ.`;
    }
    if (targetItem && (!targetItem.inStock || targetItem.availableQty === 0)) {
      const altSizes = stockItems
        .filter((s) => s.inStock && s.availableQty > 0)
        .slice(0, 3)
        .map((s) =>
          [s.sizeCode ? `size ${s.sizeCode}` : s.skuCode, s.colorName ? `màu ${s.colorName}` : null]
            .filter(Boolean)
            .join(' '),
        );
      const altSuggestion =
        altSizes.length > 0
          ? `Hiện bên em còn sẵn các lựa chọn khác gồm ${altSizes.join(', ')}, hoặc quý khách có thể chọn hoàn tiền/nhận voucher ưu đãi tương ứng ạ.`
          : 'Hiện bên em có thể hỗ trợ đổi sang mẫu khác tương đương hoặc hoàn tiền/tặng voucher ưu đãi cho quý khách ạ.';
      return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách ${windowPhrase}, tuy nhiên rất tiếc size ${targetSize} của mẫu ${targetItem.productName} hiện đang tạm hết hàng ạ. ${altSuggestion} Quý khách muốn bên em hỗ trợ theo phương án nào để em xử lý ngay cho mình ạ?`;
    }
  }

  return `Dạ TryVibe Fashion Store đã kiểm tra ${orderLabel} của quý khách ${windowPhrase}. Sản phẩm còn nguyên tem mác và chưa qua sử dụng sẽ được bên em hỗ trợ đổi trả theo đúng quy định ạ. Quý khách cho em xin thông tin size/màu mong muốn đổi hoặc phương án hoàn tiền để bên em tạo yêu cầu ngay cho mình nhé ạ.`;
}

function formatEligibilityLabelVi(hint: WhisperReturnEligibilityHint): string {
  switch (hint) {
    case WhisperReturnEligibilityHint.IN_WINDOW:
      return 'Còn hạn đổi trả';
    case WhisperReturnEligibilityHint.EXPIRED:
      return 'Quá hạn đổi trả';
    case WhisperReturnEligibilityHint.NOT_DELIVERED:
      return 'Chưa giao hàng';
    case WhisperReturnEligibilityHint.CANCELLED:
      return 'Đã hủy/hoàn';
    default:
      return 'Cần đối chiếu';
  }
}

function formatCustomerOrdersSummaryLines(
  customerOrders: readonly CustomerOrderMentionItem[],
): string[] {
  return customerOrders.map((o) => {
    const datePart = o.deliveredAt
      ? `Giao ${formatDateVi(o.deliveredAt)}`
      : o.createdAt
        ? `Đặt ${formatDateVi(o.createdAt)}`
        : null;
    const parts = [
      `#${o.orderCode}`,
      `Trạng thái: ${o.status}`,
      o.paymentStatus ? `TT: ${o.paymentStatus}` : null,
      `Tổng: ${formatVnd(o.totalVnd)}`,
      datePart,
      o.primaryItemName
        ? `SP: ${o.primaryItemName}${o.itemCount > 1 ? ` (${o.itemCount} sp)` : ''}`
        : o.itemCount > 0
          ? `${o.itemCount} sp`
          : null,
      o.receiptNumber ? `Biên lai: ${o.receiptNumber}` : null,
      formatEligibilityLabelVi(o.returnEligibleHint),
    ].filter(Boolean);
    return `  - ${parts.join(' · ')}`;
  });
}

function buildDeterministicOrderLookup(params: {
  customerOrders: readonly CustomerOrderMentionItem[];
  customerOrderTotalCount: number;
  sessionDetail: ChatSessionDetailDTO;
  primaryPolicyResult: WhisperPolicyCheckResult | null;
}): {
  internalAnalysisVi: string;
  suggestedCustomerReplyVi: string;
  policyCheckResult: WhisperPolicyCheckResult;
} {
  const { customerOrders, customerOrderTotalCount, sessionDetail, primaryPolicyResult } = params;

  if (customerOrders.length === 0) {
    const isGuest = !sessionDetail.session.userId;
    const identityNote = isGuest
      ? '• Ngữ cảnh phiên: Phiên khách vãng lai (chưa đăng nhập tài khoản) và chưa có mã đơn hàng nào được gắn/xác thực trong phiên.'
      : '• Ngữ cảnh phiên: Tài khoản khách hàng đã đăng nhập nhưng hệ thống OMS hiện ghi nhận 0 đơn hàng.';

    const internalAnalysisVi = [
      'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống (hoặc đang dùng phiên khách vãng lai chưa gắn tài khoản/mã đơn).',
      identityNote,
      '• Gợi ý xử lý: Hỏi khách cung cấp mã đơn hàng (#ORD-...), mã biên lai (BL-...) hoặc số điện thoại/email dùng khi đặt hàng để đối chiếu thủ công.',
    ].join('\n');

    const suggestedCustomerReplyVi =
      'Dạ TryVibe Fashion Store đã kiểm tra nhưng hiện chưa ghi nhận đơn hàng nào gắn với phiên trò chuyện này ạ. Quý khách vui lòng gửi giúp em mã đơn hàng (ví dụ #ORD-...) hoặc số điện thoại đặt hàng để bên em tra cứu chính xác và hỗ trợ ngay cho mình nhé ạ.';

    const policyCheckResult: WhisperPolicyCheckResult = {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: null,
      returnWindowDays: STANDARD_RETURN_WINDOW_DAYS,
      summaryVi:
        'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống.',
      reasonsVi: [
        'Không tìm thấy đơn hàng nào từ hồ sơ tài khoản, đơn gắn phiên hoặc lịch sử đơn hàng trên OMS.',
        'Đề nghị xin khách mã đơn hàng #ORD-... hoặc số điện thoại đặt hàng để tra cứu thêm.',
      ],
      matchedRuleCodes: ['RULE_ORDER_MISMATCH_TROUBLESHOOTING', 'RULE_HUMAN_HANDOVER_SOP'],
    };

    return { internalAnalysisVi, suggestedCustomerReplyVi, policyCheckResult };
  }

  const orderLines = formatCustomerOrdersSummaryLines(customerOrders);
  const shownSuffix =
    customerOrderTotalCount > customerOrders.length
      ? ` (hiển thị ${customerOrders.length} đơn gần nhất)`
      : '';
  const analysisLines = [
    `• Kết quả tra cứu đơn hàng: Khách hàng hiện có ${customerOrderTotalCount} đơn hàng được ghi nhận trên hệ thống${shownSuffix}:`,
    ...orderLines,
  ];
  if (primaryPolicyResult) {
    analysisLines.push(`• Ghi chú nhanh đơn chính (#${customerOrders[0].orderCode}): ${primaryPolicyResult.summaryVi}`);
  }

  const topOrdersForCustomer = customerOrders
    .slice(0, 3)
    .map((o) => {
      const dateStr = o.deliveredAt
        ? `giao ngày ${formatDateVi(o.deliveredAt)}`
        : o.createdAt
          ? `đặt ngày ${formatDateVi(o.createdAt)}`
          : null;
      return `đơn ${o.orderCode} (${o.status}, tổng ${formatVnd(o.totalVnd)}${dateStr ? `, ${dateStr}` : ''})`;
    })
    .join('; ');

  const suggestedCustomerReplyVi =
    customerOrderTotalCount === 1
      ? `Dạ TryVibe Fashion Store đã kiểm tra và ghi nhận quý khách hiện có 1 đơn hàng trên hệ thống là ${topOrdersForCustomer} ạ. Quý khách cần bên em hỗ trợ kiểm tra tiến độ giao hàng, đổi size hay thông tin nào cho đơn này ạ?`
      : `Dạ TryVibe Fashion Store đã kiểm tra và ghi nhận quý khách hiện có ${customerOrderTotalCount} đơn hàng trên hệ thống, gần nhất gồm ${topOrdersForCustomer} ạ. Quý khách cần bên em hỗ trợ cụ thể cho đơn hàng nào để em xử lý ngay cho mình ạ?`;

  const policyCheckResult: WhisperPolicyCheckResult =
    primaryPolicyResult ?? {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: customerOrders[0].daysSinceDelivery ?? null,
      returnWindowDays: STANDARD_RETURN_WINDOW_DAYS,
      summaryVi: `Tìm thấy ${customerOrderTotalCount} đơn hàng của khách; đơn gần nhất là ${customerOrders[0].orderCode} (${customerOrders[0].status}).`,
      reasonsVi: orderLines.slice(0, 3).map((l) => l.replace(/^\s*-\s*/, '')),
      matchedRuleCodes: ['RULE_HUMAN_HANDOVER_SOP'],
    };

  return {
    internalAnalysisVi: analysisLines.join('\n'),
    suggestedCustomerReplyVi,
    policyCheckResult,
  };
}

function buildDeterministicConversationAssist(params: {
  sessionDetail: ChatSessionDetailDTO;
  publicMessages: readonly ChatMessageDTO[];
  customerOrders: readonly CustomerOrderMentionItem[];
  customerOrderTotalCount: number;
  citations: readonly ChatRagCitationDTO[];
  primaryPolicyResult: WhisperPolicyCheckResult | null;
  sizeExchangeContext?: SizeExchangeSessionContext | null;
}): {
  internalAnalysisVi: string;
  suggestedCustomerReplyVi: string;
  policyCheckResult: WhisperPolicyCheckResult;
} {
  const {
    sessionDetail,
    publicMessages,
    customerOrders,
    customerOrderTotalCount,
    citations,
    primaryPolicyResult,
    sizeExchangeContext,
  } = params;

  const customerMsgs = publicMessages.filter((m) => m.senderType === 'USER');
  const latestCustomerMsg = customerMsgs[customerMsgs.length - 1] ?? null;
  const agentOrAiMsgs = publicMessages.filter(
    (m) => m.senderType === 'HUMAN_AGENT' || m.senderType === 'AI_ASSISTANT',
  );

  const lines: string[] = [];
  lines.push(
    `• Tóm tắt phiên hội thoại công khai (${publicMessages.length} tin nhắn gần nhất · Trạng thái: ${sessionDetail.session.status}${sessionDetail.session.complaintCategory ? ` · Phân loại: ${sessionDetail.session.complaintCategory}` : ''}):`,
  );

  if (customerMsgs.length === 0) {
    lines.push('  - Chưa ghi nhận tin nhắn công khai nào từ khách hàng trong phiên này.');
  } else {
    for (const msg of customerMsgs.slice(-3)) {
      lines.push(`  - Khách nhắn: "${msg.contentRedacted.trim().slice(0, 220)}"`);
    }
    if (agentOrAiMsgs.length > 0) {
      const lastReply = agentOrAiMsgs[agentOrAiMsgs.length - 1];
      const who = lastReply.senderType === 'HUMAN_AGENT' ? 'CSKH' : 'TryVibe AI';
      lines.push(`  - Phản hồi gần nhất (${who}): "${lastReply.contentRedacted.trim().slice(0, 180)}"`);
    }
  }

  if (sizeExchangeContext) {
    lines.push(formatSizeExchangeContextBulletVi(sizeExchangeContext));
  }

  if (customerOrders.length > 0) {
    lines.push(
      `• Đơn hàng gắn với khách (${customerOrderTotalCount} đơn):`,
      ...formatCustomerOrdersSummaryLines(customerOrders.slice(0, 3)),
    );
  } else {
    lines.push(
      '• Đơn hàng gắn với khách: Chưa ghi nhận đơn hàng nào trên hệ thống gắn với phiên hiện tại.',
    );
  }

  if (citations.length > 0) {
    lines.push(
      `• Chính sách liên quan cần lưu ý: ${citations
        .slice(0, 2)
        .map((c) => `${c.title} — ${c.snippet.slice(0, 160)}`)
        .join(' | ')}`,
    );
  }

  const adviceParts: string[] = [];
  if (primaryPolicyResult) {
    adviceParts.push(primaryPolicyResult.summaryVi);
  }
  if (customerOrders.length === 0 && latestCustomerMsg) {
    const foldedLatest = foldVi(latestCustomerMsg.contentRedacted);
    if (/\b(?:don|doi|tra|size|ship|giao|chuyen\s*khoan|thanh\s*toan|hoan)\b/.test(foldedLatest)) {
      adviceParts.push('Xin khách mã đơn #ORD-... hoặc SĐT đặt hàng trước khi chốt xử lý.');
    }
  }
  if (adviceParts.length === 0) {
    adviceParts.push(
      'Phản hồi lịch sự, xác nhận đúng trọng tâm câu hỏi gần nhất của khách và dẫn chiếu đúng chính sách TryVibe.',
    );
  }
  lines.push(`• Đề xuất hướng xử lý CSKH: ${adviceParts.join(' ')}`);

  let suggestedCustomerReplyVi: string;
  if (latestCustomerMsg && customerOrders.length > 0) {
    const primaryOrder = customerOrders[0];
    suggestedCustomerReplyVi = `Dạ TryVibe Fashion Store đã tiếp nhận đầy đủ thông tin từ cuộc trò chuyện của quý khách và kiểm tra đơn hàng ${primaryOrder.orderCode} (${primaryOrder.status}, tổng ${formatVnd(primaryOrder.totalVnd)}) ạ. Em đang hỗ trợ xử lý đúng nhu cầu quý khách vừa trao đổi; quý khách vui lòng xác nhận thêm chi tiết (nếu có) để bên em hoàn tất nhanh nhất cho mình nhé ạ.`;
  } else if (latestCustomerMsg && citations.length > 0) {
    suggestedCustomerReplyVi = `Dạ TryVibe Fashion Store đã tiếp nhận câu hỏi của quý khách ạ. Theo chính sách hiện hành của cửa hàng (${citations[0].title}): ${citations[0].snippet.slice(0, 260)}. Quý khách cần em tư vấn thêm chi tiết nào nữa cứ nhắn để bên em hỗ trợ ngay nhé ạ.`;
  } else {
    suggestedCustomerReplyVi =
      'Dạ TryVibe Fashion Store đã tiếp nhận nội dung trao đổi của quý khách ạ. Quý khách vui lòng cho em biết thêm mã đơn hàng (nếu đã đặt) hoặc thông tin sản phẩm cần tư vấn để bên em hỗ trợ chính xác và nhanh nhất cho mình nhé ạ.';
  }

  const policyCheckResult: WhisperPolicyCheckResult =
    primaryPolicyResult ?? {
      status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      daysSinceDelivery: null,
      returnWindowDays: STANDARD_RETURN_WINDOW_DAYS,
      summaryVi: `Đã tổng hợp ${publicMessages.length} tin nhắn công khai trong phiên để tham mưu hướng xử lý cho CSKH.`,
      reasonsVi: [
        customerMsgs.length > 0
          ? `Ý định gần nhất của khách: ${latestCustomerMsg!.contentRedacted.trim().slice(0, 180)}`
          : 'Phiên chưa có tin nhắn công khai từ khách hàng.',
        customerOrders.length > 0
          ? `Khách có ${customerOrderTotalCount} đơn hàng trên hệ thống (gần nhất: ${customerOrders[0].orderCode}).`
          : 'Chưa có đơn hàng gắn với phiên hiện tại.',
      ],
      matchedRuleCodes:
        citations.length > 0
          ? citations.slice(0, 3).map((c) => c.sourceId)
          : ['RULE_HUMAN_HANDOVER_SOP'],
    };

  return {
    internalAnalysisVi: lines.join('\n'),
    suggestedCustomerReplyVi,
    policyCheckResult,
  };
}

function buildDeterministicGeneralQa(params: {
  promptText: string;
  citations: readonly ChatRagCitationDTO[];
}): {
  internalAnalysisVi: string;
  suggestedCustomerReplyVi: string;
  policyCheckResult: WhisperPolicyCheckResult;
} {
  const { promptText, citations } = params;
  const cleanQ = stripWhisperCommandPrefix(promptText) || promptText.trim();

  if (citations.length === 0) {
    return {
      internalAnalysisVi: [
        `• Tra cứu Kho Tri thức TryVibe cho câu hỏi: "${cleanQ}"`,
        '• Chưa tìm thấy tài liệu chính sách khớp trực tiếp trong Kho Tri thức hiện hành. Nhân viên CSKH vui lòng kiểm tra lại quy định vận hành hoặc xác nhận với quản lý trước khi cam kết với khách.',
      ].join('\n'),
      suggestedCustomerReplyVi:
        'Dạ TryVibe Fashion Store đã tiếp nhận câu hỏi của quý khách ạ. Em đang kiểm tra thông tin chính xác nhất từ bộ phận phụ trách và sẽ phản hồi chi tiết ngay cho quý khách trong ít phút tới ạ.',
      policyCheckResult: {
        status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
        daysSinceDelivery: null,
        returnWindowDays: STANDARD_RETURN_WINDOW_DAYS,
        summaryVi:
          'Chưa tìm thấy tài liệu khớp trực tiếp trong Kho Tri thức TryVibe — cần kiểm tra bổ sung.',
        reasonsVi: [`Câu hỏi tra cứu: ${cleanQ.slice(0, 200)}`],
        matchedRuleCodes: ['RULE_HUMAN_HANDOVER_SOP'],
      },
    };
  }

  const topDocs = citations.slice(0, 3);
  const internalLines = [
    `• Kết quả tra cứu Kho Tri thức TryVibe (${citations.length} tài liệu phù hợp cho "${cleanQ}"):`,
    ...topDocs.map((doc) => `  - ${doc.title}: ${doc.snippet.slice(0, 360)}`),
    '• Lưu ý tư vấn: Truyền đạt đúng thông số/điều kiện niêm yết trên, không tự hứa ưu đãi hoặc ngoại lệ ngoài chính sách.',
  ];

  const customerBody = topDocs
    .slice(0, 2)
    .map((doc) => `${doc.title}: ${doc.snippet.slice(0, 320)}`)
    .join(' Ngoài ra, về ');

  const suggestedCustomerReplyVi = `Dạ TryVibe Fashion Store xin gửi tới quý khách thông tin chi tiết ạ. Về ${customerBody} Nếu quý khách cần tư vấn thêm về sản phẩm hoặc đơn hàng cụ thể, em luôn sẵn sàng hỗ trợ ngay nhé ạ.`;

  const policyCheckResult: WhisperPolicyCheckResult = {
    status: WhisperPolicyCheckStatus.ELIGIBLE,
    daysSinceDelivery: null,
    returnWindowDays: STANDARD_RETURN_WINDOW_DAYS,
    summaryVi: `Đã tra cứu ${citations.length} tài liệu chính sách/hướng dẫn liên quan trong Kho Tri thức TryVibe.`,
    reasonsVi: topDocs.map((d) => `${d.title}: ${d.snippet.slice(0, 180)}`),
    matchedRuleCodes: topDocs.map((d) => d.sourceId),
  };

  return {
    internalAnalysisVi: internalLines.join('\n'),
    suggestedCustomerReplyVi,
    policyCheckResult,
  };
}

/**
 * Mandatory Layer-5 + Layer-6 sanitization pipeline for Part B (`suggestedCustomerReplyVi`).
 * Guarantees:
 * - Display brand `TryVibe Fashion Store` / `TryVibe AI`
 * - ZERO model/tech leakage (`qwen`, `ollama`, `Local AI`, `MCP`, `RAG`, `HNSW`, `PostgreSQL`, `ai_muted`, `NO_GROUNDED_EVIDENCE`)
 * - ZERO cost/WAC/COGS leakage
 * - 100% factual consistency with `policyCheckResult` and `stockAvailabilityItems`
 */
export function sanitizeWhisperCustomerReplyDraft(params: {
  draftReply: string;
  fallbackDeterministicReply: string;
  orderSnapshot: WhisperOrderSnapshotCard | null;
  policyResult: WhisperPolicyCheckResult;
  stockItems: readonly WhisperStockAvailabilityItem[];
  targetSize: string | null;
}): string {
  const {
    draftReply,
    fallbackDeterministicReply,
    orderSnapshot,
    policyResult,
    stockItems,
    targetSize,
  } = params;

  const cleanBase = (raw: string): string => {
    let text = stripUntaggedReasoningPreamble(stripThinkingBlocks(raw ?? '')).trim();
    text = sanitizeBrandAndTechOutput(text, 'STOREFRONT');
      // Scrub any residual internal flags / rule IDs / DB engine tokens
      text = text
        .replace(
          /\b(?:ai_muted|NO_GROUNDED_EVIDENCE|INTERNAL_WHISPER|QUARANTINE|LOCALIZED_SEAM_ANOMALY_HITL_REVIEW|LOCALIZED_PASTE_REVIEW_HITL)\b/gi,
          '',
        )
        .replace(/\b(?:RULE|rag_doc)_[A-Za-z0-9_]+\b/g, 'chính sách của TryVibe Fashion Store')
      .replace(/\b(?:PGlite|pgvector|PostgreSQL|Meilisearch|Qdrant|HNSW)\b/gi, 'hệ thống')
      .replace(/\b(?:Local\s*AI|Ollama|Qwen(?:[\w.:-]*)?)\b/gi, 'TryVibe AI')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return text;
  };

  const sanitizedFallback = cleanBase(fallbackDeterministicReply);
  let candidate = cleanBase(draftReply);
  if (!candidate || candidate.length < 15) {
    candidate = sanitizedFallback;
  }

  // Hard guard: if any forbidden internal/cost token still exists, drop back to safe deterministic draft
  if (
    FORBIDDEN_CUSTOMER_INTERNAL_LEAK_RE.test(candidate) ||
    /\bgiá\s+(?:vốn|nhập)\b/i.test(candidate)
  ) {
    candidate = sanitizedFallback;
  }

  // Hard stock consistency guard: if target size is explicitly OUT OF STOCK, forbid claiming it is available
  if (targetSize && stockItems.length > 0) {
    const targetItem = stockItems.find(
      (s) => s.isRequestedTarget || s.sizeCode?.toUpperCase() === targetSize,
    );
    if (targetItem && (!targetItem.inStock || targetItem.availableQty === 0)) {
      const folded = foldVi(candidate);
      const claimsInStock =
        /\b(?:con\s+san|dang\s+con\s+hang|con\s+hang\s+size|san\s+hang)\b/.test(folded) &&
        !/\b(?:het\s+hang|tam\s+het|khong\s+con)\b/.test(folded);
      if (claimsInStock) {
        candidate = sanitizedFallback;
      }
    }
  }

  // Build VerifiedOrderContextLike for Layer-6 `enforceFactConsistencyGuard`
  const synthesizedGuardCtx: VerifiedOrderContextLike | null = orderSnapshot
    ? {
        matched: true,
        orderCode: orderSnapshot.orderCode,
        orderStatus: orderSnapshot.orderStatus,
        paymentStatus: orderSnapshot.paymentStatus,
        grandTotalVnd: orderSnapshot.totalVnd,
        receiptNumber: orderSnapshot.receiptNumber ?? null,
        einvoiceNumber: orderSnapshot.einvoiceNumber ?? null,
        appliedRuleIds: policyResult.matchedRuleCodes,
        returnPolicy: {
          eligible: policyResult.status === WhisperPolicyCheckStatus.ELIGIBLE,
          windowDays: policyResult.returnWindowDays,
          daysSinceDelivery: policyResult.daysSinceDelivery,
          remainingReturnDays:
            policyResult.daysSinceDelivery !== null
              ? policyResult.returnWindowDays - policyResult.daysSinceDelivery
              : null,
          hasFlashSaleOrRestrictedItem: Boolean(orderSnapshot.isFlashSaleOrFinalSale),
          reasonCode:
            policyResult.status === WhisperPolicyCheckStatus.INELIGIBLE
              ? orderSnapshot.orderStatus.toUpperCase() === 'CANCELLED'
                ? 'ORDER_CANCELLED'
                : 'WINDOW_EXPIRED'
              : policyResult.status === WhisperPolicyCheckStatus.ELIGIBLE
                ? 'ELIGIBLE'
                : 'NOT_DELIVERED_YET',
          summaryVi: policyResult.summaryVi,
        },
      }
    : null;

  const factChecked = enforceFactConsistencyGuard({
    reply: candidate,
    verifiedOrderContext: synthesizedGuardCtx,
    fallbackConsistentReply: sanitizedFallback,
  });

  // Final Layer-5 storefront payload redaction + brand check
  const redactedWrapper = redactStorefrontPayload({
    suggestedCustomerReplyVi: cleanBase(factChecked.reply),
  });
  let finalReply = redactedWrapper.suggestedCustomerReplyVi;

  if (
    !finalReply ||
    FORBIDDEN_CUSTOMER_INTERNAL_LEAK_RE.test(finalReply) ||
    /\bgiá\s+(?:vốn|nhập)\b/i.test(finalReply)
  ) {
    finalReply = sanitizedFallback;
  }

  return finalReply;
}

function findLatestDamageProofForensics(
  sessionDetail: ChatSessionDetailDTO,
): DamageProofForensicsReport | null {
  const candidates: DamageProofForensicsReport[] = [];
  for (const att of sessionDetail.attachments ?? []) {
    if (att?.damageProofForensics) {
      candidates.push(att.damageProofForensics);
    }
  }
  for (const msg of sessionDetail.messages ?? []) {
    for (const att of msg.attachments ?? []) {
      if (att?.damageProofForensics) {
        candidates.push(att.damageProofForensics);
      }
    }
  }
  return candidates.length > 0 ? candidates[candidates.length - 1]! : null;
}

function resolveWhisperDeescalationAndForensicsGuidance(params: {
  sessionDetail: ChatSessionDetailDTO;
  publicMessages: readonly ChatMessageDTO[];
  orderSnapshot: WhisperOrderSnapshotCard | null;
  customerOrders: readonly CustomerOrderMentionItem[];
  customerOrderTotalCount: number;
  policyStatus: WhisperPolicyCheckStatus;
}): {
  staffCoachingLinesVi: string[];
  policyReasonNotesVi: string[];
  empatheticLeadCustomerVi: string | null;
  customerAddendumVi: string | null;
} {
  const {
    sessionDetail,
    publicMessages,
    orderSnapshot,
    customerOrders,
    customerOrderTotalCount,
    policyStatus,
  } = params;

  const staffCoachingLinesVi: string[] = [];
  const policyReasonNotesVi: string[] = [];
  const customerAddendumParts: string[] = [];
  let empatheticLeadCustomerVi: string | null = null;

  // 1. CHK-11: Frustration Trajectory & Margin-Guarded (>= 15%) Goodwill De-escalation Voucher
  const persistedScore =
    sessionDetail.frustrationScore ?? sessionDetail.session.frustrationScore ?? 0;
  const persistedLevel =
    sessionDetail.frustrationLevel ??
    sessionDetail.session.frustrationLevel ??
    FrustrationLevel.CALM;
  const userMessages = publicMessages
    .filter((m) => m.senderType === 'USER')
    .map((m) => m.contentRedacted.trim())
    .filter(Boolean);

  const liveEval =
    userMessages.length > 0
      ? evaluateFrustrationTrajectory({
          currentMessage: userMessages[userMessages.length - 1]!,
          priorUserMessages: userMessages.slice(0, -1),
          priorFrustrationScore:
            sessionDetail.frustrationTrajectory?.previousScore ?? persistedScore,
          consecutiveUnresolvedTurns:
            sessionDetail.session.consecutiveUnresolvedTurns ?? 0,
          priorTurnHistory: sessionDetail.frustrationTrajectory?.turnHistory ?? [],
        })
      : null;

  const trajectoryPeakScore = Math.max(
    sessionDetail.frustrationTrajectory?.currentScore ?? 0,
    ...(sessionDetail.frustrationTrajectory?.turnHistory ?? []).map(
      (pt) => pt.score,
    ),
  );
  let recentPeakEval = liveEval;
  for (let idx = 0; idx < userMessages.length; idx += 1) {
    const stepEval = evaluateFrustrationTrajectory({
      currentMessage: userMessages[idx]!,
      priorUserMessages: userMessages.slice(0, idx),
      priorFrustrationScore: idx === 0 ? 0 : (recentPeakEval?.currentScore ?? 0),
      consecutiveUnresolvedTurns:
        sessionDetail.session.consecutiveUnresolvedTurns ?? 0,
    });
    if (!recentPeakEval || stepEval.currentScore >= recentPeakEval.currentScore) {
      recentPeakEval = stepEval;
    }
  }
  const latestResolvedCalm =
    liveEval !== null &&
    liveEval.currentScore === 0 &&
    liveEval.matchedSignals.length === 0 &&
    /\b(?:cảm\s*ơn|cam\s*on|thank|đã\s*nhận\s*được|ổn\s*rồi|được\s*rồi)\b/iu.test(
      userMessages[userMessages.length - 1] ?? '',
    );

  const effectiveScore = latestResolvedCalm
    ? Math.max(persistedScore, liveEval?.currentScore ?? 0)
    : Math.max(
        persistedScore,
        trajectoryPeakScore,
        liveEval?.currentScore ?? 0,
        recentPeakEval?.currentScore ?? 0,
      );
  const effectiveLevel: FrustrationLevel =
    effectiveScore >= 65 ||
    persistedLevel === FrustrationLevel.HIGH_ESCALATION_RISK ||
    liveEval?.level === FrustrationLevel.HIGH_ESCALATION_RISK ||
    (!latestResolvedCalm &&
      recentPeakEval?.level === FrustrationLevel.HIGH_ESCALATION_RISK)
      ? FrustrationLevel.HIGH_ESCALATION_RISK
      : effectiveScore >= 35 ||
          persistedLevel === FrustrationLevel.RISING ||
          liveEval?.level === FrustrationLevel.RISING ||
          (!latestResolvedCalm &&
            recentPeakEval?.level === FrustrationLevel.RISING)
        ? FrustrationLevel.RISING
        : FrustrationLevel.CALM;

  if (
    effectiveLevel === FrustrationLevel.RISING ||
    effectiveLevel === FrustrationLevel.HIGH_ESCALATION_RISK
  ) {
    const loyaltyTier =
      orderSnapshot?.loyaltyTier ??
      sessionDetail.verifiedOrderContext?.loyaltyTier ??
      sessionDetail.session.verifiedOrderContext?.loyaltyTier ??
      null;
    const isVipOrRepeat =
      Boolean(loyaltyTier && VIP_TIERS.has(loyaltyTier.trim().toUpperCase())) ||
      customerOrderTotalCount >= 2;
    const orderSubtotalVnd =
      orderSnapshot?.totalVnd ??
      customerOrders[0]?.totalVnd ??
      sessionDetail.session.orderTotalVnd ??
      null;

    const voucherRec: GoodwillDeescalationVoucherRecommendation =
      recommendGoodwillDeescalationVoucher({
        frustrationLevel: effectiveLevel,
        orderSubtotalVnd,
        isVipOrRepeat,
      });

    const toneHintVi =
      liveEval?.deescalationToneHintVi ??
      recentPeakEval?.deescalationToneHintVi ??
      (effectiveLevel === FrustrationLevel.HIGH_ESCALATION_RISK
        ? '🔥 CẢNH BÁO LEO THANG CAO: Khách đang rất bức xúc. Mở đầu bằng lời xin lỗi chân thành, đồng cảm trực tiếp và ưu tiên xử lý ngay trong ca trực.'
        : '⚠️ Nhiệt độ cảm xúc đang tăng (RISING): Mở đầu bằng lời xin lỗi lịch sự, giữ giọng điệu điềm tĩnh – cầu thị để hạ nhiệt.');

    const heatLine = `• 🔥 Nhiệt độ cảm xúc: ${effectiveLevel} (${effectiveScore}/100) — ${toneHintVi}`;
    const voucherLine = `• 🎁 Ưu đãi thiện chí hạ nhiệt (Margin Guard >= ${voucherRec.minProtectedMarginPct}% · HITL): ${voucherRec.staffActionLabelVi}`;
    staffCoachingLinesVi.push(heatLine, voucherLine);
    policyReasonNotesVi.push(
      `🔥 Nhiệt độ cảm xúc ${effectiveLevel} (${effectiveScore}/100): ${voucherRec.staffActionLabelVi}`,
    );

    empatheticLeadCustomerVi =
      effectiveLevel === FrustrationLevel.HIGH_ESCALATION_RISK
        ? 'Dạ TryVibe Fashion Store vô cùng xin lỗi Quý khách vì trải nghiệm chưa trọn vẹn và rất thấu hiểu sự bức xúc của Quý khách lúc này ạ.'
        : 'Dạ TryVibe Fashion Store chân thành xin lỗi Quý khách vì sự bất tiện vừa qua và xin tiếp nhận ưu tiên hỗ trợ mình ngay ạ.';

    if (voucherRec.customerOfferDraftVi) {
      // If policy is INELIGIBLE (e.g. expired return window), only attach non-contradictory next-order apology discount voucher
      if (
        policyStatus !== WhisperPolicyCheckStatus.INELIGIBLE ||
        voucherRec.strategy === 'APOLOGY_DISCOUNT_VOUCHER'
      ) {
        const cleanCustomerOffer = voucherRec.customerOfferDraftVi
          .replace(/^Dạ\s+TryVibe[^.!?]*[.!?]\s*/iu, '')
          .trim();
        if (cleanCustomerOffer) {
          customerAddendumParts.push(cleanCustomerOffer);
        }
      }
    }
  }

  // 2. CHK-14: Damage-Proof Forensics Report (SKU Color Match + ELA Advisory + 2 HITL Resolution Options)
  const damageForensics = findLatestDamageProofForensics(sessionDetail);
  if (damageForensics) {
    const deltaText =
      typeof damageForensics.cielabChromaDeltaE === 'number'
        ? ` · ΔE = ${damageForensics.cielabChromaDeltaE.toFixed(1)}`
        : '';
    const skuText = damageForensics.matchedSkuCode
      ? ` (${damageForensics.matchedSkuCode})`
      : '';
    const skuVerdictLabelVi =
      damageForensics.skuMatchVerdict ===
      DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU
        ? `Khớp màu & mẫu SKU đã đặt (MATCHED_PURCHASED_SKU / MATCHED_ORDERED_SKU${skuText}${deltaText})`
        : damageForensics.skuMatchVerdict ===
            DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED
          ? `Khớp SKU đã đặt — đã cân bằng trắng bù lệch sáng môi trường (ILLUMINATION_SHIFT_TOLERATED / MATCHED_ORDERED_SKU${skuText}${deltaText})`
          : damageForensics.skuMatchVerdict ===
              DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH
            ? `⚠️ Nghi vấn lệch màu / khác mẫu SKU đã đặt (COLOR_OR_GARMENT_MISMATCH / COLOR_MISMATCH_SUSPECTED${skuText}${deltaText})`
            : `Chưa có ảnh chuẩn SKU đối chiếu (REFERENCE_IMAGE_UNAVAILABLE${skuText})`;

    const elaLabelVi =
      damageForensics.elaAdvisoryFlag ===
      DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW
        ? `⚠️ Cảnh báo tham mưu ELA (LOCALIZED_SEAM_ANOMALY_HITL_REVIEW / LOCALIZED_PASTE_REVIEW_HITL · ELA cục bộ ${damageForensics.localizedElaRatio.toFixed(2)}): Phát hiện dị thường nén cục bộ quanh vùng lỗi — CHỈ CẢNH BÁO THAM MƯU HITL (0% tự động từ chối), chuyên viên kiểm tra kỹ hoặc xin video quay trực tiếp`
        : damageForensics.elaAdvisoryFlag ===
            DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED
          ? `Nén lại qua MXH/Sàn đồng nhất (SOCIAL_RECOMPRESSION_TOLERATED · ELA ${damageForensics.localizedElaRatio.toFixed(2)})`
          : `Nén ảnh gốc đồng nhất (CLEAN_CONSISTENT_COMPRESSION · ELA ${damageForensics.localizedElaRatio.toFixed(2)})`;

    staffCoachingLinesVi.push(
      `• 🔍 Giám định ảnh lỗi sản phẩm (DAMAGE_PROOF Forensics): ${skuVerdictLabelVi} · ${elaLabelVi}.`,
    );

    const keepOpt = damageForensics.recommendedResolutionOptions.find(
      (o) => o.optionCode === DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
    );
    const exchOpt = damageForensics.recommendedResolutionOptions.find(
      (o) =>
        o.optionCode === DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
    );

    const keepLineVi = keepOpt
      ? `  1) [Phương án 1 · Voucher giữ hàng${keepOpt.isMarginOptimal ? ' ★ Tối ưu biên lãi' : ''} · HITL]: ${keepOpt.labelVi}${keepOpt.voucherAmountVnd ? ` (${formatVnd(keepOpt.voucherAmountVnd)})` : ''} — ${keepOpt.rationaleVi}`
      : '  1) [Phương án 1 · Voucher giữ hàng (KEEP_ITEM_VOUCHER) · HITL]: Tặng Voucher giữ hàng thiện chí để khách giữ sản phẩm sử dụng tiếp, tiết kiệm phí vận chuyển thu hồi 2 chiều.';

    const exchLineVi = exchOpt
      ? `  2) [Phương án 2 · Thu hồi đổi mới 1-1 & nhập kho lỗi QUARANTINE${exchOpt.isMarginOptimal ? ' ★ Tối ưu biên lãi' : ''} · HITL]: ${exchOpt.labelVi} — ${exchOpt.rationaleVi} (Hàng lỗi thu hồi bắt buộc nhập kho cách ly QUARANTINE chờ QC, không cộng lại tồn bán được).`
      : '  2) [Phương án 2 · Thu hồi đổi mới 1-1 & nhập kho lỗi QUARANTINE (EXCHANGE_1_TO_1_QUARANTINE) · HITL]: Điều phối shipper thu hồi đổi mới 1-1 sản phẩm chuẩn và nhập kho lỗi QUARANTINE chờ QC kiểm định.';

    staffCoachingLinesVi.push(
      '• ⚖️ 2 Phương án xử lý HITL đề xuất cho chuyên viên duyệt:',
      keepLineVi,
      exchLineVi,
    );

    policyReasonNotesVi.push(
      `Giám định ảnh lỗi: ${skuVerdictLabelVi}; ELA: ${damageForensics.elaAdvisoryFlag}. Đã đề xuất 2 phương án HITL (Voucher giữ hàng vs Thu hồi đổi mới 1-1 & nhập kho lỗi QUARANTINE).`,
    );

    if (policyStatus !== WhisperPolicyCheckStatus.INELIGIBLE) {
      const keepVoucherHint =
        keepOpt?.voucherAmountVnd && keepOpt.voucherAmountVnd > 0
          ? ` (kèm mã ưu đãi ${formatVnd(keepOpt.voucherAmountVnd)})`
          : '';
      customerAddendumParts.push(
        `Bên em đã tiếp nhận hình ảnh sản phẩm Quý khách gửi và sẵn sàng hỗ trợ linh hoạt theo 1 trong 2 phương án để Quý khách thuận tiện nhất: (1) Gửi tặng mã ưu đãi thiện chí${keepVoucherHint} nếu Quý khách muốn giữ lại sản phẩm, hoặc (2) Hỗ trợ thu hồi và đổi mới 1-1 sản phẩm chuẩn tận nơi ạ.`,
      );
    }
  }

  return {
    staffCoachingLinesVi,
    policyReasonNotesVi,
    empatheticLeadCustomerVi,
    customerAddendumVi:
      customerAddendumParts.length > 0 ? customerAddendumParts.join(' ') : null,
  };
}

async function tryPolishWithLiveOllama(params: {
  harness: AiSecurityHarness;
  onTrackOllamaStream?: <T>(fn: () => Promise<T>) => Promise<T>;
  intentMode: WhisperIntentMode;
  promptText: string;
  deterministicPartA: string;
  deterministicPartB: string;
  policySummaryText: string;
  publicTranscriptText?: string;
  customerOrdersSummaryText?: string;
  logger: Logger;
}): Promise<{
  internalAnalysisVi: string;
  suggestedCustomerReplyVi: string;
  modelUsed: string | null;
  usedDeterministicFallback: boolean;
}> {
  const {
    harness,
    onTrackOllamaStream,
    intentMode,
    promptText,
    deterministicPartA,
    deterministicPartB,
    policySummaryText,
    publicTranscriptText,
    customerOrdersSummaryText,
    logger,
  } = params;

  if (!harness.ollamaClient.isLiveAvailable()) {
    return {
      internalAnalysisVi: deterministicPartA,
      suggestedCustomerReplyVi: deterministicPartB,
      modelUsed: 'tryvibe-whisper-deterministic',
      usedDeterministicFallback: true,
    };
  }

  try {
    const health = await harness.ollamaClient.checkHealth();
    if (!health.reachable) {
      return {
        internalAnalysisVi: deterministicPartA,
        suggestedCustomerReplyVi: deterministicPartB,
        modelUsed: 'tryvibe-whisper-deterministic',
        usedDeterministicFallback: true,
      };
    }

    const whisperComplexity = evaluateQueryComplexity({
      messageText: promptText,
      isAdminMultiVariableAnalysis:
        intentMode === WhisperIntentMode.POLICY_RETURN_CHECK ||
        intentMode === WhisperIntentMode.CONVERSATION_ASSIST,
      isComplexRmaDispute: intentMode === WhisperIntentMode.POLICY_RETURN_CHECK,
      ragDocCount: policySummaryText.trim().length > 0 ? 3 : 0,
      hasToolData: Boolean(customerOrdersSummaryText?.trim()),
      portal: 'ADMIN_PORTAL',
    });

    const modelName = harness.ollamaClient.getChatModel();
    const modeInstruction =
      intentMode === WhisperIntentMode.ORDER_LOOKUP
        ? 'Chế độ: TRA CỨU ĐƠN HÀNG KHÁCH HÀNG. Tuyệt đối chỉ nêu đúng các mã đơn, số lượng đơn, trạng thái và tổng tiền có trong dữ liệu xác minh. Nếu hệ thống ghi nhận 0 đơn hàng, tuyệt đối KHÔNG bịa mã đơn.'
        : intentMode === WhisperIntentMode.CONVERSATION_ASSIST
          ? 'Chế độ: TÓM TẮT HỘI THOẠI & TƯ VẤN XỬ LÝ CSKH. Tóm tắt ngắn gọn ý chính khách hàng muốn từ lịch sử tin nhắn công khai, kết hợp đơn hàng thực tế và chính sách để tham mưu cách xử lý + soạn phản hồi lịch sự.'
          : intentMode === WhisperIntentMode.GENERAL_QA
            ? 'Chế độ: TRA CỨU CHÍNH SÁCH & HƯỚNG DẪN CHUNG TRYVIBE. Trả lời thẳng câu hỏi của nhân viên dựa trên tài liệu Kho Tri thức đã trích xuất, đồng thời soạn câu trả lời tự nhiên gửi khách.'
            : 'Chế độ: KIỂM TRA CHÍNH SÁCH ĐỔI TRẢ & TỒN KHO ĐƠN HÀNG. Giữ 100% chính xác kết luận đủ/không đủ điều kiện đổi trả và số tồn kho từng size.';

    const systemPrompt = [
      'Bạn là TryVibe AI hỗ trợ tham mưu NỘI BỘ cho nhân viên CSKH của TryVibe Fashion Store.',
      modeInstruction,
      ...(whisperComplexity.useDeepVerification
        ? [DEEP_REASONING_VERIFICATION_INSTRUCTION_VI]
        : []),
      'Dựa 100% vào SỰ THẬT ĐÃ XÁC MINH dưới đây, KHÔNG bịa số liệu, KHÔNG trái kết luận chính sách hoặc tồn kho.',
      'Trả về DUY NHẤT JSON hợp lệ có 2 khóa: {"internalAnalysisVi": "...", "suggestedCustomerReplyVi": "..."}.',
      'Quy tắc cho suggestedCustomerReplyVi (gửi cho khách hàng):',
      '- Xưng danh TryVibe Fashion Store, giọng lịch sự, tự nhiên bằng tiếng Việt.',
      '- TUYỆT ĐỐI KHÔNG nhắc: Qwen, Ollama, Local AI, MCP, RAG, HNSW, PostgreSQL, ai_muted, NO_GROUNDED_EVIDENCE, RULE_*, rag_doc_*, WAC, COGS, giá vốn.',
      '- Nếu đơn quá hạn đổi trả/không đủ điều kiện thì KHÔNG được hứa đổi miễn phí.',
      '- Nếu size mục tiêu hết hàng (0 sp) thì KHÔNG được nói còn hàng.',
      '',
      '=== TÀI LIỆU & CHÍNH SÁCH TRÍCH XUẤT ===',
      policySummaryText.slice(0, 1800),
    ].join('\n');

    const userPromptSections: string[] = [`Yêu cầu nội bộ từ nhân viên: ${promptText}`];
    if (publicTranscriptText && publicTranscriptText.trim().length > 0) {
      userPromptSections.push(
        '',
        '=== 10 TIN NHẮN CÔNG KHAI GẦN NHẤT (ĐÃ CHE PII) ===',
        publicTranscriptText.slice(0, 2200),
      );
    }
    if (customerOrdersSummaryText && customerOrdersSummaryText.trim().length > 0) {
      userPromptSections.push(
        '',
        '=== ĐƠN HÀNG THỰC TẾ CỦA KHÁCH TRÊN HỆ THỐNG ===',
        customerOrdersSummaryText.slice(0, 1200),
      );
    }
    userPromptSections.push(
      '',
      '=== DỮ LIỆU & KẾT LUẬN ĐÃ XÁC MINH (PHẦN A CHUẨN) ===',
      deterministicPartA,
      '',
      '=== GỢI Ý GỬI KHÁCH CHUẨN (PHẦN B THAM CHIẾU) ===',
      deterministicPartB,
    );

    const invokeOllamaChat = () =>
      harness.ollamaClient.chat({
        model: modelName,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPromptSections.join('\n') },
        ],
        think: false,
        temperature: 0.15,
        numPredict:
          whisperComplexity.routingTier === ChatModelRoutingTier.TIER_2_REASONING
            ? 560
            : 480,
      });
    const chatPromise = onTrackOllamaStream
      ? onTrackOllamaStream(invokeOllamaChat)
      : invokeOllamaChat();

    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), OLLAMA_WHISPER_TIMEOUT_MS),
    );
    const llmRes = await Promise.race([chatPromise, timeoutPromise]);

    if (!llmRes || llmRes.usedFallback || !llmRes.content) {
      return {
        internalAnalysisVi: deterministicPartA,
        suggestedCustomerReplyVi: deterministicPartB,
        modelUsed: 'tryvibe-whisper-deterministic',
        usedDeterministicFallback: true,
      };
    }

    const cleanedRaw = stripThinkingBlocks(llmRes.content).trim();
    const jsonMatch = /\{[\s\S]*\}/.exec(cleanedRaw);
    if (!jsonMatch) {
      return {
        internalAnalysisVi: deterministicPartA,
        suggestedCustomerReplyVi: deterministicPartB,
        modelUsed: 'tryvibe-whisper-deterministic',
        usedDeterministicFallback: true,
      };
    }

    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const aiPartA = asStr(parsed.internalAnalysisVi);
    const aiPartB = asStr(parsed.suggestedCustomerReplyVi);

    return {
      internalAnalysisVi: aiPartA && aiPartA.length >= 20 ? aiPartA : deterministicPartA,
      suggestedCustomerReplyVi: aiPartB && aiPartB.length >= 20 ? aiPartB : deterministicPartB,
      modelUsed: modelName,
      usedDeterministicFallback: false,
    };
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Ollama whisper synthesis unavailable/timed out; falling back to grounded deterministic synthesis',
    );
    return {
      internalAnalysisVi: deterministicPartA,
      suggestedCustomerReplyVi: deterministicPartB,
      modelUsed: 'tryvibe-whisper-deterministic',
      usedDeterministicFallback: true,
    };
  }
}

/**
 * Stage 3+ core service: In-Thread Agent Whisper AI Assist (`@TryVibe AI`).
 * Supports BOTH order-specific policy/stock checks AND free-form staff questions:
 * - `ORDER_LOOKUP` (customer order existence/history without typing `#ORD-...`)
 * - `CONVERSATION_ASSIST` (last 10 PUBLIC messages summary & handling advice)
 * - `GENERAL_QA` (full Hybrid RAG across all TryVibe docs in `rag_vector_db`)
 * - `POLICY_RETURN_CHECK` (deterministic 7d/14d VIP + Flash Sale + RMA + live size stock)
 *
 * Guarantees:
 * - Works on ANY non-archived session INCLUDING `AGENT_HANDLING` (`ai_muted = true`).
 * - NEVER modifies `ai_muted`, `status`, `first_agent_reply_at`, or customer `last_message_at`.
 * - Zero direct transactional DB connections (`transactionalDbConnections === 0`);
 *   every order, receipt, RMA, and stock call goes through `bffClient` with Caller JWT Pass-Through.
 * - Persists both the staff prompt and AI whisper card with `visibility = 'INTERNAL_WHISPER'`.
 */
export async function runInThreadAgentWhisperAssist(
  deps: WhisperAssistDependencies,
  input: WhisperAssistInput,
): Promise<WhisperAiAssistResponse> {
  const startedAtMs = Date.now();
  const nowMs = deps.nowMs ? deps.nowMs() : startedAtMs;
  const traceId = `whisp_${randomUUID()}`;
  const isSuperAdmin = input.actorRoles.includes(Role.SUPER_ADMIN);
  const visibilityLevel = isSuperAdmin
    ? ChatProofViewLevel.FULL_UNREDACTED
    : ChatProofViewLevel.PARTIAL_STAFF_REDACTED;

  const trimmedPrompt = input.promptText.trim();
  if (!trimmedPrompt) {
    throw new ChatSessionError(
      400,
      ErrorCode.VALIDATION_ERROR,
      'Nội dung câu hỏi nội bộ @TryVibe AI không được để trống.',
    );
  }

  // 1. Load session context (admin scope includes internal whispers for full context, enforces allowedChannels)
  const sessionDetail = await deps.chatSessionService.getSessionDetail(input.sessionId, {
    allowedChannels: input.allowedChannels,
    isSuperAdmin,
    requireOwner: false,
    includeInternalWhispers: true,
  });

  if (sessionDetail.session.status === 'ARCHIVED') {
    throw new ChatSessionError(
      409,
      ErrorCode.CONFLICT,
      'Phiên trò chuyện đã lưu trữ (ARCHIVED), không thể gọi tham mưu nội bộ.',
    );
  }

  // 2. Extract entities, classify intentMode, and gather initial customer orders
  const sessionSizeExchangeCtx: SizeExchangeSessionContext | null =
    sessionDetail.sizeExchangeContext ??
    sessionDetail.session.sizeExchangeContext ??
    sessionDetail.session.handoverSummary?.sizeExchangeContext ??
    null;
  const rawEntities = extractWhisperEntities(trimmedPrompt, input.mentionedOrderCodes ?? []);
  const rawIntentMode = classifyWhisperIntentMode(trimmedPrompt, rawEntities);
  const foldedPromptForSzUpgrade = foldVi(stripWhisperCommandPrefix(trimmedPrompt));
  const intentMode: WhisperIntentMode =
    rawIntentMode === WhisperIntentMode.GENERAL_QA &&
    sessionSizeExchangeCtx !== null &&
    (rawEntities.asksReturnExchange || rawEntities.asksStockExchange) &&
    !/\b(?:chinh\s*sach|quy\s*dinh|huong\s*dan)\b/.test(foldedPromptForSzUpgrade)
      ? WhisperIntentMode.POLICY_RETURN_CHECK
      : rawIntentMode;
  const entities: ExtractedWhisperEntities =
    intentMode === WhisperIntentMode.POLICY_RETURN_CHECK &&
    !rawEntities.targetSize &&
    sessionSizeExchangeCtx?.targetSize
      ? {
          ...rawEntities,
          targetSize: sessionSizeExchangeCtx.targetSize.trim().toUpperCase(),
        }
      : rawEntities;
  const { publicMessages, transcriptText: publicTranscriptText } =
    buildPublicTranscriptForWhisper(sessionDetail, 10);

  const initialOrdersSnapshot = collectCustomerOrdersForWhisper({
    mentionableOrdersHint: input.mentionableOrdersHint,
    sessionDetail,
    orderDossierHint: input.orderDossierHint,
    nowMs,
  });

  const sessionExternalOrderSn =
    sessionDetail.externalOrderSn?.trim() ||
    sessionDetail.session.externalOrderSn?.trim() ||
    null;

  const fallbackOrderCodes: string[] = [
    ...entities.orderCodes,
    ...(entities.externalOrderSns ?? []),
    ...(input.orderDossierHint?.orderCode ? [input.orderDossierHint.orderCode] : []),
    ...(input.orderDossierHint?.externalOrderSn ? [input.orderDossierHint.externalOrderSn] : []),
    ...(sessionSizeExchangeCtx?.orderCode ? [sessionSizeExchangeCtx.orderCode] : []),
    ...(sessionDetail.session.attributedOrderCode
      ? [sessionDetail.session.attributedOrderCode]
      : []),
    ...(sessionExternalOrderSn ? [sessionExternalOrderSn] : []),
    ...(sessionDetail.verifiedOrderContext?.orderCode
      ? [sessionDetail.verifiedOrderContext.orderCode]
      : []),
    ...(sessionDetail.session.handoverSummary?.orderCode
      ? [sessionDetail.session.handoverSummary.orderCode]
      : []),
    ...initialOrdersSnapshot.customerOrders.map((o) => o.orderCode),
  ];

  const primaryOrderCode =
    intentMode === WhisperIntentMode.GENERAL_QA
      ? null
      : fallbackOrderCodes.find((c) => c && c.trim().length > 0)?.trim().toUpperCase() ?? null;

  // 3. Execute live BFF & Hybrid RAG lookups strictly inside Caller JWT Pass-Through (transactionalDbConnections === 0)
  const runWithCallerJwt = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (input.callerContext) {
      return deps.harness.jwtContext.run(input.callerContext, fn);
    }
    return fn();
  };

  const { dossier, stockItems, ragPolicy, bffOrderRows } = await runWithCallerJwt(async () => {
    // Direct BFF customer order list fallback ONLY when mentionableOrdersHint wasn't supplied by BFF
    const shouldQueryCustomerOrdersViaBff =
      (intentMode === WhisperIntentMode.ORDER_LOOKUP ||
        intentMode === WhisperIntentMode.CONVERSATION_ASSIST) &&
      input.mentionableOrdersHint === undefined &&
      initialOrdersSnapshot.customerOrders.length === 0 &&
      Boolean(sessionDetail.session.userId);

    const ragQueryForMode =
      intentMode === WhisperIntentMode.CONVERSATION_ASSIST
        ? [
            stripWhisperCommandPrefix(trimmedPrompt),
            ...publicMessages
              .filter((m) => m.senderType === 'USER')
              .slice(-2)
              .map((m) => m.contentRedacted),
          ]
            .filter(Boolean)
            .join(' ')
            .slice(0, 600)
        : trimmedPrompt;

    const ragPromise =
      intentMode === WhisperIntentMode.GENERAL_QA ||
      intentMode === WhisperIntentMode.CONVERSATION_ASSIST
        ? retrieveWhisperGeneralRagCitations(deps.ragService, ragQueryForMode)
        : retrieveWhisperPolicyCitations(deps.ragService, trimmedPrompt, nowMs);

    const customerOrdersListPromise = shouldQueryCustomerOrdersViaBff
      ? fetchCustomerOrdersListViaBff(
          deps.bffClient,
          sessionDetail.session.userId!,
          BFF_WHISPER_TIMEOUT_MS,
        )
      : Promise.resolve([] as Record<string, unknown>[]);

    const [fetchedBffOrders, ragPolicyResult] = await Promise.all([
      customerOrdersListPromise,
      ragPromise,
    ]);

    const hydrated = await fetchAndHydratePrimaryOrderDossierViaBff({
      bffClient: deps.bffClient,
      primaryOrderCode,
      intentMode,
      fetchedBffOrders,
      candidateExternalSn: (entities.externalOrderSns ?? [])[0] ?? sessionExternalOrderSn ?? null,
      sessionDetail,
      orderDossierHint: input.orderDossierHint,
      mentionableOrdersHint: input.mentionableOrdersHint,
      nowMs,
      isSuperAdmin,
      timeoutMs: BFF_WHISPER_TIMEOUT_MS,
    });

    const shouldCheckStock =
      intentMode === WhisperIntentMode.POLICY_RETURN_CHECK &&
      (entities.asksStockExchange ||
        entities.asksReturnExchange ||
        Boolean(entities.targetSize) ||
        Boolean(entities.targetColor) ||
        entities.skuCodes.length > 0);

    const liveStock = shouldCheckStock
      ? await fetchLiveStockAvailabilityViaBff({
          bffClient: deps.bffClient,
          orderItems: hydrated?.items ?? [],
          requestedSkuCodes: entities.skuCodes,
          targetSize: entities.targetSize,
          targetColor: entities.targetColor,
        }).catch(() => [])
      : [];

    return {
      dossier: hydrated,
      stockItems: liveStock,
      ragPolicy: ragPolicyResult,
      bffOrderRows: fetchedBffOrders,
    };
  });

  // Consolidate ALL real customer orders (up to 10) + total count
  const { customerOrders, customerOrderTotalCount } = collectCustomerOrdersForWhisper({
    mentionableOrdersHint: input.mentionableOrdersHint,
    sessionDetail,
    orderDossierHint: input.orderDossierHint,
    bffOrderRows,
    hydratedPrimaryDossier: dossier,
    nowMs,
  });

  const resolvedPrimaryCode = dossier?.snapshot.orderCode ?? primaryOrderCode ?? null;
  const mentionedOrderCodes = Array.from(
    new Set(
      [
        ...entities.orderCodes,
        ...(entities.externalOrderSns ?? []),
        ...(resolvedPrimaryCode ? [resolvedPrimaryCode] : []),
        ...(intentMode === WhisperIntentMode.ORDER_LOOKUP
          ? customerOrders.map((o) => o.orderCode)
          : []),
      ]
        .filter((c) => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim().toUpperCase()),
    ),
  );

  // 4. Deterministic Evaluation per intentMode (100% preserving POLICY_RETURN_CHECK)
  const verifiedWindowDays =
    sessionDetail.verifiedOrderContext?.orderCode &&
    resolvedPrimaryCode &&
    sessionDetail.verifiedOrderContext.orderCode.toUpperCase() === resolvedPrimaryCode
      ? sessionDetail.verifiedOrderContext.returnPolicy?.windowDays ?? null
      : null;

  const primaryOrderPolicyResult = dossier?.snapshot
    ? evaluateWhisperReturnPolicy({
        orderSnapshot: dossier.snapshot,
        stockItems,
        entities,
        amountMatched: dossier.amountMatched ?? null,
        amountDiffVnd: dossier.amountDiffVnd ?? null,
        verifiedReturnWindowDays: verifiedWindowDays,
      })
    : null;

  let policyCheckResult: WhisperPolicyCheckResult;
  let deterministicPartA: string;
  let deterministicPartB: string;

  if (intentMode === WhisperIntentMode.ORDER_LOOKUP) {
    const built = buildDeterministicOrderLookup({
      customerOrders,
      customerOrderTotalCount,
      sessionDetail,
      primaryPolicyResult: primaryOrderPolicyResult,
    });
    deterministicPartA = built.internalAnalysisVi;
    deterministicPartB = built.suggestedCustomerReplyVi;
    policyCheckResult = built.policyCheckResult;
  } else if (intentMode === WhisperIntentMode.CONVERSATION_ASSIST) {
    const built = buildDeterministicConversationAssist({
      sessionDetail,
      publicMessages,
      customerOrders,
      customerOrderTotalCount,
      citations: ragPolicy.citations,
      primaryPolicyResult: primaryOrderPolicyResult,
      sizeExchangeContext: sessionSizeExchangeCtx,
    });
    deterministicPartA = built.internalAnalysisVi;
    deterministicPartB = built.suggestedCustomerReplyVi;
    policyCheckResult = built.policyCheckResult;
  } else if (intentMode === WhisperIntentMode.GENERAL_QA) {
    const built = buildDeterministicGeneralQa({
      promptText: trimmedPrompt,
      citations: ragPolicy.citations,
    });
    deterministicPartA = built.internalAnalysisVi;
    deterministicPartB = built.suggestedCustomerReplyVi;
    policyCheckResult = built.policyCheckResult;
  } else {
    // POLICY_RETURN_CHECK: 100% preserved deterministic 7d/14d VIP + Flash Sale + RMA + live size stock flow
    policyCheckResult =
      primaryOrderPolicyResult ??
      evaluateWhisperReturnPolicy({
        orderSnapshot: null,
        stockItems,
        entities,
        amountMatched: null,
        amountDiffVnd: null,
        verifiedReturnWindowDays: verifiedWindowDays,
      });
    deterministicPartA = buildDeterministicPartA({
      orderSnapshot: dossier?.snapshot ?? null,
      policyResult: policyCheckResult,
      stockItems,
      entities,
      sizeExchangeContext: sessionSizeExchangeCtx,
    });
    deterministicPartB = buildDeterministicCustomerReplyVi({
      orderSnapshot: dossier?.snapshot ?? null,
      policyResult: policyCheckResult,
      stockItems,
      entities,
    });
  }

  // 4B. Stage U2/U3 (CHK-11 & CHK-14): Weave Empathetic De-escalation + Margin-Guarded (>= 15%) Goodwill Voucher
  //     and DAMAGE_PROOF Forensics 2-Option HITL Guidance into Whisper coaching notes & customer reply draft!
  const deescalationAndForensics = resolveWhisperDeescalationAndForensicsGuidance({
    sessionDetail,
    publicMessages,
    orderSnapshot: dossier?.snapshot ?? null,
    customerOrders,
    customerOrderTotalCount,
    policyStatus: policyCheckResult.status,
  });

  if (deescalationAndForensics.staffCoachingLinesVi.length > 0) {
    deterministicPartA = [
      ...deescalationAndForensics.staffCoachingLinesVi,
      deterministicPartA,
    ].join('\n');
  }
  if (deescalationAndForensics.policyReasonNotesVi.length > 0) {
    policyCheckResult = {
      ...policyCheckResult,
      reasonsVi: [
        ...policyCheckResult.reasonsVi,
        ...deescalationAndForensics.policyReasonNotesVi,
      ],
    };
  }
  if (
    deescalationAndForensics.empatheticLeadCustomerVi ||
    deescalationAndForensics.customerAddendumVi
  ) {
    const trimmedBaseB = deterministicPartB
      .replace(/^Dạ\s+TryVibe\s+Fashion\s+Store\s+/iu, 'Bên em ')
      .trim();
    deterministicPartB = [
      deescalationAndForensics.empatheticLeadCustomerVi,
      deescalationAndForensics.empatheticLeadCustomerVi ? trimmedBaseB : deterministicPartB,
      deescalationAndForensics.customerAddendumVi,
    ]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join(' ');
  }

  // 5. Optionally polish with live Ollama (the client falls back while CatVTON renders)
  const customerOrdersSummaryText =
    customerOrders.length > 0
      ? `Tổng ${customerOrderTotalCount} đơn:\n${formatCustomerOrdersSummaryLines(customerOrders).join('\n')}`
      : '0 đơn hàng được ghi nhận trên hệ thống cho phiên này.';

  const synthesized = await tryPolishWithLiveOllama({
    harness: deps.harness,
    onTrackOllamaStream: deps.onTrackOllamaStream,
    intentMode,
    promptText: trimmedPrompt,
    deterministicPartA,
    deterministicPartB,
    policySummaryText: ragPolicy.policySummaryText,
    publicTranscriptText:
      intentMode === WhisperIntentMode.CONVERSATION_ASSIST ? publicTranscriptText : undefined,
    customerOrdersSummaryText:
      intentMode === WhisperIntentMode.ORDER_LOOKUP ||
      intentMode === WhisperIntentMode.CONVERSATION_ASSIST
        ? customerOrdersSummaryText
        : undefined,
    logger: deps.logger,
  });

  // Grounded hallucination guard for ORDER_LOOKUP when live Ollama returned output
  let guardedPartA = synthesized.internalAnalysisVi;
  let guardedPartB = synthesized.suggestedCustomerReplyVi;
  if (intentMode === WhisperIntentMode.ORDER_LOOKUP && !synthesized.usedDeterministicFallback) {
    const knownCodes = new Set(
      customerOrders.flatMap((o) =>
        [o.orderCode, o.externalOrderSn]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim().toUpperCase()),
      ),
    );
    const extractCodes = (txt: string): string[] =>
      Array.from(txt.matchAll(ORDER_CODE_RE), (m) => m[1].toUpperCase());

    if (customerOrders.length === 0) {
      // Never allow invented order codes when customer truly has 0 orders
      if (extractCodes(guardedPartA).length > 0) {
        guardedPartA = deterministicPartA;
      }
      if (extractCodes(guardedPartB).length > 0) {
        guardedPartB = deterministicPartB;
      }
    } else {
      const unknownInA = extractCodes(guardedPartA).some((c) => !knownCodes.has(c));
      const unknownInB = extractCodes(guardedPartB).some((c) => !knownCodes.has(c));
      if (unknownInA) guardedPartA = deterministicPartA;
      if (unknownInB) guardedPartB = deterministicPartB;
    }
  }

  // 6. Mandatory Brand + Tech + Fact-Consistency + Layer-5 Cost Sanitization on Part B
  const sanitizedSuggestedCustomerReplyVi = sanitizeWhisperCustomerReplyDraft({
    draftReply: guardedPartB,
    fallbackDeterministicReply: deterministicPartB,
    orderSnapshot:
      intentMode === WhisperIntentMode.GENERAL_QA ? null : dossier?.snapshot ?? null,
    policyResult: policyCheckResult,
    stockItems,
    targetSize: intentMode === WhisperIntentMode.POLICY_RETURN_CHECK ? entities.targetSize : null,
  });

  // Scrub any accidental cost/WAC terms in Part A too & enforce Layer-5 structural redaction
  const cleanInternalAnalysisVi = guardedPartA
    .replace(
      /\b(?:cost_?price(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|unit_?cost(?:_?vnd)?|moving_?wac(?:_?vnd)?|wac|cogs|gmroi)\b/gi,
      '[REDACTED_COST]',
    )
    .trim();

  const rawMetadata = redactRestrictedFields(
    {
      internalAnalysisVi: cleanInternalAnalysisVi || deterministicPartA,
      intentMode,
      orderSnapshotCard:
        intentMode === WhisperIntentMode.GENERAL_QA ? null : dossier?.snapshot ?? null,
      customerOrders,
      customerOrderTotalCount,
      policyCheckResult,
      stockAvailabilityItems: stockItems,
      suggestedCustomerReplyVi: sanitizedSuggestedCustomerReplyVi,
      citations: ragPolicy.citations,
      aiMutedPreserved: true,
      mentionedOrderCodes,
      visibilityLevel,
      modelUsed: synthesized.modelUsed,
      usedDeterministicFallback: synthesized.usedDeterministicFallback,
      generatedAt: new Date(nowMs).toISOString(),
    },
    [Role.CUSTOMER],
  );
  const metadata: WhisperAssistMetadata = WhisperAssistMetadataSchema.parse(rawMetadata);

  // 7. Persist atomically with visibility = 'INTERNAL_WHISPER' (ai_muted, status, first_agent_reply_at UNCHANGED!)
  const persisted = await deps.chatSessionService.appendInternalWhisperPair({
    sessionId: input.sessionId,
    actorId: input.actorId,
    actorName: input.actorName ?? null,
    promptText: trimmedPrompt,
    whisperMetadata: metadata,
    modelName: synthesized.modelUsed,
    latencyMs: Math.max(1, Date.now() - startedAtMs),
    traceId,
    allowedChannels: input.allowedChannels,
  });

  return {
    sessionId: input.sessionId,
    promptMessage: persisted.promptMessage,
    whisperMessage: persisted.whisperMessage,
    metadata,
    aiMutedPreserved: true,
    sessionStatus: persisted.session.status,
    aiMuted: persisted.session.aiMuted,
  };
}
