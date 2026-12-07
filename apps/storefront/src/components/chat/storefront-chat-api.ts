import {
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatFeedbackRating,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  TryOnGarmentCategory,
  TryOnMode,
  type ChatFeedbackAnnotationDto,
  type ChatMessageDto,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { apiFetch, getBffBaseUrl, type ApiFetchResult } from '@/lib/api-client';
import { getPrimaryVariantImage } from '@/lib/catalog-data';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import type { OpenTryOnOptions } from '@/lib/storefront-actions';

// Lightweight active session ID pointer ONLY (no message transcripts stored client-side).
const ACTIVE_SESSION_POINTER_KEY = 'atelier_storefront_chat_active_session_id';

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
  ragStatus?: ChatRagStatus;
  model?: string | null;
  traceId?: string | null;
  blockedInjection?: boolean;
  feedbackRating?: ChatFeedbackRating | null;
  feedbackReason?: string | null;
  isWelcome?: boolean;
  isOptimistic?: boolean;
  isError?: boolean;
}

export interface SendMessageNormalizedResult {
  session: ChatSessionDto | null;
  userMessage: UiChatMessage | null;
  assistantMessage: UiChatMessage | null;
  aiMuted: boolean;
  autoEscalated: boolean;
  status: ChatSessionStatus | null;
}

export interface NormalizedSocketChatEvent {
  event?: string;
  sessionId: string | null;
  channel?: ChatChannel;
  status?: ChatSessionStatus;
  aiMuted?: boolean;
  assignedAgentName?: string | null;
  reason?: string | null;
  isTyping?: boolean;
  senderType?: ChatSenderType;
  senderName?: string | null;
  messageRaw?: Record<string, unknown> | null;
  timestamp: string;
}

export const NEGATIVE_CSAT_REASONS = [
  'Chưa đúng ý tôi',
  'Thiếu thông tin sản phẩm/chính sách',
  'Tư vấn size chưa khớp',
  'Khác',
] as const;

export function loadActiveChatSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.localStorage.getItem(ACTIVE_SESSION_POINTER_KEY);
    if (stored && stored.trim().length > 0) {
      return stored.trim();
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

export function saveActiveChatSessionId(sessionId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (sessionId && sessionId.trim().length > 0) {
      window.localStorage.setItem(ACTIVE_SESSION_POINTER_KEY, sessionId.trim());
    } else {
      window.localStorage.removeItem(ACTIVE_SESSION_POINTER_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function resolveStorefrontRealtimeUrl(): string {
  const explicitRealtimeUrl = process.env.NEXT_PUBLIC_REALTIME_URL?.trim();
  if (explicitRealtimeUrl) {
    return `${explicitRealtimeUrl.replace(/\/+$/, '')}/realtime`;
  }
  if (
    typeof window !== 'undefined' &&
    window.location.port === '3000' &&
    (window.location.hostname === '127.0.0.1' ||
      window.location.hostname === 'localhost')
  ) {
    return `${window.location.protocol}//${window.location.hostname}:4000/realtime`;
  }
  return `${getBffBaseUrl()}/realtime`;
}

export function createWelcomeMessage(): UiChatMessage {
  return {
    id: 'stylist-welcome',
    senderType: ChatSenderType.AI_ASSISTANT,
    content:
      'Xin chào quý khách đến với TryVibe Atelier. Tôi là Cố vấn Thời trang riêng — sẵn sàng tư vấn số đo chuẩn phom, gợi ý phối đồ còn hàng đúng size, giải đáp chính sách đổi size 7–14 ngày và cơ chế bảo mật ảnh thử đồ tự xóa sau 15 phút.',
    createdAt: '',
    isWelcome: true,
  };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function pickStr(
  rec: Record<string, unknown>,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function pickNum(
  rec: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

function normalizeStatus(raw: unknown): ChatSessionStatus {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ChatSessionStatus.ACTIVE ||
      upper === ChatSessionStatus.ESCALATED_TO_HUMAN ||
      upper === ChatSessionStatus.AGENT_HANDLING ||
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

export function normalizeCitations(raw: unknown): ChatPolicyCitation[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatPolicyCitation[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === 'string' && item.trim().length > 0) {
      const title = item.trim();
      if (!seen.has(title)) {
        seen.add(title);
        out.push({ id: `cit-${i}`, title });
      }
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    const title =
      pickStr(
        rec,
        'title',
        'documentTitle',
        'docTitle',
        'policyTitle',
        'source',
        'sourceId',
        'docId',
        'id',
      ) ?? 'Tài liệu chính sách Atelier';
    const source =
      pickStr(rec, 'source', 'sourceId', 'section', 'category', 'docId') ??
      undefined;
    const excerpt =
      pickStr(rec, 'excerpt', 'snippet', 'summary', 'content', 'quote') ??
      undefined;
    const dedupeKey = `${title}|${excerpt?.slice(0, 48) ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      id: pickStr(rec, 'id', 'sourceId', 'docId') ?? `cit-${i}`,
      title,
      source: source && source !== title ? source : undefined,
      excerpt: excerpt ? excerpt.slice(0, 180) : undefined,
    });
  }

  return out.slice(0, 5);
}

export function normalizeRecommendedProducts(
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
    hint.includes('dam-') ||
    hint.includes('đầm') ||
    hint.includes('ao-dai') ||
    hint.includes('áo dài')
  ) {
    return { mode: TryOnMode.SINGLE, onePiece: garmentRef };
  }

  if (
    matchedProduct?.tryonGarmentCategory === TryOnGarmentCategory.LOWER ||
    hint.includes('lower') ||
    hint.includes('bottom') ||
    hint.includes('quan-') ||
    hint.includes('quần') ||
    hint.includes('chan-vay') ||
    hint.includes('chân váy')
  ) {
    return { mode: TryOnMode.SINGLE, lower: garmentRef };
  }

  if (
    hint.includes('outerwear') ||
    hint.includes('blazer') ||
    hint.includes('ao-khoac') ||
    hint.includes('áo khoác') ||
    hint.includes('trench') ||
    hint.includes('mang-to') ||
    hint.includes('măng tô') ||
    hint.includes('tweed')
  ) {
    return { mode: TryOnMode.SINGLE, outerwear: garmentRef };
  }

  return { mode: TryOnMode.SINGLE, upper: garmentRef };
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
  if (!content) return null;

  const id =
    pickStr(rec, 'id', 'messageId', 'message_id') ??
    `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const senderType = normalizeSenderType(
    rec.senderType ?? rec.sender_type ?? rec.role,
  );
  const citations = normalizeCitations(
    rec.ragCitations ?? rec.rag_citations_jsonb ?? rec.citations,
  );
  const recommendedProducts = normalizeRecommendedProducts(
    {
      productCards: rec.productCards ?? rec.product_cards_jsonb,
      recommendedProducts: rec.recommendedProducts,
      suggestedProducts: rec.suggestedProducts,
      matchedProducts: rec.matchedProducts,
      products: rec.products,
      recommendations: rec.recommendations,
      actionCards: rec.actionCards ?? rec.action_cards_jsonb,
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

  return {
    id,
    sessionId: pickStr(rec, 'sessionId', 'session_id') ?? undefined,
    seqNo: pickNum(rec, 'seqNo', 'seq_no') ?? undefined,
    senderType,
    senderName: pickStr(rec, 'senderName', 'sender_name'),
    content,
    createdAt:
      pickStr(rec, 'createdAt', 'created_at') ?? new Date().toISOString(),
    citations: citations.length > 0 ? citations : undefined,
    recommendedProducts:
      recommendedProducts.length > 0 ? recommendedProducts : undefined,
    ragStatus,
    model: pickStr(rec, 'modelName', 'model_name', 'model', 'modelUsed'),
    traceId: pickStr(rec, 'traceId', 'trace_id'),
    blockedInjection,
    feedbackRating,
    feedbackReason: feedbackFromMap?.reason ?? null,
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
    return normalizeChatSession(rec.session);
  }
  return normalizeChatSession(rec);
}

export function extractSessionDetail(
  raw: unknown,
  catalogBySlug: Map<string, ProductSpuDto>,
  catalogById: Map<string, ProductSpuDto>,
): { session: ChatSessionDto | null; messages: UiChatMessage[] } {
  const rec = asRecord(raw);
  if (!rec) return { session: null, messages: [] };

  const session = rec.session
    ? normalizeChatSession(rec.session)
    : normalizeChatSession(rec);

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
    if (normalized) messages.push(normalized);
  }

  messages.sort((a, b) => {
    if (typeof a.seqNo === 'number' && typeof b.seqNo === 'number') {
      return a.seqNo - b.seqNo;
    }
    return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
  });

  return { session, messages };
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
      aiMuted: false,
      autoEscalated: false,
      status: null,
    };
  }

  const session = rec.session ? normalizeChatSession(rec.session) : null;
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
        ragCitations:
          baseRec.ragCitations ??
          baseRec.citations ??
          rec.citations ??
          rec.ragCitations,
        productCards:
          baseRec.productCards ??
          rec.productCards ??
          rec.recommendedProducts ??
          rec.suggestedProducts,
        actionCards: baseRec.actionCards ?? rec.actionCards,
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
    const citations = normalizeCitations(rec.citations ?? rec.ragCitations);
    const recommendedProducts = normalizeRecommendedProducts(
      rec,
      catalogBySlug,
      catalogById,
    );
    assistantMessage = {
      id:
        pickStr(rec, 'assistantMessageId', 'messageId') ??
        `ast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sessionId: session?.id ?? pickStr(rec, 'sessionId') ?? undefined,
      senderType: ChatSenderType.AI_ASSISTANT,
      content: replyText,
      createdAt: new Date().toISOString(),
      citations: citations.length > 0 ? citations : undefined,
      recommendedProducts:
        recommendedProducts.length > 0 ? recommendedProducts : undefined,
      model: pickStr(rec, 'model', 'modelName', 'modelUsed'),
      traceId: pickStr(rec, 'traceId'),
      blockedInjection: rec.blockedInjection === true,
    };
  }

  const status = session?.status ?? (rec.status ? normalizeStatus(rec.status) : null);
  const aiMuted =
    session?.aiMuted === true ||
    rec.aiMuted === true ||
    status === ChatSessionStatus.AGENT_HANDLING;
  const autoEscalated =
    rec.autoEscalated === true ||
    rec.escalated === true ||
    status === ChatSessionStatus.ESCALATED_TO_HUMAN;

  return {
    session,
    userMessage,
    assistantMessage,
    aiMuted,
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

  const rawMessage = asRecord(inner.message ?? rec.message);
  const isTyping =
    typeof inner.isTyping === 'boolean'
      ? inner.isTyping
      : typeof rec.isTyping === 'boolean'
        ? rec.isTyping
        : undefined;
  const rawSenderType = inner.senderType ?? rec.senderType;
  const senderType = rawSenderType
    ? normalizeSenderType(rawSenderType)
    : undefined;

  return {
    event: pickStr(rec, 'event') ?? undefined,
    sessionId,
    status,
    aiMuted,
    assignedAgentName:
      pickStr(inner, 'assignedAgentName', 'agentName', 'senderName') ??
      pickStr(rec, 'assignedAgentName', 'agentName', 'senderName'),
    reason: pickStr(inner, 'reason') ?? pickStr(rec, 'reason'),
    isTyping,
    senderType,
    senderName:
      pickStr(inner, 'senderName', 'assignedAgentName') ??
      pickStr(rec, 'senderName', 'assignedAgentName'),
    messageRaw: rawMessage,
    timestamp:
      pickStr(rec, 'timestamp', 'emittedAt') ??
      pickStr(inner, 'timestamp') ??
      new Date().toISOString(),
  };
}

export function upsertChatMessage(
  prev: UiChatMessage[],
  incoming: UiChatMessage,
): UiChatMessage[] {
  const existingIdx = prev.findIndex((m) => m.id === incoming.id);
  if (existingIdx >= 0) {
    const existing = prev[existingIdx];
    const next = [...prev];
    next[existingIdx] = {
      ...existing,
      ...incoming,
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

export async function listStorefrontChatSessions(): Promise<
  ApiFetchResult<Record<string, unknown>>
> {
  return apiFetch<Record<string, unknown>>(
    '/bff/v1/storefront/chat/sessions?limit=30',
    {
      method: 'GET',
      timeoutMs: 12_000,
    },
  );
}

export async function createStorefrontChatSession(input?: {
  title?: string;
}): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>('/bff/v1/storefront/chat/sessions', {
    method: 'POST',
    timeoutMs: 12_000,
    body: JSON.stringify({
      ...(input?.title ? { title: input.title } : {}),
      guestSessionId,
    }),
  });
}

export async function getStorefrontChatSession(
  sessionId: string,
): Promise<ApiFetchResult<ChatSessionDetailDto | Record<string, unknown>>> {
  return apiFetch<ChatSessionDetailDto | Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'GET',
      timeoutMs: 12_000,
    },
  );
}

export async function deleteStorefrontChatSession(
  sessionId: string,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
      timeoutMs: 12_000,
    },
  );
}

export async function sendStorefrontChatMessage(
  sessionId: string,
  payload: {
    message: string;
    bodyProfile?: Record<string, unknown>;
  },
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      timeoutMs: 38_000,
      body: JSON.stringify({
        message: payload.message,
        guestSessionId,
        ...(payload.bodyProfile ? { bodyProfile: payload.bodyProfile } : {}),
      }),
    },
  );
}

export async function submitStorefrontChatFeedback(
  sessionId: string,
  payload: {
    messageId?: string;
    traceId?: string;
    rating: ChatFeedbackRating;
    reason?: string;
  },
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/feedback`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      body: JSON.stringify({
        ...(payload.messageId ? { messageId: payload.messageId } : {}),
        ...(payload.traceId ? { traceId: payload.traceId } : {}),
        rating: payload.rating,
        ...(payload.reason ? { reason: payload.reason } : {}),
        guestSessionId,
      }),
    },
  );
}

export async function requestStorefrontChatHandover(
  sessionId: string,
  reason?: string,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/handover`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      body: JSON.stringify({
        reason:
          reason?.trim() ||
          'Khách hàng yêu cầu kết nối trực tiếp với chuyên viên tư vấn TryVibe Atelier.',
        guestSessionId,
      }),
    },
  );
}

export async function claimGuestStorefrontChatSessions(
  guestSessionId: string,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  return apiFetch<Record<string, unknown>>(
    '/bff/v1/storefront/chat/sessions/claim-guest',
    {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 12_000,
      body: JSON.stringify({ guestSessionId }),
    },
  );
}

export { CHAT_SOCKET_EVENTS };
