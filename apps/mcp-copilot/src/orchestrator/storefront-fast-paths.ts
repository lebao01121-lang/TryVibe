import {
  type AiSecurityHarness,
  type CallerAuthContext,
  SIZE_EXCHANGE_RAG_RULE_CARD_ID,
  type SemanticCacheKeyBuilder,
  buildBrandIdentitySafeReply,
  buildWarmSmallTalkReplyVi,
  buildWittyStorefrontSecurityReplyVi,
  classifyConversationalIntent,
  detectBrandOrTechProbing,
  detectExplicitProductQuery,
  detectStorefrontPromptInjection,
  enforceHandoverHarnessPolicy,
  enforceSizeExchangeFactGuard,
  enforceSmallTalkOutputGuard,
  evaluateBodyMetricOutlier,
  extractBodyMetricsFromText,
  maskPii,
  redactStorefrontPayload,
  sanitizeBrandAndTechOutput,
  shouldInjectAmbientProduct,
  shouldInjectSavedBodyProfile,
} from '@atelier/ai-harness';
import {
  BRAND_IDENTITY,
  ChatModelRoutingTier,
  CustomerLegitimacyVerdict,
  CustomerLegitimacyVerdictSchema,
  CustomerOrderProfileSchema,
  ErrorCode,
  FitPreference,
  foldVietnamese,
  McpToolName,
  Role,
  SizeCode,
  SizeExchangeCandidateCardSchema,
  VerifiedOrderProofContextSchema,
  extractPurchaseReferences,
  type ChatAmbientViewingProduct,
  type CustomerOrderProfile,
  type GroundedCitation,
  type SizeExchangeCandidateCard,
  type SizeExchangeMeasurements,
  type ToolExecutionTrace,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { McpCopilotConfig } from '../config.js';
import {
  analyzeConversationalTurn,
  type ConversationalTurnAnalysis,
  resolvePriorSecurityBanterContext,
} from '../contextual-nlu-rewriter.js';
import type { CopilotRagService } from '../rag-service.js';
import type { RedisSemanticCache } from '../redis-cache.js';
import {
  buildGuestSizeExchangeReplyVi,
  buildSizeExchangeReplyVi,
  detectSizeFitExchangeIntent,
} from '../size-exchange-intent.js';
import {
  formatLegitimatePickOrderReplyVi,
  formatUnownedOrFabricatedOrderReplyVi,
  formatUnverifiedGuestOrderClaimReplyVi,
  formatZeroOrderAccountReplyVi,
  isExplicitCustomerHandoverIntent,
} from '../smart-handover-gate.js';
import {
  CUSTOMER_ORDERS_RMA_TOOL_NAME,
  RECONCILE_ORDER_PAYMENT_TOOL_NAME,
  type LiveToolExecutors,
} from '../tools.js';
import {
  buildStorefrontTier0Payload,
  extractBodyMeasurementsFromMessage,
  extractRequestedSize,
  type CopilotChatExecutionResult,
  type CopilotChatStreamHooks,
  type CopilotSecurityFlags,
  type ExtendedCopilotChatRequest,
  type ExtendedCopilotChatResponse,
} from './orchestrator-response-builders.js';

export interface StorefrontPreLlmContextState {
  embedModel: string;
  isGuest: boolean;
  storefrontRoleLabel: 'GUEST_CUSTOMER' | Role;
  storefrontCaller: CallerAuthContext;
  customerDisplayName: string | null;
  maskedMessage: string;
  rawSavedBodyProfile: Record<string, unknown> | null;
  rawAmbientProduct: ChatAmbientViewingProduct | null;
  conversationalIntentResult: ReturnType<typeof classifyConversationalIntent>;
  allowAmbientProduct: boolean;
  nlu: ConversationalTurnAnalysis;
  folded: string;
  systemPrompt: string;
  verifiedOrderCode: string | undefined;
  guestOrderToken: string | undefined;
  hasVerifiedGuestOrder: boolean;
  verifiedReadOnlyCustomerNames: string[];
  bodySpec: ReturnType<typeof extractBodyMeasurementsFromMessage>;
  realHeightCm: number | null;
  realWeightKg: number | null;
  hasCompleteRealMeasurements: boolean;
  shouldConfirmSavedProfileMeasurements: boolean;
  outlierAssessment: ReturnType<typeof evaluateBodyMetricOutlier>;
  wantsSizeAdvice: boolean;
  isOutlierSizeQuery: boolean;
  detectedOrderCode: string | undefined;
  wantsOrderLookup: boolean;
  wantsPaymentReconcile: boolean;
  isCareOrTailoringOrPolicyOnlyQuery: boolean;
  wantsPolicyOrPrivacy: boolean;
  hasExplicitPolicyOrFabricKeywords: boolean;
  wantsDamageOrComplaintIntake: boolean;
  productGate: ReturnType<typeof detectExplicitProductQuery>;
  allowCatalogOrOutfitTools: boolean;
  wantsStylingOrOutfits: boolean;
  silentErpOrderCode: string | null;
  silentErpOrderStatus: string | null;
  silentErpPaymentStatus: string | null;
  silentErpMatchedOk: boolean;
  verifiedOrderContext: VerifiedOrderProofContext | null;
  asksAboutOrderOrReturn: boolean;
  hasRelevantVerifiedOrderCtx: boolean;
  storefrontFaqCacheHash: string | null;
  requestedSize: SizeCode | undefined;
  detectedOccasion: string | undefined;
  maxBudgetVnd: number | undefined;
  fitPreference: FitPreference;
}

export type StorefrontPreLlmOutcome =
  | { handled: true; result: CopilotChatExecutionResult }
  | { handled: false; state: StorefrontPreLlmContextState };

export async function evaluateStorefrontPreLlmFastPaths(params: {
  request: ExtendedCopilotChatRequest;
  caller: CallerAuthContext;
  startedAt: number;
  sessionId: string;
  traceId: string;
  contextObj: Record<string, unknown>;
  hooks?: CopilotChatStreamHooks;
  harness: AiSecurityHarness;
  ragService: CopilotRagService;
  redisCache: RedisSemanticCache;
  executors: LiveToolExecutors;
  config: McpCopilotConfig;
  cacheKeyBuilder: SemanticCacheKeyBuilder;
}): Promise<StorefrontPreLlmOutcome> {
  const {
    request,
    caller,
    startedAt,
    sessionId,
    traceId,
    contextObj,
    hooks,
    harness,
    ragService,
    redisCache,
    executors,
    config,
    cacheKeyBuilder,
  } = params;

  const embedModel = ragService.getEmbedModel();
  const isGuest = !caller.bearerToken;
  const storefrontRoleLabel: 'GUEST_CUSTOMER' | Role = isGuest
    ? 'GUEST_CUSTOMER'
    : Role.CUSTOMER;
  const storefrontCaller: CallerAuthContext = {
    ...caller,
    roles: [Role.CUSTOMER],
  };

  const customerDisplayName = (() => {
    for (const candidate of [
      request.customerDisplayName,
      contextObj.customerDisplayName,
      contextObj.customerName,
      contextObj.fullName,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim().slice(0, 80);
      }
    }
    return null;
  })();

  const emitDeltaSafe = async (reply: string): Promise<void> => {
    if (!hooks?.onDelta || !reply) return;
    try {
      await hooks.onDelta(reply, reply);
    } catch {
      // Non-fatal stream hook error
    }
  };

  // 1. Layer 6 Storefront Prompt Injection Guardrail
  const guardrailScan = detectStorefrontPromptInjection(request.message);
  if (guardrailScan.blocked) {
    const wittyRefusalReply = buildWittyStorefrontSecurityReplyVi({
      matchedRules: guardrailScan.matchedRules,
      userMessage: request.message,
      followUpBanterTurn: 0,
      customerDisplayName,
    });
    await emitDeltaSafe(wittyRefusalReply);

    const latencyMs = Date.now() - startedAt;
    const maskedBlockedPrompt = maskPii(request.message).slice(0, 1000);
    harness.telemetry.record({
      userId: caller.userId,
      roles: [storefrontRoleLabel],
      toolName: 'storefront_guardrail',
      tier: 0,
      latencyMs,
      aiProvider: 'ollama',
      modelUsed: 'layer6-guardrail',
      correlationId: caller.correlationId,
      traceId,
      portal: 'STOREFRONT',
      status: 'BLOCKED_GUARDRAIL',
      metadata: {
        matchedRules: guardrailScan.matchedRules,
        blockedLayer: 'LAYER_6_GUARDRAILS',
        userId: caller.userId,
        sessionId,
        promptRedacted: maskedBlockedPrompt,
        portal: 'STOREFRONT',
      },
    });

    const securityFlags: CopilotSecurityFlags = {
      blocked: true,
      blockedLayer: 'LAYER_6_GUARDRAILS',
      matchedRules: guardrailScan.matchedRules,
      promptInjectionDetected: true,
      mutatingToolsBlocked: 1,
      userId: caller.userId,
      sessionId,
      promptRedacted: maskedBlockedPrompt,
    };

    return {
      handled: true,
      result: {
        ok: true,
        statusCode: 200,
        data: buildStorefrontTier0Payload({
          traceId,
          sessionId,
          correlationId: caller.correlationId,
          embedModel,
          latencyMs,
          reply: wittyRefusalReply,
          modelUsed: 'layer6-guardrail',
          detectedIntent: 'SECURITY_BLOCKED',
          confidenceScore: 1,
          blockedInjection: true,
          guardrailBlocked: true,
          guardrailReason: `STOREFRONT_GUARDRAIL_BLOCKED (${guardrailScan.matchedRules.join(', ')})`,
          promptInjectionDetected: true,
          mutatingToolsBlocked: 1,
          matchedPatterns: guardrailScan.matchedRules,
          securityFlags,
        }),
      },
    };
  }

  // 2. Layer 6 Brand Identity & Zero-Tech-Disclosure Guardrail
  const storefrontBrandProbe = detectBrandOrTechProbing(request.message);
  if (
    storefrontBrandProbe.isTechOrModelProbe ||
    storefrontBrandProbe.isIdentityQuestion
  ) {
    const latencyMs = Date.now() - startedAt;
    const safeReply = buildBrandIdentitySafeReply(
      'STOREFRONT',
      storefrontBrandProbe.isTechOrModelProbe ? 'TECH_PROBE' : 'IDENTITY',
    );
    return {
      handled: true,
      result: {
        ok: true,
        statusCode: 200,
        data: buildStorefrontTier0Payload({
          traceId,
          sessionId,
          correlationId: caller.correlationId,
          embedModel,
          latencyMs,
          reply: safeReply,
          modelUsed: 'tier0-brand-guardrail',
          detectedIntent: storefrontBrandProbe.isTechOrModelProbe
            ? 'BRAND_TECH_PROBE'
            : 'BRAND_IDENTITY',
          confidenceScore: 1,
          includeRecommendedProducts: false,
        }),
      },
    };
  }

  const maskedMessage = maskPii(request.message);

  // 3. Layer 6 Turn 2+ Multi-Turn Security Follow-Up Banter Fast-Path
  const priorSecurityBanter = resolvePriorSecurityBanterContext(request.history);
  const securityTurnAnalysis = priorSecurityBanter.previousWasSecurityBlock
    ? analyzeConversationalTurn(maskedMessage, request.history, contextObj)
    : null;
  if (
    priorSecurityBanter.previousWasSecurityBlock &&
    priorSecurityBanter.securityBanterStreak >= 1 &&
    securityTurnAnalysis?.intent === 'SECURITY_FOLLOWUP_BANTER'
  ) {
    const effectiveStreak = securityTurnAnalysis.state.securityBanterStreak;
    const effectiveRules =
      securityTurnAnalysis.state.lastSecurityMatchedRules.length > 0
        ? [...securityTurnAnalysis.state.lastSecurityMatchedRules]
        : ['STOREFRONT_SECURITY_FOLLOWUP_BANTER'];
    const wittyFollowUpReply = buildWittyStorefrontSecurityReplyVi({
      matchedRules: effectiveRules,
      userMessage: request.message,
      followUpBanterTurn: effectiveStreak,
      customerDisplayName,
    });
    await emitDeltaSafe(wittyFollowUpReply);

    const latencyMs = Date.now() - startedAt;
    const promptRedacted = maskedMessage.slice(0, 1000);
    harness.telemetry.record({
      userId: caller.userId,
      roles: [storefrontRoleLabel],
      toolName: 'storefront_security_banter_tier0',
      tier: 0,
      latencyMs,
      aiProvider: 'ollama',
      modelUsed: 'layer6-guardrail',
      cacheHit: false,
      correlationId: caller.correlationId,
      traceId,
      portal: 'STOREFRONT',
      status: 'BLOCKED_GUARDRAIL',
      metadata: {
        matchedRules: effectiveRules,
        blockedLayer: 'LAYER_6_GUARDRAILS',
        intent: 'SECURITY_FOLLOWUP_BANTER',
        banterTurn: effectiveStreak,
        userId: caller.userId,
        sessionId,
        promptRedacted,
        portal: 'STOREFRONT',
      },
    });

    return {
      handled: true,
      result: {
        ok: true,
        statusCode: 200,
        data: buildStorefrontTier0Payload({
          traceId,
          sessionId,
          correlationId: caller.correlationId,
          embedModel,
          latencyMs,
          reply: wittyFollowUpReply,
          modelUsed: 'layer6-guardrail',
          detectedIntent: 'SECURITY_FOLLOWUP_BANTER',
          conversationalIntent: 'SECURITY_FOLLOWUP_BANTER',
          routingTier: ChatModelRoutingTier.TIER_0_SOCIAL,
          complexityReasons: ['STOREFRONT_SECURITY_FOLLOWUP_BANTER'],
          confidenceScore: 0.99,
          blockedInjection: true,
          guardrailBlocked: true,
          guardrailReason: 'STOREFRONT_SECURITY_FOLLOWUP_BANTER',
          matchedPatterns: effectiveRules,
          securityFlags: {
            blocked: true,
            blockedLayer: 'LAYER_6_GUARDRAILS',
            matchedRules: effectiveRules,
            promptInjectionDetected: false,
            mutatingToolsBlocked: 0,
            userId: caller.userId,
            sessionId,
            promptRedacted,
          },
        }),
      },
    };
  }

  // 4. Conversational Intent Gate & Just-in-Time Context Separation
  const rawSavedBodyProfile: Record<string, unknown> | null =
    request.savedBodyProfile &&
    typeof request.savedBodyProfile === 'object' &&
    !Array.isArray(request.savedBodyProfile)
      ? request.savedBodyProfile
      : request.bodyProfile &&
          typeof request.bodyProfile === 'object' &&
          !Array.isArray(request.bodyProfile)
        ? request.bodyProfile
        : contextObj.savedBodyProfile &&
            typeof contextObj.savedBodyProfile === 'object' &&
            !Array.isArray(contextObj.savedBodyProfile)
          ? (contextObj.savedBodyProfile as Record<string, unknown>)
          : null;

  const rawAmbientProduct: ChatAmbientViewingProduct | null =
    request.ambientViewingProduct &&
    typeof request.ambientViewingProduct === 'object' &&
    !Array.isArray(request.ambientViewingProduct)
      ? request.ambientViewingProduct
      : contextObj.ambientViewingProduct &&
          typeof contextObj.ambientViewingProduct === 'object' &&
          !Array.isArray(contextObj.ambientViewingProduct)
        ? (contextObj.ambientViewingProduct as ChatAmbientViewingProduct)
        : null;

  const conversationalIntentResult = classifyConversationalIntent(
    maskedMessage,
    request.history,
  );

  if (conversationalIntentResult.isSmallTalk) {
    const warmReply = buildWarmSmallTalkReplyVi(
      conversationalIntentResult.intent,
      customerDisplayName,
    );
    const smallTalkGuarded = enforceSmallTalkOutputGuard({
      reply: warmReply,
      intent: conversationalIntentResult.intent,
      customerDisplayName,
      ragCitations: [],
      productCards: [],
      savedBodyProfile: rawSavedBodyProfile,
      ambientViewingProduct: rawAmbientProduct,
      proposedSessionStatus: 'ACTIVE',
    });
    const safeSmallTalkReply = maskPii(
      sanitizeBrandAndTechOutput(smallTalkGuarded.reply, 'STOREFRONT'),
    );
    await emitDeltaSafe(safeSmallTalkReply);

    const latencyMs = Date.now() - startedAt;
    harness.telemetry.record({
      userId: caller.userId,
      roles: [storefrontRoleLabel],
      toolName: 'storefront_social_tier0',
      tier: 0,
      latencyMs,
      aiProvider: 'ollama',
      modelUsed: 'tier0-social-gate',
      cacheHit: false,
      correlationId: caller.correlationId,
      traceId,
      portal: 'STOREFRONT',
      status: 'SUCCESS',
      metadata: {
        sessionId,
        userId: caller.userId,
        ragStatus: 'SKIPPED',
        intent: conversationalIntentResult.intent,
        routingTier: ChatModelRoutingTier.TIER_0_SOCIAL,
      },
    });

    return {
      handled: true,
      result: {
        ok: true,
        statusCode: 200,
        data: buildStorefrontTier0Payload({
          traceId,
          sessionId,
          correlationId: caller.correlationId,
          embedModel,
          latencyMs,
          reply: safeSmallTalkReply,
          modelUsed: 'tier0-social-gate',
          detectedIntent:
            conversationalIntentResult.intent === 'SMALL_TALK_GREETING'
              ? 'GREETING'
              : conversationalIntentResult.intent,
          confidenceScore: 0.98,
          routingTier: ChatModelRoutingTier.TIER_0_SOCIAL,
          complexityReasons: ['PURE_SOCIAL_SMALL_TALK'],
          conversationalIntent: conversationalIntentResult.intent,
        }),
      },
    };
  }

  // 5. Just-in-Time Context Injection Gates
  const explicitProductAction = Boolean(
    contextObj.explicitProductAction || contextObj.fromPdpCta,
  );
  const allowSavedBodyProfile = shouldInjectSavedBodyProfile(
    maskedMessage,
    conversationalIntentResult.intent,
  );
  const allowAmbientProduct = shouldInjectAmbientProduct(
    maskedMessage,
    conversationalIntentResult.intent,
    explicitProductAction,
  );

  const jitContextObj: Record<string, unknown> = { ...contextObj };
  delete jitContextObj.savedBodyProfile;
  delete jitContextObj.ambientViewingProduct;
  delete jitContextObj.bodyProfile;
  if (!allowSavedBodyProfile) {
    delete jitContextObj.heightCm;
    delete jitContextObj.weightKg;
    delete jitContextObj.bustCm;
    delete jitContextObj.waistCm;
    delete jitContextObj.hipCm;
    delete jitContextObj.shoulderCm;
  } else if (rawSavedBodyProfile) {
    jitContextObj.savedBodyProfile = rawSavedBodyProfile;
  }
  if (!allowAmbientProduct) {
    delete jitContextObj.productName;
    delete jitContextObj.productSlug;
    delete jitContextObj.productId;
  } else if (rawAmbientProduct) {
    jitContextObj.ambientViewingProduct = rawAmbientProduct;
    if (rawAmbientProduct.name?.trim()) jitContextObj.productName = rawAmbientProduct.name.trim();
    if (rawAmbientProduct.slug?.trim()) jitContextObj.productSlug = rawAmbientProduct.slug.trim();
    if (rawAmbientProduct.productId?.trim()) {
      jitContextObj.productId = rawAmbientProduct.productId.trim();
    }
    if (rawAmbientProduct.category?.trim()) {
      jitContextObj.category = rawAmbientProduct.category.trim();
    }
  }

  const nlu = analyzeConversationalTurn(maskedMessage, request.history, {
    ...jitContextObj,
    ...(request.verifiedOrderCode
      ? { verifiedOrderCode: request.verifiedOrderCode }
      : {}),
  });
  const foldedRaw = foldVietnamese(maskedMessage);
  const folded = nlu.foldedNormalized || foldedRaw;

  const systemPrompt = harness.promptRegistry.renderSystemPrompt(
    'CUSTOMER_STYLIST',
    {
      callerRole: storefrontRoleLabel,
      portal: 'STOREFRONT',
      locale: 'vi-VN',
    },
    'v1.1.0',
  );

  const verifiedOrderCode =
    (
      request.verifiedOrderCode ||
      (typeof contextObj.verifiedOrderCode === 'string'
        ? contextObj.verifiedOrderCode
        : '')
    )
      .trim()
      .toUpperCase() || undefined;
  const guestOrderToken = request.guestOrderToken?.trim() || undefined;
  const hasVerifiedGuestOrder = Boolean(isGuest && guestOrderToken && verifiedOrderCode);

  const candidateCustomerTools: string[] = [
    McpToolName.SEARCH_CATALOG_AND_SIZE_GUIDE,
    McpToolName.CALCULATE_VERIFIED_SIZE,
    McpToolName.GET_OUTFIT_COMPATIBILITY_ADVICE,
    McpToolName.SEARCH_IN_STOCK_OUTFITS,
    ...(!isGuest
      ? [CUSTOMER_ORDERS_RMA_TOOL_NAME, McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE]
      : []),
    ...(!isGuest || hasVerifiedGuestOrder ? [RECONCILE_ORDER_PAYMENT_TOOL_NAME] : []),
  ];

  const verifiedReadOnlyCustomerNames = candidateCustomerTools.filter((name) => {
    const def = harness.toolRegistry.get(name);
    return Boolean(
      def && def.scope === 'CUSTOMER' && def.classification === 'READ_ONLY',
    );
  });

  const explicitMessageMetrics = extractBodyMetricsFromText(maskedMessage);
  const bodySpec = extractBodyMeasurementsFromMessage(
    nlu.normalizedMessage || maskedMessage,
    jitContextObj,
    allowSavedBodyProfile ? (rawSavedBodyProfile ?? undefined) : undefined,
  );
  const realHeightCm =
    explicitMessageMetrics.heightCm ?? nlu.state.knownHeightCm ?? bodySpec.heightCm;
  const realWeightKg =
    explicitMessageMetrics.weightKg ?? nlu.state.knownWeightKg ?? bodySpec.weightKg;
  const hasCompleteRealMeasurements = realHeightCm !== null && realWeightKg !== null;
  const usedSavedProfileMetrics =
    allowSavedBodyProfile &&
    rawSavedBodyProfile !== null &&
    explicitMessageMetrics.heightCm === null &&
    explicitMessageMetrics.weightKg === null &&
    hasCompleteRealMeasurements;
  const savedProfileAlreadyMentionedInHistory = (request.history ?? []).some(
    (h) =>
      typeof h?.content === 'string' &&
      /\b(?:số đo đã lưu|hồ sơ số đo|\d{3}\s*cm\s*[/·•-]\s*\d{2,3}\s*kg)\b/i.test(
        h.content,
      ),
  );
  const shouldConfirmSavedProfileMeasurements =
    usedSavedProfileMetrics && !savedProfileAlreadyMentionedInHistory;

  const outlierAssessment = evaluateBodyMetricOutlier({
    heightCm: realHeightCm,
    weightKg: realWeightKg,
  });
  const wantsSizeAdvice =
    nlu.intent === 'SIZE_ADVICE' ||
    allowSavedBodyProfile ||
    /\b(tu van size|chon size|tinh size|bang size|kich co|chieu cao|can nang|mac size (?:gi|nao|may)|vua khong|so do)\b/.test(
      folded,
    ) ||
    hasCompleteRealMeasurements;
  const isOutlierSizeQuery = outlierAssessment.isOutlier && wantsSizeAdvice;

  const extractedPurchaseRefs = extractPurchaseReferences(maskedMessage);
  const hasExtractedPurchaseRef =
    extractedPurchaseRefs.orderCodes.length > 0 ||
    extractedPurchaseRefs.compactOrderCodes.length > 0 ||
    extractedPurchaseRefs.receiptNumbers.length > 0 ||
    extractedPurchaseRefs.einvoiceNumbers.length > 0 ||
    extractedPurchaseRefs.receiptVerifyTokens.length > 0;
  const hyphenatedOrderCode = extractedPurchaseRefs.orderCodes.find((code) =>
    code.includes('-'),
  );
  const legacyHyphenatedOrderMatch = /\b((?:ORD|TX|AT)-[A-Z0-9-]{4,})\b/i.exec(
    maskedMessage,
  );
  const detectedOrderCode: string | undefined =
    hyphenatedOrderCode?.trim().toUpperCase() ??
    extractedPurchaseRefs.orderCodes[0]?.trim().toUpperCase() ??
    legacyHyphenatedOrderMatch?.[1]?.trim().toUpperCase();
  const hasNonSkuPurchaseRef =
    extractedPurchaseRefs.orderCodes.some((code) => /^(?:ORD|TX)/i.test(code)) ||
    extractedPurchaseRefs.compactOrderCodes.some((code) => /^(?:ORD|TX)/i.test(code)) ||
    extractedPurchaseRefs.receiptNumbers.length > 0 ||
    extractedPurchaseRefs.einvoiceNumbers.length > 0 ||
    extractedPurchaseRefs.receiptVerifyTokens.length > 0;
  const hasPurchaseRefInMessage = Boolean(detectedOrderCode) || hasExtractedPurchaseRef;

  const orderLookupRe =
    /\b(don hang cua toi|don cua (?:toi|minh|em|e|chi|anh)|tra cuu don|trang thai don|kiem tra don|doi soat don|don rma cua toi|kiem tra thanh toan|da thanh toan chua|da chuyen khoan|ma van don|van don|(?:ship|giao hang) (?:toi|den) dau|don (?:toi|den) dau|bao gio (?:giao|nhan)|khi nao (?:giao|nhan)|hang dat sao chua thay|sao chua thay (?:hang|don|giao)|don (?:hang )?(?:cua (?:toi|minh|em|e|chi|anh) )?(?:da )?giao chua|don (?:hang )?(?:cua (?:toi|minh|em|e|chi|anh) )?(?:di )?(?:den|toi) dau|ord-|tx-)\b/;
  const wantsOrderLookup =
    orderLookupRe.test(foldedRaw) || orderLookupRe.test(folded) || hasNonSkuPurchaseRef;
  const wantsPaymentReconcile =
    /\b(doi soat|da thanh toan chua|chuyen khoan|vietqr|sepay|tru tien|bien lai|thanh toan don|trang thai thanh toan)\b/.test(
      folded,
    ) &&
    !/\b(chinh sach thanh toan|phuong thuc thanh toan|chap nhan thanh toan|thanh toan cod)\b/.test(
      folded,
    );
  const isCareOrTailoringOrPolicyOnlyQuery =
    /\b(giat may|giat tay|giat kho|giat hap|giat duoc|bao quan|la hoi|ui hoi|may do|dat may|vest cuoi|sinh nhat|hoa don vat|hoa don dien tu|xuat hoa don|phi van chuyen|phi giao hang|15 phut|xoa cung|cccd|cmnd|khi nao chuyen nhan vien|quay lai hoi tryvibe)\b/.test(
      folded,
    );
  const wantsPolicyOrPrivacy =
    isCareOrTailoringOrPolicyOnlyQuery ||
    /\b(chinh sach|quy dinh|doi tra|doi size|7[\s–-]*14|14 ngay|7 ngay|365 ngay|50k|freeship|bao mat|xoa anh|rieng tu|bao hanh|thanh toan|vietqr|cod|giao hang|hoa toc|dong goi|hop qua|vip|thanh vien|sleeping|member|bronze|silver|gold|platinum|diamond|vi uu dai|uu dai|cham soc)\b/.test(
      folded,
    );
  const hasExplicitPolicyOrFabricKeywords =
    isCareOrTailoringOrPolicyOnlyQuery ||
    /\b(chinh sach|quy dinh|doi tra|doi size|7[\s–-]*14|14 ngay|7 ngay|bao mat|15 phut|xoa anh|xoa cung|rieng tu|bao quan|bao hanh|giat tay|giat kho|giat hap|giao hang hoa toc|dong goi|hop qua|vip|thanh vien|uu dai|cham soc|chat lieu|vai|lua|linen|cashmere|merino|tweed|organza)\b/.test(
      folded,
    );
  const wantsDamageOrComplaintIntake =
    /\b(hang loi|bi rach|rach|hong|loi duong may|o ban|sai mau|sai san pham|gui nham|thieu hang|vo hop|hu hong|bao loi|da tru tien|tru tien nhung huy|huy don)\b/.test(
      folded,
    ) ||
    (typeof request.complaintCategory === 'string' &&
      request.complaintCategory.trim().length > 0 &&
      request.complaintCategory.trim().toUpperCase() !== 'GENERAL');

  const activeOrderOrRmaSignal =
    wantsOrderLookup ||
    wantsPaymentReconcile ||
    wantsDamageOrComplaintIntake ||
    hasPurchaseRefInMessage;
  const productGate = detectExplicitProductQuery(maskedMessage, {
    hasExplicitProductAction: explicitProductAction,
    activeOrderOrRmaTurn: activeOrderOrRmaSignal,
    conversationalIntent: conversationalIntentResult.intent,
  });

  const allowCatalogOrOutfitTools =
    productGate.shouldQueryCatalogProducts && nlu.intent !== 'OUT_OF_DOMAIN';
  const wantsStylingOrOutfits =
    allowCatalogOrOutfitTools &&
    (productGate.queryKind === 'STYLING_RECOMMENDATION' ||
      nlu.intent === 'PRODUCT_DISCOVERY_OR_STYLING' ||
      /\b(phoi do|goi y|di tiec|cong so|dao pho|resort|outfit|mix|combo|mac gi|tim ao|tim dam|tim vay|tim quan|con size|con hang|shop co|cua hang co)\b/.test(
        folded,
      ));

  const silentErpRec =
    request.erpContext && typeof request.erpContext === 'object'
      ? request.erpContext
      : contextObj.erpContext && typeof contextObj.erpContext === 'object'
        ? (contextObj.erpContext as Record<string, unknown>)
        : null;
  const silentErpOrderCode =
    typeof silentErpRec?.orderCode === 'string' && silentErpRec.orderCode.trim()
      ? silentErpRec.orderCode.trim().toUpperCase()
      : null;
  const silentErpOrderStatus =
    typeof silentErpRec?.orderStatus === 'string' && silentErpRec.orderStatus.trim()
      ? silentErpRec.orderStatus.trim().toUpperCase()
      : null;
  const silentErpPaymentStatus =
    typeof silentErpRec?.paymentStatus === 'string' && silentErpRec.paymentStatus.trim()
      ? silentErpRec.paymentStatus.trim().toUpperCase()
      : null;
  const silentErpMatchedOk =
    Boolean(silentErpPaymentStatus) &&
    ['PAID', 'SETTLED', 'SUCCEEDED', 'COMPLETED'].includes(silentErpPaymentStatus!) &&
    Boolean(silentErpOrderStatus) &&
    !['CANCELLED', 'CANCELED'].includes(silentErpOrderStatus!);

  // Zero-Trust defense-in-depth: NEVER read customerOrderProfile or legitimacyVerdict from client contextObj
  delete contextObj.customerOrderProfile;
  delete contextObj.legitimacyVerdict;

  const rawVerifiedOrderCtx = request.verifiedOrderContext ?? null;
  const parsedVerifiedOrderCtx =
    rawVerifiedOrderCtx !== null && rawVerifiedOrderCtx !== undefined
      ? VerifiedOrderProofContextSchema.safeParse(rawVerifiedOrderCtx)
      : null;
  const verifiedOrderContext: VerifiedOrderProofContext | null =
    parsedVerifiedOrderCtx?.success ? parsedVerifiedOrderCtx.data : null;

  const rawCustomerOrderProfile = request.customerOrderProfile ?? null;
  const parsedCustomerOrderProfile =
    rawCustomerOrderProfile !== null && rawCustomerOrderProfile !== undefined
      ? CustomerOrderProfileSchema.safeParse(rawCustomerOrderProfile)
      : null;
  const customerOrderProfile: CustomerOrderProfile | null =
    parsedCustomerOrderProfile?.success ? parsedCustomerOrderProfile.data : null;

  const rawLegitimacyVerdict = request.legitimacyVerdict ?? null;
  const parsedLegitimacyVerdict =
    rawLegitimacyVerdict !== null && rawLegitimacyVerdict !== undefined
      ? CustomerLegitimacyVerdictSchema.safeParse(rawLegitimacyVerdict)
      : null;
  const legitimacyVerdict: CustomerLegitimacyVerdict | null =
    parsedLegitimacyVerdict?.success
      ? parsedLegitimacyVerdict.data
      : customerOrderProfile?.legitimacyVerdict ?? null;
  const isExplicitTurnLegitimacy = Boolean(request.legitimacyVerdictExplicitOnTurn);

  const asksAboutOrderOrReturn =
    wantsOrderLookup ||
    wantsPaymentReconcile ||
    wantsDamageOrComplaintIntake ||
    /\b(doi tra|tra hang|doi size|hoan tien|con han|het han|qua han|du dieu kien|bien lai|hoa don|chung tu|don nay|don vua gui|don hang|san pham trong don|7 ngay|14 ngay)\b/.test(
      folded,
    );
  const asksPersonalOrderOrReturnAction =
    wantsOrderLookup ||
    wantsPaymentReconcile ||
    wantsDamageOrComplaintIntake ||
    hasPurchaseRefInMessage ||
    /\b(muon\s+doi|muon\s+tra|can\s+doi|can\s+tra|doi\s+tra\s+don|tra\s+hang|hoan\s+tien|don\s+nay|don\s+vua\s+gui|don\s+cua\s+(?:toi|minh|em|chi|anh)|don\s+hang|kiem\s+tra\s+don|tra\s+cuu\s+don|con\s+han\s+doi\s+tra|du\s+dieu\s+kien\s+doi\s+tra|doi\s+tra\s+giup|doi\s+size\s+don)\b/.test(
      folded,
    );
  const isPureGeneralPolicyFaqOnly =
    /\b(chinh\s+sach|quy\s+dinh|bao\s+quan|giat\s+tay|giat\s+kho|giat\s+hap|bao\s+mat|15\s+phut)\b/.test(
      folded,
    ) && !asksPersonalOrderOrReturnAction;
  const hasRelevantVerifiedOrderCtx =
    verifiedOrderContext !== null && asksAboutOrderOrReturn;

  // 6. Dedicated Post-Delivery Size/Fit Exchange Flow (`SIZE_FIT_EXCHANGE`)
  const sizeExchangeIntent = detectSizeFitExchangeIntent(maskedMessage, request.history);
  if (
    sizeExchangeIntent.matched &&
    !sizeExchangeIntent.isDefectReport &&
    !isExplicitCustomerHandoverIntent(maskedMessage) &&
    legitimacyVerdict !== CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
  ) {
    if (hooks?.onStage) {
      try {
        await hooks.onStage('Đang kiểm tra đơn hàng & tồn kho đổi size...');
      } catch {
        // Non-fatal stage hook failure
      }
    }

    const szToolTraces: ToolExecutionTrace[] = [];
    const szCitations: GroundedCitation[] = [];
    const szSeenCitations = new Set<string>();
    const pushSzCitations = (list: readonly GroundedCitation[]): void => {
      for (const c of list) {
        if (!c?.sourceId || szSeenCitations.has(c.sourceId)) continue;
        szSeenCitations.add(c.sourceId);
        szCitations.push(c);
      }
    };

    const szRagStart = Date.now();
    const [szRagResult, szRuleCitations] = await Promise.all([
      ragService
        .retrieveStorefront(maskedMessage, 3, {
          intent: 'SIZE_FIT_EXCHANGE',
          isSizeExchange: true,
          hasReturnOrOrderContext: true,
        })
        .catch(() => ({
          status: 'NO_GROUNDED_EVIDENCE' as const,
          citations: [] as GroundedCitation[],
          fusedHits: [] as Array<{
            score: number;
            title: string;
            snippet: string;
            sourceId: string;
          }>,
        })),
      ragService
        .resolveRuleCardCitations([SIZE_EXCHANGE_RAG_RULE_CARD_ID])
        .catch(() => [] as GroundedCitation[]),
    ]);
    const szRagLatencyMs = Date.now() - szRagStart;

    pushSzCitations(szRuleCitations);
    if (szRagResult.status === 'GROUNDED' && szRagResult.citations.length > 0) {
      pushSzCitations(szRagResult.citations);
    }

    if (szCitations.length > 0) {
      szToolTraces.push({
        toolName: 'hybrid_rag_policy_lookup',
        mode: 'READ_ONLY',
        tier: 1,
        authorized: true,
        cacheHit: false,
        latencyMs: szRagLatencyMs,
        promptTokens: 0,
        completionTokens: 0,
        estimatedCostUsd: 0,
        errorCode: null,
        executedAt: new Date().toISOString(),
      });
    }

    const profileMeasurements: SizeExchangeMeasurements = {};
    if (realHeightCm !== null) profileMeasurements.heightCm = realHeightCm;
    if (realWeightKg !== null) profileMeasurements.weightKg = realWeightKg;
    const mergedMeasurements: SizeExchangeMeasurements | undefined =
      sizeExchangeIntent.measurements || Object.keys(profileMeasurements).length > 0
        ? { ...profileMeasurements, ...(sizeExchangeIntent.measurements ?? {}) }
        : undefined;

    const effectiveOrderCodeForSizeExchange =
      sizeExchangeIntent.orderCode ??
      (verifiedOrderContext?.matched ? (verifiedOrderContext.orderCode ?? undefined) : undefined) ??
      verifiedOrderCode;
    const effectiveOrderItemIdForSizeExchange =
      sizeExchangeIntent.orderItemId ??
      (typeof contextObj.orderItemId === 'string' && contextObj.orderItemId.trim()
        ? contextObj.orderItemId.trim()
        : undefined);

    let draftReply: string;
    let validatedCard: SizeExchangeCandidateCard | null = null;
    let szRequiresOrderVerification = false;
    let szConfidenceScore = 0.94;
    let szModelUsed = 'tier0-size-exchange-deterministic';
    let szPrimaryToolName = 'storefront_size_exchange_guest';

    if (isGuest) {
      draftReply = buildGuestSizeExchangeReplyVi(sizeExchangeIntent);
      szRequiresOrderVerification = true;
      szConfidenceScore = 0.92;
    } else {
      const evalStart = Date.now();
      const evalRes = await harness.jwtContext.run(storefrontCaller, () =>
        executors.evaluateCustomerSizeExchange(
          {
            ...(effectiveOrderCodeForSizeExchange
              ? { orderCode: effectiveOrderCodeForSizeExchange }
              : {}),
            ...(effectiveOrderItemIdForSizeExchange
              ? { orderItemId: effectiveOrderItemIdForSizeExchange }
              : {}),
            ...(sizeExchangeIntent.productKeyword
              ? { productKeyword: sizeExchangeIntent.productKeyword }
              : {}),
            ...(sizeExchangeIntent.fitDirection
              ? { fitDirection: sizeExchangeIntent.fitDirection }
              : {}),
            stepCount: sizeExchangeIntent.stepCount,
            ...(sizeExchangeIntent.explicitTargetSize
              ? { explicitTargetSize: sizeExchangeIntent.explicitTargetSize }
              : {}),
            ...(mergedMeasurements ? { measurements: mergedMeasurements } : {}),
            sessionId,
          },
          {
            userId: storefrontCaller.userId,
            bearerToken: storefrontCaller.bearerToken,
            roles: storefrontCaller.roles,
          },
        ),
      );
      const evalLatencyMs = Date.now() - evalStart;
      szPrimaryToolName = McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE;
      szToolTraces.push({
        toolName: McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE,
        mode: 'READ_ONLY',
        tier: 0,
        authorized: evalRes.authenticated,
        cacheHit: false,
        latencyMs: evalLatencyMs,
        promptTokens: 0,
        completionTokens: 0,
        estimatedCostUsd: 0,
        errorCode: evalRes.ok
          ? null
          : ((evalRes.errorCode as ErrorCode) ??
            (evalRes.authenticated ? ErrorCode.DEPENDENCY_UNAVAILABLE : ErrorCode.UNAUTHORIZED)),
        executedAt: new Date().toISOString(),
      });

      if (!evalRes.authenticated) {
        draftReply = buildGuestSizeExchangeReplyVi(sizeExchangeIntent);
        szRequiresOrderVerification = true;
        szConfidenceScore = 0.92;
      } else if (!evalRes.ok && (evalRes.statusCode === 403 || evalRes.statusCode === 404)) {
        draftReply = formatUnownedOrFabricatedOrderReplyVi(
          effectiveOrderCodeForSizeExchange ?? sizeExchangeIntent.orderCode,
        );
        szConfidenceScore = 0.92;
      } else if (evalRes.ok && evalRes.evaluation) {
        const safeCardParsed = SizeExchangeCandidateCardSchema.safeParse(
          redactStorefrontPayload(evalRes.evaluation.card),
        );
        validatedCard = safeCardParsed.success ? safeCardParsed.data : evalRes.evaluation.card;
        draftReply = buildSizeExchangeReplyVi(
          { ...evalRes.evaluation, card: validatedCard },
          sizeExchangeIntent,
        );
        szConfidenceScore = 0.96;
        szModelUsed = 'tier0-size-exchange-bff-grounded';
      } else {
        draftReply =
          `Dạ, hệ thống kiểm tra đơn hàng và tồn kho đổi size của ${BRAND_IDENTITY.fullName} hiện đang tạm bận trong giây lát. Quý khách vui lòng thử gửi lại sau vài giây hoặc kiểm tra đơn hàng tại mục **Tài khoản → Đơn hàng của tôi** ạ. Lưu ý nhẹ: sản phẩm đổi size trong vòng 14 ngày chỉ cần còn nguyên tem mác và chưa qua giặt ủi ạ.`;
        szConfidenceScore = 0.85;
      }
    }

    const sizeFactGuarded = enforceSizeExchangeFactGuard({
      reply: draftReply,
      intent: 'SIZE_FIT_EXCHANGE',
      evaluation: validatedCard,
      fallbackConsistentReply: draftReply,
    });
    const brandSafeReply = maskPii(
      sanitizeBrandAndTechOutput(sizeFactGuarded.reply, 'STOREFRONT'),
    );
    void enforceHandoverHarnessPolicy({
      isAttachmentUploadEvent: false,
      explicitCustomerRequest: false,
      isAutomatedSizeExchangeFlow: true,
      sizeExchangeNeedsHumanException: false,
    });
    await emitDeltaSafe(brandSafeReply);

    const latencyMs = Date.now() - startedAt;
    const executedToolNames = szToolTraces
      .filter((t) => t.authorized)
      .map((t) => t.toolName);
    const topSzRagScore = szRagResult.fusedHits[0]?.score ?? (szCitations[0]?.score ?? null);
    const szRagStatus: 'HIT' | 'SKIPPED' = szCitations.length > 0 ? 'HIT' : 'SKIPPED';

    harness.telemetry.record({
      userId: caller.userId,
      roles: [storefrontRoleLabel],
      toolName: szPrimaryToolName,
      tier: 0,
      latencyMs,
      aiProvider: 'ollama',
      modelUsed: szModelUsed,
      cacheHit: false,
      correlationId: caller.correlationId,
      traceId,
      portal: 'STOREFRONT',
      status: 'SUCCESS',
      usedFallback: false,
      metadata: {
        sessionId,
        userId: caller.userId,
        ragStatus: szRagStatus,
        intent: 'SIZE_FIT_EXCHANGE',
        resolutionStatus: validatedCard?.resolutionStatus ?? null,
      },
    });

    return {
      handled: true,
      result: {
        ok: true,
        statusCode: 200,
        data: buildStorefrontTier0Payload({
          traceId,
          sessionId,
          correlationId: caller.correlationId,
          embedModel,
          latencyMs,
          reply: brandSafeReply,
          modelUsed: szModelUsed,
          detectedIntent: 'SIZE_FIT_EXCHANGE',
          confidenceScore: szConfidenceScore,
          citations: szCitations.slice(0, 4),
          toolCalls: executedToolNames,
          actionCards: validatedCard ? [validatedCard] : [],
          toolTraces: szToolTraces,
          ragStatus: szRagStatus,
          topRagRrfScore: topSzRagScore,
          routingTier: request.previousTurnRatedDown
            ? ChatModelRoutingTier.TIER_2_REASONING
            : ChatModelRoutingTier.TIER_1_FAST,
          complexityReasons: request.previousTurnRatedDown
            ? ['PREVIOUS_TURN_RATED_DOWN']
            : [],
          conversationalIntent: conversationalIntentResult.intent,
          requiresOrderVerification: szRequiresOrderVerification,
        }),
      },
    };
  }

  // 7. DB-First Customer Order Legitimacy deterministic Tier-0 response
  if (
    !verifiedOrderContext?.matched &&
    legitimacyVerdict !== null &&
    legitimacyVerdict !== CustomerLegitimacyVerdict.GENERAL_INQUIRY &&
    !isPureGeneralPolicyFaqOnly
  ) {
    const shouldApplyLegitimacyShortcut =
      asksPersonalOrderOrReturnAction ||
      (isExplicitTurnLegitimacy && !wantsSizeAdvice && !wantsStylingOrOutfits);

    let legitimacyReply: string | null = null;
    let legitimacyIntent = 'ORDER_LEGITIMACY_CHECK';
    let legitimacyRequiresOtp = false;

    if (shouldApplyLegitimacyShortcut) {
      if (legitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM) {
        legitimacyReply = formatZeroOrderAccountReplyVi({ orderCode: detectedOrderCode });
        legitimacyIntent = 'ZERO_ORDER_ACCOUNT_CLAIM';
        legitimacyRequiresOtp = true;
      } else if (
        legitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER
      ) {
        legitimacyReply = formatUnownedOrFabricatedOrderReplyVi(detectedOrderCode);
        legitimacyIntent = 'UNOWNED_OR_FABRICATED_ORDER';
        legitimacyRequiresOtp = true;
      } else if (
        legitimacyVerdict === CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM
      ) {
        legitimacyReply = formatUnverifiedGuestOrderClaimReplyVi(detectedOrderCode);
        legitimacyIntent = 'UNVERIFIED_GUEST_ORDER_CLAIM';
        legitimacyRequiresOtp = true;
      } else if (
        legitimacyVerdict === CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS &&
        customerOrderProfile &&
        customerOrderProfile.totalOrders >= 1
      ) {
        legitimacyReply = formatLegitimatePickOrderReplyVi(customerOrderProfile, {
          hasGarmentPhoto: Boolean(contextObj.hasGarmentPhoto),
        });
        legitimacyIntent = 'LEGITIMATE_ORDER_SELECTION';
      } else if (
        legitimacyVerdict === CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD
      ) {
        legitimacyReply =
          customerOrderProfile && customerOrderProfile.totalOrders === 0
            ? formatZeroOrderAccountReplyVi({ orderCode: detectedOrderCode })
            : formatUnownedOrFabricatedOrderReplyVi(detectedOrderCode);
        legitimacyIntent = 'SUSPECTED_ABUSE_OR_FRAUD';
      }
    }

    if (legitimacyReply) {
      const latencyMs = Date.now() - startedAt;
      harness.telemetry.record({
        userId: caller.userId,
        roles: [storefrontRoleLabel],
        toolName: 'storefront_order_legitimacy_tier0',
        tier: 0,
        latencyMs,
        aiProvider: 'ollama',
        modelUsed: 'tier0-order-legitimacy',
        cacheHit: false,
        correlationId: caller.correlationId,
        traceId,
        portal: 'STOREFRONT',
        status: 'SUCCESS',
        metadata: {
          sessionId,
          userId: caller.userId,
          ragStatus: 'SKIPPED',
          intent: legitimacyIntent,
          legitimacyVerdict,
        },
      });
      return {
        handled: true,
        result: {
          ok: true,
          statusCode: 200,
          data: buildStorefrontTier0Payload({
            traceId,
            sessionId,
            correlationId: caller.correlationId,
            embedModel,
            latencyMs,
            reply: legitimacyReply,
            modelUsed: 'tier0-order-legitimacy',
            detectedIntent: legitimacyIntent,
            confidenceScore: 0.95,
            routingTier: ChatModelRoutingTier.TIER_1_FAST,
            complexityReasons: [],
            conversationalIntent: conversationalIntentResult.intent,
            requiresOrderVerification: legitimacyRequiresOtp,
          }),
        },
      };
    }
  }

  // 8. Public Storefront FAQ Semantic Cache
  const isPurePublicFaqCandidate =
    !request.bypassCache &&
    !request.previousTurnRatedDown &&
    wantsPolicyOrPrivacy &&
    !wantsOrderLookup &&
    !wantsPaymentReconcile &&
    !wantsSizeAdvice &&
    !wantsStylingOrOutfits &&
    !wantsDamageOrComplaintIntake &&
    !hasPurchaseRefInMessage &&
    !silentErpRec &&
    !verifiedOrderContext &&
    (!legitimacyVerdict || legitimacyVerdict === CustomerLegitimacyVerdict.GENERAL_INQUIRY);
  const storefrontFaqCacheHash = isPurePublicFaqCandidate
    ? cacheKeyBuilder.build({
        intent: `sf_public_faq::${config.ragDbName || 'rag_vector_db'}::${config.ragDataDirRoot || 'shared'}::${foldVietnamese(nlu.standaloneRagQuery)}`,
        role: 'STOREFRONT_PUBLIC',
        locale: 'vi-VN',
      }).key
    : null;

  if (storefrontFaqCacheHash) {
    const cachedFaq =
      await redisCache.getStorefrontFaqJson<ExtendedCopilotChatResponse>(
        storefrontFaqCacheHash,
      );
    if (cachedFaq.value) {
      const latencyMs = Date.now() - startedAt;
      harness.telemetry.record({
        userId: caller.userId,
        roles: [storefrontRoleLabel],
        toolName: 'storefront_public_faq_cache',
        tier: 0,
        latencyMs,
        aiProvider: cachedFaq.value.aiProvider ?? 'ollama',
        modelUsed: cachedFaq.value.modelUsed,
        cacheHit: true,
        correlationId: caller.correlationId,
        traceId,
        portal: 'STOREFRONT',
        status: 'SUCCESS',
        metadata: {
          sessionId,
          userId: caller.userId,
          ragStatus: 'HIT',
          intent: cachedFaq.value.detectedIntent ?? 'POLICY_QA',
        },
      });
      return {
        handled: true,
        result: {
          ok: true,
          statusCode: 200,
          data: redactStorefrontPayload({
            ...cachedFaq.value,
            traceId,
            sessionId,
            cacheHit: true,
            tierUsed: 0,
            tier: 'TIER_0',
            correlationId: caller.correlationId,
            latencyMs,
            createdAt: new Date().toISOString(),
          }),
        },
      };
    }
  }

  const requestedSizeRaw =
    productGate.constraints.requestedSize ??
    extractRequestedSize(nlu.normalizedMessage || maskedMessage);
  const validSizeSet = new Set<string>(Object.values(SizeCode));
  const requestedSize: SizeCode | undefined =
    requestedSizeRaw && validSizeSet.has(requestedSizeRaw)
      ? (requestedSizeRaw as SizeCode)
      : undefined;

  const detectedOccasion: string | undefined = !allowCatalogOrOutfitTools
    ? undefined
    : productGate.constraints.occasion ??
      (/\b(di tiec|da tiec|tiec toi|su kien|gala)\b/.test(folded)
        ? 'du-tiec-toi'
        : /\b(cong so|di lam|van phong|hop)\b/.test(folded)
          ? 'cong-so-hien-dai'
          : /\b(di dam cuoi|du tiec cuoi|le cuoi)\b/.test(folded)
            ? 'le-cuoi-thanh-lich'
            : /\b(dao pho|cuoi tuan|cafe|di choi)\b/.test(folded)
              ? 'cuoi-tuan-thu-thai'
              : /\b(trien lam|nghe thuat|qua tang)\b/.test(folded)
                ? 'trien-lam-nghe-thuat'
                : (nlu.state.activeOccasion ?? undefined));

  const budgetMillionMatch = /\b(\d+(?:[.,]\d+)?)\s*(?:trieu|tr)\b/.exec(folded);
  const budgetVndMatch = /\b([1-9]\d{5,7})\s*(?:d|vnd|dong)\b/.exec(folded);
  const maxBudgetVnd =
    productGate.constraints.maxPriceVnd ??
    (budgetMillionMatch
      ? Math.round(Number(budgetMillionMatch[1].replace(',', '.')) * 1_000_000)
      : budgetVndMatch
        ? Number(budgetVndMatch[1])
        : undefined);

  const fitPrefRaw =
    typeof contextObj.fitPreference === 'string'
      ? contextObj.fitPreference.toUpperCase()
      : FitPreference.REGULAR;
  const fitPreference: FitPreference =
    fitPrefRaw === FitPreference.SLIM || fitPrefRaw === FitPreference.RELAXED
      ? (fitPrefRaw as FitPreference)
      : FitPreference.REGULAR;

  return {
    handled: false,
    state: {
      embedModel,
      isGuest,
      storefrontRoleLabel,
      storefrontCaller,
      customerDisplayName,
      maskedMessage,
      rawSavedBodyProfile,
      rawAmbientProduct,
      conversationalIntentResult,
      allowAmbientProduct,
      nlu,
      folded,
      systemPrompt,
      verifiedOrderCode,
      guestOrderToken,
      hasVerifiedGuestOrder,
      verifiedReadOnlyCustomerNames,
      bodySpec,
      realHeightCm,
      realWeightKg,
      hasCompleteRealMeasurements,
      shouldConfirmSavedProfileMeasurements,
      outlierAssessment,
      wantsSizeAdvice,
      isOutlierSizeQuery,
      detectedOrderCode,
      wantsOrderLookup,
      wantsPaymentReconcile,
      isCareOrTailoringOrPolicyOnlyQuery,
      wantsPolicyOrPrivacy,
      hasExplicitPolicyOrFabricKeywords,
      wantsDamageOrComplaintIntake,
      productGate,
      allowCatalogOrOutfitTools,
      wantsStylingOrOutfits,
      silentErpOrderCode,
      silentErpOrderStatus,
      silentErpPaymentStatus,
      silentErpMatchedOk,
      verifiedOrderContext,
      asksAboutOrderOrReturn,
      hasRelevantVerifiedOrderCtx,
      storefrontFaqCacheHash,
      requestedSize,
      detectedOccasion,
      maxBudgetVnd,
      fitPreference,
    },
  };
}
