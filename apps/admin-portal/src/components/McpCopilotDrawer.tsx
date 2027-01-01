'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react';
import {
  ChatFeedbackRating,
  ChatHitlStatus,
  ChatSenderType,
  CopilotActionCardType,
  Permission,
  Role,
  canReadCostPrice,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  hasPermission,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ChatToolTraceDto,
  type CopilotActionCard,
  type CopilotChatResponseDTO,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  triggerBlobDownload,
} from '@/lib/api-client';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { AdminChatMarkdown } from './AdminChatMarkdown';
import { PaginationBar } from './PaginationBar';
import { emitPortalToast } from './PortalToastBanner';
import {
  formatRelativeTimeVi,
  normalizeChatSession,
  normalizeSessionDetail,
} from './tabs/chatbot/chatbot-utils';

export interface McpCopilotDrawerProps {
  activeRole: Role;
  twoFactorVerified: boolean;
  isOpen: boolean;
  onToggleOpen: () => void;
  initialPrompt?: string | null;
  onConsumeInitialPrompt?: () => void;
  onPromotionApproved?: (promotionId: string) => void;
  onRefreshOverview?: () => void;
}

interface SafetyReportMeta {
  untrustedNotesWrapped?: number;
  promptInjectionDetected?: boolean;
  matchedPatterns?: string[];
  matchedRules?: string[];
  blockedLayer?: string | null;
  mutatingToolsDisabled?: boolean;
}

type ExtendedCopilotResponse = CopilotChatResponseDTO & {
  messageId?: string;
  traceId?: string;
  safetyReport?: SafetyReportMeta;
  llmBackend?: 'ollama' | 'gemini' | 'rule_fallback';
  geminiConfigured?: boolean;
};

interface OllamaEngineSnapshot {
  reachable: boolean;
  activeMainModel: string;
  activeEmbedModel: string;
  loadedModels: string[];
  lastTokensPerSec: number | null;
}

interface HealthClusterMiniPayload {
  ollama?: {
    reachable?: boolean;
    activeMainModel?: string;
    activeEmbedModel?: string;
    loadedModels?: string[];
  };
}

interface ChatTurn {
  id: string;
  messageId?: string;
  traceId?: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  createdAt?: string;
  promptText?: string;
  response?: ExtendedCopilotResponse;
  errorCode?: string;
}

interface CardUiState {
  busy?: boolean;
  decision?: 'APPROVED' | 'REJECTED';
  doneLabel?: string;
  auditLogId?: string | null;
  error?: string;
}

interface TurnFeedbackState {
  status: 'idle' | 'selecting_reason' | 'submitting' | 'saved' | 'error';
  rating?: 'UP' | 'DOWN';
  reason?: string;
  customReason?: string;
  showCustomInput?: boolean;
  errorMessage?: string;
}

const ACTIVE_SESSION_STORAGE_KEY = 'atelier_admin_copilot_active_session_v1';

const COPILOT_DOWN_REASON_CHIPS = [
  'Sai số liệu',
  'Thiếu trích dẫn',
  'Gợi ý chưa khớp tồn kho',
  'Khác',
] as const;

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(amount)}₫`;

// ============================================================================
// Crisp 1.5px-stroke Quiet Luxury Hairline SVG Icons (1:1 Storefront Parity)
// ============================================================================

function IconSparkle({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3z" />
      <path d="M19 3v3M20.5 4.5h-3" />
    </svg>
  );
}

function IconClose({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}

function IconChevronDown({
  className = 'h-3.5 w-3.5',
}: {
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function IconTrash({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2" />
      <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

function IconThumbUp({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M7 10v11" />
      <path d="M15 5.88L14 10h5.83a2 2 0 011.92 2.56l-2.33 8A2 2 0 0117.5 22H4a2 2 0 01-2-2v-8a2 2 0 012-2h2.76a2 2 0 001.79-1.11L12 2a3.13 3.13 0 013 3.88z" />
    </svg>
  );
}

function IconThumbDown({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M17 14V3" />
      <path d="M9 18.12L10 14H4.17a2 2 0 01-1.92-2.56l2.33-8A2 2 0 016.5 2H20a2 2 0 012 2v8a2 2 0 01-2 2h-2.76a2 2 0 00-1.79 1.11L12 22a3.13 3.13 0 01-3-3.88z" />
    </svg>
  );
}

function IconRefresh({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M21 12a9 9 0 10-2.64 6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function IconSend({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
    </svg>
  );
}

function IconPlus({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function IconHistory({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconCheckDouble({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6L7 17l-5-5" />
      <path d="M22 10l-7.5 7.5L13 16" />
    </svg>
  );
}

function IconShield({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
    </svg>
  );
}

function IconLock({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 018 0v4" />
    </svg>
  );
}

function IconTerminal({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4 17l6-6-6-6" />
      <path d="M12 19h8" />
    </svg>
  );
}

function formatMessageTime(iso?: string): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return '';
  }
}

function readStoredActiveSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY)?.trim();
    return val || null;
  } catch {
    return null;
  }
}

function writeStoredActiveSessionId(sessionId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (sessionId) {
      window.localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
    } else {
      window.localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
}

function getPromptChipsForRole(
  role: Role,
): Array<{ label: string; prompt: string }> {
  const chips: Array<{ label: string; prompt: string }> = [];

  if (role === Role.SUPER_ADMIN || role === Role.WAREHOUSE_MANAGER) {
    chips.push({
      label: 'Tín hiệu Try-On & lập nháp PO sắp hết size',
      prompt:
        'Kiểm tra các sản phẩm đang được thử đồ AI nhiều trong tuần qua mà tồn kho thấp và lập nháp đơn nhập hàng',
    });
  }

  if (role === Role.SUPER_ADMIN || role === Role.ORDER_STAFF) {
    chips.push({
      label: 'Phân tích hoàn trả RMA & độ vừa size',
      prompt:
        'Phân tích tỷ lệ hoàn trả RMA và phản hồi độ vừa kích cỡ trong 30 ngày qua trên toàn danh mục',
    });
  }

  if (role === Role.SUPER_ADMIN || role === Role.CATALOG_AI_OPERATOR) {
    chips.push({
      label: 'Kiểm định ảnh áo phẳng 3:4 chuẩn Try-On',
      prompt:
        'Kiểm định ảnh áo phẳng tỷ lệ 3:4 chuẩn phòng thử đồ AI và tạo bản nháp xem trước',
    });
  }

  chips.push({
    label: 'Tính size chuẩn theo số đo (156cm / 46kg)',
    prompt:
      'Tính size chuẩn calculate_verified_size cho khách cao 156cm nặng 46kg theo bảng số đo hiện có',
  });

  chips.push({
    label: 'Tra cứu chính sách đổi size & QC hoàn kho',
    prompt:
      'Tóm tắt chính sách đổi size 7–14 ngày và các tiêu chí kiểm định QC hoàn kho từ kho tri thức RAG',
  });

  return chips;
}

function resolveTurnTelemetry(resp: ExtendedCopilotResponse) {
  const ot = resp.ollamaTelemetry;
  const llmBackend =
    resp.llmBackend ??
    (resp.modelUsed?.startsWith('gemini:')
      ? 'gemini'
      : (ot?.aiProvider ??
        resp.aiProvider ??
        (resp.fallbackUsed ? 'rule_fallback' : 'ollama')));
  const aiProvider =
    ot?.aiProvider ??
    resp.aiProvider ??
    (resp.fallbackUsed ? 'rule_fallback' : 'ollama');
  const modelUsed = ot?.modelUsed ?? resp.modelUsed;
  const embedModel = ot?.embedModel ?? resp.embedModel ?? 'nomic-embed-text';
  const tokensPerSec =
    typeof ot?.tokensPerSec === 'number'
      ? ot.tokensPerSec
      : typeof resp.tokensPerSec === 'number'
        ? resp.tokensPerSec
        : null;
  const promptEvalCount = ot?.promptEvalCount ?? resp.promptEvalCount ?? null;
  const evalCount = ot?.evalCount ?? resp.evalCount ?? null;
  const costUsd = ot?.costUsd ?? resp.costUsd ?? 0;

  return {
    aiProvider,
    llmBackend,
    modelUsed,
    embedModel,
    tokensPerSec,
    promptEvalCount,
    evalCount,
    costUsd,
  };
}

function coerceActionCard(
  raw: Record<string, unknown>,
  fallbackIdx: number,
): CopilotActionCard & {
  rawStatus?: string;
  hitlStatus?: string;
  hitlAuditLogId?: string | null;
} {
  const typeRaw = String(
    raw.type ?? CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL,
  ).toUpperCase();
  const type = Object.values(CopilotActionCardType).includes(
    typeRaw as CopilotActionCardType,
  )
    ? (typeRaw as CopilotActionCardType)
    : CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL;

  const payload =
    raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
      ? (raw.payload as Record<string, unknown>)
      : {};

  return {
    id:
      typeof raw.id === 'string' && raw.id.trim().length > 0
        ? raw.id
        : `card-${fallbackIdx}`,
    type,
    title: typeof raw.title === 'string' ? raw.title : 'Thẻ hành động HITL',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    status: 'NHAP_AI',
    requiresHumanApproval: true,
    rawStatus: typeof raw.status === 'string' ? raw.status : 'NHAP_AI',
    entityId:
      typeof raw.entityId === 'string'
        ? raw.entityId
        : typeof raw.entity_id === 'string'
          ? raw.entity_id
          : null,
    entityType:
      typeof raw.entityType === 'string'
        ? raw.entityType
        : typeof raw.entity_type === 'string'
          ? raw.entity_type
          : null,
    approveEndpoint:
      typeof raw.approveEndpoint === 'string'
        ? raw.approveEndpoint
        : typeof raw.approve_endpoint === 'string'
          ? raw.approve_endpoint
          : null,
    createdAt:
      typeof raw.createdAt === 'string'
        ? raw.createdAt
        : typeof raw.created_at === 'string'
          ? raw.created_at
          : new Date().toISOString(),
    payload,
    hitlStatus:
      typeof raw.hitlStatus === 'string'
        ? raw.hitlStatus
        : typeof raw.hitl_status === 'string'
          ? raw.hitl_status
          : undefined,
    hitlAuditLogId:
      typeof raw.hitlAuditLogId === 'string'
        ? raw.hitlAuditLogId
        : typeof raw.hitl_audit_log_id === 'string'
          ? raw.hitl_audit_log_id
          : null,
  };
}

function buildDoneLabelForCard(
  card: CopilotActionCard,
  decision: 'APPROVED' | 'REJECTED',
  auditLogId?: string | null,
): string {
  const auditSuffix = auditLogId ? ` (Audit: ${auditLogId})` : '';
  if (decision === 'REJECTED') {
    return `Đã từ chối đề xuất HITL${auditSuffix}`;
  }
  switch (card.type) {
    case CopilotActionCardType.PO_DRAFT_CREATED:
      return `Đã duyệt gửi Đối tác (CHO_NCC_XAC_NHAN)${auditSuffix}`;
    case CopilotActionCardType.GARMENT_IMAGE_PROCESSED:
      return `Đã xác nhận gắn ảnh thử đồ${auditSuffix}`;
    case CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT: {
      const codeLabel =
        typeof card.payload.code === 'string' ? ` (${card.payload.code})` : '';
      return `Đã phê duyệt & Kích hoạt Chiến dịch${codeLabel} → ACTIVE${auditSuffix}`;
    }
    default:
      return `Đã phê duyệt HITL${auditSuffix}`;
  }
}

function hydrateSessionDetailToState(detail: ChatSessionDetailDto): {
  turns: ChatTurn[];
  cardStates: Record<string, CardUiState>;
  feedbacks: Record<string, TurnFeedbackState>;
} {
  const turns: ChatTurn[] = [];
  const cardStates: Record<string, CardUiState> = {};
  const feedbacks: Record<string, TurnFeedbackState> = {};

  const tracesByMessageId = new Map<string, ChatToolTraceDto[]>();
  const tracesByTraceId = new Map<string, ChatToolTraceDto[]>();
  for (const tr of detail.toolTraces) {
    if (tr.messageId) {
      const list = tracesByMessageId.get(tr.messageId) ?? [];
      list.push(tr);
      tracesByMessageId.set(tr.messageId, list);
    }
    if (tr.traceId) {
      const list = tracesByTraceId.get(tr.traceId) ?? [];
      list.push(tr);
      tracesByTraceId.set(tr.traceId, list);
    }
  }

  let lastUserPrompt = '';
  for (const msg of detail.messages) {
    if (msg.senderType === ChatSenderType.USER) {
      lastUserPrompt = msg.contentRedacted;
      turns.push({
        id: msg.id,
        messageId: msg.id,
        role: 'user',
        text: msg.contentRedacted,
        createdAt: msg.createdAt,
      });
      continue;
    }

    if (msg.senderType === ChatSenderType.AI_ASSISTANT) {
      const msgTraces =
        tracesByMessageId.get(msg.id) ??
        (msg.traceId ? (tracesByTraceId.get(msg.traceId) ?? []) : []);

      const coercedCards = msg.actionCards.map((raw, idx) =>
        coerceActionCard(raw, idx),
      );

      for (const card of coercedCards) {
        const matchingTrace = msgTraces.find(
          (tr) =>
            tr.hitlStatus === ChatHitlStatus.APPROVED ||
            tr.hitlStatus === ChatHitlStatus.REJECTED ||
            (card.entityId && tr.hitlTargetRef === card.entityId),
        );
        const cardHitlUpper = (
          card.hitlStatus ??
          matchingTrace?.hitlStatus ??
          ''
        ).toUpperCase();
        const statusUpper = String(
          card.rawStatus ?? card.status ?? '',
        ).toUpperCase();

        if (
          cardHitlUpper === ChatHitlStatus.APPROVED ||
          statusUpper === 'APPROVED' ||
          statusUpper === 'ACTIVE' ||
          statusUpper === 'CHO_NCC_XAC_NHAN'
        ) {
          const auditId =
            card.hitlAuditLogId ?? matchingTrace?.hitlAuditLogId ?? null;
          cardStates[card.id] = {
            decision: 'APPROVED',
            auditLogId: auditId,
            doneLabel: buildDoneLabelForCard(card, 'APPROVED', auditId),
          };
        } else if (
          cardHitlUpper === ChatHitlStatus.REJECTED ||
          statusUpper === 'REJECTED'
        ) {
          const auditId =
            card.hitlAuditLogId ?? matchingTrace?.hitlAuditLogId ?? null;
          cardStates[card.id] = {
            decision: 'REJECTED',
            auditLogId: auditId,
            doneLabel: buildDoneLabelForCard(card, 'REJECTED', auditId),
          };
        }
      }

      const hydratedResponse: ExtendedCopilotResponse = {
        sessionId: detail.session.id,
        messageId: msg.id,
        traceId: msg.traceId ?? undefined,
        correlationId: msg.traceId ?? msg.id,
        reply: msg.contentRedacted,
        tierUsed: 2,
        modelUsed: msg.modelName || detail.session.modelName || 'qwen3.5:4b',
        aiProvider: 'ollama',
        llmBackend: (msg.modelName || '').startsWith('gemini:')
          ? 'gemini'
          : 'ollama',
        embedModel: 'nomic-embed-text',
        promptEvalCount: msg.promptTokens ?? undefined,
        evalCount: msg.completionTokens ?? undefined,
        costUsd: 0,
        cacheHit: false,
        fallbackUsed: false,
        guardrailBlocked: Boolean(msg.securityFlags?.blocked),
        guardrailReason: msg.securityFlags?.reason ?? null,
        createdAt: msg.createdAt,
        safetyReport: msg.securityFlags
          ? {
              promptInjectionDetected: Boolean(
                msg.securityFlags.promptInjectionDetected,
              ),
              matchedRules: msg.securityFlags.matchedRules,
              blockedLayer: msg.securityFlags.blockedLayer ?? null,
              mutatingToolsDisabled: Boolean(msg.securityFlags.blocked),
            }
          : undefined,
        toolTraces: msgTraces.map((tr) => ({
          toolName: tr.toolName,
          mode: tr.hitlRequired ? 'MUTATING_DRAFT' : 'READ_ONLY',
          authorized: tr.status === 'SUCCESS',
          tier: 2,
          cacheHit: false,
          latencyMs: tr.latencyMs,
          executedAt: tr.createdAt,
        })),
        citations: msg.ragCitations.map((c) => ({
          sourceId: c.sourceId,
          title: c.title,
          snippet: c.snippet,
          score: c.rrfScore ?? c.score,
        })),
        actionCards: coercedCards,
      };

      turns.push({
        id: msg.id,
        messageId: msg.id,
        traceId: msg.traceId ?? undefined,
        role: 'assistant',
        text: msg.contentRedacted,
        createdAt: msg.createdAt,
        promptText: lastUserPrompt,
        response: hydratedResponse,
      });

      const savedAnn = detail.feedbackAnnotations.find(
        (ann) => ann.messageId === msg.id && ann.rating,
      );
      const rating = savedAnn?.rating ?? msg.feedbackRating ?? null;
      if (
        rating === ChatFeedbackRating.UP ||
        rating === ChatFeedbackRating.DOWN
      ) {
        feedbacks[msg.id] = {
          status: 'saved',
          rating,
          reason: savedAnn?.note ?? undefined,
        };
      }
    }
  }

  return { turns, cardStates, feedbacks };
}

function extractChatResponseFromSendPayload(
  raw: Record<string, unknown>,
  fallbackSessionId: string,
): {
  response: ExtendedCopilotResponse;
  messageId?: string;
  userMessageId?: string;
} {
  const nested =
    raw.response && typeof raw.response === 'object'
      ? (raw.response as Record<string, unknown>)
      : raw;
  const assistantMsg =
    raw.assistantMessage && typeof raw.assistantMessage === 'object'
      ? (raw.assistantMessage as Record<string, unknown>)
      : null;
  const userMsg =
    raw.userMessage && typeof raw.userMessage === 'object'
      ? (raw.userMessage as Record<string, unknown>)
      : null;

  const messageId =
    (typeof assistantMsg?.id === 'string' ? assistantMsg.id : undefined) ??
    (typeof nested.messageId === 'string' ? nested.messageId : undefined) ??
    (typeof raw.messageId === 'string' ? raw.messageId : undefined);

  const userMessageId =
    typeof userMsg?.id === 'string' ? userMsg.id : undefined;

  const replyText = String(
    nested.reply ??
      assistantMsg?.contentRedacted ??
      assistantMsg?.content ??
      raw.reply ??
      '',
  );

  const rawCards = Array.isArray(nested.actionCards)
    ? nested.actionCards
    : Array.isArray(assistantMsg?.actionCards)
      ? assistantMsg.actionCards
      : [];
  const actionCards = rawCards
    .filter((c): c is Record<string, unknown> =>
      Boolean(c && typeof c === 'object'),
    )
    .map((c, idx) => coerceActionCard(c, idx));

  const rawTraces = Array.isArray(nested.toolTraces)
    ? (nested.toolTraces as CopilotChatResponseDTO['toolTraces'])
    : [];

  const rawCitations = Array.isArray(nested.citations)
    ? (nested.citations as CopilotChatResponseDTO['citations'])
    : Array.isArray(assistantMsg?.ragCitations)
      ? (assistantMsg.ragCitations as CopilotChatResponseDTO['citations'])
      : [];

  const response: ExtendedCopilotResponse = {
    ...(nested as unknown as ExtendedCopilotResponse),
    sessionId: String(nested.sessionId ?? raw.sessionId ?? fallbackSessionId),
    messageId,
    traceId:
      typeof nested.traceId === 'string'
        ? nested.traceId
        : typeof assistantMsg?.traceId === 'string'
          ? assistantMsg.traceId
          : undefined,
    reply: replyText,
    tierUsed:
      nested.tierUsed === 1 || nested.tierUsed === 2 || nested.tierUsed === 3
        ? nested.tierUsed
        : 2,
    modelUsed: String(
      nested.modelUsed ?? assistantMsg?.modelName ?? 'qwen3.5:4b',
    ),
    cacheHit: Boolean(nested.cacheHit),
    fallbackUsed: Boolean(nested.fallbackUsed),
    guardrailBlocked: Boolean(nested.guardrailBlocked),
    toolTraces: rawTraces,
    citations: rawCitations,
    actionCards,
  };

  return { response, messageId, userMessageId };
}

export function McpCopilotDrawer({
  activeRole,
  twoFactorVerified,
  isOpen,
  onToggleOpen,
  initialPrompt,
  onConsumeInitialPrompt,
  onPromotionApproved,
  onRefreshOverview,
}: McpCopilotDrawerProps) {
  const [inputMessage, setInputMessage] = useState('');
  const [sessions, setSessions] = useState<ChatSessionDto[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsPanelOpen, setSessionsPanelOpen] = useState(false);
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<
    string | null
  >(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(
    null,
  );
  const [creatingSession, setCreatingSession] = useState(false);
  const [suggestionsExpanded, setSuggestionsExpanded] = useState(false);
  const [expandedTracesMap, setExpandedTracesMap] = useState<
    Record<string, boolean>
  >({});
  const [expandedCitationsMap, setExpandedCitationsMap] = useState<
    Record<string, boolean>
  >({});

  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const lastConsumedPromptRef = useRef<string | null>(null);
  const hydratedOnceRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [cardStates, setCardStates] = useState<Record<string, CardUiState>>({});
  const [turnFeedbacks, setTurnFeedbacks] = useState<
    Record<string, TurnFeedbackState>
  >({});
  const [ollamaInfo, setOllamaInfo] = useState<OllamaEngineSnapshot>({
    reachable: true,
    activeMainModel: 'qwen3.5:4b',
    activeEmbedModel: 'nomic-embed-text',
    loadedModels: [],
    lastTokensPerSec: null,
  });

  const sessionsPagination = usePagination(sessions, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [sessionsPanelOpen],
  });

  const canSeeCost = canReadCostPrice(activeRole);
  const canApprovePo =
    twoFactorVerified &&
    hasPermission(activeRole, Permission.INVENTORY_PO_APPROVE);
  const canApproveMedia =
    twoFactorVerified &&
    (hasPermission(activeRole, Permission.CATALOG_AI_APPROVE) ||
      hasPermission(activeRole, Permission.CATALOG_MEDIA_PROCESS));
  const canApprovePromotion =
    (activeRole === Role.SUPER_ADMIN ? twoFactorVerified : true) &&
    (activeRole === Role.SUPER_ADMIN ||
      hasPermission(activeRole, Permission.CATALOG_AI_APPROVE) ||
      hasPermission(activeRole, Permission.CATALOG_PRODUCT_WRITE));
  const canProbeCluster =
    (activeRole === Role.SUPER_ADMIN ||
      activeRole === Role.WAREHOUSE_MANAGER) &&
    twoFactorVerified;

  const promptChips = useMemo(
    () => getPromptChipsForRole(activeRole),
    [activeRole],
  );

  const hasUserMessages = useMemo(
    () => turns.some((t) => t.role === 'user'),
    [turns],
  );

  const lastUserTurnId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === 'user') {
        return turns[i].id;
      }
    }
    return null;
  }, [turns]);

  useEffect(() => {
    if (!sessionsPanelOpen) {
      setConfirmDeleteSessionId(null);
    }
  }, [sessionsPanelOpen]);

  // Smooth auto-scroll on new messages / typing indicator
  useEffect(() => {
    if (!isOpen) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [isOpen, turns.length, sending]);

  // Focus composer when opening
  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  // Load a specific server session and hydrate full transcript + HITL cardStates
  const loadSessionById = useCallback(async (targetId: string) => {
    setSessionsLoading(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/copilot/sessions/${encodeURIComponent(targetId)}`,
    );
    setSessionsLoading(false);
    if (res.ok && res.data) {
      const parsed = normalizeSessionDetail(res.data);
      if (parsed) {
        const hydrated = hydrateSessionDetailToState(parsed);
        setSessionId(parsed.session.id);
        writeStoredActiveSessionId(parsed.session.id);
        setTurns(hydrated.turns);
        setCardStates(hydrated.cardStates);
        setTurnFeedbacks(hydrated.feedbacks);
        setSessionsPanelOpen(false);
        return true;
      }
    }
    return false;
  }, []);

  // Fetch server-persisted Admin Copilot session list
  const refreshSessions = useCallback(
    async (autoHydrateActive = false) => {
      setSessionsLoading(true);
      const res = await adminFetch<unknown>('/api/v1/admin/copilot/sessions', {
        skipAuthRefresh: false,
      });
      setSessionsLoading(false);
      if (!res.ok || !res.data) return [] as ChatSessionDto[];

      const list = extractList<unknown>(res.data, ['sessions', 'items', 'data'])
        .map(normalizeChatSession)
        .filter((x): x is ChatSessionDto => Boolean(x));
      setSessions(list);

      if (autoHydrateActive && list.length > 0) {
        const storedId = readStoredActiveSessionId();
        const preferred =
          (storedId && list.find((s) => s.id === storedId)) || list[0];
        if (preferred) {
          await loadSessionById(preferred.id);
        }
      }
      return list;
    },
    [loadSessionById],
  );

  // Hydrate server sessions on mount & whenever drawer opens (survives F5 reload!)
  useEffect(() => {
    if (!hydratedOnceRef.current) {
      hydratedOnceRef.current = true;
      void refreshSessions(true);
      return;
    }
    if (isOpen) {
      void refreshSessions(!sessionId);
    }
  }, [isOpen, refreshSessions, sessionId]);

  // Silently fetch live Ollama engine status & loaded models when drawer opens
  useEffect(() => {
    if (!isOpen || !canProbeCluster) return;

    let cancelled = false;
    void adminFetch<HealthClusterMiniPayload>(
      '/api/v1/admin/ops/health-cluster',
      {
        skipAuthRefresh: true,
        timeoutMs: 5000,
      },
    ).then((res) => {
      if (cancelled || !res.ok || !res.data?.ollama) return;
      const ol = res.data.ollama;
      setOllamaInfo((prev) => ({
        ...prev,
        reachable: ol.reachable ?? prev.reachable,
        activeMainModel: ol.activeMainModel || prev.activeMainModel,
        activeEmbedModel: ol.activeEmbedModel || prev.activeEmbedModel,
        loadedModels: Array.isArray(ol.loadedModels)
          ? ol.loadedModels
          : prev.loadedModels,
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [isOpen, canProbeCluster]);

  // Create a fresh server-persisted Admin Copilot session
  const handleCreateNewSession = async (): Promise<string | null> => {
    setCreatingSession(true);
    const res = await adminFetch<Record<string, unknown>>(
      '/api/v1/admin/copilot/sessions',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setCreatingSession(false);

    if (res.ok && res.data) {
      const created = normalizeChatSession(res.data.session ?? res.data);
      if (created) {
        setSessions((prev) => [
          created,
          ...prev.filter((s) => s.id !== created.id),
        ]);
        setSessionId(created.id);
        writeStoredActiveSessionId(created.id);
        setTurns([]);
        setCardStates({});
        setTurnFeedbacks({});
        setSuggestionsExpanded(false);
        setSessionsPanelOpen(false);
        return created.id;
      }
    }
    return null;
  };

  // Delete a specific server session
  const handleDeleteSessionById = async (toDelete: string) => {
    if (!toDelete) return;
    setDeletingSessionId(toDelete);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/copilot/sessions/${encodeURIComponent(toDelete)}`,
      { method: 'DELETE' },
    );
    setDeletingSessionId(null);
    setConfirmDeleteSessionId(null);

    if (res.ok) {
      const remaining = sessions.filter((s) => s.id !== toDelete);
      setSessions(remaining);
      if (sessionId === toDelete) {
        if (remaining[0]) {
          await loadSessionById(remaining[0].id);
        } else {
          setSessionId(undefined);
          writeStoredActiveSessionId(null);
          setTurns([]);
          setCardStates({});
          setTurnFeedbacks({});
        }
      }
      emitPortalToast({
        kind: 'info',
        title: 'PHIÊN TRỢ LÝ ĐIỀU HÀNH',
        message: 'Đã xóa cuộc trò chuyện khỏi lịch sử.',
      });
    }
  };

  // Helper to sync HITL decision to chat_tool_traces & action_cards_jsonb on server
  const persistHitlDecision = async (params: {
    activeSessionId?: string;
    messageId?: string;
    traceId?: string;
    cardId: string;
    toolName?: string;
    entityId?: string | null;
    decision: 'APPROVED' | 'REJECTED';
    hitlTargetRef?: string;
    hitlAuditLogId?: string;
    note?: string;
  }) => {
    const targetSessionId = params.activeSessionId ?? sessionId;
    if (!targetSessionId) return;
    await adminFetch<unknown>(
      `/api/v1/admin/copilot/sessions/${encodeURIComponent(targetSessionId)}/hitl-decision`,
      {
        method: 'POST',
        body: JSON.stringify({
          sessionId: targetSessionId,
          messageId: params.messageId,
          traceId: params.traceId,
          cardId: params.cardId,
          toolName: params.toolName,
          entityId: params.entityId ?? undefined,
          decision: params.decision,
          hitlTargetRef: params.hitlTargetRef,
          hitlAuditLogId: params.hitlAuditLogId,
          note: params.note,
        }),
      },
    );
  };

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    const nowIso = new Date().toISOString();
    const tempUserId = `u-${Date.now()}`;
    setTurns((prev) => [
      ...prev,
      { id: tempUserId, role: 'user', text: trimmed, createdAt: nowIso },
    ]);
    setInputMessage('');
    setSuggestionsExpanded(false);
    setSending(true);

    let activeId = sessionId;
    if (!activeId) {
      const createdRes = await adminFetch<Record<string, unknown>>(
        '/api/v1/admin/copilot/sessions',
        {
          method: 'POST',
          body: JSON.stringify({ title: trimmed.slice(0, 80) }),
        },
      );
      if (createdRes.ok && createdRes.data) {
        const created = normalizeChatSession(
          createdRes.data.session ?? createdRes.data,
        );
        if (created) {
          activeId = created.id;
          setSessionId(created.id);
          writeStoredActiveSessionId(created.id);
          setSessions((prev) => [
            created,
            ...prev.filter((s) => s.id !== created.id),
          ]);
        }
      }
    }

    const endpoint = activeId
      ? `/api/v1/admin/copilot/sessions/${encodeURIComponent(activeId)}/messages`
      : '/api/v1/admin/copilot/chat';

    const res = await adminFetch<Record<string, unknown>>(endpoint, {
      method: 'POST',
      timeoutMs: 35_000,
      body: JSON.stringify({
        message: trimmed,
        sessionId: activeId,
        portal: 'ADMIN_PORTAL',
      }),
    });

    if (res.ok && res.data) {
      const extracted = extractChatResponseFromSendPayload(
        res.data,
        activeId ?? '',
      );
      const copilotResp = extracted.response;
      if (copilotResp.sessionId) {
        setSessionId(copilotResp.sessionId);
        writeStoredActiveSessionId(copilotResp.sessionId);
      }
      const telem = resolveTurnTelemetry(copilotResp);
      setOllamaInfo((prev) => ({
        ...prev,
        reachable: telem.aiProvider === 'ollama' ? true : prev.reachable,
        activeMainModel:
          telem.aiProvider === 'ollama' && telem.modelUsed
            ? telem.modelUsed
            : prev.activeMainModel,
        activeEmbedModel: telem.embedModel || prev.activeEmbedModel,
        lastTokensPerSec:
          telem.tokensPerSec != null && telem.tokensPerSec > 0
            ? telem.tokensPerSec
            : prev.lastTokensPerSec,
      }));
      setTurns((prev) => [
        ...prev.map((t) =>
          t.id === tempUserId && extracted.userMessageId
            ? {
                ...t,
                id: extracted.userMessageId,
                messageId: extracted.userMessageId,
              }
            : t,
        ),
        {
          id: extracted.messageId ?? `a-${Date.now()}`,
          messageId: extracted.messageId,
          traceId: copilotResp.traceId,
          role: 'assistant',
          text: copilotResp.reply,
          createdAt: copilotResp.createdAt || new Date().toISOString(),
          promptText: trimmed,
          response: copilotResp,
        },
      ]);
      void refreshSessions(false);
    } else {
      setTurns((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'error',
          errorCode: res.error?.code || `HTTP_${res.status}`,
          promptText: trimmed,
          createdAt: new Date().toISOString(),
          text:
            res.error?.message ||
            'Yêu cầu tới MCP Copilot bị từ chối hoặc máy chủ chưa phản hồi.',
        },
      ]);
    }
    setSending(false);
  };

  const handleRetryFailedTurn = (errorTurn: ChatTurn) => {
    const prompt = errorTurn.promptText?.trim();
    if (!prompt || sending) return;
    setTurns((prev) => prev.filter((t) => t.id !== errorTurn.id));
    void sendMessage(prompt);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage(inputMessage);
  };

  const handleSubmitFeedback = async (
    turn: ChatTurn,
    rating: 'UP' | 'DOWN',
    reason?: string,
  ) => {
    const resp = turn.response;
    const traceId = resp?.traceId || resp?.correlationId || turn.id;
    const trimmedReason = reason?.trim() || undefined;

    setTurnFeedbacks((prev) => ({
      ...prev,
      [turn.id]: {
        ...(prev[turn.id] ?? {}),
        status: 'submitting',
        rating,
        reason: trimmedReason,
        errorMessage: undefined,
      },
    }));

    const res = await adminFetch<unknown>('/api/v1/admin/copilot/feedback', {
      method: 'POST',
      body: JSON.stringify({
        messageId: turn.messageId,
        traceId,
        sessionId: resp?.sessionId ?? sessionId,
        portal: 'ADMIN_PORTAL',
        rating,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        promptText: turn.promptText ?? '',
        responseText: turn.text,
        prompt: turn.promptText ?? '',
        response: turn.text,
      }),
    });

    if (res.ok) {
      setTurnFeedbacks((prev) => ({
        ...prev,
        [turn.id]: {
          status: 'saved',
          rating,
          reason: trimmedReason,
        },
      }));
    } else {
      setTurnFeedbacks((prev) => ({
        ...prev,
        [turn.id]: {
          ...(prev[turn.id] ?? {}),
          status: 'error',
          rating,
          reason: trimmedReason,
          errorMessage:
            res.error?.message ||
            'Chưa thể gửi phản hồi Copilot. Vui lòng thử lại.',
        },
      }));
    }
  };

  const handleApprovePoCard = async (
    card: CopilotActionCard,
    turn: ChatTurn,
  ) => {
    if (!canApprovePo) return;
    const poId =
      card.entityId ||
      (typeof card.payload.poId === 'string' ? card.payload.poId : null) ||
      (typeof card.payload.id === 'string' ? card.payload.id : null);

    if (!poId) {
      setCardStates((prev) => ({
        ...prev,
        [card.id]: { error: 'Thiếu mã PO để duyệt phát hành.' },
      }));
      return;
    }

    setCardStates((prev) => ({ ...prev, [card.id]: { busy: true } }));

    const endpoint =
      card.approveEndpoint && card.approveEndpoint.startsWith('/api/')
        ? card.approveEndpoint
        : `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(poId)}/submit`;

    const res = await adminFetch<Record<string, unknown>>(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: turn.response?.sessionId ?? sessionId,
        messageId: turn.messageId,
        traceId: turn.response?.traceId ?? turn.traceId,
        cardId: card.id,
      }),
    });

    if (res.ok) {
      const auditLogId =
        typeof res.data?.auditLogId === 'string'
          ? res.data.auditLogId
          : undefined;
      await persistHitlDecision({
        activeSessionId: turn.response?.sessionId ?? sessionId,
        messageId: turn.messageId,
        traceId: turn.response?.traceId ?? turn.traceId,
        cardId: card.id,
        toolName: 'create_purchase_order_draft',
        entityId: poId,
        decision: 'APPROVED',
        hitlTargetRef: poId,
        hitlAuditLogId: auditLogId,
      });
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          decision: 'APPROVED',
          auditLogId: auditLogId ?? null,
          doneLabel: buildDoneLabelForCard(card, 'APPROVED', auditLogId),
        },
      }));
      onRefreshOverview?.();
    } else {
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          error: res.error?.message || 'Không thể duyệt phát hành PO.',
        },
      }));
    }
  };

  const handleDownloadZaloPoSheet = async (
    poId: string,
    poNumber?: string | null,
  ) => {
    const cleanId = poId.trim();
    if (!cleanId) return;
    const res = await adminFetchBlob(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(cleanId)}/zalo-sheet`,
    );
    if (!res.ok || !res.data) {
      emitPortalToast({
        kind: 'error',
        title: 'KHÔNG THỂ TẢI PHIẾU ZALO',
        message:
          res.error?.message ||
          'Chưa thể xuất PDF Phiếu Đặt Hàng gửi Zalo xưởng.',
      });
      return;
    }
    const stem = (poNumber?.trim() || cleanId.slice(0, 8)).replace(
      /[^A-Za-z0-9_-]/g,
      '_',
    );
    triggerBlobDownload(res.data, `${stem}-phieu-dat-hang-zalo.pdf`);
    emitPortalToast({
      kind: 'success',
      title: 'PHIẾU ĐẶT HÀNG ZALO',
      message: `Đã tải PDF Phiếu Đặt Hàng (${stem}) — sẵn sàng gửi thẳng vào nhóm Zalo xưởng may!`,
    });
  };

  const handleGarmentCardDecision = async (
    card: CopilotActionCard,
    turn: ChatTurn,
    decision: 'APPROVED' | 'REJECTED',
  ) => {
    if (!canApproveMedia) return;
    setCardStates((prev) => ({ ...prev, [card.id]: { busy: true } }));

    const endpoint =
      card.approveEndpoint && card.approveEndpoint.startsWith('/api/')
        ? card.approveEndpoint
        : '/api/v1/admin/chatbot/hitl/garment-approve';

    const activeSid = turn.response?.sessionId ?? sessionId;
    const res = await adminFetch<Record<string, unknown>>(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: activeSid,
        messageId: turn.messageId,
        traceId: turn.response?.traceId ?? turn.traceId,
        cardId: card.id,
        jobId:
          typeof card.payload.jobId === 'string'
            ? card.payload.jobId
            : undefined,
        entityId: card.entityId ?? undefined,
        draftAssetId:
          typeof card.payload.draftAssetId === 'string'
            ? card.payload.draftAssetId
            : undefined,
        productId:
          typeof card.payload.productId === 'string'
            ? card.payload.productId
            : undefined,
        decision,
        attachAsTryOnGarment: decision === 'APPROVED',
      }),
    });

    if (res.ok) {
      const auditLogId =
        typeof res.data?.auditLogId === 'string'
          ? res.data.auditLogId
          : typeof res.data?.audit_log_id === 'string'
            ? res.data.audit_log_id
            : null;
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          decision,
          auditLogId,
          doneLabel: buildDoneLabelForCard(card, decision, auditLogId),
        },
      }));
      emitPortalToast({
        kind: decision === 'APPROVED' ? 'success' : 'info',
        title: 'HITL KIỂM ĐỊNH ẢNH 3:4',
        message:
          decision === 'APPROVED'
            ? `Đã xác nhận gắn ảnh thử đồ chuẩn 3:4${auditLogId ? ` (Audit: ${auditLogId})` : ''}.`
            : 'Đã từ chối bản nháp ảnh thử đồ và ghi nhận lịch sử HITL.',
      });
      onRefreshOverview?.();
    } else {
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          error:
            res.error?.message || 'Không thể xử lý phê duyệt HITL ảnh thử đồ.',
        },
      }));
    }
  };

  const handleApproveClearanceCard = async (
    card: CopilotActionCard,
    turn: ChatTurn,
  ) => {
    if (!canApprovePromotion) return;
    const promoId =
      card.entityId ||
      (typeof card.payload.promotionId === 'string'
        ? card.payload.promotionId
        : null) ||
      (typeof card.payload.id === 'string' ? card.payload.id : null) ||
      (typeof card.payload.draftId === 'string' ? card.payload.draftId : null);

    if (!promoId) {
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          error: 'Thiếu mã chiến dịch khuyến mãi để phê duyệt kích hoạt.',
        },
      }));
      return;
    }

    setCardStates((prev) => ({ ...prev, [card.id]: { busy: true } }));

    const endpoint =
      card.approveEndpoint && card.approveEndpoint.startsWith('/api/')
        ? card.approveEndpoint
        : `/api/v1/admin/promotions/${encodeURIComponent(promoId)}/approve-draft`;

    const res = await adminFetch<Record<string, unknown>>(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: turn.response?.sessionId ?? sessionId,
        messageId: turn.messageId,
        traceId: turn.response?.traceId ?? turn.traceId,
        cardId: card.id,
      }),
    });

    if (res.ok) {
      const auditLogId =
        typeof res.data?.auditLogId === 'string'
          ? res.data.auditLogId
          : undefined;
      await persistHitlDecision({
        activeSessionId: turn.response?.sessionId ?? sessionId,
        messageId: turn.messageId,
        traceId: turn.response?.traceId ?? turn.traceId,
        cardId: card.id,
        toolName: 'create_clearance_campaign_draft',
        entityId: promoId,
        decision: 'APPROVED',
        hitlTargetRef: promoId,
        hitlAuditLogId: auditLogId,
      });
      const codeLabel =
        typeof card.payload.code === 'string' ? ` (${card.payload.code})` : '';
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          decision: 'APPROVED',
          auditLogId: auditLogId ?? null,
          doneLabel: buildDoneLabelForCard(card, 'APPROVED', auditLogId),
        },
      }));
      emitPortalToast({
        kind: 'success',
        title: 'HITL CHIẾN DỊCH KHUYẾN MÃI',
        message: `Đã phê duyệt & kích hoạt chiến dịch xả kho${codeLabel} lên Storefront.`,
      });
      onPromotionApproved?.(promoId);
      onRefreshOverview?.();
    } else {
      setCardStates((prev) => ({
        ...prev,
        [card.id]: {
          error:
            res.error?.message ||
            'Không thể phê duyệt & kích hoạt chiến dịch khuyến mãi.',
        },
      }));
    }
  };

  const handleRejectGenericCard = async (
    card: CopilotActionCard,
    turn: ChatTurn,
  ) => {
    setCardStates((prev) => ({ ...prev, [card.id]: { busy: true } }));
    await persistHitlDecision({
      activeSessionId: turn.response?.sessionId ?? sessionId,
      messageId: turn.messageId,
      traceId: turn.response?.traceId ?? turn.traceId,
      cardId: card.id,
      entityId: card.entityId,
      decision: 'REJECTED',
      hitlTargetRef: card.entityId ?? card.id,
    });
    setCardStates((prev) => ({
      ...prev,
      [card.id]: {
        decision: 'REJECTED',
        doneLabel: buildDoneLabelForCard(card, 'REJECTED'),
      },
    }));
  };

  // Close floating window cleanly on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onToggleOpen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onToggleOpen]);

  // Support 1-click handoff prompts from Admin tabs (e.g. AiTryOnAnalyticsTab)
  useEffect(() => {
    const trimmed = initialPrompt?.trim();
    if (!trimmed) {
      lastConsumedPromptRef.current = null;
      return;
    }
    if (!isOpen) return;
    if (lastConsumedPromptRef.current === trimmed) return;
    lastConsumedPromptRef.current = trimmed;
    onConsumeInitialPrompt?.();
    if (sending) {
      setInputMessage(trimmed);
    } else {
      void sendMessage(trimmed);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialPrompt]);

  if (!isOpen) {
    return (
      <button
        type="button"
        data-testid="copilot-floating-launcher"
        aria-label="Mở Trợ lý Điều hành AI TryVibe"
        aria-expanded={false}
        onClick={onToggleOpen}
        className="fixed right-5 bottom-5 z-40 inline-flex cursor-pointer items-center gap-2.5 rounded-full border border-[#B08A4A]/65 bg-[#1C1410] px-4 py-3 text-xs font-medium tracking-[0.12em] text-[#FBF7EF] shadow-[0_18px_42px_-12px_rgba(28,20,16,0.55)] transition-all duration-300 hover:-translate-y-0.5 hover:border-[#EBCF8F] hover:shadow-[0_22px_50px_-12px_rgba(176,138,74,0.48)] active:scale-[0.98] sm:right-6 sm:bottom-6"
      >
        <span
          aria-hidden="true"
          className="relative flex h-7 w-7 items-center justify-center rounded-full border border-[#EBCF8F]/60 bg-[#2B2019] text-[#EBCF8F]"
        >
          <span className="absolute inset-0 overflow-hidden rounded-full">
            <span className="telemetry-anim telemetry-copilot-halo-ring" />
            <span className="absolute inset-0.5 rounded-full bg-[#2B2019]" />
          </span>
          <IconSparkle className="relative h-3.5 w-3.5" />
          <span
            className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[#1C1410] ${
              ollamaInfo.reachable ? 'bg-emerald-400' : 'bg-amber-400'
            }`}
          />
        </span>
        <span className="flex flex-col items-start leading-tight">
          <span className="text-[10px] tracking-[0.18em] uppercase text-[#EBCF8F]">
            Copilot AI
          </span>
          <span className="text-[12px] font-medium tracking-normal text-[#FBF7EF]">
            Trợ lý Điều hành
          </span>
        </span>
      </button>
    );
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-50 flex items-end justify-end sm:p-5">
      {/* Light Ambient Backdrop (click outside to dismiss, matching Storefront) */}
      <div
        aria-hidden="true"
        onClick={onToggleOpen}
        className="adm-chat-backdrop-in pointer-events-auto fixed inset-0 bg-[#140E0A]/22 backdrop-blur-[1.5px]"
      />

      {/* Floating Rounded Messenger Conversation Window (1:1 Storefront Quiet Luxury Parity) */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Trợ lý Điều hành AI TryVibe (MCP Copilot)"
        data-testid="mcp-copilot-drawer"
        className="adm-chat-drawer-in pointer-events-auto relative z-10 flex h-[100dvh] w-full flex-col overflow-hidden bg-[#F7F3EC] text-[#1F1713] shadow-[0_28px_80px_-14px_rgba(20,14,10,0.44),0_0_0_1px_rgba(198,164,99,0.28)] sm:h-[min(690px,calc(100dvh-40px))] sm:max-w-[428px] sm:rounded-[28px]"
      >
        {/* Compact Messenger Contact Header */}
        <header className="flex shrink-0 items-center justify-between gap-2.5 bg-[#1C1410] px-4 py-3 text-[#FBF7EF]">
          <div className="flex min-w-0 items-center gap-3">
            {/* Circular Copilot Avatar + Live Presence Dot */}
            <div className="relative shrink-0">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-[#36271E] to-[#17100D] text-[#EBCF8F] ring-1 ring-[#EBCF8F]/55">
                <IconSparkle className="h-4 w-4" />
              </div>
              <span
                aria-hidden="true"
                className={`absolute right-0 bottom-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#1C1410] ${
                  ollamaInfo.reachable ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
            </div>

            {/* Contact Title & Live Status */}
            <div className="min-w-0">
              <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-[#FBF7EF]">
                TryVibe Copilot
              </h2>
              <p
                title={`${getRoleDescriptionVi(activeRole)} (${activeRole})`}
                className="truncate text-[11px] text-[#EBD9B4]/80"
              >
                {ollamaInfo.reachable ? 'Đang hoạt động' : 'Chờ Ollama'} ·{' '}
                {ollamaInfo.activeMainModel} · {formatRoleLabelVi(activeRole)}
              </p>
            </div>
          </div>

          {/* Compact Messenger Header Action Icons */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="copilot-sessions-toggle"
              aria-expanded={sessionsPanelOpen}
              aria-label="Lịch sử phiên hội thoại"
              title="Lịch sử hội thoại"
              onClick={() => setSessionsPanelOpen((prev) => !prev)}
              className={`relative inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                sessionsPanelOpen
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#2B2019] text-[#EBD9B4] hover:bg-[#3A2B21] hover:text-[#FBF7EF]'
              }`}
            >
              <IconHistory className="h-3.5 w-3.5" />
              {sessions.length > 0 ? (
                <span className="font-mono text-[10px] leading-none tabular-nums">
                  {sessions.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              data-testid="copilot-new-session-btn"
              aria-label="Cuộc trò chuyện mới"
              title="Phiên mới"
              disabled={creatingSession || sending}
              onClick={() => void handleCreateNewSession()}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#2B2019] text-[#EBD9B4] transition-colors hover:bg-[#3A2B21] hover:text-[#FBF7EF] disabled:opacity-45"
            >
              <IconPlus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="copilot-close-btn"
              aria-label="Đóng cửa sổ Trợ lý Điều hành"
              title="Đóng"
              onClick={onToggleOpen}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#2B2019] text-[#FBF7EF] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
            >
              <IconClose className="h-3.5 w-3.5" />
            </button>
          </div>
        </header>

        {/* Collapsible Multi-Session Inbox Panel (1:1 Storefront Inbox Pattern) */}
        {sessionsPanelOpen ? (
          <section
            aria-label="Lịch sử phiên Trợ lý Điều hành"
            data-testid="copilot-sessions-panel"
            className="adm-chat-panel-reveal shrink-0 border-b border-[#E5D8C3] bg-[#F3ECE0] px-3.5 py-3 shadow-inner"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold text-[#5C4B41]">
                Phiên điều hành gần đây
              </p>
              <button
                type="button"
                disabled={creatingSession || sending}
                onClick={() => void handleCreateNewSession()}
                className="cursor-pointer rounded-full bg-[#1C1410] px-2.5 py-1 text-[10.5px] font-medium text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {creatingSession ? 'Đang tạo...' : '+ Phiên mới'}
              </button>
            </div>

            {sessionsLoading && sessions.length === 0 ? (
              <div className="space-y-1.5 py-1">
                <div className="adm-chat-shimmer h-10 rounded-2xl border border-[#E6DAC6]" />
                <div className="adm-chat-shimmer h-10 rounded-2xl border border-[#E6DAC6]" />
              </div>
            ) : sessions.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-[#D8C5A3] bg-white/75 px-3 py-2.5 text-center text-[11px] text-[#7A6A5B]">
                Chưa có phiên điều hành nào được lưu.
              </p>
            ) : (
              <>
                <ul className="adm-chat-scroll max-h-52 space-y-1.5 overflow-y-auto pr-1">
                  {sessionsPagination.paginatedItems.map((item, idx) => {
                    const isActive = item.id === sessionId;
                    const isConfirmingDelete =
                      confirmDeleteSessionId === item.id;
                    return (
                      <li
                        key={item.id}
                        style={{ '--row-idx': idx } as CSSProperties}
                        // A stagger row that is paused stays at opacity 0, so drop the animation when motion is off.
                        className={`telemetry-row-stagger motion-reduce:animate-none! in-data-[live-motion=paused]:animate-none! group flex items-center gap-2 rounded-2xl border px-3 py-2 transition-colors ${
                          isActive
                            ? 'border-[#1C1410]/80 bg-white shadow-2xs'
                            : 'border-transparent bg-white/70 hover:border-[#D8C5A3] hover:bg-white'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void loadSessionById(item.id)}
                          className="min-w-0 flex-1 cursor-pointer text-left"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <p className="truncate text-[12px] font-medium text-[#1C1410]">
                              {item.title ||
                                item.lastMessagePreview ||
                                item.sessionCode ||
                                'Phiên điều hành mới'}
                            </p>
                            <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-[#8E795B]">
                              {formatRelativeTimeVi(
                                item.lastMessageAt ??
                                  item.updatedAt ??
                                  item.createdAt,
                              )}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-1.5">
                            <span className="inline-flex items-center rounded-full border border-[#B08A4A]/40 bg-[#F4EBDA] px-1.5 py-0.5 text-[9px] font-medium text-[#8A672C]">
                              MCP · HITL
                            </span>
                            {isActive ? (
                              <span className="text-[9.5px] font-medium text-[#2F5D46]">
                                Đang mở
                              </span>
                            ) : null}
                          </div>
                        </button>

                        {isConfirmingDelete ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              data-testid="copilot-delete-session-btn"
                              disabled={deletingSessionId === item.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteSessionById(item.id);
                              }}
                              className="cursor-pointer rounded-full bg-[#8B2E2E] px-2.5 py-1 text-[10px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
                            >
                              {deletingSessionId === item.id ? '...' : 'Xóa'}
                            </button>
                            <button
                              type="button"
                              disabled={deletingSessionId === item.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteSessionId(null);
                              }}
                              className="cursor-pointer rounded-full border border-[#D8C5A3] bg-[#FBF7EF] px-2 py-1 text-[10px] font-medium text-[#5C4B41] hover:border-[#1C1410]"
                            >
                              Hủy
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            aria-label="Xóa phiên trò chuyện"
                            title="Xóa phiên"
                            disabled={deletingSessionId === item.id || sending}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteSessionId(item.id);
                            }}
                            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E795B] transition-colors hover:bg-[#FFF5F4] hover:text-[#8B2E2E] disabled:opacity-40"
                          >
                            <IconTrash className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {sessions.length > sessionsPagination.pageSize ? (
                  <PaginationBar
                    compact
                    page={sessionsPagination.page}
                    pageSize={sessionsPagination.pageSize}
                    totalItems={sessionsPagination.totalItems}
                    pageSizeOptions={sessionsPagination.pageSizeOptions}
                    onPageChange={sessionsPagination.setPage}
                    onPageSizeChange={sessionsPagination.setPageSize}
                    itemLabel="phiên"
                    className="mt-2 pt-2 border-t border-[#E5D8C3]"
                  />
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {/* Messenger Conversation Thread */}
        <div className="adm-chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-4 pb-3">
          {/* Centered Contact Intro (Fresh Conversation State) */}
          {!hasUserMessages && !sessionsLoading ? (
            <div className="mb-4 flex flex-col items-center pt-1 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-gradient-to-br from-[#35261D] to-[#17100D] text-[#EBCF8F] shadow-[0_8px_22px_-8px_rgba(28,20,16,0.55)] ring-2 ring-[#EBCF8F]/45">
                <IconSparkle className="h-5 w-5" />
              </div>
              <p className="mt-2 text-[14px] font-semibold text-[#1C1410]">
                TryVibe Admin Copilot
              </p>
              <p className="mt-0.5 text-[11.5px] text-[#7A6A5B]">
                Phân tích tồn kho, đơn hàng, thử đồ AI &amp; phê duyệt HITL
              </p>

              {/* Compact Role & Guardrail Context Pill */}
              <div className="mt-2.5">
                <div
                  title={`${getRoleDescriptionVi(activeRole)} (${activeRole}) — Khóa mọi lệnh ghi ở NHAP_AI`}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#DFCEB2] bg-white px-3 py-1 text-[11px] text-[#4E3E33] shadow-2xs"
                >
                  <IconShield className="h-3 w-3 shrink-0 text-[#9B773A]" />
                  <span className="truncate">
                    <strong className="font-semibold text-[#1C1410]">
                      {formatRoleLabelVi(activeRole)}
                    </strong>{' '}
                    · Khóa ghi{' '}
                    <span className="font-mono text-[10px] text-[#8A672C]">
                      NHAP_AI
                    </span>
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          {/* Centered Date Divider Pill */}
          {!sessionsLoading ? (
            <div className="mb-3 flex justify-center">
              <span className="rounded-full bg-[#ECE3D5]/80 px-2.5 py-0.5 text-[10px] font-medium text-[#7A6A5B]">
                Hôm nay
              </span>
            </div>
          ) : null}

          {sessionsLoading && turns.length === 0 ? (
            <div role="status" aria-live="polite" className="space-y-3 py-2">
              <div className="flex items-end gap-2">
                <div className="adm-chat-shimmer h-7 w-7 shrink-0 rounded-full" />
                <div className="adm-chat-shimmer h-14 w-3/4 rounded-[20px] rounded-bl-[5px]" />
              </div>
              <div className="flex justify-end">
                <div className="adm-chat-shimmer h-10 w-1/2 rounded-[20px] rounded-br-[5px]" />
              </div>
            </div>
          ) : null}

          {/* Welcome Bubble when thread is fresh */}
          {!hasUserMessages && !sessionsLoading ? (
            <div className="adm-chat-msg-in mb-2.5 flex items-end gap-2">
              <div
                aria-hidden="true"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F] shadow-2xs"
              >
                <IconSparkle className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 max-w-[82%] rounded-[20px] rounded-bl-[5px] bg-white px-3.5 py-2.5 text-[13px] leading-[1.55] text-[#1F1713] shadow-[0_1px_2px_rgba(28,20,16,0.06)] ring-1 ring-[#EAE0CF]/90">
                <p>
                  Xin chào! Tôi đã kết nối trực tiếp với hệ thống qua{' '}
                  <strong className="font-semibold text-[#1C1410]">
                    {ollamaInfo.activeMainModel}
                  </strong>
                  . Chọn nhanh một tác vụ bên dưới hoặc nhập yêu cầu để phân
                  tích số liệu thật.
                </p>
              </div>
            </div>
          ) : null}

          {/* Message Bubbles Stream */}
          <div className="space-y-2.5">
            {turns.map((turn, idx) => {
              const prevTurn = idx > 0 ? turns[idx - 1] : null;
              const nextTurn = idx < turns.length - 1 ? turns[idx + 1] : null;
              const isFirstInGroup = !prevTurn || prevTurn.role !== turn.role;
              const isLastInGroup = !nextTurn || nextTurn.role !== turn.role;

              if (turn.role === 'user') {
                const isLatestUser = turn.id === lastUserTurnId;
                return (
                  <div
                    key={turn.id}
                    className="adm-chat-msg-in flex flex-col items-end"
                  >
                    <div
                      className={`max-w-[80%] bg-gradient-to-br from-[#2B1F19] to-[#16100D] px-3.5 py-2.5 text-[13.5px] leading-[1.5] text-[#FBF7EF] shadow-[0_2px_8px_-2px_rgba(28,20,16,0.28)] ${
                        isFirstInGroup && isLastInGroup
                          ? 'rounded-[20px] rounded-br-[5px]'
                          : isFirstInGroup
                            ? 'rounded-[20px] rounded-br-[6px]'
                            : isLastInGroup
                              ? 'rounded-[20px] rounded-tr-[6px] rounded-br-[5px]'
                              : 'rounded-[20px] rounded-r-[6px]'
                      }`}
                    >
                      <p className="whitespace-pre-line">{turn.text}</p>
                    </div>
                    {isLastInGroup && turn.createdAt ? (
                      <div className="mt-1 flex items-center gap-1 pr-1 text-[10px] text-[#8E795B]">
                        <span>{formatMessageTime(turn.createdAt)}</span>
                        {isLatestUser ? (
                          <>
                            <span>·</span>
                            <IconCheckDouble className="h-3 w-3 text-[#9B773A]" />
                            <span>{sending ? 'Đang gửi' : 'Đã xem'}</span>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              }

              if (turn.role === 'error') {
                return (
                  <div
                    key={turn.id}
                    role="alert"
                    className="adm-chat-msg-in flex items-end gap-2"
                  >
                    <div
                      aria-hidden="true"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#8B2E2E] text-white shadow-2xs"
                    >
                      <IconSparkle className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0 max-w-[84%] rounded-[20px] rounded-bl-[5px] bg-[#FFF5F4] px-3.5 py-2.5 text-[13px] leading-[1.5] text-[#8B2E2E] shadow-[0_1px_2px_rgba(28,20,16,0.06)] ring-1 ring-[#8B2E2E]/25">
                      {turn.errorCode ? (
                        <p className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[#8B2E2E]/80">
                          {turn.errorCode}
                        </p>
                      ) : null}
                      <p className="whitespace-pre-line">{turn.text}</p>
                      {turn.promptText ? (
                        <div className="mt-2 border-t border-[#8B2E2E]/12 pt-1.5">
                          <button
                            type="button"
                            disabled={sending}
                            onClick={() => handleRetryFailedTurn(turn)}
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#8B2E2E] px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <IconRefresh className="h-3 w-3" />
                            <span>Thử lại</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              }

              const resp = turn.response;
              const safety = resp?.safetyReport;
              const telem = resp ? resolveTurnTelemetry(resp) : null;
              const hasUntrustedSandbox =
                Boolean(safety?.promptInjectionDetected) ||
                Boolean(
                  safety?.untrustedNotesWrapped &&
                    safety.untrustedNotesWrapped > 0,
                ) ||
                Boolean(resp?.guardrailBlocked);
              const tracesOpen = Boolean(expandedTracesMap[turn.id]);
              const citationsOpen = Boolean(expandedCitationsMap[turn.id]);
              const hasTraces = Boolean(resp && resp.toolTraces.length > 0);
              const hasCitations = Boolean(resp && resp.citations.length > 0);
              const fb = turnFeedbacks[turn.id] ?? { status: 'idle' };
              const fbBusy = fb.status === 'submitting';

              return (
                <div
                  key={turn.id}
                  className="adm-chat-msg-in flex flex-col items-start"
                >
                  {/* Avatar + Crisp White Assistant Bubble */}
                  <div className="flex w-full items-end gap-2">
                    {isLastInGroup ? (
                      <div
                        aria-hidden="true"
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F] shadow-2xs"
                      >
                        <IconSparkle className="h-3.5 w-3.5" />
                      </div>
                    ) : (
                      <div className="w-7 shrink-0" aria-hidden="true" />
                    )}

                    <div
                      className={`min-w-0 max-w-[84%] bg-white px-3.5 py-2.5 text-[13.5px] leading-[1.52] text-[#1F1713] shadow-[0_1px_2px_rgba(28,20,16,0.06)] ring-1 ring-[#EAE0CF]/90 ${
                        isFirstInGroup && isLastInGroup
                          ? 'rounded-[20px] rounded-bl-[5px]'
                          : isFirstInGroup
                            ? 'rounded-[20px] rounded-bl-[6px]'
                            : isLastInGroup
                              ? 'rounded-[20px] rounded-tl-[6px] rounded-bl-[5px]'
                              : 'rounded-[20px] rounded-l-[6px]'
                      }`}
                    >
                      {/* Untrusted Customer Data Sandbox Callout */}
                      {hasUntrustedSandbox ? (
                        <div
                          data-testid="copilot-untrusted-sandbox-badge"
                          className="mb-2.5 rounded-xl border border-[#DFCEB2] bg-[#FDF6EC] px-2.5 py-2 text-[11px] text-[#7A5D30]"
                        >
                          <p className="inline-flex items-center gap-1 font-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[#8A672C]">
                            <IconShield className="h-3 w-3" />
                            <span>Bảo vệ dữ liệu · Sandbox</span>
                          </p>
                          <p className="mt-0.5 leading-snug text-[#4E3E33]">
                            {safety?.promptInjectionDetected
                              ? 'Đã phát hiện & cô lập chỉ thị Prompt Injection — khóa toàn bộ công cụ ghi.'
                              : `Đã bọc an toàn ${safety?.untrustedNotesWrapped ?? 1} ghi chú khách hàng trong vùng cách ly.`}
                          </p>
                        </div>
                      ) : null}

                      {/* Rich Markdown Reply */}
                      <AdminChatMarkdown content={turn.text} />

                      {/* Compact Collapsible Disclosures: MCP Tool Traces & RAG Citations */}
                      {hasTraces || hasCitations ? (
                        <div className="mt-2.5 space-y-1.5 border-t border-[#EFE7D8] pt-2">
                          <div className="flex flex-wrap items-center gap-3">
                            {hasTraces ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedTracesMap((prev) => ({
                                    ...prev,
                                    [turn.id]: !prev[turn.id],
                                  }))
                                }
                                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-[#8A672C] hover:text-[#1C1410]"
                              >
                                <IconTerminal className="h-3 w-3" />
                                <span>
                                  Công cụ MCP ({resp!.toolTraces.length})
                                </span>
                                <IconChevronDown
                                  className={`h-3 w-3 transition-transform duration-200 ${
                                    tracesOpen ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                            ) : null}

                            {hasCitations ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedCitationsMap((prev) => ({
                                    ...prev,
                                    [turn.id]: !prev[turn.id],
                                  }))
                                }
                                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-[#8A672C] hover:text-[#1C1410]"
                              >
                                <span>
                                  Nguồn tham khảo ({resp!.citations.length})
                                </span>
                                <IconChevronDown
                                  className={`h-3 w-3 transition-transform duration-200 ${
                                    citationsOpen ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                            ) : null}
                          </div>

                          {hasTraces && tracesOpen ? (
                            <ul className="adm-chat-panel-reveal space-y-1 pt-1">
                              {resp!.toolTraces.map((trace, tIdx) => (
                                <li
                                  key={`${trace.toolName}-${tIdx}`}
                                  className="flex flex-wrap items-center justify-between gap-1 rounded-xl bg-[#F9F5EE] px-2.5 py-1.5 font-mono text-[10px] text-[#2B2019]"
                                >
                                  <span className="font-medium text-[#1C1410]">
                                    {trace.toolName}
                                  </span>
                                  <span className="text-[#7A6A5B] tabular-nums">
                                    {trace.authorized
                                      ? 'AUTH_OK'
                                      : '403_DENIED'}{' '}
                                    · {Math.round(trace.latencyMs)}ms
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : null}

                          {hasCitations && citationsOpen ? (
                            <ul className="adm-chat-panel-reveal space-y-1.5 pt-1">
                              {resp!.citations.map((cit, cIdx) => (
                                <li
                                  key={`${cit.sourceId}-${cIdx}`}
                                  className="rounded-xl bg-[#F9F5EE] px-2.5 py-1.5 text-[11px] text-[#2B2019]"
                                >
                                  <p className="font-medium text-[#1C1410]">
                                    {cit.title}{' '}
                                    <span className="font-mono text-[9.5px] text-[#8E795B]">
                                      ({cit.score.toFixed(2)})
                                    </span>
                                  </p>
                                  {cit.snippet ? (
                                    <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-[#5C4B41]">
                                      {cit.snippet}
                                    </p>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Interactive HITL Action Cards (Indented cleanly under bubble like Storefront cards) */}
                  {resp && resp.actionCards.length > 0 ? (
                    <div className="mt-2 w-full space-y-2 pl-9">
                      {resp.actionCards.map((card, cardIdx) => {
                        const cardState = cardStates[card.id];
                        const itemsList = Array.isArray(card.payload.items)
                          ? (card.payload.items as Array<
                              Record<string, unknown>
                            >)
                          : [];
                        const previewUrl =
                          typeof card.payload.previewUrl === 'string'
                            ? card.payload.previewUrl
                            : null;

                        return (
                          <article
                            key={card.id}
                            data-testid="copilot-action-card"
                            style={{ '--row-idx': cardIdx } as CSSProperties}
                            className="rounded-[18px] border border-[#E5D8C3] bg-white p-3.5 text-xs text-[#2B2019] shadow-[0_4px_14px_-8px_rgba(28,20,16,0.18)]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="rounded-full bg-[#1C1410] px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#EBCF8F]">
                                  {cardState?.decision ?? card.status}
                                </span>
                                {typeof card.payload.nguonTao === 'string' ||
                                typeof card.payload.createdSource ===
                                  'string' ? (
                                  <span className="rounded-full border border-[#DFCEB2] bg-[#FBF7EF] px-2 py-0.5 font-mono text-[9.5px] text-[#8A672C]">
                                    {String(
                                      card.payload.nguonTao ??
                                        card.payload.createdSource,
                                    )}
                                  </span>
                                ) : null}
                              </div>
                              <span className="font-mono text-[9.5px] text-[#8E795B]">
                                {card.type}
                              </span>
                            </div>

                            <h3 className="mt-2 text-[13.5px] font-semibold text-[#1C1410]">
                              {card.title}
                            </h3>
                            <p className="mt-1 text-[11.5px] leading-relaxed text-[#5C4B41]">
                              {card.summary}
                            </p>

                            {/* PO_DRAFT_CREATED Payload Details */}
                            {card.type ===
                            CopilotActionCardType.PO_DRAFT_CREATED ? (
                              <div className="mt-2.5 space-y-2">
                                {itemsList.length > 0 ? (
                                  <ul className="space-y-1 rounded-xl bg-[#F7F3EC] p-2.5 font-mono text-[11px] tabular-nums">
                                    {itemsList.map((line, i) => {
                                      const unitCost =
                                        typeof line.unitCostVnd === 'number'
                                          ? line.unitCostVnd
                                          : typeof line.cost_price === 'number'
                                            ? line.cost_price
                                            : null;
                                      return (
                                        <li
                                          key={i}
                                          className="flex items-center justify-between gap-2"
                                        >
                                          <span className="truncate">
                                            {String(
                                              line.skuCode ??
                                                line.skuId ??
                                                'SKU',
                                            )}{' '}
                                            ×{' '}
                                            {String(
                                              line.orderedQty ??
                                                line.quantity ??
                                                1,
                                            )}
                                          </span>
                                          <span className="shrink-0 font-semibold text-[#8A672C]">
                                            {canSeeCost && unitCost != null
                                              ? `${FORMAT_VND(unitCost)}/sp`
                                              : '[RBAC]'}
                                          </span>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                ) : null}

                                {cardState?.doneLabel ? (
                                  <div className="space-y-2">
                                    <p
                                      className={`rounded-xl border px-3 py-2 text-[11px] font-medium ${
                                        cardState.decision === 'REJECTED'
                                          ? 'border-rose-500/35 bg-rose-50 text-rose-800'
                                          : 'border-[#2E6B47]/35 bg-[#EDF6F1] text-[#2F5D46]'
                                      }`}
                                    >
                                      {cardState.doneLabel}
                                    </p>
                                    {cardState.decision !== 'REJECTED' &&
                                    (typeof card.payload.poId === 'string' ||
                                      typeof card.payload.purchaseOrderId ===
                                        'string' ||
                                      typeof card.entityId === 'string') ? (
                                      <button
                                        type="button"
                                        data-testid="copilot-download-zalo-po-btn"
                                        onClick={() =>
                                          void handleDownloadZaloPoSheet(
                                            String(
                                              card.payload.poId ??
                                                card.payload.purchaseOrderId ??
                                                card.entityId ??
                                                '',
                                            ),
                                            typeof card.payload.poNumber ===
                                              'string'
                                              ? card.payload.poNumber
                                              : null,
                                          )
                                        }
                                        className="w-full cursor-pointer rounded-full border border-[#2F5D46]/40 bg-[#EDF6F1] px-3.5 py-2 text-[11px] font-semibold text-[#2F5D46] transition-colors hover:bg-[#DCF0E4]"
                                      >
                                        Tải PDF Phiếu Đặt Hàng gửi Zalo xưởng
                                      </button>
                                    ) : null}
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      data-testid="copilot-po-approve-btn"
                                      disabled={
                                        !canApprovePo || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleApprovePoCard(card, turn)
                                      }
                                      className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-2 text-[11px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#2F221A] disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                      {cardState?.busy
                                        ? 'Đang duyệt...'
                                        : 'Duyệt đơn đặt xưởng (2FA)'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        !canApprovePo || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleRejectGenericCard(card, turn)
                                      }
                                      className="cursor-pointer rounded-full border border-[#8B2E2E]/35 px-3 py-2 text-[11px] font-medium text-[#8B2E2E] transition-colors hover:bg-[#FFF5F4] disabled:opacity-40"
                                    >
                                      Từ chối
                                    </button>
                                  </div>
                                )}

                                {!canApprovePo ? (
                                  <p className="text-[10px] text-[#8B2E2E]">
                                    {!twoFactorVerified
                                      ? 'Cần xác thực 2FA để duyệt đơn nhập hàng.'
                                      : `Vai trò ${formatRoleLabelVi(activeRole)} không có quyền duyệt đơn nhập hàng.`}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}

                            {/* GARMENT_IMAGE_PROCESSED Payload Details */}
                            {card.type ===
                            CopilotActionCardType.GARMENT_IMAGE_PROCESSED ? (
                              <div className="mt-2.5 space-y-2">
                                <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                                  <span className="rounded-full bg-[#1C1410] px-2 py-0.5 text-[#EBCF8F]">
                                    attached:{' '}
                                    {cardState?.decision === 'APPROVED'
                                      ? 'true'
                                      : 'false'}
                                  </span>
                                  <span className="rounded-full bg-[#F4EBDA] px-2 py-0.5 text-[#8A672C]">
                                    HITL: {cardState?.decision ?? 'PENDING'}
                                  </span>
                                </div>

                                {previewUrl ? (
                                  <img
                                    src={previewUrl}
                                    alt="Garment draft preview"
                                    className="max-h-36 w-full rounded-xl bg-[#F7F3EC] object-contain p-2"
                                  />
                                ) : null}

                                {cardState?.doneLabel ? (
                                  <p
                                    data-testid="copilot-garment-approved-badge"
                                    className={`rounded-xl border px-3 py-2 text-[11px] font-medium ${
                                      cardState.decision === 'REJECTED'
                                        ? 'border-rose-500/35 bg-rose-50 text-rose-800'
                                        : 'border-[#2E6B47]/35 bg-[#EDF6F1] text-[#2F5D46]'
                                    }`}
                                  >
                                    {cardState.doneLabel}
                                  </p>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      data-testid="copilot-garment-approve-btn"
                                      disabled={
                                        !canApproveMedia || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleGarmentCardDecision(
                                          card,
                                          turn,
                                          'APPROVED',
                                        )
                                      }
                                      className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-2 text-[11px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#2F221A] disabled:opacity-40"
                                    >
                                      {cardState?.busy
                                        ? 'Đang xác nhận...'
                                        : 'Xác nhận gắn ảnh thử đồ'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        !canApproveMedia || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleGarmentCardDecision(
                                          card,
                                          turn,
                                          'REJECTED',
                                        )
                                      }
                                      className="cursor-pointer rounded-full border border-[#8B2E2E]/35 px-3 py-2 text-[11px] font-medium text-[#8B2E2E] transition-colors hover:bg-[#FFF5F4] disabled:opacity-40"
                                    >
                                      Từ chối
                                    </button>
                                  </div>
                                )}
                              </div>
                            ) : null}

                            {/* CLEARANCE_CAMPAIGN_DRAFT */}
                            {card.type ===
                            CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT ? (
                              <div className="mt-2.5 space-y-2">
                                <div className="space-y-1 rounded-xl bg-[#F7F3EC] p-2.5 font-mono text-[11px] text-[#2B2019]">
                                  {typeof card.payload.code === 'string' ? (
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[#7A6A5B]">
                                        Mã Voucher
                                      </span>
                                      <strong className="rounded-full bg-[#1C1410] px-2 py-0.5 text-[#EBCF8F]">
                                        {card.payload.code}
                                      </strong>
                                    </div>
                                  ) : null}
                                  {typeof card.payload.discountPercent ===
                                    'number' ||
                                  typeof card.payload.discountValue ===
                                    'number' ? (
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[#7A6A5B]">
                                        Mức giảm xả kho
                                      </span>
                                      <strong className="text-[#2F5D46]">
                                        {String(
                                          card.payload.discountPercent ??
                                            card.payload.discountValue,
                                        )}
                                        %
                                      </strong>
                                    </div>
                                  ) : null}
                                  {Array.isArray(card.payload.targetSkuCodes) &&
                                  card.payload.targetSkuCodes.length > 0 ? (
                                    <div className="pt-1 text-[10px] text-[#5C4B41]">
                                      SKU áp dụng:{' '}
                                      {(card.payload.targetSkuCodes as unknown[])
                                        .map(String)
                                        .join(', ')}
                                    </div>
                                  ) : null}
                                </div>

                                {cardState?.doneLabel ? (
                                  <p
                                    data-testid="copilot-clearance-approved-badge"
                                    className={`rounded-xl border px-3 py-2 text-[11px] font-medium ${
                                      cardState.decision === 'REJECTED'
                                        ? 'border-rose-500/35 bg-rose-50 text-rose-800'
                                        : 'border-[#2E6B47]/35 bg-[#EDF6F1] text-[#2F5D46]'
                                    }`}
                                  >
                                    {cardState.doneLabel}
                                  </p>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      data-testid="copilot-clearance-approve-btn"
                                      disabled={
                                        !canApprovePromotion || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleApproveClearanceCard(
                                          card,
                                          turn,
                                        )
                                      }
                                      className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-2 text-[11px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#2F221A] disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                      {cardState?.busy
                                        ? 'Đang phê duyệt...'
                                        : 'Phê duyệt & Kích hoạt'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        !canApprovePromotion || cardState?.busy
                                      }
                                      onClick={() =>
                                        void handleRejectGenericCard(card, turn)
                                      }
                                      className="cursor-pointer rounded-full border border-[#8B2E2E]/35 px-3 py-2 text-[11px] font-medium text-[#8B2E2E] transition-colors hover:bg-[#FFF5F4] disabled:opacity-40"
                                    >
                                      Từ chối
                                    </button>
                                  </div>
                                )}

                                {!canApprovePromotion ? (
                                  <p className="text-[10px] text-[#8B2E2E]">
                                    {!twoFactorVerified
                                      ? 'Cần xác thực 2FA để phê duyệt chiến dịch khuyến mãi.'
                                      : `Vai trò ${formatRoleLabelVi(activeRole)} không có quyền phê duyệt chiến dịch khuyến mãi.`}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}

                            {/* SIZING_ADJUSTMENT_PROPOSAL */}
                            {card.type ===
                            CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL ? (
                              <div className="mt-2 rounded-xl bg-[#F7F3EC] p-2.5 text-[11px] text-[#5C4B41]">
                                Đề xuất nháp nội bộ — nhân sự xem xét và áp dụng
                                trong phân hệ chuyên môn.
                              </div>
                            ) : null}

                            {cardState?.error ? (
                              <p className="mt-2 text-[11px] text-[#8B2E2E]">
                                {cardState.error}
                              </p>
                            ) : null}
                          </article>
                        );
                      })}
                    </div>
                  ) : null}

                  {/* Timestamp + Subtle Inline Messenger CSAT Reactions + Compact Model Telemetry */}
                  <div className="mt-1 flex flex-wrap items-center gap-2 pl-9">
                    {turn.createdAt ? (
                      <span className="text-[10px] text-[#8E795B] tabular-nums">
                        {formatMessageTime(turn.createdAt)}
                      </span>
                    ) : null}

                    {telem ? (
                      <span className="font-mono text-[9.5px] text-[#9A8568] tabular-nums">
                        {telem.llmBackend === 'gemini'
                          ? `Gemini · ${telem.modelUsed}`
                          : telem.aiProvider === 'ollama'
                            ? telem.modelUsed
                            : 'RuleFallback'}
                        {telem.tokensPerSec != null && telem.tokensPerSec > 0
                          ? ` · ${telem.tokensPerSec.toFixed(1)} tok/s`
                          : ''}
                      </span>
                    ) : null}

                    {fb.status === 'saved' ? (
                      <span
                        data-testid="copilot-feedback-saved"
                        className={`text-[10px] font-medium ${
                          fb.rating === 'UP'
                            ? 'text-[#2F5D46]'
                            : 'text-[#B87424]'
                        }`}
                      >
                        {fb.rating === 'UP'
                          ? 'Đã đánh giá hữu ích'
                          : fb.reason
                            ? `Đã ghi nhận · ${fb.reason}`
                            : 'Đã ghi nhận góp ý'}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          data-testid="copilot-feedback-up"
                          aria-label="Đánh giá hữu ích"
                          title="Hữu ích"
                          disabled={fbBusy}
                          onClick={() => void handleSubmitFeedback(turn, 'UP')}
                          className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[#9A8568] transition-colors hover:bg-[#EFE7D8] hover:text-[#1C1410] disabled:opacity-45"
                        >
                          <IconThumbUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          data-testid="copilot-feedback-down"
                          aria-label="Đánh giá cần cải thiện"
                          title="Cần cải thiện"
                          disabled={fbBusy}
                          onClick={() =>
                            setTurnFeedbacks((prev) => ({
                              ...prev,
                              [turn.id]: {
                                ...(prev[turn.id] ?? {}),
                                status:
                                  prev[turn.id]?.status === 'selecting_reason'
                                    ? 'idle'
                                    : 'selecting_reason',
                                rating: 'DOWN',
                                errorMessage: undefined,
                              },
                            }))
                          }
                          className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-45 ${
                            fb.status === 'selecting_reason'
                              ? 'bg-[#FDF6EC] text-[#B87424]'
                              : 'text-[#9A8568] hover:bg-[#EFE7D8] hover:text-[#1C1410]'
                          }`}
                        >
                          <IconThumbDown className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Collapsible Negative Feedback Reason Popover (Matching Storefront) */}
                  {fb.status === 'selecting_reason' ? (
                    <div className="adm-chat-panel-reveal mt-1.5 ml-9 max-w-[84%] space-y-2 rounded-2xl border border-[#E6DAC6] bg-white p-2.5 shadow-2xs">
                      <p className="text-[10.5px] font-medium text-[#7A5D30]">
                        Điểm nào chưa chính xác?
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {COPILOT_DOWN_REASON_CHIPS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={fbBusy}
                            onClick={() => {
                              if (chip === 'Khác') {
                                setTurnFeedbacks((prev) => ({
                                  ...prev,
                                  [turn.id]: {
                                    ...(prev[turn.id] ?? {
                                      status: 'selecting_reason',
                                    }),
                                    status: 'selecting_reason',
                                    rating: 'DOWN',
                                    showCustomInput: true,
                                  },
                                }));
                              } else {
                                void handleSubmitFeedback(turn, 'DOWN', chip);
                              }
                            }}
                            className="cursor-pointer rounded-full border border-[#DFCEB2] bg-[#FBF7EF] px-2.5 py-1 text-[10.5px] text-[#2B2019] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                          >
                            {chip}
                          </button>
                        ))}
                      </div>

                      {fb.showCustomInput ? (
                        <div className="flex gap-1.5 pt-0.5">
                          <input
                            type="text"
                            value={fb.customReason ?? ''}
                            onChange={(e) =>
                              setTurnFeedbacks((prev) => ({
                                ...prev,
                                [turn.id]: {
                                  ...(prev[turn.id] ?? {
                                    status: 'selecting_reason',
                                  }),
                                  status: 'selecting_reason',
                                  showCustomInput: true,
                                  customReason: e.target.value,
                                },
                              }))
                            }
                            placeholder="Mô tả ngắn vấn đề..."
                            className="min-w-0 flex-1 rounded-full border border-[#DFCEB2] bg-[#FBF7EF] px-3 py-1 text-[11px] text-[#1C1410] placeholder:text-[#8E795B] outline-none focus:border-[#B08A4A] focus:bg-white"
                          />
                          <button
                            type="button"
                            disabled={fbBusy}
                            onClick={() =>
                              void handleSubmitFeedback(
                                turn,
                                'DOWN',
                                fb.customReason?.trim() || 'Khác',
                              )
                            }
                            className="cursor-pointer rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-medium text-[#EBCF8F] disabled:opacity-45"
                          >
                            Gửi
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {fb.status === 'error' && fb.errorMessage ? (
                    <p className="mt-1 pl-9 text-[10px] text-[#8B2E2E]">
                      {fb.errorMessage}
                    </p>
                  ) : null}
                </div>
              );
            })}

            {/* Classic Messenger 3-Dot Typing Wave Bubble (MCP Tool / Local AI Responding) */}
            {sending ? (
              <div
                role="status"
                aria-live="polite"
                className="adm-chat-msg-in flex items-end gap-2"
              >
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F]">
                  <IconSparkle className="h-3.5 w-3.5" />
                </div>
                <div className="inline-flex items-center gap-2.5 rounded-[20px] rounded-bl-[5px] bg-white px-3.5 py-2.5 shadow-[0_1px_2px_rgba(28,20,16,0.06)] ring-1 ring-[#EAE0CF]">
                  <span className="flex items-center gap-1">
                    <span className="adm-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]" />
                    <span
                      className="adm-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]"
                      style={{ animationDelay: '160ms' }}
                    />
                    <span
                      className="adm-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]"
                      style={{ animationDelay: '320ms' }}
                    />
                  </span>
                  <span className="text-[11px] text-[#8E795B]">
                    Đang phân tích &amp; gọi công cụ MCP...
                  </span>
                </div>
              </div>
            ) : null}
          </div>

          {/* Bottom-Anchored Messenger Icebreaker Replies (Fresh Welcome State) */}
          {!hasUserMessages && !sessionsLoading ? (
            <div className="adm-chat-panel-reveal mt-auto flex flex-col items-end gap-1.5 pt-5">
              {promptChips.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  disabled={sending}
                  onClick={() => void sendMessage(chip.prompt)}
                  className="max-w-[88%] cursor-pointer rounded-full border border-[#D8C5A3] bg-white px-3.5 py-1.5 text-right text-[12px] font-medium text-[#2B2019] shadow-2xs transition-all hover:-translate-y-0.5 hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          ) : null}

          <div ref={messagesEndRef} />
        </div>

        {/* Sleek Messenger Bottom Composer Bar */}
        <div className="shrink-0 border-t border-[#EAE0CF] bg-white px-3 pt-2.5 pb-[calc(0.65rem+env(safe-area-inset-bottom))]">
          <form onSubmit={handleSubmit}>
            {/* Expandable Quick-Reply Popover (Active Conversation) */}
            {hasUserMessages && suggestionsExpanded ? (
              <div className="adm-chat-panel-reveal mb-2 rounded-2xl border border-[#EAE0CF] bg-[#FBF7EF] p-2.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[10.5px] font-semibold text-[#8A672C]">
                    Gợi ý tác vụ theo vai trò
                  </span>
                  <button
                    type="button"
                    aria-label="Thu gọn gợi ý"
                    onClick={() => setSuggestionsExpanded(false)}
                    className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[#8A672C] hover:bg-[#EFE7D8]"
                  >
                    <IconClose className="h-3 w-3" />
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {promptChips.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      disabled={sending}
                      onClick={() => void sendMessage(chip.prompt)}
                      className="cursor-pointer rounded-full border border-[#DFCEB2] bg-white px-2.5 py-1 text-left text-[11px] font-medium text-[#2B2019] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Single Sleek Messenger Input Row */}
            <div className="flex items-center gap-2">
              {hasUserMessages ? (
                <button
                  type="button"
                  aria-expanded={suggestionsExpanded}
                  aria-label="Gợi ý tác vụ nhanh"
                  title="Gợi ý tác vụ nhanh"
                  onClick={() => setSuggestionsExpanded((prev) => !prev)}
                  className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
                    suggestionsExpanded
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'bg-[#F3ECE0] text-[#8A672C] hover:bg-[#E9DEC9] hover:text-[#1C1410]'
                  }`}
                >
                  <IconSparkle className="h-4 w-4" />
                </button>
              ) : null}

              <input
                ref={inputRef}
                type="text"
                data-testid="copilot-input"
                value={inputMessage}
                onChange={(e) => setInputMessage(e.target.value)}
                disabled={sending}
                placeholder="Nhắn yêu cầu cho Trợ lý Điều hành..."
                className="min-w-0 flex-1 rounded-full border border-transparent bg-[#F3ECE0] px-4 py-2 text-[13.5px] text-[#1C1410] transition-all duration-200 placeholder:text-[#8E795B] focus:border-[#C6A463] focus:bg-white focus:shadow-[0_0_0_3px_rgba(214,180,133,0.2)] focus:outline-none disabled:opacity-60"
              />

              <button
                type="submit"
                data-testid="copilot-send-btn"
                aria-label="Gửi tin nhắn"
                title="Gửi tin nhắn"
                disabled={sending || !inputMessage.trim()}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F] shadow-sm transition-all duration-200 hover:bg-[#2F221A] active:scale-95 disabled:cursor-not-allowed disabled:bg-[#EFE7D8] disabled:text-[#A38E72] disabled:shadow-none"
              >
                <IconSend className="h-4 w-4 -translate-x-[0.5px] translate-y-[0.5px]" />
              </button>
            </div>

            {/* Minimalist 1-Line Footer Utility Strip */}
            <div className="mt-2 flex items-center justify-between gap-2 px-1">
              <span className="inline-flex items-center gap-1 text-[10px] text-[#9A8568]">
                <IconLock className="h-2.5 w-2.5" />
                <span>
                  Local AI · {ollamaInfo.activeMainModel} · 0₫
                  {ollamaInfo.lastTokensPerSec != null
                    ? ` · ${ollamaInfo.lastTokensPerSec.toFixed(1)} tok/s`
                    : ''}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[9.5px] font-medium text-[#7A5D30]">
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    ollamaInfo.reachable ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
                <span>HITL · NHAP_AI</span>
              </span>
            </div>
          </form>
        </div>
      </aside>
    </div>
  );
}
