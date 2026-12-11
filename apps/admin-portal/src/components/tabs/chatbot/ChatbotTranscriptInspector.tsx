'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ChatFeedbackRating,
  ChatHitlStatus,
  ChatQualityLabel,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  ChatToolTraceStatus,
  type ChatMessageDto,
  type ChatSessionDetailDto,
} from '@atelier/contracts';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  CHAT_CHANNEL_LABELS_VI,
  CHAT_HANDOVER_EVENT_LABELS_VI,
  CHAT_PII_LABELS_VI,
  CHAT_QUALITY_LABELS_VI,
  CHAT_STATUS_LABELS_VI,
  RAG_PROMOTE_CATEGORIES,
  formatDateTimeVi,
  formatVnd,
  getChannelBadgeClasses,
  getStatusBadgeClasses,
  type ChatbotPermissions,
} from './chatbot-utils';

export interface UnmaskPiiBannerState {
  auditLogId: string;
  unmaskedAt: string;
  reason: string;
  byMessageId: Record<string, string>;
}

export interface ChatbotTranscriptInspectorProps {
  detail: ChatSessionDetailDto | null;
  loading: boolean;
  darkMode: boolean;
  permissions: ChatbotPermissions;
  mfaVerified: boolean;
  focusMessageId: string | null;
  typingIndicator: { senderName: string; isTyping: boolean } | null;
  unmaskState: UnmaskPiiBannerState | null;
  busyAction: string | null;
  onTakeover: () => Promise<void>;
  onReleaseToAi: () => Promise<void>;
  onCloseSession: () => Promise<void>;
  onSendAgentReply: (content: string) => Promise<boolean>;
  onAgentTyping: (isTyping: boolean) => void;
  onFlagAbuse: (reason: string, forceClose: boolean) => Promise<boolean>;
  onUnmaskPii: (reason: string) => Promise<boolean>;
  onClearUnmaskPii: () => void;
  onAnnotateMessage: (
    messageId: string,
    payload: {
      qualityLabel: ChatQualityLabel;
      note?: string;
      suggestedAnswer?: string;
    },
  ) => Promise<boolean>;
  onPromoteToRag: (
    messageId: string,
    payload: {
      title: string;
      category: string;
      content: string;
      tags: string[];
      qualityLabel?: ChatQualityLabel;
      note?: string;
    },
  ) => Promise<{ promotedRagDocId: string | null }>;
  onNavigateRagKb?: () => void;
}

type InspectorTab = 'inspector' | 'qa-rag' | 'handover';

export function ChatbotTranscriptInspector({
  detail,
  loading,
  darkMode,
  permissions,
  mfaVerified,
  focusMessageId,
  typingIndicator,
  unmaskState,
  busyAction,
  onTakeover,
  onReleaseToAi,
  onCloseSession,
  onSendAgentReply,
  onAgentTyping,
  onFlagAbuse,
  onUnmaskPii,
  onClearUnmaskPii,
  onAnnotateMessage,
  onPromoteToRag,
  onNavigateRagKb,
}: ChatbotTranscriptInspectorProps) {
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(
    null,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('inspector');
  const [replyText, setReplyText] = useState('');
  const [showAllSessionTraces, setShowAllSessionTraces] = useState(false);

  // Moderation & PII Unmask inline dialogs (SUPER_ADMIN only)
  const [flagModalOpen, setFlagModalOpen] = useState(false);
  const [flagReason, setFlagReason] = useState('');
  const [flagForceClose, setFlagForceClose] = useState(true);

  const [unmaskModalOpen, setUnmaskModalOpen] = useState(false);
  const [unmaskReason, setUnmaskReason] = useState('');

  // QA Annotation & 1-Click Promote-to-RAG form states
  const [qaLabel, setQaLabel] = useState<ChatQualityLabel>(
    ChatQualityLabel.THIEU_TRI_THUC_RAG,
  );
  const [qaNote, setQaNote] = useState('');
  const [qaSuggestedAnswer, setQaSuggestedAnswer] = useState('');
  const [ragTitle, setRagTitle] = useState('');
  const [ragCategory, setRagCategory] = useState<string>('policy_rma');
  const [ragContent, setRagContent] = useState('');
  const [ragTagsText, setRagTagsText] = useState('chatbot-qa, rag-loop');
  const [lastPromotedDocId, setLastPromotedDocId] = useState<string | null>(
    null,
  );

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const typingTimerRef = useRef<number | null>(null);

  const session = detail?.session ?? null;
  const messages = useMemo(() => detail?.messages ?? [], [detail?.messages]);
  const toolTraces = useMemo(
    () => detail?.toolTraces ?? [],
    [detail?.toolTraces],
  );
  const handoverEvents = useMemo(
    () => detail?.handoverEvents ?? [],
    [detail?.handoverEvents],
  );
  const feedbackAnnotations = useMemo(
    () => detail?.feedbackAnnotations ?? [],
    [detail?.feedbackAnnotations],
  );

  // Auto-select focused message or latest AI_ASSISTANT turn when session changes
  useEffect(() => {
    if (!detail) {
      setSelectedMessageId(null);
      return;
    }
    if (focusMessageId && messages.some((m) => m.id === focusMessageId)) {
      setSelectedMessageId(focusMessageId);
      return;
    }
    if (
      selectedMessageId &&
      messages.some((m) => m.id === selectedMessageId)
    ) {
      return;
    }
    const lastAi = [...messages]
      .reverse()
      .find((m) => m.senderType === ChatSenderType.AI_ASSISTANT);
    setSelectedMessageId(lastAi?.id ?? messages[messages.length - 1]?.id ?? null);
  }, [detail, focusMessageId, messages, selectedMessageId]);

  // Reset inline modals & promote banner when switching session
  useEffect(() => {
    setFlagModalOpen(false);
    setUnmaskModalOpen(false);
    setLastPromotedDocId(null);
    setReplyText('');
  }, [session?.id]);

  // Auto-scroll transcript gently when new messages arrive
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  const selectedMessage: ChatMessageDto | null = useMemo(() => {
    if (!selectedMessageId) return null;
    return messages.find((m) => m.id === selectedMessageId) ?? null;
  }, [messages, selectedMessageId]);

  // Find preceding user question for the selected assistant turn to prefill RAG Title
  const precedingUserQuestion = useMemo(() => {
    if (!selectedMessage) return '';
    const idx = messages.findIndex((m) => m.id === selectedMessage.id);
    if (idx <= 0) return selectedMessage.contentRedacted.slice(0, 120);
    for (let i = idx - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.senderType === ChatSenderType.USER) {
        return m.contentRedacted;
      }
    }
    return session?.title || selectedMessage.contentRedacted.slice(0, 120);
  }, [messages, selectedMessage, session?.title]);

  // Pre-populate QA & RAG forms whenever selected message changes
  useEffect(() => {
    if (!selectedMessage) return;
    const defaultLabel =
      selectedMessage.ragStatus === ChatRagStatus.MISS
        ? ChatQualityLabel.THIEU_TRI_THUC_RAG
        : ChatQualityLabel.CHINH_XAC;
    setQaLabel(defaultLabel);
    setQaNote('');
    setQaSuggestedAnswer('');
    setLastPromotedDocId(null);

    const cleanTitle = precedingUserQuestion
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    setRagTitle(
      cleanTitle.length >= 3
        ? `Giải đáp: ${cleanTitle}`
        : `Tài liệu bổ sung từ phiên ${session?.sessionCode ?? ''}`,
    );
    setRagContent('');
  }, [selectedMessage?.id, precedingUserQuestion, session?.sessionCode, selectedMessage]);

  // Cleanup typing debounce timer on unmount
  useEffect(() => {
    return () => {
      if (typingTimerRef.current !== null) {
        window.clearTimeout(typingTimerRef.current);
      }
    };
  }, []);

  const displayedTraces = useMemo(
    () =>
      showAllSessionTraces
        ? toolTraces
        : toolTraces.filter(
            (t) =>
              !selectedMessage ||
              t.messageId === selectedMessage.id ||
              (selectedMessage.traceId && t.traceId === selectedMessage.traceId),
          ),
    [showAllSessionTraces, toolTraces, selectedMessage],
  );

  const selectedMessageAnnotations = useMemo(
    () =>
      feedbackAnnotations.filter(
        (ann) => !selectedMessage || ann.messageId === selectedMessage.id,
      ),
    [feedbackAnnotations, selectedMessage],
  );

  const messagesPag = usePagination(messages, {
    defaultPageSize: 20,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [session?.id],
  });
  const tracesPag = usePagination(displayedTraces, {
    defaultPageSize: 10,
    resetDeps: [session?.id, selectedMessage?.id, showAllSessionTraces, inspectorTab],
  });
  const annotationsPag = usePagination(selectedMessageAnnotations, {
    defaultPageSize: 10,
    resetDeps: [session?.id, selectedMessage?.id, inspectorTab],
  });
  const handoverPag = usePagination(handoverEvents, {
    defaultPageSize: 10,
    resetDeps: [session?.id, inspectorTab],
  });

  // Jump transcript page if focusMessageId is on a different page
  useEffect(() => {
    if (!focusMessageId) return;
    const idx = messages.findIndex((m) => m.id === focusMessageId);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / messagesPag.pageSize) + 1;
      if (targetPage !== messagesPag.page) {
        messagesPag.setPage(targetPage);
      }
    }
  }, [focusMessageId, messages, messagesPag]);

  const surface = darkMode
    ? 'border-[#B08A4A]/22 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subtleCard = darkMode
    ? 'border-[#B08A4A]/18 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#2B2019]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/28 bg-[#16100C] text-[#FBF7EF] placeholder:text-[#C2B3A3]/55 focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/30 bg-white text-[#1C1410] placeholder:text-[#7A6A5B]/70 focus:border-[#8A672C]';
  const mutedText = darkMode ? 'text-[#C2B3A3]' : 'text-[#7A6A5B]';

  if (loading && !detail) {
    return (
      <section
        className={`flex min-h-[560px] items-center justify-center rounded-2xl border p-8 text-xs shadow-sm ${surface}`}
      >
        Đang tải chi tiết phiên hội thoại &amp; dữ liệu truy vết AI...
      </section>
    );
  }

  if (!detail || !session) {
    return (
      <section
        className={`flex min-h-[560px] flex-col items-center justify-center rounded-2xl border p-8 text-center shadow-sm ${surface}`}
      >
        <p className="ledger-eyebrow text-[#B08A4A]">
          TRUNG TÂM GIÁM SÁT PHIÊN CHATBOT AI
        </p>
        <h3 className="font-editorial mt-2 text-3xl font-light">
          Chọn một phiên hội thoại bên trái
        </h3>
        <p className={`mt-2 max-w-md text-xs leading-relaxed ${mutedText}`}>
          Xem toàn bộ hội thoại thời gian thực, tiếp quản bàn giao nhân viên
          (khóa AI tức thì), kiểm định trích dẫn RAG / Tool Trace và tạo 1 chạm
          tài liệu bổ sung vào Kho Tri thức RAG.
        </p>
      </section>
    );
  }

  const canTakeoverNow =
    permissions.canHandover &&
    session.status !== ChatSessionStatus.AGENT_HANDLING &&
    session.status !== ChatSessionStatus.RESOLVED &&
    session.status !== ChatSessionStatus.FLAGGED_ABUSE &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canReleaseNow =
    permissions.canHandover &&
    (session.status === ChatSessionStatus.AGENT_HANDLING || session.aiMuted) &&
    session.status !== ChatSessionStatus.FLAGGED_ABUSE &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canCloseNow =
    permissions.canHandover &&
    session.status !== ChatSessionStatus.RESOLVED &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canReplyNow =
    permissions.canHandover &&
    session.status === ChatSessionStatus.AGENT_HANDLING;

  const handleReplyInputChange = (val: string) => {
    setReplyText(val);
    if (!canReplyNow) return;
    onAgentTyping(val.trim().length > 0);
    if (typingTimerRef.current !== null) {
      window.clearTimeout(typingTimerRef.current);
    }
    typingTimerRef.current = window.setTimeout(() => {
      onAgentTyping(false);
      typingTimerRef.current = null;
    }, 2500);
  };

  const handleReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || !canReplyNow || busyAction) return;
    onAgentTyping(false);
    const ok = await onSendAgentReply(trimmed);
    if (ok) {
      setReplyText('');
    }
  };

  const handleFlagAbuseSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (flagReason.trim().length < 3) return;
    const ok = await onFlagAbuse(flagReason.trim(), flagForceClose);
    if (ok) {
      setFlagModalOpen(false);
      setFlagReason('');
    }
  };

  const handleUnmaskSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (unmaskReason.trim().length < 5) return;
    const ok = await onUnmaskPii(unmaskReason.trim());
    if (ok) {
      setUnmaskModalOpen(false);
      setUnmaskReason('');
    }
  };

  const handleQaAnnotateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedMessage) return;
    const ok = await onAnnotateMessage(selectedMessage.id, {
      qualityLabel: qaLabel,
      note: qaNote.trim() || undefined,
      suggestedAnswer: qaSuggestedAnswer.trim() || undefined,
    });
    if (ok && qaSuggestedAnswer.trim() && !ragContent.trim()) {
      setRagContent(qaSuggestedAnswer.trim());
    }
  };

  const handlePromoteRagSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedMessage) return;
    const title = ragTitle.trim();
    const content = (ragContent.trim() || qaSuggestedAnswer.trim()).trim();
    if (title.length < 3 || content.length < 10) return;

    const tags = ragTagsText
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const result = await onPromoteToRag(selectedMessage.id, {
      title,
      category: ragCategory,
      content,
      tags,
      qualityLabel: qaLabel,
      note: qaNote.trim() || undefined,
    });
    if (result.promotedRagDocId) {
      setLastPromotedDocId(result.promotedRagDocId);
    }
  };

  return (
    <section
      data-testid="chatbot-transcript-workspace"
      className={`flex flex-col rounded-2xl border shadow-sm ${surface}`}
    >
      {/* Session Governance Header (Modules 3 & 5) */}
      <div className="border-b border-[#B08A4A]/20 px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${getChannelBadgeClasses(session.channel, darkMode)}`}
              >
                {CHAT_CHANNEL_LABELS_VI[session.channel]}
              </span>
              <span
                data-testid="active-session-status-badge"
                className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getStatusBadgeClasses(session.status, darkMode)}`}
              >
                {CHAT_STATUS_LABELS_VI[session.status]}
              </span>
              {session.aiMuted ? (
                <span
                  data-testid="active-session-ai-muted-badge"
                  className="rounded-full border border-emerald-500/45 bg-emerald-500/20 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-600"
                >
                  🔒 AI MUTED (ai_muted = true)
                </span>
              ) : null}
              <span className="font-mono text-[11px] font-medium text-[#B08A4A]">
                {session.sessionCode}
              </span>
            </div>

            <h2 className="font-editorial mt-1.5 text-2xl font-normal leading-snug">
              {session.title || 'Phiên hội thoại Chatbot AI'}
            </h2>

            <div className={`mt-1 flex flex-wrap items-center gap-3 text-[11px] ${mutedText}`}>
              <span>
                Ý định:{' '}
                <strong className="font-mono">
                  {session.primaryIntent || 'Chưa phân loại'}
                </strong>
              </span>
              {session.modelName ? (
                <span>
                  Model: <strong className="font-mono">{session.modelName}</strong>
                </span>
              ) : null}
              {session.assignedAgentName || session.assignedAgentId ? (
                <span>
                  Nhân viên phụ trách:{' '}
                  <strong>
                    {session.assignedAgentName || session.assignedAgentId}
                  </strong>
                </span>
              ) : null}
              {session.attributedOrderCode ? (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-600">
                  Đơn hàng: {session.attributedOrderCode}
                </span>
              ) : null}
              {session.supplierId ? (
                <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-500">
                  NCC: {session.supplierId}
                </span>
              ) : null}
            </div>
          </div>

          {/* Action Buttons Strictly Gated by RBAC */}
          <div className="flex flex-wrap items-center gap-1.5">
            {canTakeoverNow ? (
              <button
                type="button"
                data-testid="session-takeover-btn"
                disabled={Boolean(busyAction)}
                onClick={() => void onTakeover()}
                className="rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] shadow-sm transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:opacity-45"
              >
                {busyAction === 'takeover'
                  ? 'Đang tiếp quản...'
                  : 'Tiếp quản (Takeover)'}
              </button>
            ) : null}

            {canReleaseNow ? (
              <button
                type="button"
                data-testid="session-release-ai-btn"
                disabled={Boolean(busyAction)}
                onClick={() => void onReleaseToAi()}
                className="rounded-full border border-emerald-500/50 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-600 hover:text-white disabled:opacity-45"
              >
                {busyAction === 'release' ? 'Đang trả AI...' : 'Trả lại AI'}
              </button>
            ) : null}

            {canCloseNow ? (
              <button
                type="button"
                data-testid="session-close-btn"
                disabled={Boolean(busyAction)}
                onClick={() => void onCloseSession()}
                className="rounded-full border border-[#B08A4A]/45 px-3 py-1.5 text-[11px] font-medium transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-45"
              >
                {busyAction === 'close' ? 'Đang đóng...' : 'Đóng phiên (RESOLVED)'}
              </button>
            ) : null}

            {/* SUPER_ADMIN ONLY: Flag Abuse */}
            {permissions.canModerate &&
            session.status !== ChatSessionStatus.FLAGGED_ABUSE ? (
              <button
                type="button"
                data-testid="session-flag-abuse-btn"
                disabled={Boolean(busyAction)}
                onClick={() => setFlagModalOpen((v) => !v)}
                className="rounded-full border border-rose-500/50 bg-rose-500/15 px-3 py-1.5 text-[11px] font-semibold text-rose-600 transition-colors hover:bg-rose-600 hover:text-white disabled:opacity-45"
              >
                Gắn cờ Lạm dụng
              </button>
            ) : null}

            {/* SUPER_ADMIN ONLY: Temporary 2FA PII Unmask */}
            {permissions.canUnmaskPii ? (
              unmaskState ? (
                <button
                  type="button"
                  data-testid="session-remask-pii-btn"
                  onClick={onClearUnmaskPii}
                  className="rounded-full border border-amber-500/60 bg-amber-500/20 px-3 py-1.5 text-[11px] font-semibold text-amber-700"
                >
                  Ẩn lại PII
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="session-unmask-pii-btn"
                  disabled={!mfaVerified || Boolean(busyAction)}
                  title={
                    mfaVerified
                      ? 'Giải che PII tạm thời (Quản trị cao nhất + 2FA đã xác thực — ghi Audit Log)'
                      : 'Bắt buộc xác thực 2FA để giải che PII'
                  }
                  onClick={() => setUnmaskModalOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#B08A4A] bg-[#B08A4A]/15 px-3 py-1.5 text-[11px] font-semibold text-[#8A672C] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span>Giải che PII tạm thời</span>
                  <span
                    data-testid="unmask-pii-2fa-indicator"
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[9px] ${
                      mfaVerified
                        ? 'bg-emerald-600 text-white'
                        : 'bg-rose-600 text-white'
                    }`}
                  >
                    {mfaVerified ? '2FA ✓' : 'Cần 2FA'}
                  </span>
                </button>
              )
            ) : null}
          </div>
        </div>

        {/* Read-only Role Banner for WAREHOUSE_MANAGER */}
        {permissions.isReadOnly ? (
          <div
            data-testid="chatbot-readonly-banner"
            className={`mt-3 rounded-xl border px-3 py-2 text-[11px] ${subtleCard}`}
          >
            Chế độ <strong>Chỉ đọc (Read-Only)</strong> — Bạn có quyền theo dõi
            hội thoại &amp; tra cứu truy vết AI/PO, không khả dụng thao tác tiếp
            quản, trả lời, gán nhãn QA hay giải che PII.
          </div>
        ) : null}

        {/* Active Temporary PII Unmask Audit Confirmation Banner */}
        {unmaskState && permissions.canUnmaskPii ? (
          <div
            data-testid="pii-unmask-audit-banner"
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/55 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <div>
              <p className="font-semibold">
                🔓 Đang hiển thị nội dung PII gốc tạm thời (Quản trị cao nhất · 2FA
                Verified)
              </p>
              <p className="mt-0.5 font-mono text-[10.5px]">
                Audit Log ID: <strong>{unmaskState.auditLogId}</strong> · Lý do:{' '}
                {unmaskState.reason}
              </p>
            </div>
            <button
              type="button"
              onClick={onClearUnmaskPii}
              className="rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F]"
            >
              Đóng chế độ giải che
            </button>
          </div>
        ) : null}

        {/* Inline Flag Abuse Modal (SUPER_ADMIN only) */}
        {flagModalOpen && permissions.canModerate ? (
          <form
            onSubmit={handleFlagAbuseSubmit}
            data-testid="flag-abuse-form"
            className="mt-3 space-y-2.5 rounded-xl border border-rose-500/45 bg-rose-500/10 p-3.5 text-xs"
          >
            <p className="font-semibold text-rose-600">
              Gắn cờ Lạm dụng / Prompt Injection (Ghi nhận Audit Log)
            </p>
            <input
              type="text"
              required
              minLength={3}
              value={flagReason}
              onChange={(e) => setFlagReason(e.target.value)}
              placeholder="Nhập lý do gắn cờ (vd: Tấn công Prompt Injection liên tục)..."
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 text-[11px]">
                <input
                  type="checkbox"
                  checked={flagForceClose}
                  onChange={(e) => setFlagForceClose(e.target.checked)}
                />
                <span>Khóa AI vĩnh viễn &amp; buộc đóng phiên</span>
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setFlagModalOpen(false)}
                  className="rounded-full border border-[#B08A4A]/35 px-3 py-1 text-[11px]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={flagReason.trim().length < 3 || busyAction === 'flag'}
                  className="rounded-full bg-rose-600 px-3.5 py-1 text-[11px] font-semibold text-white disabled:opacity-45"
                >
                  {busyAction === 'flag' ? 'Đang xử lý...' : 'Xác nhận gắn cờ'}
                </button>
              </div>
            </div>
          </form>
        ) : null}

        {/* Inline 2FA PII Unmask Reason Modal (SUPER_ADMIN only) */}
        {unmaskModalOpen && permissions.canUnmaskPii ? (
          <form
            onSubmit={handleUnmaskSubmit}
            data-testid="unmask-pii-form"
            className="mt-3 space-y-2.5 rounded-xl border border-[#B08A4A]/55 bg-[#B08A4A]/12 p-3.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                Xác nhận Giải che PII tạm thời (CCCD / SĐT / Thẻ ngân hàng)
              </p>
              <span className="rounded-full bg-emerald-600/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-600">
                2FA OTP Đã xác thực · Ghi CHATBOT_PII_UNMASKED
              </span>
            </div>
            <p className={`text-[11px] ${mutedText}`}>
              Mọi thao tác giải mã dữ liệu PII đều ghi dấu vết bất biến vào{' '}
              <code>auth_db.audit_logs</code> kèm mã nhân sự, thời điểm và lý do.
            </p>
            <input
              type="text"
              required
              minLength={5}
              data-testid="unmask-pii-reason-input"
              value={unmaskReason}
              onChange={(e) => setUnmaskReason(e.target.value)}
              placeholder="Nhập lý do nghiệp vụ (tối thiểu 5 ký tự, vd: Đối soát hoàn tiền RMA đơn ORD-2026)..."
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setUnmaskModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/35 px-3 py-1 text-[11px]"
              >
                Hủy
              </button>
              <button
                type="submit"
                data-testid="unmask-pii-confirm-btn"
                disabled={
                  !mfaVerified ||
                  unmaskReason.trim().length < 5 ||
                  busyAction === 'unmask'
                }
                className="rounded-full bg-[#1C1410] px-4 py-1 text-[11px] font-semibold text-[#EBCF8F] disabled:opacity-45"
              >
                {busyAction === 'unmask'
                  ? 'Đang giải mã & ghi Audit...'
                  : 'Xác nhận Giải che PII'}
              </button>
            </div>
          </form>
        ) : null}
      </div>

      {/* 2-Column Body: Left = Realtime Transcript & Agent Console | Right = AI Inspector, QA->RAG & Handover */}
      <div className="grid min-h-[580px] divide-y divide-[#B08A4A]/20 xl:grid-cols-[1.15fr_0.95fr] xl:divide-x xl:divide-y-0">
        {/* LEFT COLUMN: Transcript + Human Reply Console */}
        <div className="flex flex-col">
          <div className="adm-sidebar-scroll max-h-[540px] flex-1 space-y-3 overflow-y-auto p-4">
            {messages.length === 0 ? (
              <div
                className={`rounded-xl border p-6 text-center text-xs ${subtleCard}`}
              >
                Phiên này chưa có tin nhắn nào được ghi nhận.
              </div>
            ) : (
              messagesPag.paginatedItems.map((msg) => {
                const isSelected = msg.id === selectedMessage?.id;
                const isUser = msg.senderType === ChatSenderType.USER;
                const isHumanAgent = msg.senderType === ChatSenderType.HUMAN_AGENT;
                const isSystem = msg.senderType === ChatSenderType.SYSTEM;
                const unmaskedContent =
                  unmaskState?.byMessageId[msg.id] ?? msg.contentUnmasked ?? null;

                if (isSystem) {
                  return (
                    <div
                      key={msg.id}
                      className="flex justify-center"
                      onClick={() => setSelectedMessageId(msg.id)}
                    >
                      <div
                        className={`max-w-[90%] cursor-pointer rounded-full border px-3.5 py-1 text-center text-[11px] ${
                          isSelected
                            ? 'border-[#B08A4A] bg-[#B08A4A]/20'
                            : subtleCard
                        }`}
                      >
                        <span className="font-mono text-[9.5px] uppercase text-[#B08A4A]">
                          SYSTEM · #{msg.seqNo}
                        </span>{' '}
                        {msg.contentRedacted}
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={msg.id}
                    data-testid={`transcript-message-${msg.id}`}
                    className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedMessageId(msg.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          setSelectedMessageId(msg.id);
                        }
                      }}
                      className={`max-w-[90%] cursor-pointer rounded-2xl border p-3.5 text-xs transition-all ${
                        isSelected
                          ? 'ring-2 ring-[#B08A4A]/70'
                          : 'hover:border-[#B08A4A]/55'
                      } ${
                        isUser
                          ? darkMode
                            ? 'rounded-tr-sm border-[#B08A4A]/45 bg-[#2E2219] text-[#FBF7EF]'
                            : 'rounded-tr-sm border-[#B08A4A]/45 bg-[#F4EBDA] text-[#1C1410]'
                          : isHumanAgent
                            ? darkMode
                              ? 'rounded-tl-sm border-emerald-400/45 bg-emerald-950/55 text-emerald-50'
                              : 'rounded-tl-sm border-emerald-600/35 bg-emerald-50 text-[#123121]'
                            : darkMode
                              ? 'rounded-tl-sm border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
                              : 'rounded-tl-sm border-[#B08A4A]/25 bg-white text-[#1C1410]'
                      }`}
                    >
                      {/* Message Metadata Row */}
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold uppercase tracking-[0.08em] text-[#B08A4A]">
                            {isUser
                              ? msg.senderName || 'Khách hàng / Người dùng'
                              : isHumanAgent
                                ? `Nhân viên · ${msg.senderName || 'Chuyên viên Atelier'}`
                                : 'AI Assistant'}
                          </span>
                          <span className={`font-mono ${mutedText}`}>
                            #{msg.seqNo}
                          </span>
                          {msg.ragStatus === ChatRagStatus.MISS ? (
                            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-600">
                              RAG MISS
                            </span>
                          ) : msg.ragStatus === ChatRagStatus.HIT ? (
                            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-600">
                              RAG HIT ({msg.ragCitations.length})
                            </span>
                          ) : null}
                          {msg.feedbackRating === ChatFeedbackRating.UP ? (
                            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-600">
                              👍
                            </span>
                          ) : msg.feedbackRating === ChatFeedbackRating.DOWN ? (
                            <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-rose-600">
                              👎
                            </span>
                          ) : null}
                        </div>

                        <span className={`font-mono ${mutedText}`}>
                          {formatDateTimeVi(msg.createdAt)}
                          {msg.latencyMs != null ? ` · ${msg.latencyMs}ms` : ''}
                        </span>
                      </div>

                      {/* Security Flag Alert (Prompt Injection / Jailbreak) */}
                      {msg.securityFlags &&
                      (msg.securityFlags.promptInjectionDetected ||
                        msg.securityFlags.blocked ||
                        msg.securityFlags.matchedRules.length > 0) ? (
                        <div
                          data-testid={`message-security-flag-${msg.id}`}
                          className="mb-2 rounded-xl border border-rose-500/50 bg-rose-500/15 px-2.5 py-2 text-[11px] text-rose-700 dark:text-rose-200"
                        >
                          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.1em]">
                            ⚠ CẢNH BÁO BẢO MẬT ·{' '}
                            {msg.securityFlags.blockedLayer || 'GUARDRAIL'} (
                            {msg.securityFlags.severity || 'HIGH'})
                          </p>
                          {msg.securityFlags.matchedRules.length > 0 ? (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {msg.securityFlags.matchedRules.map((rule) => (
                                <span
                                  key={rule}
                                  className="rounded bg-rose-600/20 px-1.5 py-0.5 font-mono text-[9.5px]"
                                >
                                  {rule}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Redacted Transcript Content */}
                      <p className="whitespace-pre-line leading-relaxed">
                        {msg.contentRedacted}
                      </p>

                      {/* PII Masked Type Badges */}
                      {msg.piiMaskedTypes.length > 0 ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          <span className="font-mono text-[9.5px] uppercase text-[#8A672C]">
                            PII đã che:
                          </span>
                          {msg.piiMaskedTypes.map((pii) => (
                            <span
                              key={pii}
                              className="rounded-full border border-[#B08A4A]/40 bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[9.5px] font-medium text-[#8A672C] dark:text-[#EBCF8F]"
                            >
                              {CHAT_PII_LABELS_VI[pii] ?? pii}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {/* Temporary Unmasked Content (Strictly SUPER_ADMIN + 2FA) */}
                      {unmaskedContent && permissions.canUnmaskPii ? (
                        <div
                          data-testid={`message-unmasked-content-${msg.id}`}
                          className="mt-2 rounded-xl border border-amber-500/55 bg-amber-500/15 p-2.5 text-[11px]"
                        >
                          <p className="font-mono text-[9.5px] font-semibold uppercase tracking-[0.1em] text-amber-700 dark:text-amber-300">
                            🔓 Nội dung gốc (Giải che tạm thời · 2FA)
                          </p>
                          <p className="mt-1 whitespace-pre-line font-mono text-[11px]">
                            {unmaskedContent}
                          </p>
                        </div>
                      ) : null}

                      {/* Product Cards attached to AI turn */}
                      {msg.productCards.length > 0 ? (
                        <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                          {msg.productCards.slice(0, 4).map((prod, idx) => {
                            const name = String(
                              prod.name ?? prod.title ?? 'Sản phẩm Atelier',
                            );
                            const price = Number(
                              prod.priceVnd ?? prod.price ?? 0,
                            );
                            return (
                              <div
                                key={`${msg.id}-p-${idx}`}
                                className={`rounded-xl border px-2.5 py-2 text-[11px] ${subtleCard}`}
                              >
                                <p className="line-clamp-1 font-semibold">
                                  {name}
                                </p>
                                <div className="mt-0.5 flex items-center justify-between font-mono text-[10px] text-[#B08A4A]">
                                  <span>
                                    {price > 0 ? formatVnd(price) : 'Liên hệ'}
                                  </span>
                                  {typeof prod.slug === 'string' ? (
                                    <span className="truncate opacity-75">
                                      /{prod.slug}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : null}

                      {/* HITL Action Cards attached to Admin MCP turn */}
                      {msg.actionCards.length > 0 ? (
                        <div className="mt-2.5 space-y-1.5">
                          {msg.actionCards.map((card, idx) => (
                            <div
                              key={`${msg.id}-c-${idx}`}
                              className="rounded-xl border border-[#B08A4A]/45 bg-[#1C1410] px-3 py-2 text-[11px] text-[#FBF7EF]"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-[9.5px] text-[#EBCF8F]">
                                <span>{String(card.type ?? 'ACTION_CARD')}</span>
                                <span className="rounded bg-[#B08A4A]/25 px-1.5 py-0.5">
                                  {String(
                                    card.hitlStatus ??
                                      card.status ??
                                      'NHAP_AI',
                                  )}
                                </span>
                              </div>
                              <p className="mt-1 font-medium">
                                {String(card.title ?? 'Thẻ hành động HITL')}
                              </p>
                              {typeof card.summary === 'string' ? (
                                <p className="mt-0.5 text-[10.5px] text-[#FBF7EF]/75">
                                  {card.summary}
                                </p>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}

            {/* Live Typing Indicator */}
            {typingIndicator?.isTyping ? (
              <div
                data-testid="chatbot-live-typing-indicator"
                className="flex items-center gap-2 px-2 text-[11px] italic text-[#B08A4A]"
              >
                <span className="inline-flex h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                <span>{typingIndicator.senderName} đang soạn tin nhắn...</span>
              </div>
            ) : null}

            <div ref={transcriptEndRef} />
          </div>

          {messagesPag.totalItems > messagesPag.pageSize ? (
            <PaginationBar
              page={messagesPag.page}
              pageSize={messagesPag.pageSize}
              totalItems={messagesPag.totalItems}
              onPageChange={messagesPag.setPage}
              onPageSizeChange={messagesPag.setPageSize}
              pageSizeOptions={messagesPag.pageSizeOptions}
              itemLabel="tin nhắn"
              compact
            />
          ) : null}

          {/* Live Human Handover Reply Composer (Module 3 — strictly canHandover) */}
          {permissions.canHandover ? (
            <form
              onSubmit={handleReplySubmit}
              data-testid="human-agent-reply-form"
              className="border-t border-[#B08A4A]/20 p-3.5"
            >
              {canReplyNow ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[10.5px]">
                    <span className="font-semibold text-emerald-600">
                      ● Đang ở chế độ Nhân viên Trả lời trực tiếp (AI đã tắt tự
                      động)
                    </span>
                    <span className={`font-mono ${mutedText}`}>
                      Socket.io chat:{session.id.slice(0, 8)}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <textarea
                      rows={2}
                      data-testid="human-agent-reply-textarea"
                      value={replyText}
                      onChange={(e) => handleReplyInputChange(e.target.value)}
                      placeholder="Nhập phản hồi trực tiếp gửi khách hàng (tự động phát qua Socket.io)..."
                      disabled={busyAction === 'reply'}
                      className={`min-w-0 flex-1 resize-none rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                    />
                    <button
                      type="submit"
                      data-testid="human-agent-reply-send-btn"
                      disabled={!replyText.trim() || busyAction === 'reply'}
                      className="self-end rounded-xl bg-[#1C1410] px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:opacity-45"
                    >
                      {busyAction === 'reply' ? 'Đang gửi...' : 'Gửi NV'}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${subtleCard}`}
                >
                  <span>
                    {session.status === ChatSessionStatus.RESOLVED
                      ? 'Phiên đã đóng (RESOLVED).'
                      : session.status === ChatSessionStatus.FLAGGED_ABUSE
                        ? 'Phiên đã bị khóa do gắn cờ lạm dụng.'
                        : 'Nhấn "Tiếp quản (Takeover)" để tắt AI và trả lời trực tiếp cho khách hàng.'}
                  </span>
                  {canTakeoverNow ? (
                    <button
                      type="button"
                      disabled={Boolean(busyAction)}
                      onClick={() => void onTakeover()}
                      className="rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F]"
                    >
                      Tiếp quản ngay
                    </button>
                  ) : null}
                </div>
              )}
            </form>
          ) : null}
        </div>

        {/* RIGHT COLUMN: AI Inspector, 1-Click QA -> RAG Loop, Handover Timeline */}
        <div className="flex flex-col">
          {/* Inspector Sub-Tab Bar */}
          <div className="flex items-center gap-1 border-b border-[#B08A4A]/20 px-3 py-2.5">
            {(
              [
                ['inspector', `AI Inspector (${toolTraces.length})`],
                ['qa-rag', `QA & Đẩy RAG (${feedbackAnnotations.length})`],
                ['handover', `Bàn giao (${handoverEvents.length})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`inspector-subtab-${key}`}
                onClick={() => setInspectorTab(key)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  inspectorTab === key
                    ? 'bg-[#1C1410] text-[#EBCF8F]'
                    : darkMode
                      ? 'text-[#C2B3A3] hover:bg-[#231912] hover:text-[#FBF7EF]'
                      : 'text-[#5C4B41] hover:bg-[#FBF7EF]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="adm-sidebar-scroll max-h-[600px] flex-1 space-y-4 overflow-y-auto p-4 text-xs">
            {/* SUB-TAB 1: AI INSPECTOR (Citations, Tool Traces, Latency, Tokens) */}
            {inspectorTab === 'inspector' ? (
              <>
                {selectedMessage ? (
                  <>
                    {/* Turn Telemetry Strip (ZERO Layer-5 cost figures) */}
                    <div className={`rounded-xl border p-3 ${subtleCard}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[#B08A4A]">
                          Lượt #{selectedMessage.seqNo} · {selectedMessage.senderType}
                        </span>
                        {selectedMessage.traceId ? (
                          <span className={`font-mono text-[10px] ${mutedText}`}>
                            trace: {selectedMessage.traceId.slice(0, 12)}
                          </span>
                        ) : null}
                      </div>

                      <div className="mt-2.5 grid grid-cols-2 gap-2 font-mono text-[11px]">
                        <div className="rounded-lg bg-black/5 px-2.5 py-1.5 dark:bg-white/5">
                          <span className={`block text-[9.5px] ${mutedText}`}>
                            Intent / Confidence
                          </span>
                          <strong>
                            {selectedMessage.intentDetected || '—'}{' '}
                            {selectedMessage.confidenceScore != null
                              ? `(${Math.round(selectedMessage.confidenceScore * 100)}%)`
                              : ''}
                          </strong>
                        </div>
                        <div className="rounded-lg bg-black/5 px-2.5 py-1.5 dark:bg-white/5">
                          <span className={`block text-[9.5px] ${mutedText}`}>
                            Trạng thái RAG
                          </span>
                          <strong
                            className={
                              selectedMessage.ragStatus === ChatRagStatus.MISS
                                ? 'text-amber-600'
                                : selectedMessage.ragStatus === ChatRagStatus.HIT
                                  ? 'text-emerald-600'
                                  : ''
                            }
                          >
                            {selectedMessage.ragStatus}
                          </strong>
                        </div>
                        <div className="rounded-lg bg-black/5 px-2.5 py-1.5 dark:bg-white/5">
                          <span className={`block text-[9.5px] ${mutedText}`}>
                            Độ trễ (Latency)
                          </span>
                          <strong>
                            {selectedMessage.latencyMs != null
                              ? `${selectedMessage.latencyMs} ms`
                              : '—'}
                          </strong>
                        </div>
                        <div className="rounded-lg bg-black/5 px-2.5 py-1.5 dark:bg-white/5">
                          <span className={`block text-[9.5px] ${mutedText}`}>
                            Tokens (Prompt → Out)
                          </span>
                          <strong>
                            {selectedMessage.promptTokens ?? 0} →{' '}
                            {selectedMessage.completionTokens ?? 0}
                          </strong>
                        </div>
                      </div>
                    </div>

                    {/* RAG Citations Inspector */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                          Trích dẫn RAG HNSW 768d ({selectedMessage.ragCitations.length})
                        </h4>
                        {selectedMessage.ragStatus === ChatRagStatus.MISS &&
                        permissions.canAnnotate ? (
                          <button
                            type="button"
                            onClick={() => setInspectorTab('qa-rag')}
                            className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-amber-700 hover:bg-amber-500 hover:text-[#16100C]"
                          >
                            + Bổ sung vào RAG →
                          </button>
                        ) : null}
                      </div>

                      {selectedMessage.ragCitations.length > 0 ? (
                        <div className="space-y-2">
                          {selectedMessage.ragCitations.map((cit, idx) => (
                            <div
                              key={`${cit.sourceId}-${idx}`}
                              className={`rounded-xl border p-2.5 ${subtleCard}`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                                  {cit.title}
                                </span>
                                <span className="font-mono text-[10px]">
                                  RRF: {(cit.rrfScore ?? cit.score).toFixed(4)}
                                  {cit.cosineSimilarity != null
                                    ? ` · Cos: ${cit.cosineSimilarity.toFixed(3)}`
                                    : ''}
                                </span>
                              </div>
                              <p className={`mt-1 line-clamp-3 text-[11px] leading-relaxed ${mutedText}`}>
                                {cit.snippet}
                              </p>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div
                          className={`rounded-xl border px-3 py-3 text-[11px] ${subtleCard}`}
                        >
                          {selectedMessage.ragStatus === ChatRagStatus.MISS
                            ? 'Lượt trả lời này không có dẫn chứng RAG (NO_GROUNDED_EVIDENCE). Bạn có thể chuyển sang mục "QA & Đẩy RAG" để tạo 1 chạm tài liệu chuẩn.'
                            : 'Không có trích dẫn RAG đính kèm ở lượt tin nhắn này.'}
                        </div>
                      )}
                    </div>

                    {/* Tool Execution Traces + HITL Audit */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                          Truy vết Công cụ &amp; HITL ({displayedTraces.length})
                        </h4>
                        {toolTraces.length > displayedTraces.length ||
                        showAllSessionTraces ? (
                          <button
                            type="button"
                            onClick={() => setShowAllSessionTraces((v) => !v)}
                            className="text-[10.5px] font-medium text-[#B08A4A] hover:underline"
                          >
                            {showAllSessionTraces
                              ? 'Chỉ xem lượt đang chọn'
                              : `Xem cả phiên (${toolTraces.length})`}
                          </button>
                        ) : null}
                      </div>

                      {displayedTraces.length > 0 ? (
                        <div className="space-y-2">
                          {tracesPag.paginatedItems.map((tr) => (
                            <div
                              key={tr.id}
                              className={`rounded-xl border p-2.5 ${subtleCard}`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono text-[10.5px]">
                                <span className="font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                                  {tr.toolName}
                                </span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold ${
                                    tr.status === ChatToolTraceStatus.SUCCESS
                                      ? 'bg-emerald-500/15 text-emerald-600'
                                      : tr.status ===
                                          ChatToolTraceStatus.DENIED_RBAC
                                        ? 'bg-amber-500/20 text-amber-700'
                                        : 'bg-rose-500/20 text-rose-600'
                                  }`}
                                >
                                  {tr.status} · {tr.latencyMs}ms
                                </span>
                              </div>

                              {Object.keys(tr.argsRedacted).length > 0 ? (
                                <pre className="mt-1.5 overflow-x-auto rounded-lg bg-black/5 p-2 font-mono text-[10px] dark:bg-black/35">
                                  {JSON.stringify(tr.argsRedacted, null, 2)}
                                </pre>
                              ) : null}

                              {tr.hitlRequired ||
                              tr.hitlStatus !== ChatHitlStatus.NONE ? (
                                <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                                  <span
                                    className={`rounded-full px-2 py-0.5 font-semibold ${
                                      tr.hitlStatus === ChatHitlStatus.APPROVED
                                        ? 'bg-emerald-500/20 text-emerald-600'
                                        : tr.hitlStatus ===
                                            ChatHitlStatus.REJECTED
                                          ? 'bg-rose-500/20 text-rose-600'
                                          : 'bg-[#B08A4A]/20 text-[#8A672C]'
                                    }`}
                                  >
                                    HITL: {tr.hitlStatus}
                                  </span>
                                  {tr.hitlTargetRef ? (
                                    <span className={mutedText}>
                                      Target: {tr.hitlTargetRef}
                                    </span>
                                  ) : null}
                                  {tr.hitlAuditLogId ? (
                                    <span className="rounded bg-[#1C1410] px-1.5 py-0.5 text-[#EBCF8F]">
                                      Audit: {tr.hitlAuditLogId}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ))}
                          <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
                            <PaginationBar
                              page={tracesPag.page}
                              pageSize={tracesPag.pageSize}
                              totalItems={tracesPag.totalItems}
                              onPageChange={tracesPag.setPage}
                              onPageSizeChange={tracesPag.setPageSize}
                              pageSizeOptions={tracesPag.pageSizeOptions}
                              itemLabel="tool trace"
                              compact
                            />
                          </div>
                        </div>
                      ) : (
                        <div
                          className={`rounded-xl border px-3 py-3 text-[11px] ${subtleCard}`}
                        >
                          Chưa có Tool Trace nào được gọi ở lượt này.
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <p className={mutedText}>
                    Chọn một tin nhắn bên trái để kiểm tra chi tiết RAG &amp; Tool
                    Trace.
                  </p>
                )}
              </>
            ) : null}

            {/* SUB-TAB 2: 1-CLICK KNOWLEDGE GAP -> RAG LOOP (Module 4) */}
            {inspectorTab === 'qa-rag' ? (
              <div className="space-y-4">
                {/* Existing Feedback & QA Annotations */}
                <div className="space-y-2">
                  <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                    Lịch sử Phản hồi &amp; Gán nhãn QA (
                    {selectedMessageAnnotations.length})
                  </h4>
                  {selectedMessageAnnotations.length > 0 ? (
                    <div className="space-y-2">
                      {annotationsPag.paginatedItems.map((ann) => (
                        <div
                          key={ann.id}
                          className={`rounded-xl border p-2.5 ${subtleCard}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
                            <span className="font-mono font-semibold text-[#B08A4A]">
                              {ann.source}
                              {ann.rating ? ` · ${ann.rating}` : ''}
                            </span>
                            <span className={mutedText}>
                              {formatDateTimeVi(ann.createdAt)}
                            </span>
                          </div>
                          {ann.qualityLabel ? (
                            <p className="mt-1 font-semibold">
                              Nhãn QA: {CHAT_QUALITY_LABELS_VI[ann.qualityLabel]}
                            </p>
                          ) : null}
                          {ann.note ? (
                            <p className={`mt-0.5 text-[11px] ${mutedText}`}>
                              Ghi chú: {ann.note}
                            </p>
                          ) : null}
                          {ann.suggestedAnswer ? (
                            <p className="mt-1 rounded-lg bg-black/5 p-2 text-[11px] dark:bg-white/5">
                              Đề xuất chuẩn: {ann.suggestedAnswer}
                            </p>
                          ) : null}
                          {ann.promotedRagDocId ? (
                            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[10.5px] text-emerald-700 dark:text-emerald-200">
                              <span className="font-mono">
                                ✓ Đã đẩy lên RAG: {ann.promotedRagDocId}
                              </span>
                              {permissions.canNavigateRagKb && onNavigateRagKb ? (
                                <button
                                  type="button"
                                  onClick={onNavigateRagKb}
                                  className="font-semibold underline"
                                >
                                  Mở Tri thức AI (RAG) →
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ))}
                      <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
                        <PaginationBar
                          page={annotationsPag.page}
                          pageSize={annotationsPag.pageSize}
                          totalItems={annotationsPag.totalItems}
                          onPageChange={annotationsPag.setPage}
                          onPageSizeChange={annotationsPag.setPageSize}
                          pageSizeOptions={annotationsPag.pageSizeOptions}
                          itemLabel="đánh giá QA"
                          compact
                        />
                      </div>
                    </div>
                  ) : (
                    <p className={`text-[11px] ${mutedText}`}>
                      Chưa có đánh giá QA / CSAT cho tin nhắn đang chọn.
                    </p>
                  )}
                </div>

                {/* QA Annotate & Promote-to-RAG Forms (Strictly SUPER_ADMIN & CATALOG_AI_OPERATOR) */}
                {permissions.canAnnotate && selectedMessage ? (
                  <>
                    <form
                      onSubmit={handleQaAnnotateSubmit}
                      data-testid="qa-annotation-form"
                      className={`space-y-2.5 rounded-xl border p-3.5 ${subtleCard}`}
                    >
                      <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                        1. Gán nhãn QA cho Lượt #{selectedMessage.seqNo}
                      </h4>

                      <label className="block space-y-1">
                        <span className="text-[11px] font-medium">
                          Phân loại chất lượng câu trả lời
                        </span>
                        <select
                          data-testid="qa-quality-label-select"
                          value={qaLabel}
                          onChange={(e) =>
                            setQaLabel(e.target.value as ChatQualityLabel)
                          }
                          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                        >
                          {Object.values(ChatQualityLabel).map((lbl) => (
                            <option key={lbl} value={lbl}>
                              {CHAT_QUALITY_LABELS_VI[lbl]}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="block space-y-1">
                        <span className="text-[11px] font-medium">
                          Ghi chú kiểm định viên
                        </span>
                        <input
                          type="text"
                          data-testid="qa-note-input"
                          value={qaNote}
                          onChange={(e) => setQaNote(e.target.value)}
                          placeholder="Ví dụ: Khách hỏi chính sách giặt hấp áo dạ chưa có trong RAG..."
                          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                        />
                      </label>

                      <label className="block space-y-1">
                        <span className="text-[11px] font-medium">
                          Câu trả lời chuẩn đề xuất (Canonical Answer)
                        </span>
                        <textarea
                          rows={3}
                          data-testid="qa-suggested-answer-input"
                          value={qaSuggestedAnswer}
                          onChange={(e) => {
                            setQaSuggestedAnswer(e.target.value);
                            if (!ragContent.trim()) {
                              setRagContent(e.target.value);
                            }
                          }}
                          placeholder="Nhập câu trả lời chuẩn để đồng bộ vào Kho Tri thức RAG..."
                          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                        />
                      </label>

                      <button
                        type="submit"
                        data-testid="qa-annotate-submit-btn"
                        disabled={busyAction === 'annotate'}
                        className="rounded-full border border-[#B08A4A] bg-[#1C1410] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:opacity-45"
                      >
                        {busyAction === 'annotate'
                          ? 'Đang lưu QA...'
                          : 'Lưu đánh giá QA'}
                      </button>
                    </form>

                    {/* 1-Click Promote to RAG Form */}
                    <form
                      onSubmit={handlePromoteRagSubmit}
                      data-testid="promote-to-rag-form"
                      className={`space-y-2.5 rounded-xl border border-emerald-500/35 p-3.5 ${
                        darkMode ? 'bg-emerald-950/25' : 'bg-emerald-50/60'
                      }`}
                    >
                      <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-emerald-700 dark:text-emerald-300">
                        2. Vòng lặp 1 chạm → Kho Tri thức Vector RAG (768d HNSW)
                      </h4>

                      <label className="block space-y-1">
                        <span className="text-[11px] font-medium">
                          Tiêu đề tài liệu RAG
                        </span>
                        <input
                          type="text"
                          required
                          minLength={3}
                          data-testid="promote-rag-title-input"
                          value={ragTitle}
                          onChange={(e) => setRagTitle(e.target.value)}
                          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                        />
                      </label>

                      <div className="grid grid-cols-2 gap-2">
                        <label className="block space-y-1">
                          <span className="text-[11px] font-medium">
                            Danh mục tri thức
                          </span>
                          <select
                            data-testid="promote-rag-category-select"
                            value={ragCategory}
                            onChange={(e) => setRagCategory(e.target.value)}
                            className={`w-full rounded-xl border px-2.5 py-2 text-xs outline-none ${inputCls}`}
                          >
                            {RAG_PROMOTE_CATEGORIES.map((cat) => (
                              <option key={cat.value} value={cat.value}>
                                {cat.label}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="block space-y-1">
                          <span className="text-[11px] font-medium">
                            Thẻ (phân cách bằng dấu phẩy)
                          </span>
                          <input
                            type="text"
                            value={ragTagsText}
                            onChange={(e) => setRagTagsText(e.target.value)}
                            className={`w-full rounded-xl border px-2.5 py-2 text-xs outline-none ${inputCls}`}
                          />
                        </label>
                      </div>

                      <label className="block space-y-1">
                        <span className="text-[11px] font-medium">
                          Nội dung tri thức chuẩn (tối thiểu 10 ký tự)
                        </span>
                        <textarea
                          rows={4}
                          required
                          minLength={10}
                          data-testid="promote-rag-content-input"
                          value={ragContent}
                          onChange={(e) => setRagContent(e.target.value)}
                          placeholder="Nhập nội dung chính sách / giải đáp chuẩn sẽ được nhúng ngay vào vector 768 chiều..."
                          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                        />
                      </label>

                      <button
                        type="submit"
                        data-testid="promote-to-rag-btn"
                        disabled={
                          busyAction === 'promote' ||
                          ragTitle.trim().length < 3 ||
                          (ragContent.trim() || qaSuggestedAnswer.trim())
                            .length < 10
                        }
                        className="w-full rounded-full bg-gradient-to-r from-[#1C1410] via-[#2B1F16] to-[#1C1410] px-4 py-2.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] shadow-sm transition-all hover:opacity-95 disabled:opacity-45"
                      >
                        {busyAction === 'promote'
                          ? 'Đang tạo & nhúng Vector HNSW 768d...'
                          : 'Tạo 1 chạm tài liệu bổ sung vào Kho Tri thức RAG'}
                      </button>

                      {lastPromotedDocId ? (
                        <div
                          data-testid="promote-to-rag-success-banner"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/50 bg-emerald-500/20 px-3 py-2 text-[11px] text-emerald-800 dark:text-emerald-200"
                        >
                          <span className="font-mono font-semibold">
                            ✓ Đã tạo tài liệu RAG: {lastPromotedDocId}
                          </span>
                          {permissions.canNavigateRagKb && onNavigateRagKb ? (
                            <button
                              type="button"
                              data-testid="open-rag-kb-tab-btn"
                              onClick={onNavigateRagKb}
                              className="rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F]"
                            >
                              Mở Tri thức AI (RAG) →
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </form>
                  </>
                ) : (
                  <div
                    className={`rounded-xl border px-3.5 py-3 text-[11px] ${subtleCard}`}
                  >
                    Vai trò hiện tại chỉ xem được nhãn QA. Quyền gán nhãn &amp;
                    đẩy 1 chạm lên Kho Tri thức RAG thuộc về{' '}
                    <strong>Quản trị cao nhất</strong> và{' '}
                    <strong>Vận hành Sản phẩm &amp; AI</strong>.
                  </div>
                )}
              </div>
            ) : null}

            {/* SUB-TAB 3: HANDOVER EVENTS TIMELINE (Module 3) */}
            {inspectorTab === 'handover' ? (
              <div className="space-y-2.5">
                <h4 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                  Dòng thời gian Bàn giao (chat_handover_events)
                </h4>

                {handoverEvents.length > 0 ? (
                  <>
                  <ol className="space-y-2.5 border-l-2 border-[#B08A4A]/35 pl-3.5">
                    {handoverPag.paginatedItems.map((ev) => (
                      <li
                        key={ev.id}
                        className={`relative rounded-xl border p-3 ${subtleCard}`}
                      >
                        <span
                          aria-hidden="true"
                          className="absolute top-3.5 -left-[21px] h-2.5 w-2.5 rounded-full border-2 border-[#B08A4A] bg-[#1C1410]"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-semibold">
                            {CHAT_HANDOVER_EVENT_LABELS_VI[ev.eventType]}
                          </span>
                          <span className={`font-mono text-[10px] ${mutedText}`}>
                            {formatDateTimeVi(ev.createdAt)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                          {ev.fromStatus ? (
                            <span className={mutedText}>
                              {ev.fromStatus} → {ev.toStatus}
                            </span>
                          ) : (
                            <span className={mutedText}>→ {ev.toStatus}</span>
                          )}
                          {ev.actorRole ? (
                            <span className="rounded bg-[#B08A4A]/15 px-1.5 py-0.5 text-[#8A672C] dark:text-[#EBCF8F]">
                              {ev.actorRole}
                            </span>
                          ) : null}
                          {ev.triggerConfidence != null ? (
                            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-700">
                              conf: {Math.round(ev.triggerConfidence * 100)}%
                            </span>
                          ) : null}
                        </div>
                        {ev.reason ? (
                          <p className={`mt-1 text-[11px] ${mutedText}`}>
                            Lý do: {ev.reason}
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                  <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
                    <PaginationBar
                      page={handoverPag.page}
                      pageSize={handoverPag.pageSize}
                      totalItems={handoverPag.totalItems}
                      onPageChange={handoverPag.setPage}
                      onPageSizeChange={handoverPag.setPageSize}
                      pageSizeOptions={handoverPag.pageSizeOptions}
                      itemLabel="sự kiện"
                      compact
                    />
                  </div>
                  </>
                ) : (
                  <div
                    className={`rounded-xl border px-3.5 py-4 text-[11px] ${subtleCard}`}
                  >
                    Phiên này chưa có sự kiện bàn giao hay đóng phiên nào.
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
