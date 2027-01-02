import {
  AbuseRestrictionLevel,
  BRAND_IDENTITY,
  ChatAttachmentType,
  ChatChannel,
  ChatComplaintCategory,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatPriorityTier,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionDekStatus,
  ChatSessionStatus,
  CopilotActionCardType,
  CustomerLegitimacyVerdict,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  SizeExchangeCandidateCardSchema,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SmartHandoverTrigger,
  TryOnGarmentCategory,
  TryOnMode,
  asRecord,
  hasControlChars,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerLegitimacyVerdict,
  normalizeCustomerOrderProfile,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeSizeExchangeSessionContext,
  normalizeVerifiedOrderProofContext,
  type AbuseStrikeSnapshot,
  type ChatCompensationResult,
  type ChatFeedbackAnnotationDto,
  type ChatHandoverSummaryCard,
  type ChatMessageDto,
  type ChatReceiptAttachment,
  type ChatSessionDto,
  type CustomerOrderProfile,
  type ErpReceiptCrossCheck,
  type ProductSpuDto,
  type ReceiptOcrExtracted,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type ShowroomAvailabilityResult,
  type SizeExchangeAlternativeColor,
  type SizeExchangeAlternativeSize,
  type SizeExchangeCandidateCard,
  type SizeExchangeSelectableItem,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { ApiFetchResult } from '@/lib/api-client';
import { getPrimaryVariantImage } from '@/lib/catalog-data';
import type { OpenTryOnOptions } from '@/lib/storefront-actions';
import {
  extractOrderConfirmationCardFromRecord,
  extractShowroomAvailabilityFromRecord,
  normalizeOrderConfirmationCard,
  normalizeShowroomAvailabilityResult,
  pickNum,
  pickStr,
  type OrderConfirmationCardData,
} from './storefront-chat-cards';

export { asRecord };

let localChatIdSeq = 0;

function nextLocalChatId(prefix: string): string {
  localChatIdSeq += 1;
  return `${prefix}-${Date.now()}-${localChatIdSeq}`;
}

export interface VerifiedGuestOrderScope {
  guestOrderToken: string;
  orderCode: string;
  maskedEmail: string;
  expiresAt: string;
}

export interface ChatPolicyCitation {
  id: string;
  title: string;
  source?: string;
  excerpt?: string;
}

export interface ChatRecommendedProduct {
  productId: string;
  slug: string;
  name: string;
  thumbnailUrl: string | null;
  priceVnd: number | null;
  recommendedSize?: string | null;
  colorName?: string | null;
  variantId?: string | null;
  categoryHint?: string | null;
}

export interface UiChatMessageMetadata {
  showroomAvailability?: ShowroomAvailabilityResult;
  orderConfirmationCard?: OrderConfirmationCardData;
}

export interface UiChatMessage {
  id: string;
  sessionId?: string;
  seqNo?: number;
  senderType: ChatSenderType;
  senderName?: string | null;
  content: string;
  createdAt: string;
  citations?: ChatPolicyCitation[];
  recommendedProducts?: ChatRecommendedProduct[];
  actionCards?: Array<Record<string, unknown>>;
  sizeExchangeCards?: SizeExchangeCandidateCard[];
  showroomAvailability?: ShowroomAvailabilityResult;
  orderConfirmationCard?: OrderConfirmationCardData;
  metadata?: UiChatMessageMetadata;
  ragStatus?: ChatRagStatus;
  intentDetected?: string | null;
  conversationalIntent?: string | null;
  model?: string | null;
  traceId?: string | null;
  blockedInjection?: boolean;
  feedbackRating?: ChatFeedbackRating | null;
  feedbackReason?: string | null;
  attachments?: ChatReceiptAttachment[];
  requiresOrderVerification?: boolean;
  isWelcome?: boolean;
  isOptimistic?: boolean;
  isStreaming?: boolean;
  isError?: boolean;
}

export interface SendMessageNormalizedResult {
  session: ChatSessionDto | null;
  userMessage: UiChatMessage | null;
  assistantMessage: UiChatMessage | null;
  receiptExtraction?: ReceiptSemanticExtraction | null;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
  receiptVerificationSummary?: ReceiptVerificationSummary | null;
  evidenceClarificationTurns?: number | null;
  receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
  abuseRestrictionLevel?: AbuseRestrictionLevel | null;
  abuseCooldownUntil?: string | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  sizeExchangeContext?: SizeExchangeSessionContext | null;
  customerCanResumeAi?: boolean | null;
  handoverIntentTrigger?: SmartHandoverTrigger | null;
  aiMuted: boolean;
  autoEscalated: boolean;
  requiresOrderVerification: boolean;
  status: ChatSessionStatus | null;
}

export interface UploadAttachmentNormalizedResult {
  session: ChatSessionDto | null;
  message: UiChatMessage | null;
  systemMessage: UiChatMessage | null;
  attachment: ChatReceiptAttachment | null;
  receiptExtraction?: ReceiptSemanticExtraction | null;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
  receiptVerificationSummary?: ReceiptVerificationSummary | null;
  evidenceClarificationTurns?: number | null;
  receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
  abuseRestrictionLevel?: AbuseRestrictionLevel | null;
  abuseCooldownUntil?: string | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  sizeExchangeContext?: SizeExchangeSessionContext | null;
  customerCanResumeAi?: boolean | null;
  handoverIntentTrigger?: SmartHandoverTrigger | null;
  autoEscalated: boolean;
  status: ChatSessionStatus | null;
}

export type ChatAbuseErrorCode =
  | 'CHAT_ABUSE_COOLDOWN_ACTIVE'
  | 'CHAT_ABUSE_SESSION_LOCKED';

export interface ChatAbuseErrorResult {
  isAbuseBlocked: true;
  code: ChatAbuseErrorCode;
  abuseStrikeSnapshot: AbuseStrikeSnapshot;
  message: string;
}

export interface NormalizedSocketChatEvent {
  event?: string;
  sessionId: string | null;
  channel?: ChatChannel;
  status?: ChatSessionStatus;
  aiMuted?: boolean;
  handoverLockedOneWay?: boolean;
  handoverLockReason?: string | null;
  assignedAgentName?: string | null;
  reason?: string | null;
  priorityTier?: ChatPriorityTier | null;
  priorityScore?: number | null;
  slaDueAt?: string | null;
  complaintCategory?: ChatComplaintCategory | null;
  handoverSummary?: ChatHandoverSummaryCard | null;
  compensationResult?: ChatCompensationResult | null;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot?: AbuseStrikeSnapshot | null;
  receiptVerificationSummary?: ReceiptVerificationSummary | null;
  evidenceClarificationTurns?: number | null;
  receiptVerificationOutcome?: ReceiptVerificationOutcome | null;
  abuseRestrictionLevel?: AbuseRestrictionLevel | null;
  abuseCooldownUntil?: string | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  sizeExchangeContext?: SizeExchangeSessionContext | null;
  customerCanResumeAi?: boolean | null;
  handoverIntentTrigger?: SmartHandoverTrigger | null;
  session?: ChatSessionDto | null;
  isTyping?: boolean;
  stageLabel?: string | null;
  streamId?: string | null;
  delta?: string;
  accumulatedText?: string;
  done?: boolean;
  senderType?: ChatSenderType;
  senderName?: string | null;
  messageRaw?: Record<string, unknown> | null;
  attachmentRaw?: Record<string, unknown> | null;
  timestamp: string;
}

export const NEGATIVE_CSAT_REASONS = [
  'Chưa đúng ý tôi',
  'Thiếu thông tin sản phẩm/chính sách',
  'Tư vấn size chưa khớp',
  'Khác',
] as const;

export function getAttachmentTypeLabel(
  _type?: ChatAttachmentType | null,
  imageCategory?: ChatImageProofCategory | null,
): string {
  switch (imageCategory) {
    case ChatImageProofCategory.SENSITIVE_ID_CARD:
      return 'Giấy tờ nhạy cảm (đã che mờ)';
    case ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF:
      return 'Chứng từ mua hàng / Chuyển khoản';
    case ChatImageProofCategory.GARMENT_PHOTO:
      return 'Ảnh sản phẩm thực tế';
    case ChatImageProofCategory.INVALID_OR_UNREADABLE:
      return 'Chưa đúng chứng từ mua hàng';
    default:
      return 'Ảnh đính kèm đang kiểm tra';
  }
}

export function isEvidenceRetakeVerdict(
  verdict: ReceiptForensicsVerdict | null | undefined,
): boolean {
  return (
    verdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR ||
    verdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
    verdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT
  );
}

export function createWelcomeMessage(): UiChatMessage {
  return {
    id: 'stylist-welcome',
    senderType: ChatSenderType.AI_ASSISTANT,
    content: `Xin chào! Tôi là ${BRAND_IDENTITY.aiAssistantName} — trợ lý thời trang của ${BRAND_IDENTITY.fullName}. Tôi có thể gợi ý phối đồ theo dịp mặc, tư vấn kích cỡ hoặc kiểm tra nhanh thiết kế bạn đang quan tâm.`,
    createdAt: '',
    isWelcome: true,
  };
}

function normalizeStatus(raw: unknown): ChatSessionStatus {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ChatSessionStatus.ACTIVE ||
      upper === ChatSessionStatus.WAITING_EVIDENCE ||
      upper === ChatSessionStatus.ESCALATED_TO_HUMAN ||
      upper === ChatSessionStatus.AGENT_HANDLING ||
      upper === ChatSessionStatus.AUTO_RESOLVED ||
      upper === ChatSessionStatus.RESOLVED ||
      upper === ChatSessionStatus.FLAGGED_ABUSE ||
      upper === ChatSessionStatus.ARCHIVED
    ) {
      return upper;
    }
  }
  return ChatSessionStatus.ACTIVE;
}

function normalizeSenderType(raw: unknown): ChatSenderType {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ChatSenderType.USER ||
      upper === ChatSenderType.AI_ASSISTANT ||
      upper === ChatSenderType.HUMAN_AGENT ||
      upper === ChatSenderType.SYSTEM
    ) {
      return upper;
    }
    if (upper === 'ASSISTANT') return ChatSenderType.AI_ASSISTANT;
    if (upper === 'AGENT' || upper === 'STAFF') return ChatSenderType.HUMAN_AGENT;
  }
  return ChatSenderType.AI_ASSISTANT;
}

function normalizeRating(raw: unknown): ChatFeedbackRating | null {
  if (raw === ChatFeedbackRating.UP || raw === 'up') {
    return ChatFeedbackRating.UP;
  }
  if (raw === ChatFeedbackRating.DOWN || raw === 'down') {
    return ChatFeedbackRating.DOWN;
  }
  return null;
}

/**
 * Customer-facing Storefront (:3000) NEVER exposes internal RAG citations
 * or internal SOP rule cards. Those belong exclusively to Admin Portal (:3001)
 * "Kỹ thuật AI & QA". Defensively normalize any incoming citation payload to [].
 */
export function normalizeCitations(_raw: unknown): ChatPolicyCitation[] {
  void _raw;
  return [];
}

/**
 * Strictly allows ONLY relative Storefront BFF paths (`/bff/v1/storefront/...`).
 * Rejects `http(s)://`, protocol-relative `//`, backslash/encoded-backslash (`\\`, `%5c`),
 * path traversal escaping `/bff/v1/storefront/`, control chars, `blob:`, `data:`, and `javascript:`.
 * Prevents customer JWT / `X-Guest-Session-Id` from ever being forwarded cross-origin.
 */
export function isSafeStorefrontAttachmentPath(
  rawImageUrl: string | null | undefined,
): boolean {
  if (typeof rawImageUrl !== 'string') {
    return false;
  }
  const trimmed = rawImageUrl.trim();
  if (!trimmed) {
    return false;
  }
  if (hasControlChars(trimmed)) {
    return false;
  }
  if (
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return false;
  }
  if (!trimmed.startsWith('/bff/v1/storefront/')) {
    return false;
  }
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    return (
      parsed.origin === 'http://localhost' &&
      parsed.pathname.startsWith('/bff/v1/storefront/')
    );
  } catch {
    return false;
  }
}

/**
 * Strictly allows ONLY relative Storefront BFF attachment paths (`/bff/v1/storefront/...`).
 * NEVER allows `http(s)://`, `blob:`, `data:`, `javascript:`, `//`, `\\`, or `%5c` URLs.
 */
export function sanitizeServerAttachmentImageUrl(
  rawImageUrl: string | null | undefined,
  fallbackServerUrl?: string | null,
): string {
  const trimmed = typeof rawImageUrl === 'string' ? rawImageUrl.trim() : '';
  if (isSafeStorefrontAttachmentPath(trimmed)) {
    return trimmed;
  }
  const safeFallback =
    typeof fallbackServerUrl === 'string' ? fallbackServerUrl.trim() : '';
  if (isSafeStorefrontAttachmentPath(safeFallback)) {
    return safeFallback;
  }
  return '';
}

/**
 * Resolves the customer-safe Storefront display URL for a chat attachment,
 * prioritizing `redactedUrl ?? imageUrl` from the Dual-Tier Proof contract
 * while strictly blocking local `blob:`, `data:`, `javascript:`, or `//` URLs.
 */
export function resolveStorefrontAttachmentImageUrl(
  attachment:
    | Pick<ChatReceiptAttachment, 'redactedUrl' | 'imageUrl'>
    | {
        redactedUrl?: string | null;
        redacted_url?: string | null;
        imageUrl?: string | null;
        image_url?: string | null;
      }
    | null
    | undefined,
  fallbackServerUrl?: string | null,
): string {
  if (!attachment) {
    return sanitizeServerAttachmentImageUrl(fallbackServerUrl);
  }
  const rec = attachment as Record<string, unknown>;
  const rawRedacted =
    typeof rec.redactedUrl === 'string'
      ? rec.redactedUrl
      : typeof rec.redacted_url === 'string'
        ? rec.redacted_url
        : '';
  const safeRedacted = sanitizeServerAttachmentImageUrl(rawRedacted);
  if (safeRedacted) {
    return safeRedacted;
  }

  const rawImage =
    typeof rec.imageUrl === 'string'
      ? rec.imageUrl
      : typeof rec.image_url === 'string'
        ? rec.image_url
        : '';
  const safeImage = sanitizeServerAttachmentImageUrl(rawImage);
  if (safeImage) {
    return safeImage;
  }

  return sanitizeServerAttachmentImageUrl(fallbackServerUrl);
}

function normalizeRecommendedProducts(
  rawData: Record<string, unknown>,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
): ChatRecommendedProduct[] {
  const candidates: unknown[] = [];

  for (const field of [
    'productCards',
    'recommendedProducts',
    'suggestedProducts',
    'matchedProducts',
    'products',
    'recommendations',
  ] as const) {
    const arr = rawData[field];
    if (Array.isArray(arr)) {
      candidates.push(...arr);
    }
  }

  if (Array.isArray(rawData.actionCards)) {
    for (const card of rawData.actionCards) {
      const cardRec = asRecord(card);
      if (!cardRec) continue;
      const cardTypeUpper = pickStr(cardRec, 'type')?.toUpperCase();
      if (
        cardTypeUpper === CopilotActionCardType.SIZE_EXCHANGE_CARD ||
        cardTypeUpper === 'SHOWROOM_AVAILABILITY' ||
        cardTypeUpper === 'SHOWROOM_AVAILABILITY_CARD' ||
        cardTypeUpper === 'ORDER_CONFIRMATION' ||
        cardTypeUpper === 'ORDER_CONFIRMATION_CARD'
      ) {
        continue;
      }
      const payload = asRecord(cardRec.payload);
      if (payload && Array.isArray(payload.products)) {
        candidates.push(...payload.products);
      } else if (payload && Array.isArray(payload.items)) {
        candidates.push(...payload.items);
      }
    }
  }

  const out: ChatRecommendedProduct[] = [];
  const seen = new Set<string>();

  for (const rawItem of candidates) {
    const rec = asRecord(rawItem);
    if (!rec) continue;

    const rawId = pickStr(rec, 'productId', 'id', 'spuId');
    const rawSlug = pickStr(rec, 'slug', 'productSlug');
    const matchedProduct =
      (rawSlug ? catalogBySlug.get(rawSlug) : undefined) ??
      (rawId ? catalogById.get(rawId) : undefined);

    const slug = rawSlug ?? matchedProduct?.slug ?? '';
    const productId = rawId ?? matchedProduct?.id ?? slug;
    const name =
      pickStr(rec, 'name', 'productName', 'title') ??
      matchedProduct?.name ??
      null;

    if (!name || (!slug && !productId)) continue;
    const dedupeKey = slug || productId;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const primaryImg = matchedProduct
      ? getPrimaryVariantImage(matchedProduct, 0).lookbookUrl || null
      : null;
    const thumbnailUrl =
      pickStr(
        rec,
        'thumbnailUrl',
        'imageUrl',
        'lookbookMainUrl',
        'flatImageUrl',
        'primaryImageUrl',
        'thumbnail',
        'image',
      ) ?? primaryImg;

    const priceVnd =
      pickNum(
        rec,
        'retailPriceVnd',
        'salePriceVnd',
        'priceVnd',
        'minPriceVnd',
        'price',
      ) ??
      matchedProduct?.minPriceVnd ??
      null;

    const recommendedSize = pickStr(
      rec,
      'recommendedSize',
      'sizeCode',
      'size',
      'suggestedSize',
    );
    const colorName =
      pickStr(rec, 'colorName', 'color') ??
      matchedProduct?.variants[0]?.colorName ??
      null;
    const variantId =
      pickStr(rec, 'variantId') ?? matchedProduct?.variants[0]?.id ?? null;
    const categoryHint =
      pickStr(
        rec,
        'tryonGarmentCategory',
        'categorySlug',
        'categoryName',
        'slot',
      ) ??
      matchedProduct?.tryonGarmentCategory ??
      null;

    out.push({
      productId,
      slug: slug || productId,
      name,
      thumbnailUrl,
      priceVnd,
      recommendedSize,
      colorName,
      variantId,
      categoryHint,
    });
  }

  return out.slice(0, 6);
}

export function buildTryOnOptionsForRecommendation(
  item: ChatRecommendedProduct,
  matchedProduct?: ProductSpuDto,
): OpenTryOnOptions {
  const garmentRef = {
    productId: matchedProduct?.id ?? item.productId,
    variantId: item.variantId ?? matchedProduct?.variants[0]?.id,
    skuId:
      matchedProduct?.variants[0]?.skus.find(
        (s) =>
          item.recommendedSize &&
          s.sizeCode === item.recommendedSize &&
          s.inStock,
      )?.id ??
      matchedProduct?.variants[0]?.skus.find((s) => s.inStock)?.id ??
      matchedProduct?.variants[0]?.skus[0]?.id,
    slug: matchedProduct?.slug ?? item.slug,
    productName: item.name,
    imageUrl: item.thumbnailUrl,
  };

  const hint =
    `${item.categoryHint ?? ''} ${matchedProduct?.tryonGarmentCategory ?? ''} ${matchedProduct?.categorySlug ?? ''} ${item.slug} ${item.name}`.toLowerCase();

  if (
    matchedProduct?.tryonGarmentCategory === TryOnGarmentCategory.OVERALL ||
    hint.includes('overall') ||
    hint.includes('onepiece') ||
    hint.includes('one_piece') ||
    hint.includes('set-phoi') ||
    hint.includes('bo-phoi') ||
    hint.includes('suit')
  ) {
    return { mode: TryOnMode.SINGLE, onePiece: garmentRef };
  }

  if (
    matchedProduct?.tryonGarmentCategory === TryOnGarmentCategory.LOWER ||
    hint.includes('lower') ||
    hint.includes('bottom') ||
    hint.includes('quan-') ||
    hint.includes('quần') ||
    hint.includes('jean') ||
    hint.includes('kaki') ||
    hint.includes('short')
  ) {
    return { mode: TryOnMode.SINGLE, lower: garmentRef };
  }

  if (
    hint.includes('outerwear') ||
    hint.includes('blazer') ||
    hint.includes('ao-khoac') ||
    hint.includes('áo khoác') ||
    hint.includes('trench') ||
    hint.includes('bomber') ||
    hint.includes('jacket') ||
    hint.includes('mang-to') ||
    hint.includes('măng tô')
  ) {
    return { mode: TryOnMode.SINGLE, outerwear: garmentRef };
  }

  return { mode: TryOnMode.SINGLE, upper: garmentRef };
}

function normalizeAttachmentType(raw: unknown): ChatAttachmentType {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (upper === ChatAttachmentType.AUTO) {
      return ChatAttachmentType.AUTO;
    }
    if (upper === ChatAttachmentType.DAMAGE_PROOF) {
      return ChatAttachmentType.DAMAGE_PROOF;
    }
    if (upper === ChatAttachmentType.BANK_RECEIPT) {
      return ChatAttachmentType.BANK_RECEIPT;
    }
  }
  return ChatAttachmentType.AUTO;
}

function normalizeImageProofCategory(
  raw: unknown,
): ChatImageProofCategory | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  if (
    (Object.values(ChatImageProofCategory) as string[]).includes(upper)
  ) {
    return upper as ChatImageProofCategory;
  }
  return undefined;
}

function normalizeSmartHandoverTrigger(
  raw: unknown,
): SmartHandoverTrigger | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (
    (Object.values(SmartHandoverTrigger) as string[]).includes(upper)
  ) {
    return upper as SmartHandoverTrigger;
  }
  return null;
}

function normalizeForensicsVerdict(
  raw: unknown,
): ReceiptForensicsVerdict {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ReceiptForensicsVerdict.CLEAN ||
      upper === ReceiptForensicsVerdict.DUPLICATE_RECEIPT ||
      upper === ReceiptForensicsVerdict.EXIF_SUSPICIOUS ||
      upper === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
      upper === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE ||
      upper === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR ||
      upper === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
      upper === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT ||
      upper === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH ||
      upper === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
      upper === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
    ) {
      return upper;
    }
  }
  return ReceiptForensicsVerdict.CLEAN;
}

function normalizeAttachmentQualityIssue(
  raw: unknown,
): 'BLURRY' | 'TOO_DARK' | 'BLANK' | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'BLURRY' || upper === 'TOO_DARK' || upper === 'BLANK') {
    return upper;
  }
  return null;
}

function normalizePriorityTier(raw: unknown): ChatPriorityTier | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (
    upper === ChatPriorityTier.URGENT ||
    upper === ChatPriorityTier.HIGH ||
    upper === ChatPriorityTier.MEDIUM ||
    upper === ChatPriorityTier.LOW
  ) {
    return upper;
  }
  return null;
}

function normalizeComplaintCategory(raw: unknown): ChatComplaintCategory | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (
    upper === ChatComplaintCategory.PAID_BUT_CANCELLED ||
    upper === ChatComplaintCategory.PAYMENT_DISPUTE ||
    upper === ChatComplaintCategory.DAMAGE_RMA ||
    upper === ChatComplaintCategory.SHIPPING_DELAY ||
    upper === ChatComplaintCategory.SIZE_EXCHANGE ||
    upper === ChatComplaintCategory.GENERAL
  ) {
    return upper;
  }
  return null;
}

function normalizeOcrMode(raw: unknown): ReceiptOcrMode {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ReceiptOcrMode.SKIPPED ||
      upper === ReceiptOcrMode.RAPIDOCR_ONNX_CPU ||
      upper === ReceiptOcrMode.FALLBACK_OFFLINE
    ) {
      return upper;
    }
  }
  return ReceiptOcrMode.SKIPPED;
}

function normalizeDekStatus(raw: unknown): ChatSessionDekStatus | undefined {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ChatSessionDekStatus.ACTIVE ||
      upper === ChatSessionDekStatus.SHREDDED ||
      upper === ChatSessionDekStatus.LEGACY
    ) {
      return upper;
    }
  }
  return undefined;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

export function normalizeReceiptAttachment(
  raw: unknown,
  fallbackSessionId?: string,
): ChatReceiptAttachment | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = pickStr(rec, 'id', 'attachmentId', 'attachment_id');
  if (!id) return null;

  const sessionId =
    pickStr(rec, 'sessionId', 'session_id') ?? fallbackSessionId ?? '';
  if (!sessionId) return null;

  const ocrRec =
    asRecord(rec.ocrExtracted ?? rec.ocr_extracted_jsonb ?? rec.ocr_extracted) ?? {};
  const ocrExtracted: ReceiptOcrExtracted = {
    detectedAmountVnd: pickNum(ocrRec, 'detectedAmountVnd', 'detected_amount_vnd'),
    detectedOrderCode: pickStr(ocrRec, 'detectedOrderCode', 'detected_order_code'),
    detectedBankName: pickStr(ocrRec, 'detectedBankName', 'detected_bank_name'),
    detectedTxRef: pickStr(ocrRec, 'detectedTxRef', 'detected_tx_ref'),
    maskedAccountHints: normalizeStringArray(
      ocrRec.maskedAccountHints ?? ocrRec.masked_account_hints,
    ),
  };

  const fallbackUrl = `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(id)}/image`;
  const minioObjectKey = pickStr(rec, 'minioObjectKey', 'minio_object_key');
  const isShreddedObjectKey = minioObjectKey === '__SHREDDED__';
  const hasExplicitRedactedUrl = 'redactedUrl' in rec || 'redacted_url' in rec;
  const rawRedactedUrlVal = rec.redactedUrl ?? rec.redacted_url;
  const rawRedactedUrl =
    typeof rawRedactedUrlVal === 'string' ? rawRedactedUrlVal.trim() : '';
  const safeRedactedUrl = isShreddedObjectKey
    ? null
    : sanitizeServerAttachmentImageUrl(rawRedactedUrl) || null;

  const hasExplicitImageUrl = 'imageUrl' in rec || 'image_url' in rec;
  const rawImageUrlVal = rec.imageUrl ?? rec.image_url;
  const rawImageUrl =
    typeof rawImageUrlVal === 'string' ? rawImageUrlVal.trim() : '';
  const safeExplicitImageUrl = isShreddedObjectKey
    ? ''
    : sanitizeServerAttachmentImageUrl(rawImageUrl);

  const isExplicitlyEmptyShredded =
    isShreddedObjectKey ||
    (!rawRedactedUrl &&
      hasExplicitImageUrl &&
      rawImageUrlVal !== undefined &&
      rawImageUrlVal !== null &&
      rawImageUrl === '') ||
    (!hasExplicitImageUrl &&
      hasExplicitRedactedUrl &&
      rawRedactedUrlVal !== undefined &&
      rawRedactedUrlVal !== null &&
      rawRedactedUrl === '');

  const imageUrl = isExplicitlyEmptyShredded
    ? ''
    : safeRedactedUrl ?? (safeExplicitImageUrl || fallbackUrl);

  const imageCategory = normalizeImageProofCategory(
    rec.imageCategory ?? rec.image_category,
  );
  const rawPiiRedacted = rec.piiRedacted ?? rec.pii_redacted;
  const piiRedacted =
    typeof rawPiiRedacted === 'boolean' ? rawPiiRedacted : undefined;
  const rawRedactedRegions =
    rec.redactedRegions ?? rec.redacted_regions ?? rec.redacted_regions_json;
  const redactedRegions = Array.isArray(rawRedactedRegions)
    ? normalizeStringArray(rawRedactedRegions)
    : undefined;
  const rawRotation = pickNum(
    rec,
    'detectedRotationDeg',
    'detected_rotation_deg',
  );
  const detectedRotationDeg =
    rawRotation !== null ? Math.round(rawRotation) : undefined;
  const rawQrPayloads = rec.detectedQrPayloads ?? rec.detected_qr_payloads;
  const detectedQrPayloads = Array.isArray(rawQrPayloads)
    ? normalizeStringArray(rawQrPayloads)
    : undefined;
  const extractedReferences = normalizeExtractedPurchaseReferences(
    rec.extractedReferences ??
      rec.extracted_references ??
      rec.extracted_references_json,
  );
  const verifiedOrderContext = normalizeVerifiedOrderProofContext(
    rec.verifiedOrderContext ??
      rec.verified_order_context ??
      rec.verified_order_context_json ??
      rec.verified_order_context_jsonb,
  );

  return {
    id,
    sessionId,
    messageId: pickStr(rec, 'messageId', 'message_id'),
    attachmentType: normalizeAttachmentType(
      rec.attachmentType ?? rec.attachment_type,
    ),
    orderCode: pickStr(rec, 'orderCode', 'order_code'),
    mimeType: pickStr(rec, 'mimeType', 'mime_type') ?? 'image/png',
    byteSize: Math.max(0, Math.round(pickNum(rec, 'byteSize', 'byte_size') ?? 0)),
    imageUrl,
    ...(hasExplicitRedactedUrl || safeRedactedUrl !== null
      ? { redactedUrl: safeRedactedUrl }
      : {}),
    phashHex: pickStr(rec, 'phashHex', 'phash_hex') ?? '',
    duplicateOfAttachmentId: pickStr(
      rec,
      'duplicateOfAttachmentId',
      'duplicate_of_attachment_id',
    ),
    duplicateOfOrderCode: pickStr(
      rec,
      'duplicateOfOrderCode',
      'duplicate_of_order_code',
    ),
    phashHammingDistance: pickNum(
      rec,
      'phashHammingDistance',
      'phash_hamming_distance',
    ),
    exifSuspicious:
      rec.exifSuspicious === true || rec.exif_suspicious === true,
    exifFlags: normalizeStringArray(
      rec.exifFlags ?? rec.exif_flags_jsonb ?? rec.exif_flags,
    ),
    ocrMode: normalizeOcrMode(rec.ocrMode ?? rec.ocr_mode),
    ocrExtracted,
    redactedBoxCount: Math.max(
      0,
      Math.round(pickNum(rec, 'redactedBoxCount', 'redacted_box_count') ?? 0),
    ),
    expectedAmountVnd: pickNum(rec, 'expectedAmountVnd', 'expected_amount_vnd'),
    amountDiscrepancyVnd: pickNum(
      rec,
      'amountDiscrepancyVnd',
      'amount_discrepancy_vnd',
    ),
    forensicsVerdict: normalizeForensicsVerdict(
      rec.forensicsVerdict ?? rec.forensics_verdict,
    ),
    qualityIssue: normalizeAttachmentQualityIssue(
      rec.qualityIssue ?? rec.quality_issue,
    ),
    qualityScore: pickNum(rec, 'qualityScore', 'quality_score'),
    receiptExtraction: normalizeReceiptSemanticExtraction(
      rec.receiptExtraction ??
        rec.receipt_extraction ??
        rec.receipt_extraction_jsonb,
    ),
    erpReceiptCrossCheck: normalizeErpReceiptCrossCheck(
      rec.erpReceiptCrossCheck ??
        rec.erp_receipt_cross_check ??
        rec.erp_receipt_cross_check_jsonb,
    ),
    ...(imageCategory ? { imageCategory } : {}),
    ...(piiRedacted !== undefined ? { piiRedacted } : {}),
    ...(redactedRegions !== undefined ? { redactedRegions } : {}),
    ...(detectedRotationDeg !== undefined ? { detectedRotationDeg } : {}),
    ...(detectedQrPayloads !== undefined ? { detectedQrPayloads } : {}),
    ...(extractedReferences ? { extractedReferences } : {}),
    ...(verifiedOrderContext !== null ? { verifiedOrderContext } : {}),
    createdAt: pickStr(rec, 'createdAt', 'created_at') ?? new Date().toISOString(),
  };
}

function normalizeReceiptAttachments(
  raw: unknown,
  fallbackSessionId?: string,
): ChatReceiptAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatReceiptAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeReceiptAttachment(item, fallbackSessionId);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    out.push(normalized);
  }
  return out;
}

function normalizeSizeExchangeResolutionStatusValue(
  raw: unknown,
): SizeExchangeResolutionStatus | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return (Object.values(SizeExchangeResolutionStatus) as string[]).includes(
    upper,
  )
    ? (upper as SizeExchangeResolutionStatus)
    : null;
}

function normalizeSizeExchangeFitDirectionValue(
  raw: unknown,
): SizeExchangeFitDirection | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return (Object.values(SizeExchangeFitDirection) as string[]).includes(upper)
    ? (upper as SizeExchangeFitDirection)
    : null;
}

function normalizeSizeExchangeSelectableItem(
  raw: unknown,
): SizeExchangeSelectableItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const orderCode = pickStr(rec, 'orderCode', 'order_code');
  const orderItemId = pickStr(rec, 'orderItemId', 'order_item_id', 'id');
  const productId = pickStr(rec, 'productId', 'product_id');
  const productName = pickStr(rec, 'productName', 'product_name', 'name');
  const currentSize = pickStr(rec, 'currentSize', 'current_size', 'sizeCode', 'size');
  if (!orderCode || !orderItemId || !productId || !productName || !currentSize) {
    return null;
  }
  const qty = pickNum(rec, 'qty', 'quantity');
  const remainingExchangeableQty = pickNum(
    rec,
    'remainingExchangeableQty',
    'remaining_exchangeable_qty',
  );
  const daysSinceDelivery = pickNum(
    rec,
    'daysSinceDelivery',
    'days_since_delivery',
  );
  const remainingReturnDays = pickNum(
    rec,
    'remainingReturnDays',
    'remaining_return_days',
  );
  return {
    orderId: pickStr(rec, 'orderId', 'order_id'),
    orderCode,
    orderItemId,
    productId,
    productName,
    productSlug: pickStr(rec, 'productSlug', 'product_slug'),
    productImageUrl: pickStr(
      rec,
      'productImageUrl',
      'product_image_url',
      'thumbnailUrl',
      'imageUrl',
    ),
    colorName: pickStr(rec, 'colorName', 'color_name', 'color'),
    currentSkuId: pickStr(rec, 'currentSkuId', 'current_sku_id', 'skuId'),
    currentSkuCode: pickStr(rec, 'currentSkuCode', 'current_sku_code', 'skuCode'),
    currentSize,
    ...(qty !== null && qty > 0 ? { qty: Math.round(qty) } : {}),
    ...(remainingExchangeableQty !== null
      ? {
          remainingExchangeableQty: Math.max(
            0,
            Math.round(remainingExchangeableQty),
          ),
        }
      : {}),
    deliveredAt: pickStr(rec, 'deliveredAt', 'delivered_at'),
    daysSinceDelivery:
      daysSinceDelivery !== null
        ? Math.max(0, Math.round(daysSinceDelivery))
        : null,
    remainingReturnDays:
      remainingReturnDays !== null ? Math.round(remainingReturnDays) : null,
  };
}

function normalizeSizeExchangeAlternativeSize(
  raw: unknown,
): SizeExchangeAlternativeSize | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const skuId = pickStr(rec, 'skuId', 'sku_id');
  const skuCode = pickStr(rec, 'skuCode', 'sku_code') ?? skuId;
  const sizeCode = pickStr(rec, 'sizeCode', 'size_code', 'size');
  if (!skuId || !skuCode || !sizeCode) return null;
  const availableQty = Math.max(
    0,
    Math.round(pickNum(rec, 'availableQty', 'available_qty') ?? 0),
  );
  const priceDifferenceVnd = Math.round(
    pickNum(rec, 'priceDifferenceVnd', 'price_difference_vnd') ?? 0,
  );
  return {
    skuId,
    skuCode,
    sizeCode,
    availableQty,
    priceDifferenceVnd,
    ...(typeof rec.isRecommended === 'boolean'
      ? { isRecommended: rec.isRecommended }
      : typeof rec.is_recommended === 'boolean'
        ? { isRecommended: rec.is_recommended }
        : {}),
  };
}

function normalizeSizeExchangeAlternativeColor(
  raw: unknown,
): SizeExchangeAlternativeColor | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const colorName = pickStr(rec, 'colorName', 'color_name', 'color');
  const skuId = pickStr(rec, 'skuId', 'sku_id');
  const skuCode = pickStr(rec, 'skuCode', 'sku_code') ?? skuId;
  const sizeCode = pickStr(rec, 'sizeCode', 'size_code', 'size');
  if (!colorName || !skuId || !skuCode || !sizeCode) return null;
  const availableQty = Math.max(
    0,
    Math.round(pickNum(rec, 'availableQty', 'available_qty') ?? 0),
  );
  const priceDifferenceVnd = Math.round(
    pickNum(rec, 'priceDifferenceVnd', 'price_difference_vnd') ?? 0,
  );
  return {
    variantId: pickStr(rec, 'variantId', 'variant_id'),
    colorName,
    colorHex: pickStr(rec, 'colorHex', 'color_hex'),
    imageUrl: pickStr(rec, 'imageUrl', 'image_url', 'thumbnailUrl'),
    skuId,
    skuCode,
    sizeCode,
    availableQty,
    priceDifferenceVnd,
  };
}

export function normalizeSizeExchangeCandidateCard(
  raw: unknown,
): SizeExchangeCandidateCard | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const rawType = pickStr(outer, 'type')?.toUpperCase();
  const nestedPayload = asRecord(outer.payload);
  if (rawType && rawType !== CopilotActionCardType.SIZE_EXCHANGE_CARD) {
    return null;
  }

  const directParsed = SizeExchangeCandidateCardSchema.safeParse(outer);
  if (directParsed.success) {
    return directParsed.data;
  }

  const src =
    nestedPayload &&
    (nestedPayload.resolutionStatus ||
      nestedPayload.resolution_status ||
      nestedPayload.orderCode ||
      nestedPayload.order_code)
      ? nestedPayload
      : outer;

  if (
    !rawType &&
    pickStr(src, 'type')?.toUpperCase() !==
      CopilotActionCardType.SIZE_EXCHANGE_CARD
  ) {
    return null;
  }

  const resolutionStatus = normalizeSizeExchangeResolutionStatusValue(
    src.resolutionStatus ?? src.resolution_status,
  );
  if (!resolutionStatus) return null;

  const rawBoundaryDir = pickStr(
    src,
    'boundaryDirection',
    'boundary_direction',
  )?.toUpperCase();
  const boundaryDirection: 'MIN' | 'MAX' | null =
    rawBoundaryDir === 'MIN' || rawBoundaryDir === 'MAX'
      ? rawBoundaryDir
      : null;

  const rawSelectable = src.selectableItems ?? src.selectable_items;
  const selectableItems = Array.isArray(rawSelectable)
    ? rawSelectable
        .map(normalizeSizeExchangeSelectableItem)
        .filter((x): x is SizeExchangeSelectableItem => Boolean(x))
    : [];

  const rawAltSizes =
    src.alternativeSizesInStock ?? src.alternative_sizes_in_stock;
  const alternativeSizesInStock = Array.isArray(rawAltSizes)
    ? rawAltSizes
        .map(normalizeSizeExchangeAlternativeSize)
        .filter((x): x is SizeExchangeAlternativeSize => Boolean(x))
    : [];

  const rawAltColors =
    src.alternativeColorsInStock ?? src.alternative_colors_in_stock;
  const alternativeColorsInStock = Array.isArray(rawAltColors)
    ? rawAltColors
        .map(normalizeSizeExchangeAlternativeColor)
        .filter((x): x is SizeExchangeAlternativeColor => Boolean(x))
    : [];

  const availableQty = Math.max(
    0,
    Math.round(pickNum(src, 'availableQty', 'available_qty') ?? 0),
  );
  const remainingReturnDaysRaw = pickNum(
    src,
    'remainingReturnDays',
    'remaining_return_days',
  );
  const daysSinceDeliveryRaw = pickNum(
    src,
    'daysSinceDelivery',
    'days_since_delivery',
  );
  const exchangeWindowDaysRaw = pickNum(
    src,
    'exchangeWindowDays',
    'exchange_window_days',
  );
  const remainingExchangeableQtyRaw = pickNum(
    src,
    'remainingExchangeableQty',
    'remaining_exchangeable_qty',
  );
  const priceDifferenceVndRaw = pickNum(
    src,
    'priceDifferenceVnd',
    'price_difference_vnd',
  );

  const candidate = {
    type: CopilotActionCardType.SIZE_EXCHANGE_CARD,
    resolutionStatus,
    orderId: pickStr(src, 'orderId', 'order_id'),
    orderCode: pickStr(src, 'orderCode', 'order_code'),
    orderItemId: pickStr(src, 'orderItemId', 'order_item_id'),
    productId: pickStr(src, 'productId', 'product_id'),
    productName: pickStr(src, 'productName', 'product_name'),
    productSlug: pickStr(src, 'productSlug', 'product_slug'),
    productImageUrl: pickStr(
      src,
      'productImageUrl',
      'product_image_url',
      'thumbnailUrl',
      'imageUrl',
    ),
    colorName: pickStr(src, 'colorName', 'color_name'),
    currentSkuId: pickStr(src, 'currentSkuId', 'current_sku_id'),
    currentSkuCode: pickStr(src, 'currentSkuCode', 'current_sku_code'),
    currentSize: pickStr(src, 'currentSize', 'current_size'),
    targetSize: pickStr(src, 'targetSize', 'target_size'),
    targetSkuId: pickStr(src, 'targetSkuId', 'target_sku_id'),
    targetSkuCode: pickStr(src, 'targetSkuCode', 'target_sku_code'),
    availableQty,
    sameColorInStock:
      src.sameColorInStock === true || src.same_color_in_stock === true,
    isFreeSize: src.isFreeSize === true || src.is_free_size === true,
    boundaryReached:
      src.boundaryReached === true || src.boundary_reached === true,
    boundaryDirection,
    remainingReturnDays:
      remainingReturnDaysRaw !== null
        ? Math.round(remainingReturnDaysRaw)
        : null,
    daysSinceDelivery:
      daysSinceDeliveryRaw !== null
        ? Math.max(0, Math.round(daysSinceDeliveryRaw))
        : null,
    exchangeWindowDays:
      exchangeWindowDaysRaw !== null && exchangeWindowDaysRaw > 0
        ? Math.round(exchangeWindowDaysRaw)
        : 7,
    remainingExchangeableQty:
      remainingExchangeableQtyRaw !== null
        ? Math.max(0, Math.round(remainingExchangeableQtyRaw))
        : 0,
    priceDifferenceVnd:
      priceDifferenceVndRaw !== null ? Math.round(priceDifferenceVndRaw) : 0,
    fitDirection: normalizeSizeExchangeFitDirectionValue(
      src.fitDirection ?? src.fit_direction,
    ),
    existingRmaCode: pickStr(src, 'existingRmaCode', 'existing_rma_code'),
    existingRmaStatus: pickStr(src, 'existingRmaStatus', 'existing_rma_status'),
    selectableItems,
    alternativeSizesInStock,
    alternativeColorsInStock,
    policySummaryVi:
      pickStr(src, 'policySummaryVi', 'policy_summary_vi', 'summaryVi') ?? '',
    submittedRmaCode: pickStr(src, 'submittedRmaCode', 'submitted_rma_code'),
    submittedRmaStatus: pickStr(
      src,
      'submittedRmaStatus',
      'submitted_rma_status',
    ),
  };

  const parsed = SizeExchangeCandidateCardSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function normalizeActionCards(
  raw: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const sizeExchangeCard = normalizeSizeExchangeCandidateCard(rec);
    if (sizeExchangeCard) {
      out.push(sizeExchangeCard as unknown as Record<string, unknown>);
    } else {
      out.push(rec);
    }
  }
  return out;
}

export function extractSizeExchangeCards(
  actionCards: readonly Record<string, unknown>[] | null | undefined,
): SizeExchangeCandidateCard[] {
  if (!Array.isArray(actionCards) || actionCards.length === 0) return [];
  const out: SizeExchangeCandidateCard[] = [];
  for (const rawCard of actionCards) {
    const parsed = normalizeSizeExchangeCandidateCard(rawCard);
    if (parsed) {
      out.push(parsed);
    }
  }
  return out;
}

function normalizeAbuseRestrictionLevel(
  raw: unknown,
): AbuseRestrictionLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  if (
    (Object.values(AbuseRestrictionLevel) as string[]).includes(upper)
  ) {
    return upper as AbuseRestrictionLevel;
  }
  return undefined;
}

function normalizeReceiptVerificationOutcomeValue(
  raw: unknown,
): ReceiptVerificationOutcome | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (
    (Object.values(ReceiptVerificationOutcome) as string[]).includes(upper)
  ) {
    return upper as ReceiptVerificationOutcome;
  }
  return null;
}

function extractTopLevelStageMetadata(rec: Record<string, unknown>): {
  receiptExtraction: ReceiptSemanticExtraction | null;
  erpReceiptCrossCheck: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot: AbuseStrikeSnapshot | null;
  receiptVerificationSummary: ReceiptVerificationSummary | null;
  evidenceClarificationTurns: number | null;
  receiptVerificationOutcome: ReceiptVerificationOutcome | null;
  abuseRestrictionLevel: AbuseRestrictionLevel | null;
  abuseCooldownUntil: string | null;
  verifiedOrderContext: VerifiedOrderProofContext | null;
  customerOrderProfile: CustomerOrderProfile | null;
  legitimacyVerdict: CustomerLegitimacyVerdict | null;
  sizeExchangeContext: SizeExchangeSessionContext | null;
  customerCanResumeAi: boolean | null;
  handoverIntentTrigger: SmartHandoverTrigger | null;
} {
  const followUpRec = asRecord(
    rec.followUpReceiptReconciliation ?? rec.follow_up_receipt_reconciliation,
  );
  const receiptExtraction = normalizeReceiptSemanticExtraction(
    rec.receiptExtraction ??
      rec.receipt_extraction ??
      rec.receipt_extraction_jsonb,
  );
  const erpReceiptCrossCheck =
    normalizeErpReceiptCrossCheck(
      rec.erpReceiptCrossCheck ??
        rec.erp_receipt_cross_check ??
        rec.erp_receipt_cross_check_jsonb ??
        followUpRec?.erpReceiptCrossCheck ??
        followUpRec?.erp_receipt_cross_check,
    ) ?? null;
  const abuseStrikeSnapshot =
    normalizeAbuseStrikeSnapshot(
      rec.abuseStrikeSnapshot ??
        rec.abuse_strike_snapshot ??
        rec.abuse_strike_snapshot_jsonb ??
        followUpRec?.abuseStrikeSnapshot ??
        followUpRec?.abuse_strike_snapshot,
    ) ?? null;
  const receiptVerificationSummary =
    normalizeReceiptVerificationSummary(
      rec.receiptVerificationSummary ?? rec.receipt_verification_summary,
    ) ?? null;
  const rawTurns = pickNum(
    rec,
    'evidenceClarificationTurns',
    'evidence_clarification_turns',
  );
  const evidenceClarificationTurns =
    rawTurns !== null
      ? Math.max(0, Math.round(rawTurns))
      : receiptVerificationSummary
        ? receiptVerificationSummary.clarificationTurnsUsed
        : null;
  const receiptVerificationOutcome =
    normalizeReceiptVerificationOutcomeValue(
      rec.receiptVerificationOutcome ?? rec.receipt_verification_outcome,
    ) ??
    receiptVerificationSummary?.outcome ??
    null;
  const abuseRestrictionLevel =
    normalizeAbuseRestrictionLevel(
      rec.abuseRestrictionLevel ?? rec.abuse_restriction_level,
    ) ??
    abuseStrikeSnapshot?.restrictionLevel ??
    receiptVerificationSummary?.abuseRestrictionLevel ??
    null;
  const abuseCooldownUntil =
    pickStr(rec, 'abuseCooldownUntil', 'abuse_cooldown_until') ??
    abuseStrikeSnapshot?.cooldownUntil ??
    receiptVerificationSummary?.cooldownUntil ??
    null;
  const verifiedOrderContext = normalizeVerifiedOrderProofContext(
    rec.verifiedOrderContext ??
      rec.verified_order_context ??
      rec.verified_order_context_jsonb ??
      followUpRec?.verifiedOrderContext ??
      followUpRec?.verified_order_context,
  );
  const customerOrderProfile = normalizeCustomerOrderProfile(
    rec.customerOrderProfile ??
      rec.customer_order_profile ??
      rec.customer_order_profile_jsonb,
  );
  const legitimacyVerdict =
    normalizeCustomerLegitimacyVerdict(
      rec.legitimacyVerdict ?? rec.legitimacy_verdict,
    ) ??
    customerOrderProfile?.legitimacyVerdict ??
    null;
  const sizeExchangeContext = normalizeSizeExchangeSessionContext(
    rec.sizeExchangeContext ??
      rec.size_exchange_context ??
      rec.size_exchange_context_jsonb,
  );
  const rawCanResume = rec.customerCanResumeAi ?? rec.customer_can_resume_ai;
  const customerCanResumeAi =
    typeof rawCanResume === 'boolean' ? rawCanResume : null;
  const handoverIntentTrigger = normalizeSmartHandoverTrigger(
    rec.handoverIntentTrigger ?? rec.handover_intent_trigger,
  );

  return {
    receiptExtraction,
    erpReceiptCrossCheck,
    abuseStrikeSnapshot,
    receiptVerificationSummary,
    evidenceClarificationTurns,
    receiptVerificationOutcome,
    abuseRestrictionLevel,
    abuseCooldownUntil,
    verifiedOrderContext,
    customerOrderProfile,
    legitimacyVerdict,
    sizeExchangeContext,
    customerCanResumeAi,
    handoverIntentTrigger,
  };
}

function mergeStageMetadataOntoSession(
  session: ChatSessionDto,
  meta: {
    erpReceiptCrossCheck: ErpReceiptCrossCheck | null;
    abuseStrikeSnapshot: AbuseStrikeSnapshot | null;
    receiptVerificationSummary: ReceiptVerificationSummary | null;
    evidenceClarificationTurns: number | null;
    receiptVerificationOutcome: ReceiptVerificationOutcome | null;
    abuseRestrictionLevel: AbuseRestrictionLevel | null;
    abuseCooldownUntil: string | null;
    verifiedOrderContext?: VerifiedOrderProofContext | null;
    customerOrderProfile?: CustomerOrderProfile | null;
    legitimacyVerdict?: CustomerLegitimacyVerdict | null;
    sizeExchangeContext?: SizeExchangeSessionContext | null;
    customerCanResumeAi?: boolean | null;
    handoverIntentTrigger?: SmartHandoverTrigger | null;
  },
): ChatSessionDto {
  const effectiveSummary =
    session.receiptVerificationSummary ??
    meta.receiptVerificationSummary ??
    session.handoverSummary?.receiptVerificationSummary ??
    null;
  const effectiveAbuseSnapshot =
    session.abuseStrikeSnapshot ?? meta.abuseStrikeSnapshot ?? null;
  const effectiveErpCrossCheck =
    session.erpReceiptCrossCheck ?? meta.erpReceiptCrossCheck ?? null;
  const effectiveTurns =
    session.evidenceClarificationTurns ??
    meta.evidenceClarificationTurns ??
    effectiveSummary?.clarificationTurnsUsed;
  const effectiveOutcome =
    session.receiptVerificationOutcome ??
    meta.receiptVerificationOutcome ??
    effectiveSummary?.outcome ??
    null;
  const effectiveRestrictionLevel =
    session.abuseRestrictionLevel ??
    meta.abuseRestrictionLevel ??
    effectiveAbuseSnapshot?.restrictionLevel ??
    effectiveSummary?.abuseRestrictionLevel;
  const effectiveCooldownUntil =
    session.abuseCooldownUntil ??
    meta.abuseCooldownUntil ??
    effectiveAbuseSnapshot?.cooldownUntil ??
    effectiveSummary?.cooldownUntil ??
    null;
  const effectiveVerifiedOrderContext =
    session.verifiedOrderContext ??
    meta.verifiedOrderContext ??
    session.handoverSummary?.verifiedOrderContext ??
    null;
  const effectiveCustomerOrderProfile =
    session.customerOrderProfile ??
    meta.customerOrderProfile ??
    session.handoverSummary?.customerOrderProfile ??
    null;
  const effectiveLegitimacyVerdict =
    session.legitimacyVerdict ??
    meta.legitimacyVerdict ??
    effectiveCustomerOrderProfile?.legitimacyVerdict ??
    session.handoverSummary?.legitimacyVerdict ??
    null;
  const effectiveSizeExchangeContext =
    session.sizeExchangeContext ??
    meta.sizeExchangeContext ??
    session.handoverSummary?.sizeExchangeContext ??
    null;
  const effectiveCanResumeAi =
    session.customerCanResumeAi !== undefined
      ? session.customerCanResumeAi
      : typeof meta.customerCanResumeAi === 'boolean'
        ? meta.customerCanResumeAi
        : undefined;
  const effectiveHandoverTrigger =
    session.handoverIntentTrigger ?? meta.handoverIntentTrigger ?? null;

  return {
    ...session,
    erpReceiptCrossCheck: effectiveErpCrossCheck,
    abuseStrikeSnapshot: effectiveAbuseSnapshot,
    receiptVerificationSummary: effectiveSummary,
    ...(typeof effectiveTurns === 'number'
      ? { evidenceClarificationTurns: effectiveTurns }
      : {}),
    receiptVerificationOutcome: effectiveOutcome,
    ...(effectiveRestrictionLevel
      ? { abuseRestrictionLevel: effectiveRestrictionLevel }
      : {}),
    abuseCooldownUntil: effectiveCooldownUntil,
    ...(effectiveVerifiedOrderContext !== null
      ? { verifiedOrderContext: effectiveVerifiedOrderContext }
      : {}),
    ...(effectiveCustomerOrderProfile !== null
      ? { customerOrderProfile: effectiveCustomerOrderProfile }
      : {}),
    ...(effectiveLegitimacyVerdict !== null
      ? { legitimacyVerdict: effectiveLegitimacyVerdict }
      : {}),
    ...(effectiveSizeExchangeContext !== null
      ? { sizeExchangeContext: effectiveSizeExchangeContext }
      : {}),
    ...(effectiveCanResumeAi !== undefined
      ? { customerCanResumeAi: effectiveCanResumeAi }
      : {}),
    ...(effectiveHandoverTrigger !== null
      ? { handoverIntentTrigger: effectiveHandoverTrigger }
      : {}),
  };
}

/**
 * Extracts structured HTTP 429 / 403 progressive abuse guard errors
 * (`CHAT_ABUSE_COOLDOWN_ACTIVE` / `CHAT_ABUSE_SESSION_LOCKED`) from BFF `ApiFetchResult`.
 * Returns `null` for non-abuse errors (e.g. generic rate limits, 403 OTP mismatches, or 5xx).
 */
export function extractChatAbuseError(
  res:
    | Pick<ApiFetchResult<unknown>, 'ok' | 'status' | 'error'>
    | { ok?: boolean; status?: number; error?: unknown; data?: unknown }
    | null
    | undefined,
): ChatAbuseErrorResult | null {
  if (!res || res.ok === true) {
    return null;
  }
  if (
    typeof res.status === 'number' &&
    res.status !== 429 &&
    res.status !== 403
  ) {
    return null;
  }

  const rootRec = asRecord(res);
  const errRec = asRecord(res.error);
  const detailsRec = asRecord(errRec?.details);

  const codeCandidates: unknown[] = [
    errRec?.code,
    detailsRec?.code,
    detailsRec?.reasonCode,
    detailsRec?.reason_code,
    detailsRec?.errorCode,
    detailsRec?.error_code,
    rootRec?.code,
  ];

  let matchedCode: ChatAbuseErrorCode | null = null;
  for (const candidate of codeCandidates) {
    if (typeof candidate !== 'string') continue;
    const upper = candidate.trim().toUpperCase();
    if (
      upper === 'CHAT_ABUSE_COOLDOWN_ACTIVE' ||
      upper === 'CHAT_ABUSE_SESSION_LOCKED'
    ) {
      matchedCode = upper;
      break;
    }
  }

  const parsedSnapshot = normalizeAbuseStrikeSnapshot(
    detailsRec?.abuseStrikeSnapshot ??
      detailsRec?.abuse_strike_snapshot ??
      errRec?.abuseStrikeSnapshot ??
      errRec?.abuse_strike_snapshot ??
      rootRec?.abuseStrikeSnapshot ??
      rootRec?.abuse_strike_snapshot,
  );

  if (!matchedCode && parsedSnapshot) {
    if (
      parsedSnapshot.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED
    ) {
      matchedCode = 'CHAT_ABUSE_SESSION_LOCKED';
    } else if (
      parsedSnapshot.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
    ) {
      matchedCode = 'CHAT_ABUSE_COOLDOWN_ACTIVE';
    }
  }

  if (!matchedCode) {
    return null;
  }

  const defaultLevel: AbuseRestrictionLevel =
    matchedCode === 'CHAT_ABUSE_SESSION_LOCKED'
      ? AbuseRestrictionLevel.SESSION_LOCKED
      : AbuseRestrictionLevel.UPLOAD_COOLDOWN;

  const restrictionLevel: AbuseRestrictionLevel =
    parsedSnapshot &&
    parsedSnapshot.restrictionLevel !== AbuseRestrictionLevel.NONE
      ? parsedSnapshot.restrictionLevel
      : defaultLevel;

  const fallbackCooldown = detailsRec
    ? pickStr(detailsRec, 'cooldownUntil', 'cooldown_until')
    : null;
  const fallbackStrikes = detailsRec
    ? pickNum(detailsRec, 'strikeCount', 'strike_count')
    : null;
  const fallbackReason = detailsRec
    ? pickStr(detailsRec, 'reasonCode', 'reason_code')
    : null;
  const fallbackRemaining = detailsRec
    ? pickNum(
        detailsRec,
        'remainingUploadsBeforeCooldown',
        'remaining_uploads_before_cooldown',
      )
    : null;

  const abuseStrikeSnapshot: AbuseStrikeSnapshot = {
    strikeCount:
      parsedSnapshot?.strikeCount ??
      (fallbackStrikes !== null
        ? Math.max(0, Math.round(fallbackStrikes))
        : matchedCode === 'CHAT_ABUSE_SESSION_LOCKED'
          ? 3
          : 2),
    restrictionLevel,
    cooldownUntil: parsedSnapshot?.cooldownUntil ?? fallbackCooldown ?? null,
    reasonCode: parsedSnapshot?.reasonCode ?? fallbackReason ?? matchedCode,
    remainingUploadsBeforeCooldown:
      parsedSnapshot?.remainingUploadsBeforeCooldown ??
      (fallbackRemaining !== null
        ? Math.max(0, Math.round(fallbackRemaining))
        : 0),
  };

  const serverMessage = errRec ? pickStr(errRec, 'message') : null;
  const fallbackMessage =
    matchedCode === 'CHAT_ABUSE_SESSION_LOCKED'
      ? 'Phiên hỗ trợ hoặc tài khoản đang tạm khóa do tải lên nhiều tệp không hợp lệ liên tiếp. Vui lòng thử lại sau khi hết thời gian khóa.'
      : 'Tính năng gửi ảnh đính kèm và kết nối chuyên viên đang tạm khóa do gửi ảnh không hợp lệ liên tiếp. Vui lòng thử lại sau khi hết thời gian tạm khóa.';

  return {
    isAbuseBlocked: true,
    code: matchedCode,
    abuseStrikeSnapshot,
    message: serverMessage ?? fallbackMessage,
  };
}

export function normalizeChatSession(raw: unknown): ChatSessionDto | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = pickStr(rec, 'id', 'sessionId');
  if (!id) return null;

  const nowIso = new Date().toISOString();
  const status = normalizeStatus(rec.status);
  const rawChannel = pickStr(rec, 'channel');
  const channel: ChatChannel =
    rawChannel === ChatChannel.ADMIN_MCP || rawChannel === ChatChannel.PARTNER
      ? rawChannel
      : ChatChannel.STOREFRONT;

  const handoverSummary = normalizeHandoverSummaryCard(
    rec.handoverSummary ?? rec.handover_summary_jsonb ?? rec.handover_summary,
  );
  const abuseStrikeSnapshot = normalizeAbuseStrikeSnapshot(
    rec.abuseStrikeSnapshot ??
      rec.abuse_strike_snapshot ??
      rec.abuse_strike_snapshot_jsonb,
  );
  const erpReceiptCrossCheck = normalizeErpReceiptCrossCheck(
    rec.erpReceiptCrossCheck ??
      rec.erp_receipt_cross_check ??
      rec.erp_receipt_cross_check_jsonb,
  );
  const receiptVerificationSummary =
    normalizeReceiptVerificationSummary(
      rec.receiptVerificationSummary ?? rec.receipt_verification_summary,
    ) ??
    handoverSummary?.receiptVerificationSummary ??
    null;

  const rawTurns = pickNum(
    rec,
    'evidenceClarificationTurns',
    'evidence_clarification_turns',
  );
  const evidenceClarificationTurns =
    rawTurns !== null
      ? Math.max(0, Math.round(rawTurns))
      : receiptVerificationSummary
        ? receiptVerificationSummary.clarificationTurnsUsed
        : undefined;
  const receiptVerificationOutcome =
    normalizeReceiptVerificationOutcomeValue(
      rec.receiptVerificationOutcome ?? rec.receipt_verification_outcome,
    ) ??
    receiptVerificationSummary?.outcome ??
    null;
  const abuseRestrictionLevel =
    normalizeAbuseRestrictionLevel(
      rec.abuseRestrictionLevel ?? rec.abuse_restriction_level,
    ) ??
    abuseStrikeSnapshot?.restrictionLevel ??
    receiptVerificationSummary?.abuseRestrictionLevel;
  const abuseCooldownUntil =
    pickStr(rec, 'abuseCooldownUntil', 'abuse_cooldown_until') ??
    abuseStrikeSnapshot?.cooldownUntil ??
    receiptVerificationSummary?.cooldownUntil ??
    null;
  const verifiedOrderContext =
    normalizeVerifiedOrderProofContext(
      rec.verifiedOrderContext ??
        rec.verified_order_context ??
        rec.verified_order_context_jsonb,
    ) ??
    handoverSummary?.verifiedOrderContext ??
    null;
  const customerOrderProfile =
    normalizeCustomerOrderProfile(
      rec.customerOrderProfile ??
        rec.customer_order_profile ??
        rec.customer_order_profile_jsonb,
    ) ??
    handoverSummary?.customerOrderProfile ??
    null;
  const legitimacyVerdict =
    normalizeCustomerLegitimacyVerdict(
      rec.legitimacyVerdict ?? rec.legitimacy_verdict,
    ) ??
    customerOrderProfile?.legitimacyVerdict ??
    handoverSummary?.legitimacyVerdict ??
    null;
  const sizeExchangeContext =
    normalizeSizeExchangeSessionContext(
      rec.sizeExchangeContext ??
        rec.size_exchange_context ??
        rec.size_exchange_context_jsonb,
    ) ??
    handoverSummary?.sizeExchangeContext ??
    null;
  const rawCanResumeAi = rec.customerCanResumeAi ?? rec.customer_can_resume_ai;
  const customerCanResumeAi =
    typeof rawCanResumeAi === 'boolean' ? rawCanResumeAi : undefined;
  const handoverIntentTrigger = normalizeSmartHandoverTrigger(
    rec.handoverIntentTrigger ?? rec.handover_intent_trigger,
  );

  return {
    id,
    sessionCode: pickStr(rec, 'sessionCode', 'session_code') ?? id.slice(0, 12),
    channel,
    status,
    userId: pickStr(rec, 'userId', 'user_id'),
    guestSessionId: pickStr(rec, 'guestSessionId', 'guest_session_id'),
    actorRole: pickStr(rec, 'actorRole', 'actor_role'),
    supplierId: pickStr(rec, 'supplierId', 'supplier_id'),
    title: pickStr(rec, 'title'),
    primaryIntent: pickStr(rec, 'primaryIntent', 'primary_intent'),
    modelName: pickStr(rec, 'modelName', 'model_name'),
    aiMuted:
      rec.aiMuted === true ||
      rec.ai_muted === true ||
      status === ChatSessionStatus.AGENT_HANDLING,
    assignedAgentId: pickStr(rec, 'assignedAgentId', 'assigned_agent_id'),
    assignedAgentName: pickStr(rec, 'assignedAgentName', 'assigned_agent_name'),
    escalationReason: pickStr(rec, 'escalationReason', 'escalation_reason'),
    minConfidence: pickNum(rec, 'minConfidence', 'min_confidence'),
    ragHitCount: pickNum(rec, 'ragHitCount', 'rag_hit_count') ?? 0,
    ragMissCount: pickNum(rec, 'ragMissCount', 'rag_miss_count') ?? 0,
    csatUpCount: pickNum(rec, 'csatUpCount', 'csat_up_count') ?? 0,
    csatDownCount: pickNum(rec, 'csatDownCount', 'csat_down_count') ?? 0,
    messageCount: pickNum(rec, 'messageCount', 'message_count') ?? undefined,
    lastMessagePreview: pickStr(
      rec,
      'lastMessagePreview',
      'last_message_preview',
    ),
    avgLatencyMs: pickNum(rec, 'avgLatencyMs', 'avg_latency_ms'),
    hasSecurityFlags: rec.hasSecurityFlags === true,
    attributedTryonJobId: pickStr(
      rec,
      'attributedTryonJobId',
      'attributed_tryon_job_id',
    ),
    attributedOrderCode: pickStr(
      rec,
      'attributedOrderCode',
      'attributed_order_code',
    ),
    lastMessageAt: pickStr(rec, 'lastMessageAt', 'last_message_at'),
    anonymizedAt: pickStr(rec, 'anonymizedAt', 'anonymized_at'),
    handoverLockedOneWay:
      rec.handoverLockedOneWay === true || rec.handover_locked_one_way === true,
    handoverLockReason: pickStr(
      rec,
      'handoverLockReason',
      'handover_lock_reason',
    ),
    handoverSummary,
    dekStatus: normalizeDekStatus(rec.dekStatus ?? rec.dek_status),
    dekShreddedAt: pickStr(rec, 'dekShreddedAt', 'dek_shredded_at'),
    priorityTier: normalizePriorityTier(rec.priorityTier ?? rec.priority_tier),
    priorityScore: pickNum(rec, 'priorityScore', 'priority_score'),
    slaDueAt: pickStr(rec, 'slaDueAt', 'sla_due_at'),
    escalatedAt: pickStr(rec, 'escalatedAt', 'escalated_at'),
    firstAgentReplyAt: pickStr(rec, 'firstAgentReplyAt', 'first_agent_reply_at'),
    slaBreached: rec.slaBreached === true || rec.sla_breached === true,
    consecutiveUnresolvedTurns:
      pickNum(
        rec,
        'consecutiveUnresolvedTurns',
        'consecutive_unresolved_turns',
      ) ?? undefined,
    orderTotalVnd: pickNum(rec, 'orderTotalVnd', 'order_total_vnd'),
    complaintCategory: normalizeComplaintCategory(
      rec.complaintCategory ?? rec.complaint_category,
    ),
    compensationResult: normalizeCompensationResult(
      rec.compensationResult ??
        rec.compensation_result_jsonb ??
        rec.compensation_result,
    ),
    evidenceRequestedAt: pickStr(
      rec,
      'evidenceRequestedAt',
      'evidence_requested_at',
    ),
    abuseStrikeSnapshot,
    erpReceiptCrossCheck,
    evidenceClarificationTurns,
    receiptVerificationOutcome,
    abuseRestrictionLevel,
    abuseCooldownUntil,
    receiptVerificationSummary,
    verifiedOrderContext,
    customerOrderProfile,
    legitimacyVerdict,
    ...(sizeExchangeContext !== null ? { sizeExchangeContext } : {}),
    ...(customerCanResumeAi !== undefined ? { customerCanResumeAi } : {}),
    handoverIntentTrigger,
    createdAt: pickStr(rec, 'createdAt', 'created_at') ?? nowIso,
    updatedAt: pickStr(rec, 'updatedAt', 'updated_at') ?? nowIso,
  };
}

export function normalizeChatMessage(
  raw: unknown,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
  feedbackByMessageId?: Map<
    string,
    { rating: ChatFeedbackRating; reason?: string | null }
  >,
): UiChatMessage | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const sessionId = pickStr(rec, 'sessionId', 'session_id') ?? undefined;
  const attachments = normalizeReceiptAttachments(rec.attachments, sessionId);

  const content =
    pickStr(
      rec,
      'contentRedacted',
      'content_redacted',
      'content',
      'reply',
      'answer',
      'message',
      'text',
    ) ?? '';

  const id =
    pickStr(rec, 'id', 'messageId', 'message_id') ?? nextLocalChatId('msg');
  const senderType = normalizeSenderType(
    rec.senderType ?? rec.sender_type ?? rec.role,
  );
  // Defensively strip internal RAG citations on Storefront customer chat
  const citations: ChatPolicyCitation[] = [];
  const metadataRec = asRecord(rec.metadata);
  const rawActionCards =
    rec.actionCards ?? rec.action_cards_jsonb ?? metadataRec?.actionCards;
  const actionCards = normalizeActionCards(rawActionCards);
  const sizeExchangeCards = extractSizeExchangeCards(actionCards);
  const showroomAvailability = extractShowroomAvailabilityFromRecord(
    rec,
    metadataRec,
    actionCards,
  );
  const orderConfirmationCard = extractOrderConfirmationCardFromRecord(
    rec,
    metadataRec,
    actionCards,
  );
  if (
    !content &&
    attachments.length === 0 &&
    !showroomAvailability &&
    !orderConfirmationCard
  ) {
    return null;
  }
  const safeO2OMetadata: UiChatMessageMetadata | undefined =
    showroomAvailability || orderConfirmationCard
      ? {
          ...(showroomAvailability ? { showroomAvailability } : {}),
          ...(orderConfirmationCard ? { orderConfirmationCard } : {}),
        }
      : undefined;

  const recommendedProducts = normalizeRecommendedProducts(
    {
      productCards: rec.productCards ?? rec.product_cards_jsonb,
      recommendedProducts: rec.recommendedProducts,
      suggestedProducts: rec.suggestedProducts,
      matchedProducts: rec.matchedProducts,
      products: rec.products,
      recommendations: rec.recommendations,
      actionCards,
    },
    catalogBySlug,
    catalogById,
  );

  const securityRec = asRecord(rec.securityFlags ?? rec.security_flags_jsonb);
  const blockedInjection =
    rec.blockedInjection === true ||
    securityRec?.blocked === true ||
    securityRec?.promptInjectionDetected === true;

  const feedbackFromMap = feedbackByMessageId?.get(id);
  const feedbackRating =
    normalizeRating(rec.feedbackRating ?? rec.feedback_rating) ??
    feedbackFromMap?.rating ??
    null;

  const rawRagStatus = pickStr(rec, 'ragStatus', 'rag_status');
  const ragStatus: ChatRagStatus | undefined =
    rawRagStatus === ChatRagStatus.HIT ||
    rawRagStatus === ChatRagStatus.MISS ||
    rawRagStatus === ChatRagStatus.SKIPPED
      ? rawRagStatus
      : undefined;

  const intentDetected =
    pickStr(rec, 'intentDetected', 'intent_detected') ??
    (metadataRec
      ? pickStr(metadataRec, 'intentDetected', 'intent_detected')
      : null) ??
    undefined;
  const conversationalIntent =
    pickStr(rec, 'conversationalIntent', 'conversational_intent') ??
    (metadataRec
      ? pickStr(metadataRec, 'conversationalIntent', 'conversational_intent')
      : null) ??
    (securityRec
      ? pickStr(securityRec, 'conversationalIntent', 'conversational_intent')
      : null) ??
    undefined;

  const requiresOrderVerification =
    rec.requiresOrderVerification === true ||
    metadataRec?.requiresOrderVerification === true;

  return {
    id,
    sessionId,
    seqNo: pickNum(rec, 'seqNo', 'seq_no') ?? undefined,
    senderType,
    senderName: pickStr(rec, 'senderName', 'sender_name'),
    content,
    createdAt:
      pickStr(rec, 'createdAt', 'created_at') ?? new Date().toISOString(),
    citations,
    recommendedProducts:
      recommendedProducts.length > 0 ? recommendedProducts : undefined,
    ...(actionCards.length > 0 ? { actionCards } : {}),
    ...(sizeExchangeCards.length > 0 ? { sizeExchangeCards } : {}),
    ...(showroomAvailability ? { showroomAvailability } : {}),
    ...(orderConfirmationCard ? { orderConfirmationCard } : {}),
    ...(safeO2OMetadata ? { metadata: safeO2OMetadata } : {}),
    ragStatus,
    ...(intentDetected ? { intentDetected } : {}),
    ...(conversationalIntent ? { conversationalIntent } : {}),
    model: pickStr(rec, 'modelName', 'model_name', 'model', 'modelUsed'),
    traceId: pickStr(rec, 'traceId', 'trace_id'),
    blockedInjection,
    feedbackRating,
    feedbackReason: feedbackFromMap?.reason ?? null,
    attachments: attachments.length > 0 ? attachments : undefined,
    ...(requiresOrderVerification ? { requiresOrderVerification: true } : {}),
  };
}

export function extractSessionList(raw: unknown): ChatSessionDto[] {
  const candidates: unknown[] = [];
  if (Array.isArray(raw)) {
    candidates.push(...raw);
  } else {
    const rec = asRecord(raw);
    if (rec) {
      if (Array.isArray(rec.items)) candidates.push(...rec.items);
      else if (Array.isArray(rec.sessions)) candidates.push(...rec.sessions);
      else if (Array.isArray(rec.data)) candidates.push(...rec.data);
    }
  }
  const sessions: ChatSessionDto[] = [];
  for (const item of candidates) {
    const normalized = normalizeChatSession(item);
    if (normalized) sessions.push(normalized);
  }
  return sessions.sort((a, b) => {
    const aTime = Date.parse(a.lastMessageAt ?? a.updatedAt ?? a.createdAt) || 0;
    const bTime = Date.parse(b.lastMessageAt ?? b.updatedAt ?? b.createdAt) || 0;
    return bTime - aTime;
  });
}

export function extractSingleSession(raw: unknown): ChatSessionDto | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (rec.session) {
    const base = normalizeChatSession(rec.session);
    if (!base) return null;
    return mergeStageMetadataOntoSession(base, extractTopLevelStageMetadata(rec));
  }
  return normalizeChatSession(rec);
}

export function extractSessionDetail(
  raw: unknown,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
): {
  session: ChatSessionDto | null;
  messages: UiChatMessage[];
  attachments: ChatReceiptAttachment[];
  receiptExtraction: ReceiptSemanticExtraction | null;
  erpReceiptCrossCheck: ErpReceiptCrossCheck | null;
  abuseStrikeSnapshot: AbuseStrikeSnapshot | null;
  receiptVerificationSummary: ReceiptVerificationSummary | null;
  evidenceClarificationTurns: number | null;
  receiptVerificationOutcome: ReceiptVerificationOutcome | null;
  abuseRestrictionLevel: AbuseRestrictionLevel | null;
  abuseCooldownUntil: string | null;
  verifiedOrderContext: VerifiedOrderProofContext | null;
  customerOrderProfile: CustomerOrderProfile | null;
  legitimacyVerdict: CustomerLegitimacyVerdict | null;
  sizeExchangeContext: SizeExchangeSessionContext | null;
} {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      session: null,
      messages: [],
      attachments: [],
      receiptExtraction: null,
      erpReceiptCrossCheck: null,
      abuseStrikeSnapshot: null,
      receiptVerificationSummary: null,
      evidenceClarificationTurns: null,
      receiptVerificationOutcome: null,
      abuseRestrictionLevel: null,
      abuseCooldownUntil: null,
      verifiedOrderContext: null,
      customerOrderProfile: null,
      legitimacyVerdict: null,
      sizeExchangeContext: null,
    };
  }

  const topMeta = extractTopLevelStageMetadata(rec);
  const rawSession = rec.session
    ? normalizeChatSession(rec.session)
    : normalizeChatSession(rec);
  const session = rawSession
    ? mergeStageMetadataOntoSession(rawSession, topMeta)
    : null;

  const sessionAttachments = normalizeReceiptAttachments(
    rec.attachments,
    session?.id,
  );
  const attachmentsByMessageId = new Map<string, ChatReceiptAttachment[]>();
  for (const att of sessionAttachments) {
    if (!att.messageId) continue;
    const list = attachmentsByMessageId.get(att.messageId) ?? [];
    list.push(att);
    attachmentsByMessageId.set(att.messageId, list);
  }

  const feedbackByMessageId = new Map<
    string,
    { rating: ChatFeedbackRating; reason?: string | null }
  >();
  const rawAnnotations = Array.isArray(rec.feedbackAnnotations)
    ? (rec.feedbackAnnotations as ChatFeedbackAnnotationDto[])
    : [];
  for (const ann of rawAnnotations) {
    const annRec = asRecord(ann);
    if (!annRec) continue;
    const msgId = pickStr(annRec, 'messageId', 'message_id');
    const rating = normalizeRating(annRec.rating);
    if (msgId && rating) {
      feedbackByMessageId.set(msgId, {
        rating,
        reason: pickStr(annRec, 'note', 'reason'),
      });
    }
  }

  const rawMessages = Array.isArray(rec.messages)
    ? (rec.messages as ChatMessageDto[])
    : [];
  const messages: UiChatMessage[] = [];
  for (const rawMsg of rawMessages) {
    const normalized = normalizeChatMessage(
      rawMsg,
      catalogBySlug,
      catalogById,
      feedbackByMessageId,
    );
    if (normalized) {
      const linked = attachmentsByMessageId.get(normalized.id);
      if (linked && linked.length > 0) {
        const mergedMap = new Map<string, ChatReceiptAttachment>();
        for (const a of normalized.attachments ?? []) mergedMap.set(a.id, a);
        for (const a of linked) mergedMap.set(a.id, a);
        normalized.attachments = Array.from(mergedMap.values());
      }
      messages.push(normalized);
    }
  }

  messages.sort((a, b) => {
    if (typeof a.seqNo === 'number' && typeof b.seqNo === 'number') {
      return a.seqNo - b.seqNo;
    }
    return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
  });

  let latestAttachmentExtraction: ReceiptSemanticExtraction | null = null;
  let latestAttachmentCrossCheck: ErpReceiptCrossCheck | null = null;
  let latestAttachmentVerifiedOrder: VerifiedOrderProofContext | null = null;
  for (let i = sessionAttachments.length - 1; i >= 0; i -= 1) {
    if (!latestAttachmentExtraction && sessionAttachments[i].receiptExtraction) {
      latestAttachmentExtraction = sessionAttachments[i].receiptExtraction ?? null;
    }
    if (!latestAttachmentCrossCheck && sessionAttachments[i].erpReceiptCrossCheck) {
      latestAttachmentCrossCheck = sessionAttachments[i].erpReceiptCrossCheck ?? null;
    }
    if (
      !latestAttachmentVerifiedOrder &&
      sessionAttachments[i].verifiedOrderContext
    ) {
      latestAttachmentVerifiedOrder =
        sessionAttachments[i].verifiedOrderContext ?? null;
    }
  }

  const effectiveVerifiedOrderContext =
    session?.verifiedOrderContext ??
    topMeta.verifiedOrderContext ??
    latestAttachmentVerifiedOrder ??
    null;
  const effectiveCustomerOrderProfile =
    session?.customerOrderProfile ?? topMeta.customerOrderProfile ?? null;
  const effectiveLegitimacyVerdict =
    session?.legitimacyVerdict ??
    topMeta.legitimacyVerdict ??
    effectiveCustomerOrderProfile?.legitimacyVerdict ??
    null;
  const effectiveSizeExchangeContext =
    session?.sizeExchangeContext ?? topMeta.sizeExchangeContext ?? null;
  const enrichedSession =
    session &&
    ((effectiveVerifiedOrderContext && !session.verifiedOrderContext) ||
      (effectiveCustomerOrderProfile && !session.customerOrderProfile) ||
      (effectiveLegitimacyVerdict && !session.legitimacyVerdict) ||
      (effectiveSizeExchangeContext && !session.sizeExchangeContext))
      ? {
          ...session,
          ...(effectiveVerifiedOrderContext && !session.verifiedOrderContext
            ? { verifiedOrderContext: effectiveVerifiedOrderContext }
            : {}),
          ...(effectiveCustomerOrderProfile && !session.customerOrderProfile
            ? { customerOrderProfile: effectiveCustomerOrderProfile }
            : {}),
          ...(effectiveLegitimacyVerdict && !session.legitimacyVerdict
            ? { legitimacyVerdict: effectiveLegitimacyVerdict }
            : {}),
          ...(effectiveSizeExchangeContext && !session.sizeExchangeContext
            ? { sizeExchangeContext: effectiveSizeExchangeContext }
            : {}),
        }
      : session;

  return {
    session: enrichedSession,
    messages,
    attachments: sessionAttachments,
    receiptExtraction: topMeta.receiptExtraction ?? latestAttachmentExtraction,
    erpReceiptCrossCheck:
      enrichedSession?.erpReceiptCrossCheck ??
      topMeta.erpReceiptCrossCheck ??
      latestAttachmentCrossCheck,
    abuseStrikeSnapshot:
      enrichedSession?.abuseStrikeSnapshot ?? topMeta.abuseStrikeSnapshot,
    receiptVerificationSummary:
      enrichedSession?.receiptVerificationSummary ??
      topMeta.receiptVerificationSummary,
    evidenceClarificationTurns:
      enrichedSession?.evidenceClarificationTurns ??
      topMeta.evidenceClarificationTurns,
    receiptVerificationOutcome:
      enrichedSession?.receiptVerificationOutcome ??
      topMeta.receiptVerificationOutcome,
    abuseRestrictionLevel:
      enrichedSession?.abuseRestrictionLevel ?? topMeta.abuseRestrictionLevel,
    abuseCooldownUntil:
      enrichedSession?.abuseCooldownUntil ?? topMeta.abuseCooldownUntil,
    verifiedOrderContext: effectiveVerifiedOrderContext,
    customerOrderProfile: effectiveCustomerOrderProfile,
    legitimacyVerdict: effectiveLegitimacyVerdict,
    sizeExchangeContext: effectiveSizeExchangeContext,
  };
}

export function extractSendMessageResult(
  raw: unknown,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
): SendMessageNormalizedResult {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      session: null,
      userMessage: null,
      assistantMessage: null,
      receiptExtraction: null,
      erpReceiptCrossCheck: null,
      abuseStrikeSnapshot: null,
      receiptVerificationSummary: null,
      evidenceClarificationTurns: null,
      receiptVerificationOutcome: null,
      abuseRestrictionLevel: null,
      abuseCooldownUntil: null,
      customerOrderProfile: null,
      legitimacyVerdict: null,
      aiMuted: false,
      autoEscalated: false,
      requiresOrderVerification: false,
      status: null,
    };
  }

  const topMeta = extractTopLevelStageMetadata(rec);
  const chatResponseRec = asRecord(rec.chatResponse);
  const rawSession = rec.session ? normalizeChatSession(rec.session) : null;
  const session = rawSession
    ? mergeStageMetadataOntoSession(rawSession, topMeta)
    : null;
  const userMessage = rec.userMessage
    ? normalizeChatMessage(rec.userMessage, catalogBySlug, catalogById)
    : null;

  let assistantMessage: UiChatMessage | null = null;
  const rawAssistant = rec.assistantMessage ?? rec.aiMessage ?? null;
  if (rawAssistant) {
    const baseRec = asRecord(rawAssistant);
    if (baseRec) {
      const mergedRec: Record<string, unknown> = {
        ...baseRec,
        ragCitations: [],
        citations: [],
        productCards:
          baseRec.productCards ??
          rec.productCards ??
          rec.recommendedProducts ??
          rec.suggestedProducts,
        actionCards:
          baseRec.actionCards ??
          baseRec.action_cards_jsonb ??
          rec.actionCards ??
          chatResponseRec?.actionCards,
        showroomAvailability:
          baseRec.showroomAvailability ??
          baseRec.showroom_availability ??
          asRecord(baseRec.metadata)?.showroomAvailability ??
          rec.showroomAvailability ??
          chatResponseRec?.showroomAvailability ??
          asRecord(rec.metadata)?.showroomAvailability ??
          asRecord(chatResponseRec?.metadata)?.showroomAvailability,
        orderConfirmationCard:
          baseRec.orderConfirmationCard ??
          baseRec.order_confirmation_card ??
          asRecord(baseRec.metadata)?.orderConfirmationCard ??
          rec.orderConfirmationCard ??
          chatResponseRec?.orderConfirmationCard ??
          asRecord(rec.metadata)?.orderConfirmationCard ??
          asRecord(chatResponseRec?.metadata)?.orderConfirmationCard,
        ragStatus:
          baseRec.ragStatus ??
          baseRec.rag_status ??
          rec.ragStatus ??
          chatResponseRec?.ragStatus,
        intentDetected:
          baseRec.intentDetected ??
          baseRec.intent_detected ??
          rec.intentDetected ??
          chatResponseRec?.intentDetected,
        conversationalIntent:
          baseRec.conversationalIntent ??
          baseRec.conversational_intent ??
          rec.conversationalIntent ??
          chatResponseRec?.conversationalIntent,
      };
      assistantMessage = normalizeChatMessage(
        mergedRec,
        catalogBySlug,
        catalogById,
      );
    }
  } else if (
    !session?.aiMuted &&
    rec.aiMuted !== true &&
    pickStr(rec, 'reply', 'answer', 'assistantReply')
  ) {
    const replyText = pickStr(rec, 'reply', 'answer', 'assistantReply') ?? '';
    // Defensively strip internal RAG citations on Storefront customer chat
    const citations: ChatPolicyCitation[] = [];
    const actionCards = normalizeActionCards(
      rec.actionCards ?? chatResponseRec?.actionCards,
    );
    const sizeExchangeCards = extractSizeExchangeCards(actionCards);
    const flatMetadataRec = asRecord(rec.metadata) ?? asRecord(chatResponseRec?.metadata);
    const showroomAvailability = extractShowroomAvailabilityFromRecord(
      rec,
      flatMetadataRec,
      actionCards,
    );
    const orderConfirmationCard = extractOrderConfirmationCardFromRecord(
      rec,
      flatMetadataRec,
      actionCards,
    );
    const safeFlatMetadata: UiChatMessageMetadata | undefined =
      showroomAvailability || orderConfirmationCard
        ? {
            ...(showroomAvailability ? { showroomAvailability } : {}),
            ...(orderConfirmationCard ? { orderConfirmationCard } : {}),
          }
        : undefined;
    const recommendedProducts = normalizeRecommendedProducts(
      {
        ...rec,
        actionCards,
      },
      catalogBySlug,
      catalogById,
    );
    const flatRagRaw =
      pickStr(rec, 'ragStatus', 'rag_status') ??
      (chatResponseRec
        ? pickStr(chatResponseRec, 'ragStatus', 'rag_status')
        : null);
    const flatRagStatus: ChatRagStatus | undefined =
      flatRagRaw === ChatRagStatus.HIT ||
      flatRagRaw === ChatRagStatus.MISS ||
      flatRagRaw === ChatRagStatus.SKIPPED
        ? flatRagRaw
        : undefined;
    const flatIntentDetected =
      pickStr(rec, 'intentDetected', 'intent_detected') ??
      (chatResponseRec
        ? pickStr(chatResponseRec, 'intentDetected', 'intent_detected')
        : null) ??
      undefined;
    const flatConversationalIntent =
      pickStr(rec, 'conversationalIntent', 'conversational_intent') ??
      (chatResponseRec
        ? pickStr(
            chatResponseRec,
            'conversationalIntent',
            'conversational_intent',
          )
        : null) ??
      undefined;
    assistantMessage = {
      id:
        pickStr(rec, 'assistantMessageId', 'messageId') ?? nextLocalChatId('ast'),
      sessionId: session?.id ?? pickStr(rec, 'sessionId') ?? undefined,
      senderType: ChatSenderType.AI_ASSISTANT,
      content: replyText,
      createdAt: new Date().toISOString(),
      citations,
      recommendedProducts:
        recommendedProducts.length > 0 ? recommendedProducts : undefined,
      ...(actionCards.length > 0 ? { actionCards } : {}),
      ...(sizeExchangeCards.length > 0 ? { sizeExchangeCards } : {}),
      ...(showroomAvailability ? { showroomAvailability } : {}),
      ...(orderConfirmationCard ? { orderConfirmationCard } : {}),
      ...(safeFlatMetadata ? { metadata: safeFlatMetadata } : {}),
      ...(flatRagStatus ? { ragStatus: flatRagStatus } : {}),
      ...(flatIntentDetected ? { intentDetected: flatIntentDetected } : {}),
      ...(flatConversationalIntent
        ? { conversationalIntent: flatConversationalIntent }
        : {}),
      model: pickStr(rec, 'model', 'modelName', 'modelUsed'),
      traceId: pickStr(rec, 'traceId'),
      blockedInjection: rec.blockedInjection === true,
    };
  }

  const requiresOrderVerification =
    rec.requiresOrderVerification === true ||
    chatResponseRec?.requiresOrderVerification === true ||
    assistantMessage?.requiresOrderVerification === true;

  if (requiresOrderVerification && assistantMessage) {
    assistantMessage = {
      ...assistantMessage,
      requiresOrderVerification: true,
    };
  }

  const status = session?.status ?? (rec.status ? normalizeStatus(rec.status) : null);
  const aiMuted =
    session?.aiMuted === true ||
    rec.aiMuted === true ||
    status === ChatSessionStatus.AGENT_HANDLING;
  const autoEscalated =
    typeof rec.autoEscalated === 'boolean'
      ? rec.autoEscalated
      : rec.escalated === true ||
        status === ChatSessionStatus.ESCALATED_TO_HUMAN;

  return {
    session,
    userMessage,
    assistantMessage,
    receiptExtraction: topMeta.receiptExtraction,
    erpReceiptCrossCheck:
      session?.erpReceiptCrossCheck ?? topMeta.erpReceiptCrossCheck,
    abuseStrikeSnapshot:
      session?.abuseStrikeSnapshot ?? topMeta.abuseStrikeSnapshot,
    receiptVerificationSummary:
      session?.receiptVerificationSummary ?? topMeta.receiptVerificationSummary,
    evidenceClarificationTurns:
      session?.evidenceClarificationTurns ?? topMeta.evidenceClarificationTurns,
    receiptVerificationOutcome:
      session?.receiptVerificationOutcome ?? topMeta.receiptVerificationOutcome,
    abuseRestrictionLevel:
      session?.abuseRestrictionLevel ?? topMeta.abuseRestrictionLevel,
    abuseCooldownUntil:
      session?.abuseCooldownUntil ?? topMeta.abuseCooldownUntil,
    verifiedOrderContext:
      session?.verifiedOrderContext ?? topMeta.verifiedOrderContext,
    customerOrderProfile:
      session?.customerOrderProfile ?? topMeta.customerOrderProfile,
    legitimacyVerdict:
      session?.legitimacyVerdict ??
      topMeta.legitimacyVerdict ??
      session?.customerOrderProfile?.legitimacyVerdict ??
      topMeta.customerOrderProfile?.legitimacyVerdict ??
      null,
    sizeExchangeContext:
      session?.sizeExchangeContext ?? topMeta.sizeExchangeContext ?? null,
    customerCanResumeAi:
      session?.customerCanResumeAi ?? topMeta.customerCanResumeAi,
    handoverIntentTrigger:
      session?.handoverIntentTrigger ?? topMeta.handoverIntentTrigger,
    aiMuted,
    autoEscalated,
    requiresOrderVerification,
    status,
  };
}

export function extractUploadAttachmentResult(
  raw: unknown,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
  fallbackSessionId?: string,
): UploadAttachmentNormalizedResult {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      session: null,
      message: null,
      systemMessage: null,
      attachment: null,
      receiptExtraction: null,
      erpReceiptCrossCheck: null,
      abuseStrikeSnapshot: null,
      receiptVerificationSummary: null,
      evidenceClarificationTurns: null,
      receiptVerificationOutcome: null,
      abuseRestrictionLevel: null,
      abuseCooldownUntil: null,
      verifiedOrderContext: null,
      customerOrderProfile: null,
      legitimacyVerdict: null,
      customerCanResumeAi: null,
      handoverIntentTrigger: null,
      autoEscalated: false,
      status: null,
    };
  }

  const topMeta = extractTopLevelStageMetadata(rec);
  const rawSession = rec.session ? normalizeChatSession(rec.session) : null;
  const resolvedSessionId = rawSession?.id ?? fallbackSessionId;
  const rawAttachment = normalizeReceiptAttachment(
    rec.attachment,
    resolvedSessionId,
  );
  const receiptExtraction =
    rawAttachment?.receiptExtraction ?? topMeta.receiptExtraction ?? null;
  const erpReceiptCrossCheck =
    topMeta.erpReceiptCrossCheck ??
    rawAttachment?.erpReceiptCrossCheck ??
    rawSession?.erpReceiptCrossCheck ??
    null;
  const abuseStrikeSnapshot =
    topMeta.abuseStrikeSnapshot ?? rawSession?.abuseStrikeSnapshot ?? null;
  const verifiedOrderContext =
    topMeta.verifiedOrderContext ??
    rawAttachment?.verifiedOrderContext ??
    rawSession?.verifiedOrderContext ??
    null;
  const attachment: ChatReceiptAttachment | null = rawAttachment
    ? {
        ...rawAttachment,
        receiptExtraction:
          rawAttachment.receiptExtraction ?? receiptExtraction,
        erpReceiptCrossCheck:
          rawAttachment.erpReceiptCrossCheck ?? erpReceiptCrossCheck,
        ...(verifiedOrderContext && !rawAttachment.verifiedOrderContext
          ? { verifiedOrderContext }
          : {}),
      }
    : null;
  const session: ChatSessionDto | null = rawSession
    ? mergeStageMetadataOntoSession(rawSession, {
        ...topMeta,
        erpReceiptCrossCheck,
        abuseStrikeSnapshot,
        verifiedOrderContext,
      })
    : null;

  let message: UiChatMessage | null = null;
  const rawMessage = rec.message ?? rec.userMessage;
  if (rawMessage) {
    message = normalizeChatMessage(rawMessage, catalogBySlug, catalogById);
  }
  if (message && attachment) {
    const existingList = message.attachments ?? [];
    const existingIdx = existingList.findIndex((a) => a.id === attachment.id);
    if (existingIdx >= 0) {
      const updatedList = [...existingList];
      updatedList[existingIdx] = {
        ...updatedList[existingIdx],
        ...attachment,
        receiptExtraction:
          attachment.receiptExtraction ??
          updatedList[existingIdx].receiptExtraction,
        erpReceiptCrossCheck:
          attachment.erpReceiptCrossCheck ??
          updatedList[existingIdx].erpReceiptCrossCheck,
      };
      message = { ...message, attachments: updatedList };
    } else {
      message = { ...message, attachments: [...existingList, attachment] };
    }
  } else if (!message && attachment) {
    message = {
      id: attachment.messageId ?? `att-msg-${attachment.id}`,
      sessionId: attachment.sessionId,
      senderType: ChatSenderType.USER,
      content: `Đã gửi ảnh đính kèm${attachment.orderCode ? ` cho đơn ${attachment.orderCode}` : ''}.`,
      createdAt: attachment.createdAt,
      attachments: [attachment],
    };
  }

  const rawSystemMessage =
    rec.systemMessage ??
    rec.system_message ??
    rec.assistantMessage ??
    rec.aiMessage ??
    null;
  const systemMessage = rawSystemMessage
    ? normalizeChatMessage(rawSystemMessage, catalogBySlug, catalogById)
    : null;

  const status =
    session?.status ?? (rec.status ? normalizeStatus(rec.status) : null);
  const autoEscalated =
    typeof rec.autoEscalated === 'boolean'
      ? rec.autoEscalated
      : status === ChatSessionStatus.ESCALATED_TO_HUMAN;

  return {
    session,
    message,
    systemMessage,
    attachment,
    receiptExtraction,
    erpReceiptCrossCheck,
    abuseStrikeSnapshot,
    receiptVerificationSummary:
      session?.receiptVerificationSummary ?? topMeta.receiptVerificationSummary,
    evidenceClarificationTurns:
      session?.evidenceClarificationTurns ?? topMeta.evidenceClarificationTurns,
    receiptVerificationOutcome:
      session?.receiptVerificationOutcome ?? topMeta.receiptVerificationOutcome,
    abuseRestrictionLevel:
      session?.abuseRestrictionLevel ?? topMeta.abuseRestrictionLevel,
    abuseCooldownUntil:
      session?.abuseCooldownUntil ?? topMeta.abuseCooldownUntil,
    verifiedOrderContext,
    customerOrderProfile:
      session?.customerOrderProfile ?? topMeta.customerOrderProfile,
    legitimacyVerdict:
      session?.legitimacyVerdict ??
      topMeta.legitimacyVerdict ??
      session?.customerOrderProfile?.legitimacyVerdict ??
      topMeta.customerOrderProfile?.legitimacyVerdict ??
      null,
    sizeExchangeContext:
      session?.sizeExchangeContext ?? topMeta.sizeExchangeContext ?? null,
    customerCanResumeAi:
      session?.customerCanResumeAi ?? topMeta.customerCanResumeAi,
    handoverIntentTrigger:
      session?.handoverIntentTrigger ?? topMeta.handoverIntentTrigger,
    autoEscalated,
    status,
  };
}

/**
 * Normalizes both top-level Socket.io event payloads (ChatMessageEventPayload, etc.)
 * and BFF envelope payloads (`{ event, sessionId, channel, status, aiMuted, payload, timestamp }`).
 */
export function unwrapChatSocketPayload(raw: unknown): NormalizedSocketChatEvent {
  const rec = asRecord(raw) ?? {};
  const inner = asRecord(rec.payload) ?? {};

  const sessionId =
    pickStr(rec, 'sessionId', 'session_id') ??
    pickStr(inner, 'sessionId', 'session_id');
  const rawStatus = rec.status ?? inner.status;
  const status = rawStatus ? normalizeStatus(rawStatus) : undefined;
  const aiMuted =
    typeof rec.aiMuted === 'boolean'
      ? rec.aiMuted
      : typeof inner.aiMuted === 'boolean'
        ? inner.aiMuted
        : undefined;

  const rawMessage = asRecord(
    inner.message ?? rec.message ?? inner.systemMessage ?? rec.systemMessage,
  );
  const rawAttachment = asRecord(inner.attachment ?? rec.attachment);
  const handoverLockedOneWay =
    typeof inner.handoverLockedOneWay === 'boolean'
      ? inner.handoverLockedOneWay
      : typeof rec.handoverLockedOneWay === 'boolean'
        ? rec.handoverLockedOneWay
        : typeof inner.handover_locked_one_way === 'boolean'
          ? inner.handover_locked_one_way
          : undefined;
  const handoverLockReason =
    pickStr(inner, 'handoverLockReason', 'handover_lock_reason') ??
    pickStr(rec, 'handoverLockReason', 'handover_lock_reason');
  const isTyping =
    typeof inner.isTyping === 'boolean'
      ? inner.isTyping
      : typeof rec.isTyping === 'boolean'
        ? rec.isTyping
        : undefined;
  const stageLabel =
    pickStr(inner, 'stageLabel', 'stage_label') ??
    pickStr(rec, 'stageLabel', 'stage_label');
  const streamId =
    pickStr(inner, 'streamId', 'stream_id') ??
    pickStr(rec, 'streamId', 'stream_id');
  const delta =
    typeof inner.delta === 'string'
      ? inner.delta
      : typeof rec.delta === 'string'
        ? rec.delta
        : undefined;
  const accumulatedText =
    typeof inner.accumulatedText === 'string'
      ? inner.accumulatedText
      : typeof rec.accumulatedText === 'string'
        ? rec.accumulatedText
        : undefined;
  const done =
    typeof inner.done === 'boolean'
      ? inner.done
      : typeof rec.done === 'boolean'
        ? rec.done
        : undefined;
  const rawSenderType = inner.senderType ?? rec.senderType;
  const senderType = rawSenderType
    ? normalizeSenderType(rawSenderType)
    : undefined;
  const priorityTier = normalizePriorityTier(
    inner.priorityTier ??
      inner.priority_tier ??
      rec.priorityTier ??
      rec.priority_tier,
  );
  const priorityScore =
    pickNum(inner, 'priorityScore', 'priority_score') ??
    pickNum(rec, 'priorityScore', 'priority_score');
  const slaDueAt =
    pickStr(inner, 'slaDueAt', 'sla_due_at') ??
    pickStr(rec, 'slaDueAt', 'sla_due_at');
  const complaintCategory = normalizeComplaintCategory(
    inner.complaintCategory ??
      inner.complaint_category ??
      rec.complaintCategory ??
      rec.complaint_category,
  );
  const handoverSummary = normalizeHandoverSummaryCard(
    inner.handoverSummary ??
      inner.handover_summary ??
      rec.handoverSummary ??
      rec.handover_summary,
  );
  const compensationResult = normalizeCompensationResult(
    inner.compensationResult ??
      inner.compensation_result ??
      inner.compensation_result_jsonb ??
      rec.compensationResult ??
      rec.compensation_result ??
      rec.compensation_result_jsonb,
  );
  const innerMeta = extractTopLevelStageMetadata(inner);
  const recMeta = extractTopLevelStageMetadata(rec);
  const rawSession = normalizeChatSession(inner.session ?? rec.session);
  const mergedMeta = {
    erpReceiptCrossCheck:
      innerMeta.erpReceiptCrossCheck ?? recMeta.erpReceiptCrossCheck,
    abuseStrikeSnapshot:
      innerMeta.abuseStrikeSnapshot ?? recMeta.abuseStrikeSnapshot,
    receiptVerificationSummary:
      innerMeta.receiptVerificationSummary ?? recMeta.receiptVerificationSummary,
    evidenceClarificationTurns:
      innerMeta.evidenceClarificationTurns ?? recMeta.evidenceClarificationTurns,
    receiptVerificationOutcome:
      innerMeta.receiptVerificationOutcome ?? recMeta.receiptVerificationOutcome,
    abuseRestrictionLevel:
      innerMeta.abuseRestrictionLevel ?? recMeta.abuseRestrictionLevel,
    abuseCooldownUntil:
      innerMeta.abuseCooldownUntil ?? recMeta.abuseCooldownUntil,
    verifiedOrderContext:
      innerMeta.verifiedOrderContext ?? recMeta.verifiedOrderContext,
    customerOrderProfile:
      innerMeta.customerOrderProfile ?? recMeta.customerOrderProfile,
    legitimacyVerdict:
      innerMeta.legitimacyVerdict ?? recMeta.legitimacyVerdict,
    customerCanResumeAi:
      innerMeta.customerCanResumeAi ?? recMeta.customerCanResumeAi,
    handoverIntentTrigger:
      innerMeta.handoverIntentTrigger ?? recMeta.handoverIntentTrigger,
  };
  const session = rawSession
    ? mergeStageMetadataOntoSession(rawSession, mergedMeta)
    : null;

  return {
    event: pickStr(rec, 'event') ?? undefined,
    sessionId,
    status,
    aiMuted,
    handoverLockedOneWay,
    handoverLockReason,
    assignedAgentName:
      pickStr(inner, 'assignedAgentName', 'agentName', 'senderName') ??
      pickStr(rec, 'assignedAgentName', 'agentName', 'senderName'),
    reason: pickStr(inner, 'reason') ?? pickStr(rec, 'reason'),
    priorityTier,
    priorityScore,
    slaDueAt,
    complaintCategory,
    handoverSummary,
    compensationResult,
    erpReceiptCrossCheck:
      session?.erpReceiptCrossCheck ?? mergedMeta.erpReceiptCrossCheck,
    abuseStrikeSnapshot:
      session?.abuseStrikeSnapshot ?? mergedMeta.abuseStrikeSnapshot,
    receiptVerificationSummary:
      session?.receiptVerificationSummary ??
      mergedMeta.receiptVerificationSummary,
    evidenceClarificationTurns:
      session?.evidenceClarificationTurns ??
      mergedMeta.evidenceClarificationTurns,
    receiptVerificationOutcome:
      session?.receiptVerificationOutcome ??
      mergedMeta.receiptVerificationOutcome,
    abuseRestrictionLevel:
      session?.abuseRestrictionLevel ?? mergedMeta.abuseRestrictionLevel,
    abuseCooldownUntil:
      session?.abuseCooldownUntil ?? mergedMeta.abuseCooldownUntil,
    verifiedOrderContext:
      session?.verifiedOrderContext ?? mergedMeta.verifiedOrderContext,
    customerOrderProfile:
      session?.customerOrderProfile ?? mergedMeta.customerOrderProfile,
    legitimacyVerdict:
      session?.legitimacyVerdict ??
      mergedMeta.legitimacyVerdict ??
      session?.customerOrderProfile?.legitimacyVerdict ??
      mergedMeta.customerOrderProfile?.legitimacyVerdict ??
      null,
    customerCanResumeAi:
      session?.customerCanResumeAi ?? mergedMeta.customerCanResumeAi,
    handoverIntentTrigger:
      session?.handoverIntentTrigger ?? mergedMeta.handoverIntentTrigger,
    session,
    isTyping,
    stageLabel,
    streamId,
    delta,
    accumulatedText,
    done,
    senderType,
    senderName:
      pickStr(inner, 'senderName', 'assignedAgentName') ??
      pickStr(rec, 'senderName', 'assignedAgentName'),
    messageRaw: rawMessage,
    attachmentRaw: rawAttachment,
    timestamp:
      pickStr(rec, 'timestamp', 'emittedAt') ??
      pickStr(inner, 'timestamp') ??
      new Date().toISOString(),
  };
}

export function upsertChatMessage(
  prev: UiChatMessage[],
  rawIncoming: UiChatMessage,
): UiChatMessage[] {
  const incoming: UiChatMessage = {
    ...rawIncoming,
    citations: [],
    ...(rawIncoming.attachments && rawIncoming.attachments.length > 0
      ? {
          attachments: rawIncoming.attachments.map((att) => {
            const safeRedacted =
              sanitizeServerAttachmentImageUrl(att.redactedUrl) || null;
            const safeImage =
              safeRedacted ?? sanitizeServerAttachmentImageUrl(att.imageUrl);
            return {
              ...att,
              ...(att.redactedUrl !== undefined || safeRedacted !== null
                ? { redactedUrl: safeRedacted }
                : {}),
              imageUrl: safeImage,
            };
          }),
        }
      : {}),
  };

  const existingIdx = prev.findIndex((m) => m.id === incoming.id);
  if (existingIdx >= 0) {
    const existing = prev[existingIdx];
    const next = [...prev];
    const mergedAttachments =
      incoming.attachments && incoming.attachments.length > 0
        ? incoming.attachments.map((incAtt) => {
            const existAtt = existing.attachments?.find(
              (a) => a.id === incAtt.id,
            );
            if (!existAtt) {
              return incAtt;
            }
            const mergedRedactedUrl =
              incAtt.redactedUrl ?? existAtt.redactedUrl;
            return {
              ...existAtt,
              ...incAtt,
              ...(mergedRedactedUrl !== undefined
                ? { redactedUrl: mergedRedactedUrl }
                : {}),
              imageUrl: mergedRedactedUrl || incAtt.imageUrl,
              piiRedacted: incAtt.piiRedacted ?? existAtt.piiRedacted,
              redactedBoxCount: Math.max(
                existAtt.redactedBoxCount ?? 0,
                incAtt.redactedBoxCount ?? 0,
              ),
              receiptExtraction:
                incAtt.receiptExtraction ?? existAtt.receiptExtraction,
              erpReceiptCrossCheck:
                incAtt.erpReceiptCrossCheck ?? existAtt.erpReceiptCrossCheck,
              verifiedOrderContext:
                incAtt.verifiedOrderContext ?? existAtt.verifiedOrderContext,
            };
          })
        : existing.attachments;
    next[existingIdx] = {
      ...existing,
      ...incoming,
      citations: [],
      attachments: mergedAttachments,
      actionCards:
        incoming.actionCards && incoming.actionCards.length > 0
          ? incoming.actionCards
          : existing.actionCards,
      sizeExchangeCards:
        incoming.sizeExchangeCards && incoming.sizeExchangeCards.length > 0
          ? incoming.sizeExchangeCards
          : existing.sizeExchangeCards,
      showroomAvailability:
        incoming.showroomAvailability ?? existing.showroomAvailability,
      orderConfirmationCard:
        incoming.orderConfirmationCard ?? existing.orderConfirmationCard,
      metadata:
        incoming.metadata || existing.metadata
          ? {
              ...(existing.metadata ?? {}),
              ...(incoming.metadata ?? {}),
            }
          : undefined,
      requiresOrderVerification:
        incoming.requiresOrderVerification ?? existing.requiresOrderVerification,
      feedbackRating: incoming.feedbackRating ?? existing.feedbackRating ?? null,
      feedbackReason: incoming.feedbackReason ?? existing.feedbackReason ?? null,
      isOptimistic: false,
    };
    return next;
  }

  // Reconcile optimistic user message if server message arrives via Socket.io or HTTP
  if (incoming.senderType === ChatSenderType.USER) {
    const optimisticIdx = prev.findIndex(
      (m) =>
        m.isOptimistic &&
        m.senderType === ChatSenderType.USER &&
        m.content.trim() === incoming.content.trim(),
    );
    if (optimisticIdx >= 0) {
      const next = [...prev];
      next[optimisticIdx] = { ...incoming, isOptimistic: false };
      return next;
    }
  }

  // Reconcile synthetic/optimistic system handover bubble when persisted SYSTEM message arrives
  if (
    incoming.senderType === ChatSenderType.SYSTEM &&
    !incoming.isOptimistic &&
    !incoming.id.startsWith('sys-handover-')
  ) {
    const incomingMs = Date.parse(incoming.createdAt);
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      const candidate = prev[i];
      if (candidate.senderType !== ChatSenderType.SYSTEM) continue;
      const candidateMs = Date.parse(candidate.createdAt);
      const isCloseInTime =
        !Number.isFinite(incomingMs) ||
        !Number.isFinite(candidateMs) ||
        Math.abs(incomingMs - candidateMs) <= 60_000;
      const isSyntheticHandover =
        (candidate.isOptimistic || candidate.id.startsWith('sys-handover-')) &&
        isCloseInTime;
      const isSameContentRecent =
        candidate.content.trim() === incoming.content.trim() &&
        Number.isFinite(incomingMs) &&
        Number.isFinite(candidateMs) &&
        Math.abs(incomingMs - candidateMs) <= 15_000;
      if (isSyntheticHandover || isSameContentRecent) {
        const next = [...prev];
        next[i] = { ...candidate, ...incoming, isOptimistic: false };
        return next;
      }
    }
  }

  const combined = [...prev, incoming];
  return combined.sort((a, b) => {
    if (a.isWelcome && !b.isWelcome) return -1;
    if (!a.isWelcome && b.isWelcome) return 1;
    if (typeof a.seqNo === 'number' && typeof b.seqNo === 'number') {
      return a.seqNo - b.seqNo;
    }
    return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
  });
}

// ============================================================================
// Storefront BFF REST Client Wrappers (`/bff/v1/storefront/chat/*`)
// ============================================================================

export function extractShowroomAvailabilityFromMessage(
  msg: Pick<UiChatMessage, 'showroomAvailability' | 'metadata' | 'actionCards'> | null | undefined,
): ShowroomAvailabilityResult | null {
  if (!msg) return null;
  if (msg.showroomAvailability) {
    return msg.showroomAvailability;
  }
  if (msg.metadata?.showroomAvailability) {
    return normalizeShowroomAvailabilityResult(
      msg.metadata.showroomAvailability,
    );
  }
  if (Array.isArray(msg.actionCards) && msg.actionCards.length > 0) {
    return (
      extractShowroomAvailabilityFromRecord({}, null, msg.actionCards) ?? null
    );
  }
  return null;
}

export function extractOrderConfirmationCardFromMessage(
  msg: Pick<UiChatMessage, 'orderConfirmationCard' | 'metadata' | 'actionCards'> | null | undefined,
): OrderConfirmationCardData | null {
  if (!msg) return null;
  if (msg.orderConfirmationCard) {
    return msg.orderConfirmationCard;
  }
  if (msg.metadata?.orderConfirmationCard) {
    return normalizeOrderConfirmationCard(msg.metadata.orderConfirmationCard);
  }
  if (Array.isArray(msg.actionCards) && msg.actionCards.length > 0) {
    return (
      extractOrderConfirmationCardFromRecord({}, null, msg.actionCards) ?? null
    );
  }
  return null;
}
