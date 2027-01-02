import {
  DEFAULT_OLLAMA_MAIN_MODEL,
  classifyConversationalIntent,
  evaluateBodyMetricOutlier,
  extractBodyMetricsFromText,
  isSmallTalkIntent,
  isThinkingOnlyChatModel,
  maskPii,
  redactRestrictedFields,
  shouldInjectSavedBodyProfile,
  stripThinkingBlocks,
  stripUntaggedReasoningPreamble,
  type BodyMetricOutlierAssessment,
  type OllamaChatMessage,
  type OllamaModelClient,
} from '@atelier/ai-harness';
import {
  ChatModelRoutingTier,
  ConversationalIntentCategory,
  foldVietnamese as foldVi,
  Role,
} from '@atelier/contracts';
import type { CopilotReasoningProvider, McpCopilotConfig } from './config.js';

export const TIER_0_RECOMMENDED_NUM_PREDICT = 120;
export const TIER_1_RECOMMENDED_NUM_PREDICT = 320;
export const TIER_2_RECOMMENDED_NUM_PREDICT = 560;
export const OLLAMA_INSTALLED_MODELS_CACHE_TTL_MS = 30_000;
export const DEFAULT_CLOUD_REASONING_TIMEOUT_MS = 22_000;

export const DEEP_REASONING_VERIFICATION_INSTRUCTION_VI = [
  '[CHẾ ĐỘ SUY LUẬN CHUYÊN SÂU & KIỂM CHỨNG ĐA BƯỚC]',
  'Trước khi xuất câu trả lời cuối cùng cho người dùng, hãy tự kiểm tra thầm 3 bước sau (KHÔNG in quá trình suy nghĩ hay nhãn kỹ thuật ra câu trả lời):',
  '1. Đối chiếu mọi ràng buộc trong câu hỏi (dịp mặc, ngân sách, màu sắc, chất liệu, chính sách đổi trả, tồn kho hoặc tỷ lệ chiều cao/cân nặng ngoại lệ).',
  '2. Nếu số đo có chênh lệch lớn giữa chiều cao và cân nặng (ví dụ dáng cao gầy >= 180cm mà nhẹ cân), TUYỆT ĐỐI ưu tiên độ dài tay áo, chiều dài thân và cầu vai (Size L/XL phom suông), cảnh báo rõ nguy cơ ngắn tay/cộc áo nếu chọn Size S/M.',
  '3. Chỉ trả lời tiếng Việt tự nhiên, súc tích, bám sát 100% bằng chứng được cung cấp; tuyệt đối không nhắc tên mô hình AI, hạ tầng kỹ thuật hay trường giá vốn nội bộ.',
].join('\n');

export interface QueryComplexityInput {
  messageText: string;
  conversationalIntent?: ConversationalIntentCategory | string | null;
  isSmallTalk?: boolean;
  heightCm?: number | null;
  weightKg?: number | null;
  asksSizeOrFit?: boolean;
  ragDocCount?: number;
  hasToolData?: boolean;
  isAmbiguousRagGreyZone?: boolean;
  isComplexRmaDispute?: boolean;
  isAdminMultiVariableAnalysis?: boolean;
  previousTurnRatedDown?: boolean;
  history?: ReadonlyArray<{ role?: string; content?: string }>;
  portal?: 'STOREFRONT' | 'ADMIN_PORTAL' | 'PARTNER_PORTAL';
}

export interface QueryComplexityEvaluation {
  routingTier: ChatModelRoutingTier;
  complexityReasons: string[];
  isOutlierBodyMetrics: boolean;
  outlierAssessment: BodyMetricOutlierAssessment;
  multiConstraintCount: number;
  recommendedNumPredict: number;
  useDeepVerification: boolean;
}

export interface OutboundCloudSanitizedPayload {
  messages: OllamaChatMessage[];
  piiMasked: boolean;
  restrictedFieldsRedacted: boolean;
}

export interface AdaptiveModelRouterOptions {
  config: McpCopilotConfig;
  ollamaClient: OllamaModelClient;
  fetchImpl?: typeof fetch;
  installedModelsCacheTtlMs?: number;
}

export interface AdaptiveRouterGenerateInput {
  evaluation: QueryComplexityEvaluation;
  messages: readonly OllamaChatMessage[];
  fallbackText: string;
  temperature?: number;
  timeoutMs?: number;
  numPredict?: number;
  onDelta?: (delta: string, accumulated: string) => void | Promise<void>;
  streamBatchMs?: number;
  sanitizeStreamText?: (raw: string, isFinal: boolean) => string;
}

export interface AdaptiveRouterGenerateResult {
  content: string;
  modelUsed: string;
  providerUsed: CopilotReasoningProvider | 'rule_fallback';
  routingTier: ChatModelRoutingTier;
  usedFallback: boolean;
  deepReasoningFallback: boolean;
  cloudSanitized: boolean;
  promptEvalCount: number;
  evalCount: number;
  totalDurationMs: number;
  tokensPerSec: number;
}

const USER_MISUNDERSTANDING_COMPLAINT_RE =
  /\b(?:hieu\s+sai\s+y|hieu\s+nham\s+y|tra\s+loi\s+(?:chua\s+dung|sai(?:\s+roi)?|lac\s+de|khong\s+dung)|sai\s+roi|khong\s+dung\s+y|noi\s+sai\s+roi|lac\s+de|khong\s+lien\s+quan|doc\s+(?:ky\s+)?lai\s+di|van\s+chua\s+hieu|ban\s+hieu\s+nham|tra\s+loi\s+chung\s+chung\s+qua|khong\s+phai\s+y\s+(?:minh|toi|em))\b/i;

const COMPARISON_SIGNAL_RE =
  /\b(?:so\s+sanh|khac\s+nhau(?:\s+cho\s+nao|\s+nhu\s+the\s+nao|\s+gi)?|nen\s+chon\s+.+\s+hay\s+|giua\s+.+\s+va\s+|cai\s+nao\s+(?:hon|tot\s+hon|dep\s+hon|hop\s+hon)|mau\s+nao\s+(?:hon|tot\s+hon|dep\s+hon|hop\s+hon)|compare|versus|\bvs\b)\b/i;

const COMPLEX_RMA_DISPUTE_RE =
  /\b(?:qua\s+han\s+(?:doi|tra).*(?:van\s+muon|ho\s+tro|ngoai\s+le|xin)|flash\s+sale.*(?:doi|tra|hoan)|khieu\s+nai|tranh\s+chap|chenh\s+lech.*(?:tien|chuyen\s+khoan|bien\s+lai)|da\s+tru\s+tien.*(?:huy|chua\s+xac\s+nhan)|hoan\s+tien.*(?:khong\s+khop|chua\s+nhan|sai\s+so\s+tien)|sai\s+noi\s+dung\s+chuyen\s+khoan)\b/i;

const ADMIN_MULTI_VAR_ANALYSIS_RE =
  /\b(?:nhap_ai|nhap\s+ai|rop\b|doi\b|str\b|gmroi|wac\b|cogs|po\s+draft|don\s+nhap\s+hang|phan\s+tich\s+(?:hoan|ton\s+kho|loi\s+nhuan|da\s+bien|nhu\s+cau)|xa\s+kho|clearance_odd_size|le\s+size|tu\s+dong\s+de\s+xuat\s+nhap)\b/i;

const CLOUD_INLINE_SECRET_OR_COST_RE: ReadonlyArray<[RegExp, string]> = [
  [
    /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|wac_?vnd|cogs_?vnd|gross_?margin_?pct|supplier_?cost(?:_?vnd)?)\b\s*[:=]?\s*[0-9.,]+(?:\s*(?:₫|đ|vnd|%|k|tr))?/gi,
    '[REDACTED_INTERNAL_METRIC]',
  ],
  [
    /\b(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|wac|cogs|gmroi)\b/gi,
    '[REDACTED_INTERNAL_METRIC]',
  ],
  [
    /(?:giá\s+vốn|gia\s+von|giá\s+nhập|gia\s+nhap)\s*[:=]?\s*[0-9.,]*(?:\s*(?:₫|đ|vnd|k|triệu|tr))?/giu,
    '[REDACTED_INTERNAL_METRIC]',
  ],
  [/Bearer\s+[A-Za-z0-9._-]{10,}/gi, '[REDACTED_TOKEN]'],
  [/Atelier_[A-Za-z0-9!_-]+/g, '[REDACTED_SECRET]'],
];

function countMultiConstraints(foldedMessage: string): {
  count: number;
  isComparison: boolean;
} {
  if (!foldedMessage) {
    return { count: 0, isComparison: false };
  }

  let count = 0;
  // 1. Occasion constraint
  if (
    /\b(?:di\s+tiec|du\s+tiec|tiec\s+toi|su\s+kien|gala|cong\s+so|di\s+lam|van\s+phong|dam\s+cuoi|le\s+cuoi|dao\s+pho|cuoi\s+tuan|du\s+lich|di\s+bien|hen\s+ho)\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 2. Budget / price constraint
  if (
    /\b(?:ngan\s+sach|duoi\s+\d+(?:[.,]\d+)?\s*(?:trieu|tr|k|nghin|ngan|d|vnd)|tam\s+\d+(?:[.,]\d+)?\s*(?:trieu|tr|k)|khoang\s+\d+(?:[.,]\d+)?\s*(?:trieu|tr|k)|\d+(?:[.,]\d+)?\s*(?:trieu|tr)\b|tu\s+\d+\s*(?:den|toi|-)\s*\d+\s*(?:trieu|tr|k))\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 3. Color / tone constraint
  if (
    /\b(?:mau\s+(?:den|trang|be|kem|nau|xanh|do|hong|xam|ghi|navy|olive|vang|tim|pastel|trung\s+tinh|sang|toi)|tone\s+(?:be|kem|den|trang|nau|trung\s+tinh|lanh|am)|phoi\s+mau)\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 4. Fabric / fit constraint
  if (
    /\b(?:linen|lua(?:\s+to\s+tam|\s+satin|\s+organza)?|satin|tweed|cotton|merino|cashmere|gabardine|denim|dang\s+(?:suong|om|rong)|relaxed|tailored|oversized|khong\s+nhan|thoang\s+mat)\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 5. Size / body metrics constraint
  if (
    /\b(?:size\s*(?:xs|s|m|l|xl)|chon\s+size|tu\s+van\s+size|chieu\s+cao|can\s+nang|1m\d{1,2}|1[3-9]\d\s*cm|2[0-2]\d\s*cm|[3-9]\d\s*kg)\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 6. Policy / return / shipping / care constraint
  if (
    /\b(?:doi\s+tra|doi\s+size|hoan\s+tien|chinh\s+sach|bao\s+hanh|giao\s+hoa\s+toc|phi\s+ship|freeship|giat\s+(?:may|tay|kho)|bao\s+quan|hang\s+vip|tra\s+gop|cod|vietqr)\b/.test(
      foldedMessage,
    )
  ) {
    count += 1;
  }
  // 7. Multi-item / combo pairing constraint
  const itemMatches = foldedMessage.match(
    /\b(?:blazer|so\s+mi|quan\s+tay|culottes|chan\s+vay|dam\b|vay\b|cardigan|ao\s+khoac|trench|combo|set\s+do)\b/g,
  );
  const distinctItems = new Set(itemMatches ?? []);
  if (distinctItems.size >= 2) {
    count += 1;
  }

  const isComparison = COMPARISON_SIGNAL_RE.test(foldedMessage);
  if (isComparison) {
    count = Math.max(count, 3);
  }

  return { count, isComparison };
}

/**
 * Evaluates query complexity and selects the optimal tier of the Adaptive Multi-Tier Model Router:
 * - `TIER_0_SOCIAL`: pure social small-talk (`SMALL_TALK_GREETING` / `THANKS_ACK` / `FAREWELL`).
 * - `TIER_2_REASONING`: triggered when >= 1 of 5 complex conditions holds:
 *   (a) multi-intent / >= 3 cross-constraints or comparing >= 2 items/policies;
 *   (b) outlier body metrics (e.g. `190cm / 52kg`, height-vs-weight delta >= 2 or BMI < 17 / > 28) when asking size/fit;
 *   (c) ambiguous RAG grey zone / multi-source synthesis (>= 3 docs + tool data);
 *   (d) complex RMA policy dispute or multi-variable Admin `@TryVibe AI` / `NHAP_AI` analysis;
 *   (e) previous turn rated DOWN (`previousTurnRatedDown === true`) or user complaint about misunderstanding.
 * - `TIER_1_FAST`: standard focused queries (fast 4B model).
 */
export function evaluateQueryComplexity(
  input: QueryComplexityInput,
): QueryComplexityEvaluation {
  const messageText = (input.messageText ?? '').trim();
  const intentResult =
    input.conversationalIntent !== undefined || input.isSmallTalk !== undefined
      ? {
          intent:
            (input.conversationalIntent as ConversationalIntentCategory | undefined) ??
            classifyConversationalIntent(messageText, input.history).intent,
          isSmallTalk:
            input.isSmallTalk !== undefined
              ? input.isSmallTalk
              : isSmallTalkIntent(input.conversationalIntent),
        }
      : classifyConversationalIntent(messageText, input.history);

  if (intentResult.isSmallTalk && input.portal !== 'ADMIN_PORTAL') {
    const emptyOutlier = evaluateBodyMetricOutlier({});
    return {
      routingTier: ChatModelRoutingTier.TIER_0_SOCIAL,
      complexityReasons: ['PURE_SOCIAL_SMALL_TALK'],
      isOutlierBodyMetrics: false,
      outlierAssessment: emptyOutlier,
      multiConstraintCount: 0,
      recommendedNumPredict: TIER_0_RECOMMENDED_NUM_PREDICT,
      useDeepVerification: false,
    };
  }

  const folded = foldVi(messageText);
  const complexityReasons: string[] = [];

  // Condition (a): Multi-intent / >= 3 cross-constraints or comparing >= 2 items/policies
  const { count: multiConstraintCount, isComparison } = countMultiConstraints(folded);
  if (isComparison) {
    complexityReasons.push('MULTI_ITEM_OR_POLICY_COMPARISON');
  } else if (multiConstraintCount >= 3) {
    complexityReasons.push('MULTI_CONSTRAINT_QUERY');
  }

  // Condition (b): Outlier body metrics when asking about size / fit
  const extractedMetrics = extractBodyMetricsFromText(messageText);
  const resolvedHeightCm =
    typeof input.heightCm === 'number' && Number.isFinite(input.heightCm)
      ? input.heightCm
      : extractedMetrics.heightCm;
  const resolvedWeightKg =
    typeof input.weightKg === 'number' && Number.isFinite(input.weightKg)
      ? input.weightKg
      : extractedMetrics.weightKg;

  const outlierAssessment = evaluateBodyMetricOutlier({
    heightCm: resolvedHeightCm,
    weightKg: resolvedWeightKg,
  });
  const askingSizeOrFit =
    input.asksSizeOrFit === true ||
    shouldInjectSavedBodyProfile(messageText, intentResult.intent) ||
    (extractedMetrics.heightCm !== null && extractedMetrics.weightKg !== null);

  const isOutlierBodyMetrics = outlierAssessment.isOutlier && askingSizeOrFit;
  if (isOutlierBodyMetrics) {
    complexityReasons.push(
      outlierAssessment.kind === 'TALL_SLIM'
        ? 'OUTLIER_BODY_METRICS_TALL_SLIM'
        : 'OUTLIER_BODY_METRICS_SHORT_CURVY',
    );
  }

  // Condition (c): Ambiguous RAG grey zone / multi-source synthesis (>= 3 docs + tool data)
  if (
    input.isAmbiguousRagGreyZone === true ||
    ((input.ragDocCount ?? 0) >= 3 && input.hasToolData === true)
  ) {
    complexityReasons.push('MULTI_SOURCE_RAG_SYNTHESIS');
  }

  // Condition (d): Complex RMA policy dispute or multi-variable Admin @TryVibe AI / NHAP_AI analysis
  if (
    input.isComplexRmaDispute === true ||
    COMPLEX_RMA_DISPUTE_RE.test(folded) ||
    input.isAdminMultiVariableAnalysis === true ||
    (input.portal === 'ADMIN_PORTAL' && ADMIN_MULTI_VAR_ANALYSIS_RE.test(folded))
  ) {
    complexityReasons.push('COMPLEX_RMA_OR_ADMIN_ANALYSIS');
  }

  // Condition (e): Previous turn rated DOWN or explicit user misunderstanding complaint
  if (input.previousTurnRatedDown === true) {
    complexityReasons.push('PREVIOUS_TURN_RATED_DOWN');
  }
  if (USER_MISUNDERSTANDING_COMPLAINT_RE.test(folded)) {
    complexityReasons.push('USER_REPORTED_MISUNDERSTANDING');
  }

  if (complexityReasons.length > 0) {
    return {
      routingTier: ChatModelRoutingTier.TIER_2_REASONING,
      complexityReasons,
      isOutlierBodyMetrics,
      outlierAssessment,
      multiConstraintCount,
      recommendedNumPredict: TIER_2_RECOMMENDED_NUM_PREDICT,
      useDeepVerification: true,
    };
  }

  return {
    routingTier: ChatModelRoutingTier.TIER_1_FAST,
    complexityReasons: [],
    isOutlierBodyMetrics: false,
    outlierAssessment,
    multiConstraintCount,
    recommendedNumPredict: TIER_1_RECOMMENDED_NUM_PREDICT,
    useDeepVerification: false,
  };
}

function scrubInlineCostAndSecrets(text: string): { text: string; changed: boolean } {
  let out = text;
  for (const [pattern, replacement] of CLOUD_INLINE_SECRET_OR_COST_RE) {
    out = out.replace(pattern, replacement);
  }
  return { text: out, changed: out !== text };
}

/**
 * Mandatory Layer-5 + Layer-6 outbound Cloud LLM payload sanitizer.
 * Runs `maskPii()` + `redactRestrictedFields(..., [Role.CUSTOMER])` + inline WAC/COGS/secret
 * scrubbing BEFORE EVERY outbound Cloud HTTP request so zero customer PII or internal
 * cost/margin/WAC/COGS fields can ever leave the TryVibe local perimeter.
 */
export function sanitizeOutboundCloudPayload(
  messages: readonly OllamaChatMessage[],
): OutboundCloudSanitizedPayload {
  let piiMasked = false;
  let restrictedFieldsRedacted = false;

  const structurallyRedacted = redactRestrictedFields(
    messages.map((m) => ({ ...m })),
    [Role.CUSTOMER],
  );
  if (JSON.stringify(structurallyRedacted) !== JSON.stringify(messages)) {
    restrictedFieldsRedacted = true;
  }

  const sanitizedMessages: OllamaChatMessage[] = structurallyRedacted.map((msg) => {
    const rawContent = typeof msg.content === 'string' ? msg.content : '';
    const afterPii = maskPii(rawContent);
    if (afterPii !== rawContent) {
      piiMasked = true;
    }
    const afterCostScrub = scrubInlineCostAndSecrets(afterPii);
    if (afterCostScrub.changed) {
      restrictedFieldsRedacted = true;
    }

    // Also scrub JSON-like structured keys inside text payloads (e.g. "costPriceVnd": 120000)
    const afterJsonKeyScrub = afterCostScrub.text.replace(
      /"(?:cost_?price(?:_?vnd)?|unit_?cost(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|wac|cogs|gmroi|supplier_?cost(?:_?vnd)?)"\s*:\s*[^,}\]]+/gi,
      '"redactedCost":"[REDACTED_INTERNAL_METRIC]"',
    );
    if (afterJsonKeyScrub !== afterCostScrub.text) {
      restrictedFieldsRedacted = true;
    }

    return {
      role: msg.role,
      content: afterJsonKeyScrub,
    };
  });

  return {
    messages: sanitizedMessages,
    piiMasked,
    restrictedFieldsRedacted,
  };
}

function modelMatchesTag(installed: string, target: string): boolean {
  const normInstalled = installed.trim().toLowerCase();
  const normTarget = target.trim().toLowerCase();
  if (!normInstalled || !normTarget) {
    return false;
  }
  return (
    normInstalled === normTarget ||
    normInstalled === `${normTarget}:latest` ||
    normInstalled.startsWith(`${normTarget}-`)
  );
}

function injectDeepReasoningInstruction(
  messages: readonly OllamaChatMessage[],
): OllamaChatMessage[] {
  if (messages.length === 0) {
    return [{ role: 'system', content: DEEP_REASONING_VERIFICATION_INSTRUCTION_VI }];
  }
  const cloned = messages.map((m) => ({ ...m }));
  if (cloned[0]?.role === 'system') {
    cloned[0] = {
      ...cloned[0],
      content: `${cloned[0].content}\n\n${DEEP_REASONING_VERIFICATION_INSTRUCTION_VI}`,
    };
    return cloned;
  }
  return [
    { role: 'system', content: DEEP_REASONING_VERIFICATION_INSTRUCTION_VI },
    ...cloned,
  ];
}

/**
 * Adaptive Multi-Tier Model Router:
 * - Tier 0 (`TIER_0_SOCIAL`): deterministic fast path handled before LLM invocation.
 * - Tier 1 (`TIER_1_FAST`): fast local Ollama model (`copilotFastModel`).
 * - Tier 2 (`TIER_2_REASONING`):
 *   * Supports optional PII+WAC-scrubbed Cloud adapters (`cloud_openai_compatible` / `cloud_gemini`)
 *     when `COPILOT_CLOUD_REASONING_API_KEY` is configured.
 *   * Supports larger local Ollama reasoning model (`COPILOT_REASONING_MODEL`) when installed.
 *   * Seamlessly falls back to `copilotFastModel` + deep-reasoning multi-step verification prompt
 *     when larger local model is not pulled or cloud key is unset/unreachable.
 * - While CatVTON renders, `OllamaModelClient` refuses to load the model and `fallbackText` is returned.
 */
export class AdaptiveModelRouter {
  private readonly config: McpCopilotConfig;
  private readonly ollamaClient: OllamaModelClient;
  private readonly fetchFn: typeof fetch;
  private readonly installedModelsCacheTtlMs: number;
  private cachedModels: { models: string[]; fetchedAtMs: number } | null = null;

  constructor(options: AdaptiveModelRouterOptions) {
    this.config = options.config;
    this.ollamaClient = options.ollamaClient;
    this.fetchFn = options.fetchImpl ?? ((...args) => fetch(...args));
    this.installedModelsCacheTtlMs = Math.max(
      0,
      options.installedModelsCacheTtlMs ?? OLLAMA_INSTALLED_MODELS_CACHE_TTL_MS,
    );
  }

  public clearInstalledModelsCache(): void {
    this.cachedModels = null;
  }

  public getFastModelName(): string {
    const configured = (this.config.copilotFastModel ?? '').trim();
    if (configured && !isThinkingOnlyChatModel(configured)) {
      return configured;
    }
    return this.ollamaClient.getChatModel() || DEFAULT_OLLAMA_MAIN_MODEL;
  }

  public getReasoningProvider(): CopilotReasoningProvider {
    return this.config.copilotReasoningProvider ?? 'ollama_local';
  }

  public async getInstalledOllamaModels(forceRefresh = false): Promise<string[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedModels &&
      now - this.cachedModels.fetchedAtMs <= this.installedModelsCacheTtlMs
    ) {
      return this.cachedModels.models;
    }
    if (!this.ollamaClient.isLiveAvailable()) {
      return [];
    }
    try {
      const health = await this.ollamaClient.checkHealth();
      if (!health.reachable) {
        return [];
      }
      const models = Array.isArray(health.models) ? [...health.models] : [];
      this.cachedModels = { models, fetchedAtMs: Date.now() };
      return models;
    } catch {
      return [];
    }
  }

  public resolveInstalledReasoningModel(installedModels: readonly string[]): string | null {
    const target = (this.config.copilotReasoningModel ?? '').trim();
    if (!target || isThinkingOnlyChatModel(target)) {
      return null;
    }
    const exact = installedModels.find((m) => modelMatchesTag(m, target));
    return exact ? exact.trim() : null;
  }

  public async generate(
    input: AdaptiveRouterGenerateInput,
  ): Promise<AdaptiveRouterGenerateResult> {
    const { evaluation } = input;
    const effectiveNumPredict =
      input.numPredict ??
      (evaluation.routingTier === ChatModelRoutingTier.TIER_2_REASONING
        ? evaluation.recommendedNumPredict
        : this.config.ollamaChatNumPredict ?? evaluation.recommendedNumPredict);
    const effectiveTemp =
      input.temperature ??
      (evaluation.routingTier === ChatModelRoutingTier.TIER_2_REASONING ? 0.12 : 0.15);

    const preparedMessages =
      evaluation.routingTier === ChatModelRoutingTier.TIER_2_REASONING &&
      evaluation.useDeepVerification
        ? injectDeepReasoningInstruction(input.messages)
        : [...input.messages];

    // -------------------------------------------------------------------------
    // TIER 2 Optional Cloud PII-Masked + Layer-5 WAC/COGS-Redacted Adapter
    // -------------------------------------------------------------------------
    const reasoningProvider = this.getReasoningProvider();
    const cloudApiKey = (this.config.copilotCloudReasoningApiKey ?? '').trim();

    if (
      evaluation.routingTier === ChatModelRoutingTier.TIER_2_REASONING &&
      cloudApiKey.length > 0 &&
      (reasoningProvider === 'cloud_openai_compatible' ||
        reasoningProvider === 'cloud_gemini')
    ) {
      const cloudResult = await this.tryCloudReasoningCall({
        provider: reasoningProvider,
        apiKey: cloudApiKey,
        messages: preparedMessages,
        temperature: effectiveTemp,
        numPredict: effectiveNumPredict,
        timeoutMs: input.timeoutMs ?? DEFAULT_CLOUD_REASONING_TIMEOUT_MS,
      });

      if (cloudResult) {
        if (input.onDelta && cloudResult.content) {
          try {
            await input.onDelta(cloudResult.content, cloudResult.content);
          } catch {
            // Non-fatal stream hook error
          }
        }
        return cloudResult;
      }
      // Cloud failed -> seamlessly fall back to local Ollama Tier 2 deep-reasoning below!
    }

    // -------------------------------------------------------------------------
    // Local Ollama Execution (Tier 1 Fast OR Tier 2 Local Reasoning / Deep Fallback)
    // -------------------------------------------------------------------------
    if (!this.ollamaClient.isLiveAvailable()) {
      return this.buildRuleFallbackResult(input.fallbackText, evaluation.routingTier);
    }

    const health = await this.ollamaClient.checkHealth();
    if (!health.reachable) {
      return this.buildRuleFallbackResult(input.fallbackText, evaluation.routingTier);
    }

    const installedModels = Array.isArray(health.models) ? health.models : [];
    this.cachedModels = { models: [...installedModels], fetchedAtMs: Date.now() };

    let targetModel = this.ollamaClient.getChatModel() || this.getFastModelName();
    let deepReasoningFallback = false;

    if (evaluation.routingTier === ChatModelRoutingTier.TIER_2_REASONING) {
      const installedReasoning = this.resolveInstalledReasoningModel(installedModels);
      if (installedReasoning) {
        targetModel = installedReasoning;
        deepReasoningFallback = false;
      } else {
        // Larger local model not installed -> seamlessly use fast model with deep-reasoning prompt
        targetModel = this.ollamaClient.getChatModel() || this.getFastModelName();
        deepReasoningFallback = true;
      }
    }

    const runNonStreaming = async (): Promise<AdaptiveRouterGenerateResult> => {
      const chatRes = await this.ollamaClient.chat({
        model: targetModel,
        messages: preparedMessages,
        think: false,
        temperature: effectiveTemp,
        numPredict: effectiveNumPredict,
        timeoutMs: input.timeoutMs,
        allowFallback: true,
        fallbackText: input.fallbackText,
      });

      const cleaned = stripUntaggedReasoningPreamble(
        stripThinkingBlocks(chatRes.content),
      ).trim();

      if (!chatRes.usedFallback && cleaned) {
        return {
          content: cleaned,
          modelUsed: chatRes.model || targetModel,
          providerUsed: 'ollama_local',
          routingTier: evaluation.routingTier,
          usedFallback: false,
          deepReasoningFallback,
          cloudSanitized: false,
          promptEvalCount: chatRes.promptEvalCount,
          evalCount: chatRes.evalCount,
          totalDurationMs: Number(chatRes.totalDurationMs.toFixed(2)),
          tokensPerSec: chatRes.tokensPerSec,
        };
      }

      return this.buildRuleFallbackResult(input.fallbackText, evaluation.routingTier);
    };

    if (!input.onDelta) {
      return runNonStreaming();
    }

    const batchMs = Math.max(10, input.streamBatchMs ?? 70);
    const sanitizeStream =
      input.sanitizeStreamText ??
      ((raw: string, _isFinal: boolean) =>
        maskPii(stripUntaggedReasoningPreamble(stripThinkingBlocks(raw))));

    try {
      let rawAccumulated = '';
      let lastEmitted = '';
      let lastFlushAt = 0;
      let streamModel = targetModel;
      let streamPromptEval = 0;
      let streamEval = 0;
      let streamDurationMs = 0;
      let streamTps = 0;

      for await (const chunk of this.ollamaClient.chatStream({
        model: targetModel,
        messages: preparedMessages,
        think: false,
        temperature: effectiveTemp,
        numPredict: effectiveNumPredict,
        timeoutMs: input.timeoutMs,
      })) {
        if (chunk.delta) {
          rawAccumulated += chunk.delta;
        }
        if (chunk.model) {
          streamModel = chunk.model;
        }
        if (chunk.done) {
          streamPromptEval = chunk.promptEvalCount ?? streamPromptEval;
          streamEval = chunk.evalCount ?? streamEval;
          streamDurationMs = chunk.totalDurationMs ?? streamDurationMs;
          streamTps = chunk.tokensPerSec ?? streamTps;
        }

        const now = Date.now();
        const shouldFlush = chunk.done || now - lastFlushAt >= batchMs;
        if (shouldFlush && rawAccumulated) {
          const clean = sanitizeStream(rawAccumulated, Boolean(chunk.done));
          if (clean && clean !== lastEmitted) {
            const delta = clean.startsWith(lastEmitted)
              ? clean.slice(lastEmitted.length)
              : clean;
            if (delta) {
              lastEmitted = clean;
              lastFlushAt = now;
              try {
                await input.onDelta(delta, clean);
              } catch {
                // Ignore stream sink errors
              }
            }
          }
        }
      }

      const finalClean = sanitizeStream(rawAccumulated, true).trim();
      if (finalClean && !streamModel.endsWith(':rule-fallback')) {
        if (finalClean !== lastEmitted) {
          const tailDelta = finalClean.startsWith(lastEmitted)
            ? finalClean.slice(lastEmitted.length)
            : finalClean;
          if (tailDelta) {
            try {
              await input.onDelta(tailDelta, finalClean);
            } catch {
              // Ignore stream sink errors
            }
          }
        }
        return {
          content: finalClean,
          modelUsed: streamModel,
          providerUsed: 'ollama_local',
          routingTier: evaluation.routingTier,
          usedFallback: false,
          deepReasoningFallback,
          cloudSanitized: false,
          promptEvalCount: streamPromptEval,
          evalCount: streamEval,
          totalDurationMs: Number(streamDurationMs.toFixed(2)),
          tokensPerSec: streamTps,
        };
      }
    } catch {
      // Fall through to non-streaming fallback
    }

    return runNonStreaming();
  }

  private async tryCloudReasoningCall(params: {
    provider: 'cloud_openai_compatible' | 'cloud_gemini';
    apiKey: string;
    messages: readonly OllamaChatMessage[];
    temperature: number;
    numPredict: number;
    timeoutMs: number;
  }): Promise<AdaptiveRouterGenerateResult | null> {
    // MANDATORY Layer-5 (0 WAC/COGS) + PII masking BEFORE every outbound Cloud HTTP call!
    const sanitized = sanitizeOutboundCloudPayload(params.messages);
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(2_000, params.timeoutMs),
    );

    try {
      if (params.provider === 'cloud_openai_compatible') {
        const baseUrl =
          (this.config.copilotCloudReasoningBaseUrl ?? '').trim().replace(/\/+$/, '') ||
          'https://api.openai.com/v1';
        const model =
          (this.config.copilotReasoningModel ?? '').trim() || 'gpt-4o-mini';

        const res = await this.fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${params.apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: sanitized.messages.map((m) => ({
              role: m.role === 'tool' ? 'user' : m.role,
              content: m.content,
            })),
            temperature: params.temperature,
            max_tokens: params.numPredict,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          return null;
        }

        const json = (await res.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const rawText = json.choices?.[0]?.message?.content ?? '';
        const cleaned = stripUntaggedReasoningPreamble(
          stripThinkingBlocks(rawText),
        ).trim();
        if (!cleaned) {
          return null;
        }
        const totalDurationMs = Math.max(1, Date.now() - startedAt);
        const promptEvalCount = Number(json.usage?.prompt_tokens ?? 0);
        const evalCount = Number(json.usage?.completion_tokens ?? 0);
        return {
          content: cleaned,
          modelUsed: json.model || model,
          providerUsed: 'cloud_openai_compatible',
          routingTier: ChatModelRoutingTier.TIER_2_REASONING,
          usedFallback: false,
          deepReasoningFallback: false,
          cloudSanitized: true,
          promptEvalCount,
          evalCount,
          totalDurationMs,
          tokensPerSec:
            evalCount > 0 ? Number(((evalCount / totalDurationMs) * 1000).toFixed(2)) : 0,
        };
      }

      // cloud_gemini adapter
      const baseUrl =
        (this.config.copilotCloudReasoningBaseUrl ?? '').trim().replace(/\/+$/, '') ||
        'https://generativelanguage.googleapis.com/v1beta';
      const model =
        (this.config.copilotReasoningModel ?? '').trim() || 'gemini-2.5-flash';

      const systemTexts = sanitized.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .filter(Boolean);
      const nonSystemContents = sanitized.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        }));

      const geminiBody: Record<string, unknown> = {
        contents:
          nonSystemContents.length > 0
            ? nonSystemContents
            : [{ role: 'user', parts: [{ text: '' }] }],
        generationConfig: {
          temperature: params.temperature,
          maxOutputTokens: params.numPredict,
        },
      };
      if (systemTexts.length > 0) {
        geminiBody.systemInstruction = {
          parts: [{ text: systemTexts.join('\n\n') }],
        };
      }

      const res = await this.fetchFn(
        `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-goog-api-key': params.apiKey,
          },
          body: JSON.stringify(geminiBody),
          signal: controller.signal,
        },
      );

      if (!res.ok) {
        return null;
      }

      const json = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
        };
      };
      const rawText = (json.candidates?.[0]?.content?.parts ?? [])
        .map((p) => p.text ?? '')
        .join('')
        .trim();
      const cleaned = stripUntaggedReasoningPreamble(
        stripThinkingBlocks(rawText),
      ).trim();
      if (!cleaned) {
        return null;
      }

      const totalDurationMs = Math.max(1, Date.now() - startedAt);
      const promptEvalCount = Number(json.usageMetadata?.promptTokenCount ?? 0);
      const evalCount = Number(json.usageMetadata?.candidatesTokenCount ?? 0);
      return {
        content: cleaned,
        modelUsed: model,
        providerUsed: 'cloud_gemini',
        routingTier: ChatModelRoutingTier.TIER_2_REASONING,
        usedFallback: false,
        deepReasoningFallback: false,
        cloudSanitized: true,
        promptEvalCount,
        evalCount,
        totalDurationMs,
        tokensPerSec:
          evalCount > 0 ? Number(((evalCount / totalDurationMs) * 1000).toFixed(2)) : 0,
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private buildRuleFallbackResult(
    fallbackText: string,
    routingTier: ChatModelRoutingTier,
  ): AdaptiveRouterGenerateResult {
    return {
      content: fallbackText,
      modelUsed: 'rule-based-mcp-orchestrator',
      providerUsed: 'rule_fallback',
      routingTier,
      usedFallback: true,
      deepReasoningFallback:
        routingTier === ChatModelRoutingTier.TIER_2_REASONING,
      cloudSanitized: false,
      promptEvalCount: 0,
      evalCount: 0,
      totalDurationMs: 0,
      tokensPerSec: 0,
    };
  }
}
