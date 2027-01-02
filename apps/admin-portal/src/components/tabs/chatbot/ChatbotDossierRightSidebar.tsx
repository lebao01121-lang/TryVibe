'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  ChatImageProofCategory,
  ChatQualityLabel,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  DamageProofElaAdvisoryFlag,
  DamageProofSkuMatchVerdict,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  type ChatMessageDto,
  type ChatPolicySuggestionsResponse,
  type ChatReceiptAttachment,
  type ChatSessionDetailDto,
  type ChatSessionIntegrityAuditDto,
  type DamageProofForensicsReport,
  type DamageProofResolutionOption,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  adminFetch,
  extractList,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { emitPortalToast } from '@/components/PortalToastBanner';
import {
  CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
  ORDER_CHANNEL_LABELS,
  resolveChatSourceToOrderChannel,
  sanitizePrefillChatCustomerInfo,
  type CskhCreateOrderFromChatDetail,
} from '../orders/order-utils';
import { AdminPrivateAttachmentImage } from './AdminPrivateAttachmentImage';
import { resolveFriendlyCustomerIdentity } from './ChatbotSessionListPanel';
import {
  CHAT_ATTACHMENT_TYPE_LABELS_VI,
  CHAT_COMPENSATION_ACTION_LABELS_VI,
  CHAT_ERP_STATUS_LABELS_VI,
  CHAT_HANDOVER_EVENT_LABELS_VI,
  CHAT_MODEL_ROUTING_TIER_LABELS_VI,
  CHAT_PRIORITY_TIER_LABELS_VI,
  CHAT_QUALITY_LABELS_VI,
  CHAT_STATUS_FRIENDLY_VI,
  DAMAGE_PROOF_ELA_FLAG_LABELS_VI,
  DAMAGE_PROOF_SKU_MATCH_LABELS_VI,
  HANDOVER_RISK_LEVEL_LABELS_VI,
  ORDER_RETURN_ELIGIBILITY_REASON_LABELS_VI,
  RAG_PROMOTE_CATEGORIES,
  SIZE_EXCHANGE_FIT_DIRECTION_LABELS_VI,
  SIZE_EXCHANGE_RESOLUTION_STATUS_LABELS_VI,
  VERIFIED_ORDER_MATCHED_BY_LABELS_VI,
  extractAppliedRagRuleCards,
  formatAdminSizeExchangeWindowVi,
  formatChatLoyaltyTierVi,
  formatComplexityReasonLabelVi,
  formatConversationalIntentLabelVi,
  formatDateTimeVi,
  formatIntegrityAuditStatusVi,
  formatOrderProofAmountCheckVi,
  formatRagAtomicRuleLabelVi,
  formatRagStatusBadgeVi,
  formatRemainingReturnDaysBadge,
  formatToolTraceNameVi,
  formatToolTraceStatusVi,
  formatVnd,
  humanizeInlineErpTokensVi,
  getAdminAttachmentVerdictBadge,
  getAdminAttachmentVerdictBadgeClasses,
  getAdminCustomerLegitimacyBadge,
  getAdminCustomerLegitimacyBadgeClasses,
  getAdminReceiptOutcomeBadgeClasses,
  getErpStatusBadgeClasses,
  getIntegrityAuditBadgeClasses,
  getPriorityTierBadgeClasses,
  getReceiptAmountDeltaBadgeClasses,
  getRemainingReturnDaysBadgeClasses,
  getRiskLevelBadgeClasses,
  getRoutingTierBadgeClasses,
  getSizeExchangeStatusBadgeClasses,
  getStorageEncryptionBadgeClasses,
  projectOrderDossierContactForRole,
  resolveAdminProofRbacBadge,
  resolveMessageRoutingTelemetry,
  resolveStorageEncryptionStatus,
  type AdminProjectedAttachment,
  type AdminProjectedVerifiedOrderContext,
  type AdminReceiptReconciliationView,
  type ChatbotPermissions,
  type SessionSlaBadgeInfo,
} from './chatbot-utils';

export type InspectorTab = 'workspace' | 'handover' | 'ai-tech';

export interface ChatbotDossierRightSidebarProps {
  detail: ChatSessionDetailDto;
  session: ChatSessionDetailDto['session'];
  messages: readonly ChatMessageDto[];
  sessionAttachments: readonly ChatReceiptAttachment[];
  selectedMessage: ChatMessageDto | null;
  inspectorTab: InspectorTab;
  setInspectorTab: (tab: InspectorTab) => void;
  detailsForceOpen?: boolean;
  onDetailsOpenChange?: (open: boolean) => void;
  darkMode: boolean;
  permissions: ChatbotPermissions;
  busyAction: string | null;
  subtleCard: string;
  inputCls: string;
  mutedText: string;
  canReplyNow: boolean;
  activePolicySuggestions: ChatPolicySuggestionsResponse | null;
  policySuggestionsLoading: boolean;
  effectiveDraftReply: string;
  onRefreshPolicySuggestions?: () => Promise<void>;
  integrityAudit: ChatSessionIntegrityAuditDto | null;
  integrityAuditLoading: boolean;
  integrityAuditError: string | null;
  onCheckIntegrityAudit?: (manual?: boolean) => Promise<void>;
  verifiedOrderContext: VerifiedOrderProofContext | null;
  sizeExchangeContext: SizeExchangeSessionContext | null;
  reconciliationView: AdminReceiptReconciliationView | null;
  effectiveOrderCode: string | null;
  activeExternalOrderSn: string;
  effectiveOrderTotalVnd: number | null;
  incidentLabel: string;
  damageProofAttachments: readonly ChatReceiptAttachment[];
  hasDamageProof: boolean;
  verifiedDamageProofCount: number;
  damageProofPillLabel: string;
  shouldFocusRmaOnJump: boolean;
  canTriggerOneTapCompensation: boolean;
  activeSlaInfo: SessionSlaBadgeInfo | null;
  activeSlaWarningVisible: boolean;
  openCompensationModal: () => void;
  handleUseWhisperSuggestedReply: (reply: string) => void;
  handleInsertPolicyDraft: () => void;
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
  onNavigateOrderRma?: (
    orderCode: string,
    options?: { focusRma?: boolean },
  ) => void;
  onOrderBound?: () => Promise<void> | void;
}

const ORDER_STATUS_FRIENDLY_VI: Record<string, string> = {
  DELIVERED: 'Đã giao hàng',
  COMPLETED: 'Hoàn tất',
  SHIPPED: 'Đang giao hàng',
  SHIPPING: 'Đang giao hàng',
  IN_TRANSIT: 'Đang vận chuyển',
  PACKING: 'Đang đóng gói',
  PROCESSING: 'Đang chuẩn bị hàng',
  CONFIRMED: 'Đã xác nhận',
  PAID: 'Đã thanh toán',
  PENDING: 'Chờ xác nhận',
  PENDING_RESERVATION: 'Chờ giữ tồn',
  AWAITING_PAYMENT: 'Chờ thanh toán',
  FAILED_OUT_OF_STOCK: 'Hết hàng',
  LATE_PAYMENT_NEEDS_REFUND: 'Thanh toán trễ',
  CANCELLED: 'Đã hủy',
  RETURNED: 'Đã đổi trả',
  REFUNDED: 'Đã hoàn tiền',
};

function RealProductThumbnail({
  rawUrl,
  alt,
  darkMode,
  compact = false,
}: {
  rawUrl: string | null | undefined;
  alt: string;
  darkMode: boolean;
  compact?: boolean;
}) {
  const normalizedUrl = normalizeAdminMediaUrl(rawUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(normalizedUrl && failedUrl !== normalizedUrl);

  return (
    <div
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-[10px] border ${
        compact ? 'h-[48px] w-[40px]' : 'h-[72px] w-[56px]'
      } ${
        darkMode
          ? 'border-[#222631] bg-[#13161C] text-[#9CA3AF]'
          : 'border-[#EAECF0] bg-white text-[#6B7280]'
      }`}
    >
      {showImage ? (
        <img
          src={normalizedUrl}
          alt={alt}
          loading="lazy"
          onError={() => setFailedUrl(normalizedUrl)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span
          aria-hidden="true"
          className="font-mono text-[10.5px] font-semibold tracking-wider uppercase opacity-65 select-none"
        >
          SP
        </span>
      )}
    </div>
  );
}

export function ChatbotDossierRightSidebar({
  detail,
  session,
  messages,
  sessionAttachments,
  selectedMessage,
  inspectorTab,
  setInspectorTab,
  detailsForceOpen = false,
  onDetailsOpenChange,
  darkMode,
  permissions,
  busyAction,
  subtleCard,
  inputCls,
  mutedText,
  canReplyNow,
  activePolicySuggestions,
  policySuggestionsLoading,
  effectiveDraftReply,
  onRefreshPolicySuggestions,
  integrityAudit,
  integrityAuditLoading,
  integrityAuditError,
  onCheckIntegrityAudit,
  verifiedOrderContext,
  sizeExchangeContext,
  reconciliationView,
  effectiveOrderCode,
  activeExternalOrderSn,
  effectiveOrderTotalVnd,
  incidentLabel,
  damageProofAttachments: _damageProofAttachments,
  hasDamageProof,
  verifiedDamageProofCount: _verifiedDamageProofCount,
  damageProofPillLabel,
  shouldFocusRmaOnJump: _shouldFocusRmaOnJump,
  canTriggerOneTapCompensation,
  activeSlaInfo,
  activeSlaWarningVisible,
  openCompensationModal,
  handleUseWhisperSuggestedReply,
  handleInsertPolicyDraft,
  onAnnotateMessage,
  onPromoteToRag,
  onNavigateRagKb,
  onNavigateOrderRma,
  onOrderBound,
}: ChatbotDossierRightSidebarProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [bindSearchQuery, setBindSearchQuery] = useState('');
  const [bindCandidates, setBindCandidates] = useState<
    Array<{
      orderCode: string;
      status: string;
      totalVnd: number;
      primaryItemName: string | null;
      customerName: string | null;
    }>
  >([]);
  const [bindSearching, setBindSearching] = useState(false);
  const [bindingOrderCode, setBindingOrderCode] = useState<string | null>(null);
  const [showAllSessionTraces, setShowAllSessionTraces] = useState(false);
  const [copiedVoucherCode, setCopiedVoucherCode] = useState<string | null>(null);
  const [summaryFactsExpanded, setSummaryFactsExpanded] = useState(false);
  const [qaLabel, setQaLabel] = useState<ChatQualityLabel>(
    ChatQualityLabel.THIEU_TRI_THUC_RAG,
  );
  const [qaNote, setQaNote] = useState('');
  const [qaSuggestedAnswer, setQaSuggestedAnswer] = useState('');
  const [ragTitle, setRagTitle] = useState('');
  const [ragCategory, setRagCategory] = useState<string>('policy_rma');
  const [ragContent, setRagContent] = useState('');
  const [ragTagsText, setRagTagsText] = useState('chatbot-qa, rag-loop');
  const [lastPromotedDocId, setLastPromotedDocId] = useState<string | null>(null);
  const qaSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCopiedVoucherCode(null);
    setSummaryFactsExpanded(false);
    setLastPromotedDocId(null);
    setDetailsOpen(false);
    setBindSearchQuery('');
    setBindCandidates([]);
    setBindSearching(false);
    setBindingOrderCode(null);
  }, [session.id]);

  // Debounced lookup for inline Tra cứu & Gắn đơn (Mã đơn / SĐT / Tên)
  useEffect(() => {
    const q = bindSearchQuery.trim();
    if (q.length < 2) {
      setBindCandidates([]);
      setBindSearching(false);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setBindSearching(true);
      void (async () => {
        const primaryUrl = `/api/v1/admin/chatbot/sessions/${encodeURIComponent(session.id)}/mentionable-orders?q=${encodeURIComponent(q)}`;
        let res = await adminFetch<unknown>(primaryUrl);
        if (!res.ok) {
          res = await adminFetch<unknown>(
            `/api/v1/admin/chat/sessions/${encodeURIComponent(session.id)}/mentionable-orders?q=${encodeURIComponent(q)}`,
          );
        }
        if (cancelled) return;
        const rows = res.ok
          ? extractList<Record<string, unknown>>(res.data, ['orders', 'items'])
          : [];
        setBindCandidates(
          rows
            .map((r) => {
              const orderCode = String(
                r.orderCode ?? r.order_code ?? '',
              ).trim();
              if (!orderCode) return null;
              return {
                orderCode,
                status: String(r.status ?? r.orderStatus ?? ''),
                totalVnd: Number(
                  r.totalVnd ?? r.totalAmountVnd ?? r.grandTotalVnd ?? 0,
                ),
                primaryItemName:
                  typeof r.primaryItemName === 'string'
                    ? r.primaryItemName
                    : null,
                customerName:
                  typeof r.customerName === 'string' ? r.customerName : null,
              };
            })
            .filter(
              (
                x,
              ): x is {
                orderCode: string;
                status: string;
                totalVnd: number;
                primaryItemName: string | null;
                customerName: string | null;
              } => Boolean(x),
            ),
        );
        setBindSearching(false);
      })();
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bindSearchQuery, session.id]);

  const handleBindOrderToSession = async (targetOrderCode: string) => {
    const cleanCode = targetOrderCode.replace(/^#+/, '').trim();
    if (!cleanCode || bindingOrderCode) return;
    setBindingOrderCode(cleanCode);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(session.id)}/bind-order`,
      {
        method: 'POST',
        body: JSON.stringify({ orderCode: cleanCode }),
      },
    );
    setBindingOrderCode(null);
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'Đã gắn đơn hàng vào hội thoại',
        message: `Đã liên kết đơn #${cleanCode} vào hồ sơ khách hàng.`,
      });
      setBindSearchQuery('');
      setBindCandidates([]);
      await onOrderBound?.();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'Không thể gắn đơn hàng',
        message:
          res.error?.message || `Không tìm thấy đơn #${cleanCode} trên OMS.`,
      });
    }
  };

  useEffect(() => {
    if (detailsForceOpen) {
      setDetailsOpen(true);
    }
  }, [detailsForceOpen]);

  const identity = useMemo(
    () =>
      resolveFriendlyCustomerIdentity(session, {
        detail,
        verifiedOrderContext,
        messages,
      }),
    [session, detail, verifiedOrderContext, messages],
  );

  const toolTraces = useMemo(() => detail.toolTraces ?? [], [detail.toolTraces]);
  const handoverEvents = useMemo(
    () => detail.handoverEvents ?? [],
    [detail.handoverEvents],
  );
  const feedbackAnnotations = useMemo(
    () => detail.feedbackAnnotations ?? [],
    [detail.feedbackAnnotations],
  );

  const hasActualPiiRedaction = useMemo(
    () =>
      sessionAttachments.some(
        (att) =>
          att.piiRedacted === true ||
          (att.redactedBoxCount ?? 0) > 0 ||
          att.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
          att.forensicsVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
      ),
    [sessionAttachments],
  );

  const selectedMessageRoutingTelemetry = useMemo(
    () => resolveMessageRoutingTelemetry(selectedMessage),
    [selectedMessage],
  );
  const selectedMessageConvIntentLabel = useMemo(
    () =>
      formatConversationalIntentLabelVi(
        selectedMessageRoutingTelemetry.conversationalIntent,
      ),
    [selectedMessageRoutingTelemetry.conversationalIntent],
  );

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
  }, [
    selectedMessage?.id,
    precedingUserQuestion,
    session?.sessionCode,
    selectedMessage,
  ]);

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

  const verifiedOrderItems = useMemo(
    () => verifiedOrderContext?.items ?? [],
    [verifiedOrderContext?.items],
  );
  const customerOrderProfile = useMemo(
    () =>
      detail?.customerOrderProfile ??
      session?.customerOrderProfile ??
      session?.handoverSummary?.customerOrderProfile ??
      null,
    [
      detail?.customerOrderProfile,
      session?.customerOrderProfile,
      session?.handoverSummary?.customerOrderProfile,
    ],
  );
  const legitimacyVerdict = useMemo(
    () =>
      detail?.legitimacyVerdict ??
      session?.legitimacyVerdict ??
      customerOrderProfile?.legitimacyVerdict ??
      session?.handoverSummary?.legitimacyVerdict ??
      null,
    [
      detail?.legitimacyVerdict,
      session?.legitimacyVerdict,
      customerOrderProfile?.legitimacyVerdict,
      session?.handoverSummary?.legitimacyVerdict,
    ],
  );
  const legitimacyBadge = useMemo(
    () =>
      getAdminCustomerLegitimacyBadge(customerOrderProfile, legitimacyVerdict),
    [customerOrderProfile, legitimacyVerdict],
  );

  const verifiedOrderItemsPag = usePagination(verifiedOrderItems, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [session?.id, verifiedOrderContext?.orderCode],
  });

  const attachmentsPag = usePagination(sessionAttachments, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [session?.id],
  });

  const damageForensicsItems = useMemo<
    Array<{
      attachment: ChatReceiptAttachment;
      report: DamageProofForensicsReport;
    }>
  >(
    () =>
      sessionAttachments
        .filter(
          (
            att,
          ): att is ChatReceiptAttachment & {
            damageProofForensics: DamageProofForensicsReport;
          } => Boolean(att.damageProofForensics),
        )
        .map((att) => ({
          attachment: att,
          report: att.damageProofForensics,
        })),
    [sessionAttachments],
  );
  const damageForensicsPag = usePagination(damageForensicsItems, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [session?.id],
  });

  const mergedSuggestedPolicies = useMemo(() => {
    const primary = activePolicySuggestions?.suggestedPolicies ?? [];
    const fallback = session?.handoverSummary?.suggestedPolicies ?? [];
    const seen = new Set<string>();
    const combined = [];
    for (const item of [...primary, ...fallback]) {
      const key = item.docId || item.title;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(item);
      }
    }
    return combined;
  }, [
    activePolicySuggestions?.suggestedPolicies,
    session?.handoverSummary?.suggestedPolicies,
  ]);

  const appliedRagRuleCards = useMemo(
    () =>
      extractAppliedRagRuleCards({
        verifiedOrderContext,
        messages,
        suggestedPolicies: mergedSuggestedPolicies,
      }),
    [verifiedOrderContext, messages, mergedSuggestedPolicies],
  );

  const remainingReturnDaysBadge = useMemo(
    () =>
      verifiedOrderContext
        ? formatRemainingReturnDaysBadge(verifiedOrderContext.returnPolicy)
        : null,
    [verifiedOrderContext],
  );

  const orderProofAmountCheck = useMemo(
    () => formatOrderProofAmountCheckVi(verifiedOrderContext),
    [verifiedOrderContext],
  );

  const dossierContact = useMemo(
    () =>
      projectOrderDossierContactForRole(
        verifiedOrderContext as AdminProjectedVerifiedOrderContext | null,
        permissions.isSuperAdmin,
      ),
    [verifiedOrderContext, permissions.isSuperAdmin],
  );

  const buildCustomerReplyFromDamageOption = (
    opt: DamageProofResolutionOption,
    skuCode: string | null,
  ): string => {
    const skuRef = skuCode ? ` (mã SKU ${skuCode})` : '';
    const orderRef = activeExternalOrderSn
      ? ` cho đơn #${activeExternalOrderSn}`
      : effectiveOrderCode
        ? ` cho đơn #${effectiveOrderCode}`
        : '';
    if (opt.voucherAmountVnd && opt.voucherAmountVnd > 0) {
      return `Dạ TryVibe rất xin lỗi anh/chị vì trải nghiệm chưa trọn vẹn với sản phẩm${skuRef}${orderRef} ạ. Shop xin đề xuất phương án "${opt.labelVi}" (tặng ngay mã ưu đãi ${formatVnd(opt.voucherAmountVnd)} cho đơn tiếp theo để anh/chị tiện xử lý mà không mất thời gian chờ thu hồi hai chiều). Anh/chị xác nhận giúp shop để em kích hoạt ngay nhé ạ!`;
    }
    return `Dạ TryVibe rất xin lỗi anh/chị về sự cố trên sản phẩm${skuRef}${orderRef} ạ. Shop xin hỗ trợ phương án "${opt.labelVi}" — bưu tá sẽ giao sản phẩm mới kiểm định kỹ và thu hồi sản phẩm lỗi hoàn toàn miễn phí vận chuyển hai chiều ạ. Anh/chị xác nhận địa chỉ nhận hàng giúp shop để em lên đơn đổi ngay nhé ạ!`;
  };

  const handleCopyVoucherCode = async (code: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(code);
        setCopiedVoucherCode(code);
        window.setTimeout(() => {
          setCopiedVoucherCode((prev) => (prev === code ? null : prev));
        }, 2500);
      }
    } catch {
      // Ignore clipboard unavailability in non-HTTPS contexts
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

  const formatStatusFriendly = (status: string | null | undefined): string => {
    if (!status) return '—';
    return CHAT_STATUS_FRIENDLY_VI[status as ChatSessionStatus] ?? status;
  };

  // Honest 3-State Real Order / Catalog Product derivations (zero fake demo cards)
  const displayOrderCode = (effectiveOrderCode || activeExternalOrderSn || '')
    .replace(/^#+/, '')
    .trim();
  const hasRealLinkedOrder = Boolean(
    (verifiedOrderContext?.matched && displayOrderCode) ||
      (sizeExchangeContext && displayOrderCode),
  );
  const firstVerifiedItem = verifiedOrderItems[0] ?? null;

  const chatProductCards = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{
      key: string;
      name: string;
      priceVnd: number | null;
      imageUrl: string | null;
      slug: string | null;
    }> = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      for (const rawCard of messages[i]?.productCards ?? []) {
        const rec = rawCard as Record<string, unknown>;
        const name = String(rec.name ?? rec.title ?? '').trim();
        if (!name) continue;
        const slug = typeof rec.slug === 'string' ? rec.slug.trim() : null;
        const key = String(rec.productId ?? rec.id ?? slug ?? name);
        if (seen.has(key)) continue;
        seen.add(key);
        const rawPrice = Number(rec.priceVnd ?? rec.price ?? NaN);
        const rawImg =
          rec.imageUrl ??
          rec.image_url ??
          rec.thumbnailUrl ??
          rec.lookbookUrl ??
          rec.rackFrontUrl;
        list.push({
          key,
          name,
          priceVnd: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null,
          imageUrl:
            typeof rawImg === 'string' && rawImg.trim().length > 0
              ? rawImg.trim()
              : null,
          slug,
        });
      }
    }
    return list;
  }, [messages]);

  const visualProductTitle =
    sizeExchangeContext?.productName ||
    firstVerifiedItem?.productName ||
    (displayOrderCode ? `Đơn hàng #${displayOrderCode}` : '');

  const visualVariantSubtitle = (() => {
    if (sizeExchangeContext?.currentSize || sizeExchangeContext?.targetSize) {
      const colorPrefix = sizeExchangeContext.colorName
        ? `${sizeExchangeContext.colorName} · `
        : '';
      return `${colorPrefix}Size ${sizeExchangeContext.currentSize ?? '—'} → Size ${sizeExchangeContext.targetSize ?? '—'}`;
    }
    if (firstVerifiedItem) {
      return [
        firstVerifiedItem.variantLabel ||
          [firstVerifiedItem.color, firstVerifiedItem.size]
            .filter(Boolean)
            .join(' · '),
        `×${firstVerifiedItem.qty}`,
      ]
        .filter(Boolean)
        .join(' ');
    }
    return '';
  })();

  const visualAmountVnd =
    verifiedOrderContext?.grandTotalVnd ?? effectiveOrderTotalVnd ?? null;

  const visualThumbnailRawUrl = (() => {
    const rawItemImg = (
      firstVerifiedItem as unknown as Record<string, unknown> | null
    )?.imageUrl;
    if (typeof rawItemImg === 'string' && rawItemImg.trim().length > 0) {
      return rawItemImg.trim();
    }
    const rawSizeImg = (
      sizeExchangeContext as unknown as Record<string, unknown> | null
    )?.productImageUrl;
    if (typeof rawSizeImg === 'string' && rawSizeImg.trim().length > 0) {
      return rawSizeImg.trim();
    }
    return null;
  })();

  const rawOrderStatus =
    verifiedOrderContext?.orderStatus ||
    session.handoverSummary?.orderStatus ||
    '';
  const friendlyOrderStatus = rawOrderStatus
    ? ORDER_STATUS_FRIENDLY_VI[rawOrderStatus.toUpperCase()] ?? rawOrderStatus
    : null;

  const profileRec = customerOrderProfile as unknown as Record<
    string,
    unknown
  > | null;
  const totalOrdersCount =
    typeof profileRec?.paidOrdersCount === 'number'
      ? profileRec.paidOrdersCount
      : typeof profileRec?.totalOrders === 'number'
        ? profileRec.totalOrders
        : typeof profileRec?.completedOrdersCount === 'number'
          ? profileRec.completedOrdersCount
          : hasRealLinkedOrder
            ? 1
            : 0;

  const contactStatValue =
    dossierContact?.phoneDisplay ||
    (typeof (session as unknown as Record<string, unknown>).customerPhone ===
    'string'
      ? String((session as unknown as Record<string, unknown>).customerPhone)
      : identity.channelLabel);

  const vipTierLabel = verifiedOrderContext?.loyaltyTier
    ? `★ Thành viên VIP · ${formatChatLoyaltyTierVi(verifiedOrderContext.loyaltyTier)}`
    : legitimacyBadge?.label || '✓ Khách hàng TryVibe';

  const eligibilitySummaryText = (() => {
    if (verifiedOrderContext?.matched) {
      if (!verifiedOrderContext.returnPolicy.eligible) {
        return (
          verifiedOrderContext.returnPolicy.summaryVi ||
          'Đơn đã qua hạn đổi trả · Vẫn áp dụng Bảo hành sửa chữa miễn phí 365 ngày.'
        );
      }
      if (
        remainingReturnDaysBadge &&
        typeof remainingReturnDaysBadge.remainingDays === 'number' &&
        remainingReturnDaysBadge.remainingDays >= 0
      ) {
        return `✓ Đủ điều kiện Đổi size (${remainingReturnDaysBadge.label.toLowerCase()}) & Bảo hành sửa chữa 365 ngày.`;
      }
      return (
        verifiedOrderContext.returnPolicy.summaryVi ||
        `✓ Đủ điều kiện Đổi trả (${verifiedOrderContext.returnPolicy.windowDays} ngày) & Bảo hành sửa chữa 365 ngày.`
      );
    }
    if (sizeExchangeContext) {
      const win = formatAdminSizeExchangeWindowVi(sizeExchangeContext);
      return win?.label
        ? `✓ Yêu cầu đổi size (${win.label}) & Bảo hành sửa chữa 365 ngày.`
        : null;
    }
    return null;
  })();
  void incidentLabel;

  const chatDerivedOrderChannel = useMemo(
    () =>
      resolveChatSourceToOrderChannel(
        session.sourcePlatform,
        session.channel,
      ),
    [session.sourcePlatform, session.channel],
  );

  const handleOpenCreateOrderFromChat = () => {
    const sessionRec = session as unknown as Record<string, unknown>;
    const ctxRec = verifiedOrderContext as unknown as Record<
      string,
      unknown
    > | null;
    const prefill = sanitizePrefillChatCustomerInfo({
      candidateNames: [
        typeof ctxRec?.recipientName === 'string' ? ctxRec.recipientName : null,
        typeof ctxRec?.customerName === 'string' ? ctxRec.customerName : null,
        typeof sessionRec.customerFullName === 'string'
          ? sessionRec.customerFullName
          : null,
        typeof sessionRec.customerName === 'string'
          ? sessionRec.customerName
          : null,
        identity.displayName,
      ],
      candidatePhones: [
        typeof ctxRec?.customerPhone === 'string' ? ctxRec.customerPhone : null,
        typeof ctxRec?.recipientPhone === 'string'
          ? ctxRec.recipientPhone
          : null,
        typeof sessionRec.customerPhone === 'string'
          ? sessionRec.customerPhone
          : null,
        dossierContact?.phoneDisplay,
      ],
    });
    const payload: CskhCreateOrderFromChatDetail = {
      sessionId: session.id,
      sessionCode: session.sessionCode,
      initialChannel: chatDerivedOrderChannel,
      initialCustomerName: prefill.customerName,
      initialCustomerPhone: prefill.customerPhone,
    };
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent<CskhCreateOrderFromChatDetail>(
          CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
          { detail: payload },
        ),
      );
    }
  };

  return (
    <aside
      data-testid="chatbot-dossier-right-sidebar"
      aria-label="Hồ sơ khách hàng và đơn hàng"
      className={`adm-sidebar-scroll flex min-h-0 w-full shrink-0 flex-col overflow-y-auto overscroll-contain border-t lg:h-full lg:w-[296px] lg:border-t-0 lg:border-l xl:w-[308px] ${
        darkMode
          ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
          : 'border-[#EAECF0] bg-white text-[#111827]'
      }`}
    >
      {/* 1. CENTERED CUSTOMER PORTRAIT HEADER */}
      <div
        className={`border-b px-4 pt-5 pb-4 text-center ${
          darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
        }`}
      >
        <div
          aria-hidden="true"
          style={{
            backgroundColor: identity.avatarBg,
            color: identity.avatarFg,
          }}
          className="mx-auto flex h-14 w-14 items-center justify-center rounded-full text-[18px] font-bold"
        >
          {identity.initials}
        </div>

        <h3
          title={identity.displayName}
          className="mt-2.5 truncate text-[15.5px] font-bold"
        >
          {identity.displayName}
        </h3>

        <div className="mt-1.5 flex justify-center">
          <span
            data-testid="admin-chat-legitimacy-badge"
            title={legitimacyBadge?.title}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${
              legitimacyBadge
                ? getAdminCustomerLegitimacyBadgeClasses(
                    legitimacyBadge.tone,
                    darkMode,
                  )
                : darkMode
                  ? 'bg-amber-500/15 text-amber-300'
                  : 'bg-[#FEF3C7] text-[#B45309]'
            }`}
          >
            {vipTierLabel}
          </span>
        </div>

        {/* 2 Soft Stat Tiles: Đã mua & RBAC-Safe Liên hệ / SĐT */}
        <div className="mt-3 grid grid-cols-2 gap-2 text-center">
          <div
            className={`rounded-[11px] p-2 ${
              darkMode ? 'bg-[#1C2029]' : 'bg-[#F3F4F6]'
            }`}
          >
            <div className={`text-[11px] ${mutedText}`}>Đã mua</div>
            <div className="mt-0.5 text-[13px] font-bold tabular-nums">
              {totalOrdersCount > 0 ? `${totalOrdersCount} đơn hàng` : 'Khách mới'}
            </div>
          </div>
          <div
            className={`rounded-[11px] p-2 ${
              darkMode ? 'bg-[#1C2029]' : 'bg-[#F3F4F6]'
            }`}
          >
            <div className={`text-[11px] ${mutedText}`}>
              {dossierContact?.phoneDisplay ? 'Số điện thoại' : 'Kênh liên hệ'}
            </div>
            <div
              data-testid="admin-order-dossier-phone"
              title={contactStatValue}
              className="mt-0.5 truncate text-[12.5px] font-semibold tabular-nums"
            >
              {contactStatValue}
            </div>
          </div>
        </div>
      </div>

      {/* BODY CARDS */}
      <div className="space-y-4 p-4 text-[12px]">
        {/* Direct CSKH Chat-to-Order Creation CTA (Tagged with exact chat channel) */}
        {permissions.canHandover ? (
          <div className="space-y-1.5">
            <button
              type="button"
              data-testid="cskh-create-order-from-chat-btn"
              disabled={Boolean(busyAction)}
              onClick={handleOpenCreateOrderFromChat}
              className={`flex w-full items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-[12px] font-semibold shadow-2xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 ${
                darkMode
                  ? 'bg-[#F9FAFB] text-[#111827]'
                  : 'bg-[#18181B] text-white'
              }`}
            >
              <span className="whitespace-nowrap">+ Lên đơn từ hội thoại</span>
              <span
                className={`truncate rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                  darkMode
                    ? 'bg-black/10 text-[#111827]'
                    : 'bg-white/15 text-white'
                }`}
              >
                {ORDER_CHANNEL_LABELS[chatDerivedOrderChannel]}
              </span>
            </button>
          </div>
        ) : null}

        {/* 2. HONEST 3-STATE REAL ORDER / CATALOG PRODUCT / UNLINKED SECTION */}
        <div className="space-y-2">
          {hasRealLinkedOrder ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-bold">
                  Đơn hàng khách đang hỏi
                </span>
                {friendlyOrderStatus ? (
                  <span className="whitespace-nowrap text-[11.5px] font-semibold text-[#059669] dark:text-emerald-400">
                    ● {friendlyOrderStatus}
                  </span>
                ) : null}
              </div>

              <div
                data-testid="dossier-real-linked-order-card"
                className={`rounded-2xl border p-3.5 ${
                  darkMode
                    ? 'border-[#222631] bg-[#1C2029]'
                    : 'border-[#EAECF0] bg-[#F8F9FB]'
                }`}
              >
                {/* 56x72 Real Product Photo + Authoritative Order Info */}
                <div className="flex items-center gap-3">
                  <RealProductThumbnail
                    rawUrl={visualThumbnailRawUrl}
                    alt={visualProductTitle}
                    darkMode={darkMode}
                  />

                  <div className="min-w-0 flex-1">
                    <p
                      title={visualProductTitle}
                      className="line-clamp-2 text-[13px] font-semibold leading-snug"
                    >
                      {visualProductTitle}
                    </p>
                    {visualVariantSubtitle ? (
                      <p
                        title={visualVariantSubtitle}
                        className={`mt-0.5 truncate text-[11.5px] ${mutedText}`}
                      >
                        {visualVariantSubtitle}
                      </p>
                    ) : null}
                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      {visualAmountVnd != null && visualAmountVnd > 0 ? (
                        <strong
                          data-testid="sticky-summary-order-total"
                          className="whitespace-nowrap text-[13.5px] font-bold tabular-nums"
                        >
                          {formatVnd(visualAmountVnd)}
                        </strong>
                      ) : (
                        <span />
                      )}
                      <span
                        data-testid="sticky-summary-order-code"
                        className={`truncate font-mono text-[11px] tabular-nums ${mutedText}`}
                      >
                        #{displayOrderCode}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Additional Real Order Line Items (when order has > 1 item) */}
                {verifiedOrderItems.length > 1 ? (
                  <div className="mt-2.5 space-y-1.5 border-t border-[#EAECF0] pt-2.5 dark:border-[#222631]">
                    {verifiedOrderItemsPag.paginatedItems
                      .slice(verifiedOrderItemsPag.page === 1 ? 1 : 0)
                      .map((item) => {
                        const rawImg = (
                          item as unknown as Record<string, unknown>
                        ).imageUrl;
                        const itemVariant = [
                          item.variantLabel ||
                            [item.color, item.size].filter(Boolean).join(' · '),
                          `×${item.qty}`,
                        ]
                          .filter(Boolean)
                          .join(' ');
                        return (
                          <div
                            key={item.orderItemId}
                            className="flex items-center gap-2.5"
                          >
                            <RealProductThumbnail
                              rawUrl={typeof rawImg === 'string' ? rawImg : null}
                              alt={item.productName}
                              darkMode={darkMode}
                              compact
                            />
                            <div className="min-w-0 flex-1">
                              <p
                                title={item.productName}
                                className="truncate text-[12px] font-medium"
                              >
                                {item.productName}
                              </p>
                              {itemVariant ? (
                                <p className={`truncate text-[11px] ${mutedText}`}>
                                  {itemVariant}
                                </p>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    {verifiedOrderItemsPag.totalItems >
                    verifiedOrderItemsPag.pageSize ? (
                      <PaginationBar
                        page={verifiedOrderItemsPag.page}
                        pageSize={verifiedOrderItemsPag.pageSize}
                        totalItems={verifiedOrderItemsPag.totalItems}
                        onPageChange={verifiedOrderItemsPag.setPage}
                        onPageSizeChange={verifiedOrderItemsPag.setPageSize}
                        pageSizeOptions={verifiedOrderItemsPag.pageSizeOptions}
                        itemLabel="SP"
                        compact
                      />
                    ) : null}
                  </div>
                ) : null}

                {/* Real Return / 365-Day Warranty Eligibility */}
                {eligibilitySummaryText ? (
                  <div className="mt-3 rounded-[10px] bg-emerald-500/10 p-2.5 text-[11.5px] font-medium leading-relaxed text-emerald-700 dark:text-emerald-400">
                    {eligibilitySummaryText}
                  </div>
                ) : null}

                {session.compensationResult ? (
                  <div
                    data-testid="compensation-resolved-card"
                    className="mt-2.5 space-y-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-2.5 text-[11.5px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                        ✓{' '}
                        {
                          CHAT_COMPENSATION_ACTION_LABELS_VI[
                            session.compensationResult.actionType
                          ]
                        }
                      </span>
                      {session.compensationResult.voucherCode ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopyVoucherCode(
                              session.compensationResult!.voucherCode!,
                            )
                          }
                          className="font-mono text-[11px] font-bold text-emerald-700 underline dark:text-emerald-300"
                        >
                          {copiedVoucherCode ===
                          session.compensationResult.voucherCode
                            ? 'Đã chép ✓'
                            : session.compensationResult.voucherCode}
                        </button>
                      ) : null}
                    </div>
                    {session.compensationResult.voucherCode ? (
                      <button
                        type="button"
                        data-testid="insert-compensation-voucher-btn"
                        onClick={() =>
                          handleUseWhisperSuggestedReply(
                            `Dạ TryVibe xin gửi tặng anh/chị mã ưu đãi ${session.compensationResult!.voucherCode} (giảm ${formatVnd(session.compensationResult!.voucherAmountVnd)}) cho đơn hàng tiếp theo ạ. Cảm ơn anh/chị đã đồng hành cùng TryVibe!`,
                          )
                        }
                        className="w-full rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800"
                      >
                        ↳ Chèn mã vào ô trả lời
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {/* Split Order vs RMA Navigation + 1-Tap Voucher Buttons */}
                <div className="mt-3 space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="admin-chat-open-order-only-btn"
                      disabled={!displayOrderCode || !onNavigateOrderRma}
                      title={`Mở chi tiết đơn hàng #${displayOrderCode}`}
                      onClick={() => {
                        if (displayOrderCode && onNavigateOrderRma) {
                          onNavigateOrderRma(displayOrderCode, {
                            focusRma: false,
                          });
                        }
                      }}
                      className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-[11px] border px-2.5 py-2 text-[12px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        darkMode
                          ? 'border-[#2E3440] bg-[#13161C] text-[#F9FAFB] hover:bg-[#252A36]'
                          : 'border-[#EAECF0] bg-white text-[#111827] hover:bg-[#F3F4F6]'
                      }`}
                    >
                      <span>↗ Mở đơn</span>
                    </button>

                    <button
                      type="button"
                      data-testid="admin-chat-open-order-rma-btn"
                      disabled={!displayOrderCode || !onNavigateOrderRma}
                      title={`Mở tab Đổi size / Bảo hành cho #${displayOrderCode}`}
                      onClick={() => {
                        if (displayOrderCode && onNavigateOrderRma) {
                          onNavigateOrderRma(displayOrderCode, {
                            focusRma: true,
                          });
                        }
                      }}
                      className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-[11px] px-2.5 py-2 text-[12px] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 ${
                        darkMode
                          ? 'bg-[#F9FAFB] text-[#111827]'
                          : 'bg-[#18181B] text-white'
                      }`}
                    >
                      <span>Đổi size / BH</span>
                    </button>
                  </div>

                  {canTriggerOneTapCompensation ? (
                    <button
                      type="button"
                      data-testid="one-tap-compensation-btn"
                      disabled={Boolean(busyAction)}
                      title="Tặng mã giảm giá hoặc khôi phục đơn 1 chạm"
                      onClick={openCompensationModal}
                      className={`inline-flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-[11px] border px-2.5 py-2 text-[12px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        darkMode
                          ? 'border-[#2E3440] bg-[#13161C] text-[#F9FAFB] hover:bg-[#252A36]'
                          : 'border-[#EAECF0] bg-white text-[#111827] hover:bg-[#F3F4F6]'
                      }`}
                    >
                      <span>🎁 Tặng mã giảm</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </>
          ) : chatProductCards.length > 0 ? (
            /* STATE B: No Linked Order Yet, But Customer Is Asking About Real Catalog Product(s) */
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-bold">
                  Sản phẩm khách đang quan tâm
                </span>
              </div>

              <div
                data-testid="dossier-catalog-product-interest-card"
                className={`space-y-2.5 rounded-2xl border p-3.5 ${
                  darkMode
                    ? 'border-[#222631] bg-[#1C2029]'
                    : 'border-[#EAECF0] bg-[#F8F9FB]'
                }`}
              >
                {chatProductCards.slice(0, 3).map((prod) => (
                  <div key={prod.key} className="flex items-center gap-3">
                    <RealProductThumbnail
                      rawUrl={prod.imageUrl}
                      alt={prod.name}
                      darkMode={darkMode}
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        title={prod.name}
                        className="line-clamp-2 text-[13px] font-semibold leading-snug"
                      >
                        {prod.name}
                      </p>
                      {prod.priceVnd ? (
                        <strong className="mt-1 block whitespace-nowrap text-[13px] font-bold tabular-nums">
                          {formatVnd(prod.priceVnd)}
                        </strong>
                      ) : null}
                    </div>
                  </div>
                ))}

                {canTriggerOneTapCompensation ? (
                  <button
                    type="button"
                    data-testid="one-tap-compensation-btn"
                    disabled={Boolean(busyAction)}
                    onClick={openCompensationModal}
                    className={`mt-1 inline-flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-[11px] border px-2.5 py-2 text-[12px] font-semibold transition-colors disabled:opacity-40 ${
                      darkMode
                        ? 'border-[#2E3440] bg-[#13161C] text-[#F9FAFB] hover:bg-[#252A36]'
                        : 'border-[#EAECF0] bg-white text-[#111827] hover:bg-[#F3F4F6]'
                    }`}
                  >
                    <span>🎁 Tặng mã giảm</span>
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            /* STATE C: General Inquiry Request (Honest Unlinked State + Inline Lookup & Bind Order) */
            <div
              data-testid="dossier-unlinked-order-card"
              className={`space-y-2.5 rounded-2xl border p-3.5 ${
                darkMode
                  ? 'border-[#222631] bg-[#1C2029]'
                  : 'border-[#EAECF0] bg-[#F8F9FB]'
              }`}
            >
              <p className="text-[12.5px] font-bold">
                Chưa gắn đơn hàng cụ thể
              </p>
              <p className={`text-[11.5px] leading-relaxed ${mutedText}`}>
                Khách hàng chưa cung cấp mã đơn trong phiên này. Tra cứu bên dưới
                hoặc gõ{' '}
                <code className="rounded bg-black/5 px-1 py-0.5 font-mono text-[11px] font-semibold dark:bg-white/10">
                  @
                </code>{' '}
                ở ô trả lời.
              </p>

              {permissions.canHandover ? (
                <div className="space-y-1.5 pt-0.5">
                  <label className="block text-[11px] font-semibold">
                    🔍 Tra cứu &amp; Gắn đơn (Mã đơn / SĐT / Tên)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="search"
                      data-testid="dossier-bind-order-search-input"
                      value={bindSearchQuery}
                      onChange={(e) => setBindSearchQuery(e.target.value)}
                      placeholder="Nhập mã đơn, SĐT hoặc tên khách..."
                      className={`min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                    />
                    {bindSearchQuery.trim().length >= 5 &&
                    /^(?:ORD|O2O|EX|TX|SHP|TTS|ZLO|FBM)-/i.test(
                      bindSearchQuery.trim().replace(/^#+/, ''),
                    ) ? (
                      <button
                        type="button"
                        data-testid="dossier-bind-direct-btn"
                        disabled={Boolean(bindingOrderCode)}
                        onClick={() =>
                          void handleBindOrderToSession(bindSearchQuery)
                        }
                        className={`shrink-0 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-[11px] font-semibold ${
                          darkMode
                            ? 'bg-[#F9FAFB] text-[#111827]'
                            : 'bg-[#18181B] text-white'
                        }`}
                      >
                        Gắn đơn
                      </button>
                    ) : null}
                  </div>

                  {bindSearching ? (
                    <p className={`text-[11px] ${mutedText}`}>
                      Đang tìm đơn hàng trên OMS...
                    </p>
                  ) : bindCandidates.length > 0 ? (
                    <div
                      data-testid="dossier-bind-order-results"
                      className="max-h-48 space-y-1.5 overflow-y-auto pt-1"
                    >
                      {bindCandidates.slice(0, 6).map((cand) => (
                        <div
                          key={cand.orderCode}
                          className={`flex items-center justify-between gap-2 rounded-xl border p-2 text-[11px] ${
                            darkMode
                              ? 'border-[#222631] bg-[#13161C]'
                              : 'border-[#EAECF0] bg-white'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-mono font-bold tabular-nums">
                              #{cand.orderCode}
                              {cand.totalVnd > 0
                                ? ` · ${formatVnd(cand.totalVnd)}`
                                : ''}
                            </p>
                            <p className={`truncate text-[10.5px] ${mutedText}`}>
                              {[cand.customerName, cand.primaryItemName]
                                .filter(Boolean)
                                .join(' · ') ||
                                ORDER_STATUS_FRIENDLY_VI[
                                  cand.status.toUpperCase()
                                ] ||
                                cand.status}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid={`dossier-bind-order-btn-${cand.orderCode}`}
                            disabled={Boolean(bindingOrderCode)}
                            onClick={() =>
                              void handleBindOrderToSession(cand.orderCode)
                            }
                            className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-45 ${
                              darkMode
                                ? 'bg-[#F9FAFB] text-[#111827]'
                                : 'bg-[#18181B] text-white'
                            }`}
                          >
                            {bindingOrderCode === cand.orderCode
                              ? 'Đang gắn...'
                              : 'Gắn đơn'}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : bindSearchQuery.trim().length >= 2 ? (
                    <p className={`text-[11px] ${mutedText}`}>
                      Chưa tìm thấy đơn khớp &ldquo;{bindSearchQuery.trim()}&rdquo;.
                    </p>
                  ) : null}
                </div>
              ) : null}

              {session.compensationResult ? (
                <div
                  data-testid="compensation-resolved-card"
                  className="space-y-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-2.5 text-[11.5px]"
                >
                  <span className="block font-semibold text-emerald-700 dark:text-emerald-300">
                    ✓ Đã cấp mã:{' '}
                    {session.compensationResult.voucherCode ||
                      CHAT_COMPENSATION_ACTION_LABELS_VI[
                        session.compensationResult.actionType
                      ]}
                  </span>
                  {session.compensationResult.voucherCode ? (
                    <button
                      type="button"
                      data-testid="insert-compensation-voucher-btn"
                      onClick={() =>
                        handleUseWhisperSuggestedReply(
                          `Dạ TryVibe xin gửi tặng anh/chị mã ưu đãi ${session.compensationResult!.voucherCode} (giảm ${formatVnd(session.compensationResult!.voucherAmountVnd)}) cho đơn hàng tiếp theo ạ. Cảm ơn anh/chị đã đồng hành cùng TryVibe!`,
                        )
                      }
                      className="w-full rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800"
                    >
                      ↳ Chèn mã vào ô trả lời
                    </button>
                  ) : null}
                </div>
              ) : canTriggerOneTapCompensation ? (
                <button
                  type="button"
                  data-testid="one-tap-compensation-btn"
                  disabled={Boolean(busyAction)}
                  onClick={openCompensationModal}
                  className={`inline-flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-[11px] border px-2.5 py-2 text-[12px] font-semibold transition-colors disabled:opacity-40 ${
                    darkMode
                      ? 'border-[#2E3440] bg-[#13161C] text-[#F9FAFB] hover:bg-[#252A36]'
                      : 'border-[#EAECF0] bg-white text-[#111827] hover:bg-[#F3F4F6]'
                  }`}
                >
                  <span>🎁 Tặng mã giảm</span>
                </button>
              ) : null}
            </div>
          )}

          {/* Live Size-Exchange Stock Pill Card when customer requested a specific target size */}
          {sizeExchangeContext ? (
            (() => {
              const cleanSeOrderCode = (
                sizeExchangeContext.orderCode ??
                displayOrderCode
              )
                .replace(/^#+/, '')
                .trim();
              const stockQty = sizeExchangeContext.targetAvailableQty;
              const windowDisplay =
                formatAdminSizeExchangeWindowVi(sizeExchangeContext);

              return (
                <div
                  data-testid="admin-size-exchange-dossier-card"
                  className={`space-y-2 rounded-2xl border p-3 text-[11.5px] ${
                    darkMode
                      ? 'border-[#222631] bg-[#1C2029]'
                      : 'border-[#EAECF0] bg-[#F8F9FB]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-semibold">
                      Yêu cầu Đổi Size của Khách
                    </span>
                    <span
                      data-testid="admin-size-exchange-status-pill"
                      className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getSizeExchangeStatusBadgeClasses(
                        sizeExchangeContext.resolutionStatus,
                        darkMode,
                      )}`}
                    >
                      {
                        SIZE_EXCHANGE_RESOLUTION_STATUS_LABELS_VI[
                          sizeExchangeContext.resolutionStatus
                        ]
                      }
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span data-testid="admin-size-exchange-size-transition">
                      Size <strong>{sizeExchangeContext.currentSize ?? '—'}</strong>{' '}
                      → <strong>{sizeExchangeContext.targetSize ?? '—'}</strong>
                      {sizeExchangeContext.fitDirection
                        ? ` (${SIZE_EXCHANGE_FIT_DIRECTION_LABELS_VI[sizeExchangeContext.fitDirection]})`
                        : ''}
                    </span>
                    <strong
                      data-testid="admin-size-exchange-live-stock"
                      className="whitespace-nowrap text-[#059669] dark:text-emerald-400 tabular-nums"
                    >
                      {typeof stockQty === 'number'
                        ? stockQty > 0
                          ? `Kho còn ${stockQty} sp`
                          : 'Tạm hết hàng'
                        : ''}
                    </strong>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className={mutedText}>
                      {windowDisplay?.label || 'Đổi tận nhà 14 ngày'}
                    </span>
                    {cleanSeOrderCode && onNavigateOrderRma ? (
                      <button
                        type="button"
                        data-testid="admin-size-exchange-open-order-btn"
                        onClick={() =>
                          onNavigateOrderRma(cleanSeOrderCode, {
                            focusRma: Boolean(sizeExchangeContext.rmaCode),
                          })
                        }
                        className="font-semibold text-blue-600 hover:underline dark:text-blue-400"
                      >
                        ↗ Mở đơn
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })()
          ) : null}
        </div>

        {/* 3. GARMENT DAMAGE FORENSICS CARD (Only when session has damage forensics) */}
        {damageForensicsItems.length > 0 ? (
          <div
            data-testid="damage-proof-forensics-card"
            className={`space-y-2.5 rounded-2xl border p-3.5 text-[11.5px] ${
              darkMode
                ? 'border-[#222631] bg-[#1C2029]'
                : 'border-[#EAECF0] bg-[#F8F9FB]'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[12px] font-bold">
                🧵 Giám Định Thị Giác Ảnh Hàng Lỗi SKU (CIELAB + Seam ELA)
              </span>
            </div>

            <div className="space-y-2.5">
              {damageForensicsPag.paginatedItems.map(({ attachment, report }) => {
                const isSkuMatched =
                  report.skuMatchVerdict ===
                    DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU ||
                  report.skuMatchVerdict ===
                    DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED;
                const isElaAnomaly =
                  report.elaAdvisoryFlag ===
                  DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW;

                return (
                  <div
                    key={`dmg-forensics-${attachment.id}`}
                    data-testid={`damage-proof-report-${attachment.id}`}
                    className={`space-y-2 rounded-xl border p-2.5 ${
                      darkMode
                        ? 'border-[#222631] bg-[#13161C]'
                        : 'border-[#EAECF0] bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                      <span
                        className={`rounded-full px-2 py-0.5 font-semibold ${
                          isSkuMatched
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {DAMAGE_PROOF_SKU_MATCH_LABELS_VI[report.skuMatchVerdict]}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 font-medium ${
                          isElaAnomaly
                            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {DAMAGE_PROOF_ELA_FLAG_LABELS_VI[report.elaAdvisoryFlag]}
                      </span>
                    </div>

                    {report.summaryVi ? (
                      <p className="leading-snug">{report.summaryVi}</p>
                    ) : null}

                    {report.recommendedResolutionOptions.map((opt) => (
                      <div
                        key={`${attachment.id}-${opt.optionCode}`}
                        data-testid={`damage-resolution-option-${opt.optionCode}`}
                        className={`space-y-1.5 rounded-xl border p-2.5 ${subtleCard}`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <strong className="text-[11.5px] font-semibold">
                            {opt.labelVi}
                          </strong>
                          {opt.isMarginOptimal ? (
                            <span className="rounded-full bg-[#10B981] px-2 py-0.5 text-[10px] font-bold text-white">
                              Đề xuất
                            </span>
                          ) : null}
                        </div>
                        <p className={`text-[11px] leading-snug ${mutedText}`}>
                          {opt.rationaleVi}
                        </p>
                        <button
                          type="button"
                          data-testid={`insert-damage-resolution-btn-${opt.optionCode}`}
                          onClick={() =>
                            handleUseWhisperSuggestedReply(
                              buildCustomerReplyFromDamageOption(
                                opt,
                                report.matchedSkuCode,
                              ),
                            )
                          }
                          className={`w-full rounded-lg py-1.5 text-[11px] font-semibold transition-opacity hover:opacity-90 ${
                            darkMode
                              ? 'bg-[#F9FAFB] text-[#111827]'
                              : 'bg-[#18181B] text-white'
                          }`}
                        >
                          ↳ Chèn phương án vào ô trả lời
                        </button>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>

            {damageForensicsPag.totalItems > damageForensicsPag.pageSize ? (
              <div className="overflow-hidden rounded-xl border border-[#EAECF0] dark:border-[#222631]">
                <PaginationBar
                  page={damageForensicsPag.page}
                  pageSize={damageForensicsPag.pageSize}
                  totalItems={damageForensicsPag.totalItems}
                  onPageChange={damageForensicsPag.setPage}
                  onPageSizeChange={damageForensicsPag.setPageSize}
                  pageSizeOptions={damageForensicsPag.pageSizeOptions}
                  itemLabel="báo cáo"
                  compact
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Customer Uploaded Proof Images (Only shown directly when attachments > 0) */}
        {sessionAttachments.length > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-bold">
                Hình ảnh khách gửi ({sessionAttachments.length})
              </span>
              {hasDamageProof ? (
                <span
                  data-testid="sticky-summary-damage-proof-pill"
                  className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300"
                >
                  {damageProofPillLabel}
                </span>
              ) : null}
            </div>
            <div className="space-y-2">
              {attachmentsPag.paginatedItems.map((att) => {
                const extAtt = att as AdminProjectedAttachment;
                const effectiveAttUrl = extAtt.redactedUrl ?? att.imageUrl;
                const hasAttachmentImage =
                  typeof effectiveAttUrl === 'string' &&
                  effectiveAttUrl.trim().length > 0;
                const verdictBadge = getAdminAttachmentVerdictBadge(att);
                const isSensitiveIdAtt =
                  att.imageCategory ===
                    ChatImageProofCategory.SENSITIVE_ID_CARD ||
                  att.forensicsVerdict ===
                    ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
                const isAttPiiRedacted = Boolean(
                  att.piiRedacted === true ||
                    att.redactedBoxCount > 0 ||
                    isSensitiveIdAtt,
                );
                const rbacProofBadge = resolveAdminProofRbacBadge(
                  extAtt,
                  permissions.isSuperAdmin,
                );

                return (
                  <div
                    key={att.id}
                    data-testid={`forensics-attachment-row-${att.id}`}
                    className={`flex items-center gap-2.5 rounded-xl border p-2 ${subtleCard}`}
                  >
                    <AdminPrivateAttachmentImage
                      sessionId={session.id}
                      attachmentId={att.id}
                      imageUrl={att.imageUrl}
                      redactedUrl={extAtt.redactedUrl}
                      originalImageUrl={extAtt.originalImageUrl}
                      originalPrivateObjectKey={extAtt.originalPrivateObjectKey}
                      originalPrivateBucket={extAtt.originalPrivateBucket}
                      hasOriginalProof={extAtt.hasOriginalProof}
                      viewLevel={extAtt.viewLevel}
                      isSuperAdmin={permissions.isSuperAdmin}
                      isSensitiveIdCard={isSensitiveIdAtt}
                      shredded={!hasAttachmentImage}
                      alt={
                        verdictBadge.label ||
                        CHAT_ATTACHMENT_TYPE_LABELS_VI[att.attachmentType]
                      }
                      redactedBoxCount={att.redactedBoxCount}
                      piiRedacted={isAttPiiRedacted}
                      detectedRotationDeg={att.detectedRotationDeg}
                      thumbnailClassName="h-12 w-12"
                      darkMode={darkMode}
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <span
                        data-testid={`forensics-verdict-badge-${att.id}`}
                        className={`inline-block max-w-full truncate rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getAdminAttachmentVerdictBadgeClasses(verdictBadge.tone, darkMode)}`}
                      >
                        {verdictBadge.label}
                      </span>
                      <p className={`truncate text-[10.5px] ${mutedText}`}>
                        {rbacProofBadge.label}
                      </p>
                    </div>
                  </div>
                );
              })}
              {attachmentsPag.totalItems > attachmentsPag.pageSize ? (
                <div className="overflow-hidden rounded-xl border border-[#EAECF0] dark:border-[#222631]">
                  <PaginationBar
                    page={attachmentsPag.page}
                    pageSize={attachmentsPag.pageSize}
                    totalItems={attachmentsPag.totalItems}
                    onPageChange={attachmentsPag.setPage}
                    onPageSizeChange={attachmentsPag.setPageSize}
                    pageSizeOptions={attachmentsPag.pageSizeOptions}
                    itemLabel="ảnh"
                    compact
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* 4. COLLAPSIBLE BOTTOM ACCORDION (<details> closed by default: Chi tiết phiên & Trợ lý AI) */}
        <details
          open={detailsOpen}
          onToggle={(e) => {
            const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
            setDetailsOpen(nextOpen);
            onDetailsOpenChange?.(nextOpen);
          }}
          className={`rounded-2xl border px-3.5 py-2.5 text-[12px] ${
            darkMode
              ? 'border-[#222631] bg-[#13161C]'
              : 'border-[#EAECF0] bg-white'
          }`}
        >
          <summary className="cursor-pointer font-semibold outline-none select-none">
            Chi tiết phiên &amp; Trợ lý AI
          </summary>

          <div className="mt-3 space-y-3 border-t border-[#EAECF0] pt-3 dark:border-[#222631]">
            {/* Compact Sub-View Selector inside Details */}
            <div
              className={`grid grid-cols-3 gap-1 rounded-xl p-1 ${
                darkMode ? 'bg-[#1C2029]' : 'bg-[#F3F4F6]'
              }`}
            >
              {(
                [
                  ['workspace', 'Phiên & Đơn'],
                  ['handover', `Lịch sử (${handoverEvents.length})`],
                  ['ai-tech', 'AI & FAQ'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  data-testid={`inspector-subtab-${key}`}
                  onClick={() => setInspectorTab(key)}
                  className={`truncate rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors ${
                    inspectorTab === key
                      ? darkMode
                        ? 'bg-[#13161C] text-[#F9FAFB] shadow-2xs'
                        : 'bg-white text-[#111827] shadow-2xs'
                      : mutedText
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {inspectorTab === 'workspace' ? (
              <div className="space-y-3">
                {/* Session Metadata & SLA */}
                <div
                  data-testid="handover-summary-card"
                  className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={mutedText}>Mã phiên</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {session.sessionCode}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {session.priorityTier ? (
                      <span
                        data-testid="sticky-summary-priority-badge"
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getPriorityTierBadgeClasses(session.priorityTier, darkMode)}`}
                      >
                        {CHAT_PRIORITY_TIER_LABELS_VI[session.priorityTier]}
                      </span>
                    ) : null}
                    {session.handoverSummary ? (
                      <span
                        data-testid="handover-summary-risk-badge"
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getRiskLevelBadgeClasses(session.handoverSummary.riskLevel, darkMode)}`}
                      >
                        {
                          HANDOVER_RISK_LEVEL_LABELS_VI[
                            session.handoverSummary.riskLevel
                          ]
                        }
                      </span>
                    ) : null}
                    {activeSlaInfo ? (
                      <span
                        data-testid="sticky-summary-sla-badge"
                        className="rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-semibold tabular-nums dark:bg-white/10"
                      >
                        {activeSlaInfo.label}
                      </span>
                    ) : null}
                    {activeSlaWarningVisible ? (
                      <span
                        data-testid="sticky-summary-sla-warning-badge"
                        className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300"
                      >
                        ⚠ Sắp quá hạn SLA
                      </span>
                    ) : null}
                    {!hasDamageProof ? (
                      <span
                        data-testid="sticky-summary-damage-proof-pill"
                        className="hidden"
                      />
                    ) : null}
                  </div>

                  {session.handoverSummary?.erpVerificationStatus ? (
                    <span
                      data-testid="sticky-summary-erp-pill"
                      className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getErpStatusBadgeClasses(session.handoverSummary.erpVerificationStatus, darkMode)}`}
                    >
                      {
                        CHAT_ERP_STATUS_LABELS_VI[
                          session.handoverSummary.erpVerificationStatus
                        ]
                      }
                    </span>
                  ) : null}

                  <p className={`text-[11px] ${mutedText}`}>
                    {hasActualPiiRedaction
                      ? '✓ Đã tự động ẩn vùng thông tin nhạy cảm trên ảnh'
                      : 'Chính sách: Đổi size 14 ngày · Bảo hành 365 ngày'}
                  </p>

                  {session.handoverSummary &&
                  session.handoverSummary.keyFacts.length > 0 ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => setSummaryFactsExpanded((v) => !v)}
                        className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                      >
                        {summaryFactsExpanded
                          ? 'Thu gọn tóm tắt ▲'
                          : `Tóm tắt AI (${session.handoverSummary.keyFacts.length} ý) ▼`}
                      </button>
                      {summaryFactsExpanded ? (
                        <ul
                          className={`mt-1.5 list-disc space-y-1 pl-4 text-[11px] ${mutedText}`}
                        >
                          {session.handoverSummary.keyFacts.map((fact, idx) => (
                            <li key={`kf-${idx}`}>
                              {humanizeInlineErpTokensVi(fact)}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Applied RAG Rules */}
                {appliedRagRuleCards.length > 0 ? (
                  <div
                    data-testid="admin-applied-rag-rules-card"
                    className={`space-y-1.5 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">
                        Quy chế áp dụng ({appliedRagRuleCards.length})
                      </span>
                      {onNavigateRagKb && permissions.canNavigateRagKb ? (
                        <button
                          type="button"
                          onClick={onNavigateRagKb}
                          className="text-[10.5px] font-semibold text-blue-600 hover:underline dark:text-blue-400"
                        >
                          Kho FAQ ↗
                        </button>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {appliedRagRuleCards.map((rule) => (
                        <span
                          key={rule.ruleId}
                          data-testid={`admin-applied-rule-chip-${rule.ruleId}`}
                          title={`${rule.ruleId} — ${rule.labelVi}`}
                          className="max-w-full truncate rounded-lg border border-[#EAECF0] bg-white px-2 py-0.5 text-[10.5px] dark:border-[#222631] dark:bg-[#13161C]"
                        >
                          {rule.labelVi}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Detailed ERP Order Proof Dossier */}
                {verifiedOrderContext ? (
                  <div
                    data-testid="admin-verified-order-proof-card"
                    className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-semibold">Đối soát ERP &amp; Đổi trả</span>
                      <span
                        data-testid="admin-verified-order-eligibility-badge"
                        className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        {verifiedOrderContext.matched
                          ? verifiedOrderContext.returnPolicy.eligible
                            ? '✓ Đủ điều kiện'
                            : verifiedOrderContext.returnPolicy.reasonCode ===
                                OrderReturnEligibilityReason.WINDOW_EXPIRED
                              ? 'Quá hạn đổi trả'
                              : ORDER_RETURN_ELIGIBILITY_REASON_LABELS_VI[
                                  verifiedOrderContext.returnPolicy.reasonCode
                                ]
                          : 'Chưa khớp đơn'}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        data-testid="admin-zero-pii-dossier-pill"
                        className="rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-medium dark:bg-white/10"
                      >
                        {permissions.isSuperAdmin
                          ? '👁️ Quyền Admin'
                          : '🔒 Đã che một phần PII'}
                      </span>
                      {remainingReturnDaysBadge && verifiedOrderContext.matched ? (
                        <span
                          data-testid="admin-remaining-return-days-badge"
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${getRemainingReturnDaysBadgeClasses(
                            remainingReturnDaysBadge.tone,
                            darkMode,
                          )}`}
                        >
                          {remainingReturnDaysBadge.label}
                        </span>
                      ) : null}
                    </div>

                    {verifiedOrderContext.matched ? (
                      <>
                        <div className="flex flex-wrap gap-1.5 text-[10.5px]">
                          {verifiedOrderContext.receiptNumber ? (
                            <span data-testid="admin-verified-receipt-number">
                              BL: {verifiedOrderContext.receiptNumber}
                            </span>
                          ) : null}
                          {verifiedOrderContext.einvoiceNumber ? (
                            <span data-testid="admin-verified-einvoice-number">
                              HĐĐT: {verifiedOrderContext.einvoiceNumber}
                            </span>
                          ) : null}
                          {verifiedOrderContext.matchedBy ? (
                            <span>
                              ({VERIFIED_ORDER_MATCHED_BY_LABELS_VI[verifiedOrderContext.matchedBy]})
                            </span>
                          ) : null}
                        </div>

                        {dossierContact?.addressDisplay ? (
                          <p
                            data-testid="admin-order-dossier-address"
                            title={dossierContact.addressDisplay}
                            className={`truncate text-[10.5px] ${mutedText}`}
                          >
                            Đ/c: {dossierContact.addressDisplay}
                          </p>
                        ) : null}

                        {orderProofAmountCheck ? (
                          <div
                            data-testid="admin-order-proof-amount-check"
                            className="flex items-center justify-between gap-2 rounded-lg bg-black/5 px-2.5 py-1.5 dark:bg-white/5"
                          >
                            <span className="tabular-nums">
                              Bill {orderProofAmountCheck.extractedAmountText} / Đơn{' '}
                              {orderProofAmountCheck.grandTotalText}
                            </span>
                            <span
                              data-testid="admin-order-proof-amount-diff-badge"
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${getRemainingReturnDaysBadgeClasses(
                                orderProofAmountCheck.tone,
                                darkMode,
                              )}`}
                            >
                              {orderProofAmountCheck.diffBadgeText}
                            </span>
                          </div>
                        ) : null}

                        {verifiedOrderItems.length > 0 ? (
                          <div className="space-y-1.5">
                            <div className="w-full overflow-x-auto rounded-lg border border-[#EAECF0] dark:border-[#222631]">
                              <table
                                data-testid="admin-verified-order-items-table"
                                className="w-full border-collapse text-left text-[10.5px]"
                              >
                                <thead>
                                  <tr className="border-b border-[#EAECF0] dark:border-[#222631]">
                                    <th className="px-2 py-1 font-semibold">SP</th>
                                    <th className="px-1.5 py-1 text-right font-semibold whitespace-nowrap">
                                      Mua
                                    </th>
                                    <th className="px-1.5 py-1 text-right font-semibold whitespace-nowrap">
                                      Còn
                                    </th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-[#EAECF0] dark:divide-[#222631]">
                                  {verifiedOrderItemsPag.paginatedItems.map(
                                    (item) => (
                                      <tr key={item.orderItemId}>
                                        <td className="px-2 py-1">
                                          <p
                                            title={item.productName}
                                            className="max-w-[140px] truncate font-medium"
                                          >
                                            {item.productName}
                                          </p>
                                        </td>
                                        <td className="px-1.5 py-1 text-right whitespace-nowrap tabular-nums">
                                          {item.qty}
                                        </td>
                                        <td className="px-1.5 py-1 text-right font-semibold whitespace-nowrap tabular-nums">
                                          {item.remainingReturnableQty}
                                        </td>
                                      </tr>
                                    ),
                                  )}
                                </tbody>
                              </table>
                            </div>
                            {verifiedOrderItemsPag.totalItems >
                            verifiedOrderItemsPag.pageSize ? (
                              <PaginationBar
                                page={verifiedOrderItemsPag.page}
                                pageSize={verifiedOrderItemsPag.pageSize}
                                totalItems={verifiedOrderItemsPag.totalItems}
                                onPageChange={verifiedOrderItemsPag.setPage}
                                onPageSizeChange={
                                  verifiedOrderItemsPag.setPageSize
                                }
                                pageSizeOptions={
                                  verifiedOrderItemsPag.pageSizeOptions
                                }
                                itemLabel="SP"
                                compact
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {(verifiedOrderContext.appliedRuleIds ?? []).map(
                          (ruleId) => (
                            <span
                              key={ruleId}
                              title={ruleId}
                              className="rounded border px-1.5 py-0.5 text-[10px] tabular-nums"
                            >
                              {formatRagAtomicRuleLabelVi(ruleId)}
                            </span>
                          ),
                        )}
                      </div>
                    )}
                  </div>
                ) : null}

                {/* Receipt Reconciliation */}
                {reconciliationView?.visible ? (
                  <div
                    data-testid="admin-receipt-reconciliation-card"
                    className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-semibold">Đối chiếu biên lai</span>
                      {reconciliationView.outcomeBadge ? (
                        <span
                          data-testid="reconciliation-outcome-badge"
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getAdminReceiptOutcomeBadgeClasses(
                            reconciliationView.outcomeBadge.tone,
                            darkMode,
                          )}`}
                        >
                          {reconciliationView.outcomeBadge.label}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center justify-between gap-2 tabular-nums">
                      <span data-testid="reconciliation-extracted-amount">
                        Bill: {reconciliationView.extractedAmountText}
                      </span>
                      <span data-testid="reconciliation-expected-amount">
                        Đơn: {reconciliationView.expectedOrderTotalText}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className={mutedText}>Chênh lệch</span>
                      <span
                        data-testid="reconciliation-amount-delta"
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${getReceiptAmountDeltaBadgeClasses(
                          reconciliationView.delta.tone,
                          darkMode,
                        )}`}
                      >
                        {reconciliationView.delta.text}
                      </span>
                    </div>
                    {reconciliationView.maskedReceiverAccount ? (
                      <p
                        data-testid="reconciliation-masked-account"
                        className={`text-[10.5px] tabular-nums ${mutedText}`}
                      >
                        TK nhận: {reconciliationView.maskedReceiverAccount}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {/* Policy Draft & Matched FAQ */}
                {effectiveDraftReply || onRefreshPolicySuggestions ? (
                  <div className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">Câu trả lời gợi ý</span>
                      {onRefreshPolicySuggestions ? (
                        <button
                          type="button"
                          data-testid="refresh-policy-suggestions-btn"
                          disabled={policySuggestionsLoading}
                          onClick={() => void onRefreshPolicySuggestions()}
                          className="text-[10.5px] font-semibold text-blue-600 hover:underline disabled:opacity-45 dark:text-blue-400"
                        >
                          {policySuggestionsLoading ? 'Đang tải...' : 'Làm mới'}
                        </button>
                      ) : null}
                    </div>
                    {effectiveDraftReply ? (
                      <>
                        <p
                          data-testid="policy-draft-reply-preview"
                          className={`line-clamp-3 leading-relaxed ${mutedText}`}
                        >
                          {effectiveDraftReply}
                        </p>
                        <button
                          type="button"
                          data-testid="insert-policy-draft-btn"
                          onClick={handleInsertPolicyDraft}
                          className="rounded-lg bg-[#18181B] px-3 py-1 text-[11px] font-semibold text-white dark:bg-[#F9FAFB] dark:text-[#111827]"
                        >
                          Điền vào ô trả lời
                        </button>
                        {!canReplyNow ? (
                          <p className={`text-[10.5px] italic ${mutedText}`}>
                            Bấm Nhận hỗ trợ ở góc trên để gửi trực tiếp cho khách.
                          </p>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* SUB-VIEW 2: HANDOVER HISTORY */}
            {inspectorTab === 'handover' ? (
              <div className="space-y-2.5">
                {handoverEvents.length > 0 ? (
                  <>
                    <ol className="space-y-2">
                      {handoverPag.paginatedItems.map((ev) => (
                        <li
                          key={ev.id}
                          className={`rounded-xl border p-2.5 text-[11px] ${subtleCard}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="font-semibold">
                              {CHAT_HANDOVER_EVENT_LABELS_VI[ev.eventType]}
                            </span>
                            <span className={`text-[10px] tabular-nums ${mutedText}`}>
                              {formatDateTimeVi(ev.createdAt)}
                            </span>
                          </div>
                          <p className={`mt-0.5 text-[10.5px] ${mutedText}`}>
                            {ev.fromStatus
                              ? `${formatStatusFriendly(ev.fromStatus)} → ${formatStatusFriendly(ev.toStatus)}`
                              : `→ ${formatStatusFriendly(ev.toStatus)}`}
                          </p>
                        </li>
                      ))}
                    </ol>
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
                  </>
                ) : (
                  <p className={`text-[11px] ${mutedText}`}>
                    Chưa có lịch sử chuyển ca.
                  </p>
                )}
              </div>
            ) : null}

            {/* SUB-VIEW 3: AI DIAGNOSTICS, INTEGRITY AUDIT & QA / PROMOTE TO RAG */}
            {inspectorTab === 'ai-tech' ? (
              <div className="space-y-3">
                {permissions.isSuperAdmin
                  ? (() => {
                      const activeAudit =
                        integrityAudit && integrityAudit.sessionId === session.id
                          ? integrityAudit
                          : null;
                      const storageBadge = resolveStorageEncryptionStatus(
                        activeAudit
                          ? {
                              encryptionVersion: activeAudit.encryptionVersion,
                              storageEncrypted: activeAudit.storageEncrypted,
                              cryptoShredded: activeAudit.cryptoShredded,
                              cryptoShreddedAt: activeAudit.cryptoShreddedAt,
                              dekStatus: session.dekStatus,
                              dekShreddedAt: session.dekShreddedAt,
                            }
                          : {
                              encryptionVersion: session.encryptionVersion,
                              storageEncrypted: session.storageEncrypted,
                              cryptoShreddedAt: session.cryptoShreddedAt,
                              dekStatus: session.dekStatus,
                              dekShreddedAt: session.dekShreddedAt,
                            },
                      );
                      const auditBadge = activeAudit
                        ? formatIntegrityAuditStatusVi(activeAudit)
                        : null;

                      return (
                        <div
                          data-testid="ai-inspector-storage-integrity-card"
                          className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold">
                              Bảo mật Lưu trữ &amp; Toàn vẹn Chuỗi băm
                            </span>
                            {onCheckIntegrityAudit ? (
                              <button
                                type="button"
                                data-testid="integrity-audit-recheck-btn"
                                disabled={integrityAuditLoading}
                                onClick={() => void onCheckIntegrityAudit(true)}
                                className="rounded-full bg-[#18181B] px-2.5 py-0.5 text-[10.5px] font-semibold text-white disabled:opacity-50 dark:bg-[#F9FAFB] dark:text-[#111827]"
                              >
                                {integrityAuditLoading
                                  ? 'Đang kiểm tra...'
                                  : 'Kiểm tra lại chuỗi băm'}
                              </button>
                            ) : null}
                          </div>

                          <span
                            data-testid="integrity-storage-encryption-badge"
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getStorageEncryptionBadgeClasses(storageBadge.tone, darkMode)}`}
                          >
                            {storageBadge.label}
                          </span>

                          {integrityAuditError && !activeAudit ? (
                            <p
                              data-testid="integrity-audit-error"
                              className="text-amber-600 dark:text-amber-300"
                            >
                              {integrityAuditError}
                            </p>
                          ) : activeAudit && auditBadge ? (
                            <div
                              data-testid="integrity-chain-status-badge"
                              className={`rounded-lg border p-2 text-[10.5px] font-semibold ${getIntegrityAuditBadgeClasses(auditBadge.tone, darkMode)}`}
                            >
                              <span>{auditBadge.label}</span>
                              {auditBadge.tone === 'tampered' ? (
                                <div className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]">
                                  <span data-testid="integrity-broken-reason-code">
                                    {activeAudit.reason}
                                  </span>
                                  {activeAudit.brokenAtMessageId ? (
                                    <span data-testid="integrity-broken-message-id">
                                      {activeAudit.brokenAtMessageId}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      );
                    })()
                  : null}

                {selectedMessage ? (
                  <div className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold">
                          Lượt #{selectedMessage.seqNo}
                        </span>
                        {(() => {
                          const ragBadge = formatRagStatusBadgeVi(
                            selectedMessage.ragStatus,
                          );
                          if (!ragBadge) return null;
                          return (
                            <span
                              className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                ragBadge.tone === 'emerald'
                                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {ragBadge.label}
                            </span>
                          );
                        })()}
                      </div>
                      <span className={`tabular-nums ${mutedText}`}>
                        {selectedMessage.latencyMs != null
                          ? `${selectedMessage.latencyMs} ms`
                          : ''}
                      </span>
                    </div>

                    {permissions.isSuperAdmin &&
                    (selectedMessageRoutingTelemetry.routingTier ||
                      selectedMessageRoutingTelemetry.complexityReasons.length >
                        0 ||
                      selectedMessageConvIntentLabel ||
                      selectedMessage.modelName) ? (
                      <div
                        data-testid="ai-inspector-model-router-card"
                        className="space-y-1.5 border-t border-[#EAECF0] pt-2 dark:border-[#222631]"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className={`text-[10.5px] ${mutedText}`}>
                            Bộ định tuyến Model
                          </span>
                          {selectedMessageRoutingTelemetry.routingTier ? (
                            <span
                              data-testid="ai-inspector-routing-tier-badge"
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getRoutingTierBadgeClasses(
                                selectedMessageRoutingTelemetry.routingTier,
                                darkMode,
                              )}`}
                            >
                              {
                                CHAT_MODEL_ROUTING_TIER_LABELS_VI[
                                  selectedMessageRoutingTelemetry.routingTier
                                ]
                              }
                            </span>
                          ) : null}
                        </div>
                        {selectedMessageRoutingTelemetry.complexityReasons
                          .length > 0 ? (
                          <div
                            data-testid="ai-inspector-complexity-reasons"
                            className="flex flex-wrap gap-1"
                          >
                            {selectedMessageRoutingTelemetry.complexityReasons.map(
                              (reason) => (
                                <span
                                  key={reason}
                                  data-testid="ai-inspector-complexity-reason-chip"
                                  className="rounded border px-1.5 py-0.5 text-[10px]"
                                >
                                  {formatComplexityReasonLabelVi(reason)}
                                </span>
                              ),
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {displayedTraces.length > 0 ? (
                      <div className="space-y-1.5 pt-1">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold">
                            Công cụ AI ({displayedTraces.length})
                          </span>
                          {toolTraces.length > displayedTraces.length ||
                          showAllSessionTraces ? (
                            <button
                              type="button"
                              onClick={() => setShowAllSessionTraces((v) => !v)}
                              className="text-[10.5px] text-blue-600 hover:underline dark:text-blue-400"
                            >
                              {showAllSessionTraces ? 'Lượt chọn' : 'Cả phiên'}
                            </button>
                          ) : null}
                        </div>
                        {tracesPag.paginatedItems.map((tr) => {
                          const traceStatus = formatToolTraceStatusVi(
                            tr.status,
                            tr.hitlStatus,
                          );
                          const statusToneCls =
                            traceStatus.tone === 'emerald'
                              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : traceStatus.tone === 'rose'
                                ? 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                : traceStatus.tone === 'amber'
                                  ? 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'border-zinc-400/30 bg-zinc-500/10 text-zinc-600 dark:text-zinc-300';
                          return (
                            <div
                              key={tr.id}
                              className="flex items-center justify-between gap-2 rounded-lg bg-black/5 px-2 py-1 text-[10.5px] dark:bg-white/5"
                            >
                              <span
                                title={tr.toolName}
                                className="truncate font-medium"
                              >
                                {formatToolTraceNameVi(tr.toolName)}
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums">
                                <span
                                  className={`rounded-full border px-1.5 py-0.2 text-[9.5px] font-semibold ${statusToneCls}`}
                                >
                                  {traceStatus.label}
                                </span>
                                <span className={mutedText}>{tr.latencyMs}ms</span>
                              </span>
                            </div>
                          );
                        })}
                        {tracesPag.totalItems > tracesPag.pageSize ? (
                          <PaginationBar
                            page={tracesPag.page}
                            pageSize={tracesPag.pageSize}
                            totalItems={tracesPag.totalItems}
                            onPageChange={tracesPag.setPage}
                            onPageSizeChange={tracesPag.setPageSize}
                            pageSizeOptions={tracesPag.pageSizeOptions}
                            itemLabel="công cụ"
                            compact
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* QA & 1-Click Promote to FAQ RAG */}
                <div ref={qaSectionRef} className="space-y-2.5">
                  {selectedMessageAnnotations.length > 0 ? (
                    <div className="space-y-1.5">
                      {annotationsPag.paginatedItems.map((ann) => (
                        <div
                          key={ann.id}
                          className={`rounded-xl border p-2 text-[10.5px] ${subtleCard}`}
                        >
                          <span className="font-semibold">
                            {ann.qualityLabel
                              ? CHAT_QUALITY_LABELS_VI[ann.qualityLabel]
                              : humanizeInlineErpTokensVi(ann.source)}
                          </span>
                          {ann.note ? (
                            <p className={mutedText}>{ann.note}</p>
                          ) : null}
                        </div>
                      ))}
                      {annotationsPag.totalItems > annotationsPag.pageSize ? (
                        <PaginationBar
                          page={annotationsPag.page}
                          pageSize={annotationsPag.pageSize}
                          totalItems={annotationsPag.totalItems}
                          onPageChange={annotationsPag.setPage}
                          onPageSizeChange={annotationsPag.setPageSize}
                          pageSizeOptions={annotationsPag.pageSizeOptions}
                          itemLabel="QA"
                          compact
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {permissions.canAnnotate && selectedMessage ? (
                    <>
                      <form
                        onSubmit={handleQaAnnotateSubmit}
                        data-testid="qa-annotation-form"
                        className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                      >
                        <span className="font-semibold">
                          Đánh giá câu trả lời AI
                        </span>
                        <select
                          data-testid="qa-quality-label-select"
                          value={qaLabel}
                          onChange={(e) =>
                            setQaLabel(e.target.value as ChatQualityLabel)
                          }
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        >
                          {Object.values(ChatQualityLabel).map((lbl) => (
                            <option key={lbl} value={lbl}>
                              {CHAT_QUALITY_LABELS_VI[lbl]}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          data-testid="qa-note-input"
                          value={qaNote}
                          onChange={(e) => setQaNote(e.target.value)}
                          placeholder="Ghi chú ngắn..."
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        />
                        <textarea
                          rows={2}
                          data-testid="qa-suggested-answer-input"
                          value={qaSuggestedAnswer}
                          onChange={(e) => {
                            setQaSuggestedAnswer(e.target.value);
                            if (!ragContent.trim()) {
                              setRagContent(e.target.value);
                            }
                          }}
                          placeholder="Câu trả lời mẫu chuẩn..."
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        />
                        <button
                          type="submit"
                          data-testid="qa-annotate-submit-btn"
                          disabled={busyAction === 'annotate'}
                          className="rounded-lg bg-[#18181B] px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-45 dark:bg-[#F9FAFB] dark:text-[#111827]"
                        >
                          {busyAction === 'annotate' ? 'Đang lưu...' : 'Lưu đánh giá'}
                        </button>
                      </form>

                      <form
                        onSubmit={handlePromoteRagSubmit}
                        data-testid="promote-to-rag-form"
                        className={`space-y-2 rounded-xl border p-3 text-[11px] ${subtleCard}`}
                      >
                        <span className="font-semibold">
                          Bổ sung 1 chạm vào Kho FAQ AI
                        </span>
                        <input
                          type="text"
                          required
                          minLength={3}
                          data-testid="promote-rag-title-input"
                          value={ragTitle}
                          onChange={(e) => setRagTitle(e.target.value)}
                          placeholder="Tiêu đề câu hỏi..."
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        />
                        <select
                          data-testid="promote-rag-category-select"
                          value={ragCategory}
                          onChange={(e) => setRagCategory(e.target.value)}
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        >
                          {RAG_PROMOTE_CATEGORIES.map((cat) => (
                            <option key={cat.value} value={cat.value}>
                              {cat.label}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={ragTagsText}
                          onChange={(e) => setRagTagsText(e.target.value)}
                          placeholder="Từ khoá..."
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        />
                        <textarea
                          rows={3}
                          required
                          minLength={10}
                          data-testid="promote-rag-content-input"
                          value={ragContent}
                          onChange={(e) => setRagContent(e.target.value)}
                          placeholder="Nội dung trả lời chuẩn cho khách hàng..."
                          className={`w-full rounded-xl border px-2.5 py-1.5 text-[11.5px] outline-none ${inputCls}`}
                        />
                        <button
                          type="submit"
                          data-testid="promote-to-rag-btn"
                          disabled={
                            busyAction === 'promote' ||
                            ragTitle.trim().length < 3 ||
                            (ragContent.trim() || qaSuggestedAnswer.trim())
                              .length < 10
                          }
                          className="w-full rounded-lg bg-[#10B981] py-2 text-[11.5px] font-semibold text-white hover:bg-[#059669] disabled:opacity-45"
                        >
                          {busyAction === 'promote'
                            ? 'Đang cập nhật...'
                            : '+ Lưu vào Kho FAQ AI'}
                        </button>
                        {lastPromotedDocId ? (
                          <div
                            data-testid="promote-to-rag-success-banner"
                            className="flex items-center justify-between gap-2 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[10.5px] text-emerald-700 dark:text-emerald-300"
                          >
                            <span>✓ Đã thêm: {lastPromotedDocId}</span>
                            {permissions.canNavigateRagKb && onNavigateRagKb ? (
                              <button
                                type="button"
                                data-testid="open-rag-kb-tab-btn"
                                onClick={onNavigateRagKb}
                                className="font-semibold underline"
                              >
                                Xem →
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </form>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </details>
      </div>
    </aside>
  );
}
