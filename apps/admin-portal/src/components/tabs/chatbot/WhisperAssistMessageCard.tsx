'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ChatProofViewLevel,
  ChatSenderType,
  type ChatMessageDto,
} from '@atelier/contracts';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  formatDateTimeVi,
  formatVnd,
  humanizeInlineErpTokensVi,
} from './chatbot-utils';
import { cleanRedactedChatTokensVi } from './ChatbotSessionListPanel';
import {
  formatWhisperLoyaltyTierVi,
  formatWhisperOrderStatusVi,
  formatWhisperPaymentStatusVi,
  formatWhisperPolicyRuleCodeVi,
  formatWhisperRmaStatusVi,
  getWhisperIntentDisplayMeta,
  getWhisperPolicyStatusMeta,
} from './whisper-mention-helpers';

export interface WhisperAssistMessageCardProps {
  message: ChatMessageDto;
  isSelected: boolean;
  darkMode: boolean;
  isSuperAdmin: boolean;
  canReplyPublicNow: boolean;
  onSelect: (messageId: string) => void;
  onUseSuggestedReply: (suggestedReplyText: string) => void;
  onNavigateOrderRma?: (
    orderCode: string,
    options?: { focusRma?: boolean },
  ) => void;
}

function getTonePillClasses(
  tone: 'emerald' | 'rose' | 'amber' | 'stone',
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'rose':
      return darkMode
        ? 'border-rose-400/55 bg-rose-950/80 text-rose-200'
        : 'border-rose-600/45 bg-rose-50 text-rose-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-100 text-amber-900';
    default:
      return darkMode
        ? 'border-stone-500/40 bg-stone-900 text-stone-300'
        : 'border-stone-300 bg-stone-100 text-stone-700';
  }
}

function getOrderStatusPillClasses(status: string, darkMode: boolean): string {
  const upper = status.trim().toUpperCase();
  if (upper === 'DELIVERED' || upper === 'COMPLETED') {
    return getTonePillClasses('emerald', darkMode);
  }
  if (upper === 'CANCELLED' || upper === 'RETURNED' || upper === 'REFUNDED') {
    return getTonePillClasses('rose', darkMode);
  }
  if (upper === 'SHIPPED' || upper === 'SHIPPING' || upper === 'IN_TRANSIT') {
    return darkMode
      ? 'border-sky-400/45 bg-sky-950/70 text-sky-200'
      : 'border-sky-600/35 bg-sky-50 text-sky-800';
  }
  return getTonePillClasses('amber', darkMode);
}

export function WhisperAssistMessageCard({
  message,
  isSelected,
  darkMode,
  isSuperAdmin,
  canReplyPublicNow,
  onSelect,
  onUseSuggestedReply,
  onNavigateOrderRma,
}: WhisperAssistMessageCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setExpanded(false);
  }, [message.id]);

  const metadata = message.whisperMetadata ?? null;
  const stockItems = metadata?.stockAvailabilityItems ?? [];
  const customerOrders = metadata?.customerOrders ?? [];
  const stockPag = usePagination(stockItems, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
    resetDeps: [message.id, stockItems.length],
  });
  const customerOrdersPag = usePagination(customerOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
    resetDeps: [message.id, customerOrders.length],
  });

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const mutedText = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const amberShellCls = darkMode
    ? 'border-dashed border-amber-400/65 bg-amber-950/35 text-[#F4F4F5]'
    : 'border-dashed border-amber-400/80 bg-amber-50/75 text-[var(--adm-text)]';
  const innerCardCls = darkMode
    ? 'border-amber-400/30 bg-[#17181C]/90 text-[#F4F4F5]'
    : 'border-amber-400/45 bg-[var(--adm-surface)] text-[var(--adm-text)]';

  // Internal staff @TryVibe AI question bubble (distinct from public green agent bubbles)
  const isStaffWhisperPrompt =
    message.senderType === ChatSenderType.HUMAN_AGENT && !metadata;

  if (isStaffWhisperPrompt) {
    if (!expanded) {
      return (
        <div
          data-testid={`whisper-prompt-message-${message.id}`}
          className="flex justify-center"
        >
          <div
            className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-[12px] ${
              darkMode
                ? 'border-amber-400/30 bg-amber-950/25 text-amber-200'
                : 'border-amber-400/45 bg-amber-50/80 text-amber-900'
            }`}
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              🔒 Câu hỏi nội bộ ({message.senderName || 'CSKH'}):{' '}
              <span className="font-normal opacity-85">
                {cleanRedactedChatTokensVi(message.contentRedacted)}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold underline-offset-2 hover:underline"
            >
              Chi tiết ▾
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        data-testid={`whisper-prompt-message-${message.id}`}
        className="flex justify-start"
      >
        <div
          role="button"
          tabIndex={0}
          onClick={() => onSelect(message.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelect(message.id);
            }
          }}
          className={`w-full max-w-[92%] min-w-0 cursor-pointer rounded-2xl border px-3.5 py-2.5 text-xs transition-all ${amberShellCls} ${
            isSelected
              ? 'ring-2 ring-amber-500/70'
              : 'hover:border-amber-500/90'
          }`}
        >
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[10px]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[9.5px] font-bold text-amber-900 dark:text-amber-200">
                🔒 NỘI BỘ · Hỏi TryVibe AI
              </span>
              <span className="font-medium text-amber-900 dark:text-amber-200">
                {message.senderName || 'Chuyên viên CSKH'}
              </span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded(false);
              }}
              className="font-semibold text-amber-800 hover:underline dark:text-amber-200"
            >
              Thu gọn ▴
            </button>
          </div>
          <p className="whitespace-pre-line break-words leading-relaxed">
            {cleanRedactedChatTokensVi(message.contentRedacted)}
          </p>
        </div>
      </div>
    );
  }

  const policyCheck = metadata?.policyCheckResult ?? null;
  const orderCard = metadata?.orderSnapshotCard ?? null;
  const intentMeta = getWhisperIntentDisplayMeta({
    intentMode: metadata?.intentMode,
    hasOrderSnapshot: Boolean(orderCard),
    hasPolicyCheck: Boolean(policyCheck),
    policyStatus: policyCheck?.status,
  });
  const showReturnPolicyDetails = intentMeta.showReturnPolicyPill;
  const policyMeta =
    showReturnPolicyDetails && policyCheck
      ? getWhisperPolicyStatusMeta(policyCheck.status)
      : null;
  const suggestedReply = cleanRedactedChatTokensVi(
    metadata?.suggestedCustomerReplyVi?.trim() || '',
  );
  const citations = metadata?.citations ?? [];
  const internalAnalysis = humanizeInlineErpTokensVi(
    cleanRedactedChatTokensVi(
      metadata?.internalAnalysisVi?.trim() || message.contentRedacted.trim(),
    ),
  );
  const totalCustomerOrdersCount =
    metadata?.customerOrderTotalCount ??
    (customerOrders.length > 0 ? customerOrders.length : null);

  const handleCopySuggestedReply = async () => {
    if (!suggestedReply) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(suggestedReply);
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 2500);
      }
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  const viewLevelBadgeText =
    metadata?.visibilityLevel === ChatProofViewLevel.FULL_UNREDACTED &&
    isSuperAdmin
      ? '👁️ Đầy đủ (Quản trị)'
      : '🔒 Đã che PII (CSKH)';

  if (!expanded) {
    return (
      <div
        data-testid={`whisper-assist-card-${message.id}`}
        className="flex justify-center"
      >
        <div
          className={`flex w-full items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2 text-[12px] transition-colors ${
            darkMode
              ? 'border-amber-400/30 bg-amber-950/25 text-amber-100'
              : 'border-amber-400/45 bg-amber-50/80 text-amber-950'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 font-semibold">
              🔒 Ghi chú bàn giao AI nội bộ
            </span>
            {orderCard?.orderCode ? (
              <span className="hidden shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums sm:inline">
                #{orderCard.orderCode}
              </span>
            ) : null}
            {internalAnalysis ? (
              <span className="hidden min-w-0 flex-1 truncate text-[11.5px] opacity-80 md:inline">
                · {internalAnalysis.replace(/\*\*/g, '')}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {suggestedReply ? (
              <button
                type="button"
                data-testid="whisper-apply-draft-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onUseSuggestedReply(suggestedReply);
                }}
                className={`whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-opacity hover:opacity-90 ${
                  darkMode
                    ? 'bg-amber-400 text-[#111827]'
                    : 'bg-amber-900 text-white'
                }`}
              >
                ↳ Đưa gợi ý vào ô trả lời
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`whisper-toggle-expand-${message.id}`}
              onClick={() => {
                onSelect(message.id);
                setExpanded(true);
              }}
              className="whitespace-nowrap rounded-lg px-2 py-1 text-[11.5px] font-semibold hover:bg-amber-500/15"
            >
              Chi tiết ▾
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={`whisper-assist-card-${message.id}`}
      className="flex justify-start"
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => onSelect(message.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect(message.id);
          }
        }}
        className={`w-full max-w-[96%] min-w-0 cursor-pointer space-y-3 rounded-2xl border p-3.5 text-xs shadow-xs transition-all ${amberShellCls} ${
          isSelected
            ? 'ring-2 ring-amber-500/75'
            : 'hover:border-amber-500/90'
        }`}
      >
        {/* Header Badge Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              data-testid={`whisper-internal-badge-${message.id}`}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-amber-500/60 bg-amber-500/20 px-2.5 py-0.5 font-mono text-[10px] font-bold tracking-[0.04em] text-amber-950 dark:text-amber-100"
            >
              🔒 NỘI BỘ · TryVibe AI Tham Mưu
            </span>
            <span className={`whitespace-nowrap text-[10px] font-medium ${mutedText}`}>
              Khách hàng không thấy
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {metadata ? (
              <span
                className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${
                  darkMode
                    ? 'border-amber-400/40 bg-amber-950/60 text-amber-200'
                    : 'border-amber-500/40 bg-white/80 text-amber-900'
                }`}
              >
                {viewLevelBadgeText}
              </span>
            ) : null}
            <span className={`whitespace-nowrap font-mono text-[10px] tabular-nums ${mutedText}`}>
              {formatDateTimeVi(message.createdAt)}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded(false);
              }}
              className="rounded-lg px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-500/15 dark:text-amber-200"
            >
              Thu gọn ▴
            </button>
          </div>
        </div>

        {/* Part A: Direct Answer, Contextual Analysis, Order Snapshot & Policy Check */}
        {(orderCard || showReturnPolicyDetails || internalAnalysis) ? (
          <div
            data-testid={`whisper-policy-card-${message.id}`}
            className={`space-y-2.5 rounded-xl border p-3 ${innerCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                data-testid={`whisper-intent-header-${message.id}`}
              className="font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] text-[var(--adm-text-muted)] dark:text-[#F4F4F5]"
              >
                {intentMeta.headerLabel}
              </span>
              {policyMeta ? (
                <span
                  data-testid={`whisper-policy-status-${message.id}`}
                  className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${getTonePillClasses(policyMeta.tone, darkMode)}`}
                >
                  {policyMeta.label}
                </span>
              ) : null}
            </div>

            {/* Prominent Direct Answer */}
            {internalAnalysis ? (
              <div
                data-testid={`whisper-direct-answer-${message.id}`}
                className={`rounded-lg border px-3 py-2.5 text-[12px] font-medium leading-relaxed whitespace-pre-line break-words ${
                  darkMode
                    ? 'border-amber-400/35 bg-amber-950/40 text-[#F4F4F5]'
                    : 'border-amber-400/50 bg-amber-50/75 text-[var(--adm-text)]'
                }`}
              >
                {internalAnalysis}
              </div>
            ) : null}

            {/* Order Snapshot Strip */}
            {orderCard ? (
              <div
                className={`space-y-2 rounded-lg border p-2.5 text-[11px] ${
                  darkMode
                    ? 'border-white/10 bg-[#202227]/80'
                    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="whitespace-nowrap rounded-md border border-[var(--adm-border-strong)] bg-black/5 px-2 py-0.5 font-mono text-[10.5px] font-bold tabular-nums dark:bg-white/5">
                      #{orderCard.orderCode}
                    </span>
                    <span
                      className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getOrderStatusPillClasses(orderCard.orderStatus, darkMode)}`}
                    >
                      {formatWhisperOrderStatusVi(orderCard.orderStatus)}
                    </span>
                    {orderCard.paymentStatus ? (
                      <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-200">
                        {formatWhisperPaymentStatusVi(orderCard.paymentStatus)}
                      </span>
                    ) : null}
                    {orderCard.receiptNumber ? (
                        <span className="whitespace-nowrap font-mono text-[10px] font-semibold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                        Biên lai: {orderCard.receiptNumber}
                      </span>
                    ) : null}
                    {orderCard.einvoiceNumber ? (
                      <span className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                        HĐĐT: {orderCard.einvoiceNumber}
                      </span>
                    ) : null}
                    {orderCard.isFlashSaleOrFinalSale ? (
                      <span className="whitespace-nowrap rounded-full border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[9.5px] font-semibold text-amber-800 dark:text-amber-200">
                        ⚠ Flash Sale / Hạn chế đổi trả
                      </span>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {orderCard.totalVnd !== null ? (
                        <span className="whitespace-nowrap font-mono text-xs font-bold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                        {formatVnd(orderCard.totalVnd)}
                      </span>
                    ) : null}
                    {onNavigateOrderRma ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onNavigateOrderRma(orderCard.orderCode, {
                            focusRma: true,
                          });
                        }}
                        className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] transition-colors hover:opacity-90"
                      >
                        ↗ Mở đơn
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* Delivery window & customer details */}
                <div className="grid gap-1.5 text-[10.5px] sm:grid-cols-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={mutedText}>Giao hàng:</span>
                    <strong className="whitespace-nowrap font-mono tabular-nums">
                      {orderCard.deliveredAt
                        ? formatDateTimeVi(orderCard.deliveredAt)
                        : 'Chưa giao'}
                    </strong>
                    {orderCard.daysSinceDelivery !== null ? (
                        <span className="whitespace-nowrap font-mono text-[10px] tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                        ({orderCard.daysSinceDelivery} ngày trước)
                      </span>
                    ) : null}
                  </div>

                  {orderCard.existingRmaCount > 0 || orderCard.loyaltyTier ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {orderCard.loyaltyTier ? (
                        <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] font-semibold">
                          {formatWhisperLoyaltyTierVi(orderCard.loyaltyTier)}
                        </span>
                      ) : null}
                      {orderCard.existingRmaCount > 0 ? (
                        <span className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                          Đổi trả hiện có: {orderCard.existingRmaCount}
                          {orderCard.existingRmaStatus
                            ? ` (${formatWhisperRmaStatusVi(orderCard.existingRmaStatus)})`
                            : ''}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {orderCard.customerName || orderCard.customerPhone ? (
                    <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                      {orderCard.customerName ? (
                        <span
                          title={orderCard.customerName}
                          className="max-w-[200px] truncate font-medium"
                        >
                          KH: {orderCard.customerName}
                        </span>
                      ) : null}
                      {orderCard.customerPhone ? (
                        <span className="whitespace-nowrap font-mono tabular-nums">
                          SĐT: {orderCard.customerPhone}
                        </span>
                      ) : null}
                      {orderCard.shippingAddress ? (
                        <span
                          title={orderCard.shippingAddress}
                          className={`max-w-[280px] truncate ${mutedText}`}
                        >
                          Đ/c: {orderCard.shippingAddress}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Return Policy Evaluation Details (only shown for return-policy checks) */}
            {showReturnPolicyDetails && policyCheck ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2 text-[10.5px]">
                  {policyCheck.daysSinceDelivery !== null ? (
                      <span className="whitespace-nowrap rounded-md border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono font-semibold tabular-nums text-[var(--adm-text-muted)] dark:bg-[#202227] dark:text-[#F4F4F5]">
                      Đã giao: {policyCheck.daysSinceDelivery} /{' '}
                      {policyCheck.returnWindowDays} ngày hạn đổi trả
                    </span>
                  ) : (
                      <span className="whitespace-nowrap rounded-md border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono font-semibold tabular-nums text-[var(--adm-text-muted)] dark:bg-[#202227] dark:text-[#F4F4F5]">
                      Khung đổi trả: {policyCheck.returnWindowDays} ngày
                    </span>
                  )}
                </div>

                {policyCheck.summaryVi &&
                policyCheck.summaryVi !== internalAnalysis ? (
                  <p className="text-[11.5px] font-medium leading-relaxed">
                    {policyCheck.summaryVi}
                  </p>
                ) : null}

                {policyCheck.reasonsVi.length > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-[11px] leading-snug">
                    {policyCheck.reasonsVi.map((reason, idx) => (
                      <li key={`reason-${idx}`}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {/* Policy Citations & Matched Rules */}
            {(citations.length > 0 ||
              (showReturnPolicyDetails &&
                (policyCheck?.matchedRuleCodes.length ?? 0) > 0)) ? (
              <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--adm-border)] pt-2">
                <span className={`text-[10px] font-medium ${mutedText}`}>
                  Căn cứ chính sách:
                </span>
                {showReturnPolicyDetails
                  ? (policyCheck?.matchedRuleCodes ?? []).map((code) => (
                      <span
                        key={code}
                        className="whitespace-nowrap rounded-md border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--adm-text-muted)] dark:text-[#F4F4F5]"
                      >
                        {formatWhisperPolicyRuleCodeVi(code)}
                      </span>
                    ))
                  : null}
                {citations.map((cit) => (
                  <span
                    key={`${cit.sourceId}-${cit.title}`}
                    title={cit.snippet || cit.title}
                    className="max-w-[220px] truncate rounded-full border border-[var(--adm-border)] px-2 py-0.5 text-[10px]"
                  >
                    {cit.title}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Part A1: Customer Orders Lookup Table (pagination-and-tables.md compliant) */}
        {customerOrders.length > 0 ? (
          <div
            data-testid={`whisper-customer-orders-section-${message.id}`}
            className={`space-y-2 rounded-xl border p-3 ${innerCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                ĐƠN HÀNG GẦN NHẤT CỦA KHÁCH (
                {totalCustomerOrdersCount ?? customerOrders.length} đơn)
              </span>
              {totalCustomerOrdersCount !== null &&
              totalCustomerOrdersCount > customerOrders.length ? (
                <span className={`whitespace-nowrap font-mono text-[10px] tabular-nums ${mutedText}`}>
                  Hiển thị {customerOrders.length} đơn gần nhất
                </span>
              ) : null}
            </div>

            <div className="overflow-x-auto w-full rounded-lg border border-[var(--adm-border)]">
              <table
                data-testid={`whisper-customer-orders-table-${message.id}`}
                className="w-full border-collapse text-left text-[11px]"
              >
                <thead>
                  <tr
                      className={`border-b border-[var(--adm-border)] font-mono text-[9.5px] uppercase ${
                      darkMode
                        ? 'bg-[#202227] text-[#A1A1AA]'
                        : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                    }`}
                  >
                    <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      Mã đơn
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      Trạng thái
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold whitespace-nowrap">
                      Tổng tiền
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      Biên lai / Ngày tạo
                    </th>
                    {onNavigateOrderRma ? (
                      <th className="px-2.5 py-1.5 text-right font-semibold whitespace-nowrap">
                        Thao tác
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {customerOrdersPag.paginatedItems.map((order) => (
                    <tr
                      key={order.orderCode}
                      className={
                        order.isSessionActiveOrder
                          ? darkMode
                            ? 'bg-amber-950/35'
                            : 'bg-amber-50/60'
                          : undefined
                      }
                    >
                      <td className="px-2.5 py-1.5 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span className="whitespace-nowrap font-mono text-[10.5px] font-bold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                            #{order.orderCode}
                          </span>
                          {order.isSessionActiveOrder ? (
                            <span className="whitespace-nowrap rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-amber-800 dark:text-amber-200">
                              Đơn phiên này
                            </span>
                          ) : null}
                        </div>
                        {order.primaryItemName ? (
                          <p
                            title={order.primaryItemName}
                            className={`mt-0.5 max-w-[200px] truncate text-[10px] ${mutedText}`}
                          >
                            {order.primaryItemName}
                            {order.itemCount > 1
                              ? ` (+${order.itemCount - 1} sp)`
                              : ''}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-2.5 py-1.5 align-top whitespace-nowrap">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold tabular-nums ${getOrderStatusPillClasses(order.status, darkMode)}`}
                        >
                          {formatWhisperOrderStatusVi(order.status)}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 align-top text-right font-mono font-bold whitespace-nowrap tabular-nums">
                        {formatVnd(order.totalVnd)}
                      </td>
                      <td className="px-2.5 py-1.5 align-top whitespace-nowrap">
                        <div className="flex flex-col gap-0.5 font-mono text-[10px] tabular-nums">
                            <span className="whitespace-nowrap text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                            {order.receiptNumber || '—'}
                          </span>
                          {order.createdAt ? (
                            <span className={`whitespace-nowrap text-[9.5px] ${mutedText}`}>
                              {formatDateTimeVi(order.createdAt)}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      {onNavigateOrderRma ? (
                        <td className="px-2.5 py-1.5 align-top text-right whitespace-nowrap">
                          <button
                            type="button"
                            data-testid={`whisper-open-order-${order.orderCode}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigateOrderRma(order.orderCode, {
                                focusRma: false,
                              });
                            }}
                            className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] transition-colors hover:opacity-90"
                          >
                            ↗ Mở đơn
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="shrink-0 overflow-hidden rounded-xl border border-[var(--adm-border)]">
              <PaginationBar
                page={customerOrdersPag.page}
                pageSize={customerOrdersPag.pageSize}
                totalItems={customerOrdersPag.totalItems}
                onPageChange={customerOrdersPag.setPage}
                onPageSizeChange={customerOrdersPag.setPageSize}
                pageSizeOptions={customerOrdersPag.pageSizeOptions}
                itemLabel="đơn hàng"
                compact
              />
            </div>
          </div>
        ) : null}

        {/* Part A2: Live Stock Availability Table (pagination-and-tables.md compliant) */}
        {stockItems.length > 0 ? (
          <div
            data-testid={`whisper-stock-table-section-${message.id}`}
            className={`space-y-2 rounded-xl border p-3 ${innerCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                TỒN KHO KHẢ DỤNG ĐỔI SIZE / MÀU ({stockItems.length} biến thể)
              </span>
            </div>

            <div className="w-full overflow-x-auto rounded-lg border border-[var(--adm-border)]">
              <table
                data-testid={`whisper-stock-table-${message.id}`}
                className="w-full border-collapse text-left text-[11px]"
              >
                <thead>
                  <tr
                      className={`border-b border-[var(--adm-border)] font-mono text-[9.5px] uppercase ${
                      darkMode
                        ? 'bg-[#202227] text-[#A1A1AA]'
                        : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                    }`}
                  >
                    <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      SKU
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold">Sản phẩm</th>
                    <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                      Màu / Size
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold whitespace-nowrap">
                      Tồn khả dụng
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold whitespace-nowrap">
                      Trạng thái
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {stockPag.paginatedItems.map((item) => {
                    const variantLabel =
                      [item.colorName, item.sizeCode]
                        .filter(Boolean)
                        .join(' / ') || '—';
                    return (
                      <tr
                        key={`${item.skuCode}-${item.warehouseName ?? 'default'}`}
                        className={
                          item.isRequestedTarget
                            ? darkMode
                              ? 'bg-amber-950/45'
                              : 'bg-amber-50/70'
                            : undefined
                        }
                      >
                        <td className="px-2.5 py-1.5 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums">
                          {item.skuCode}
                        </td>
                        <td className="px-2.5 py-1.5">
                          <p
                            title={item.productName}
                            className="max-w-[200px] truncate font-medium"
                          >
                            {item.productName}
                          </p>
                          {item.warehouseName ? (
                            <p
                              title={item.warehouseName}
                              className={`max-w-[200px] truncate text-[9.5px] ${mutedText}`}
                            >
                              Kho: {item.warehouseName}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <span>{variantLabel}</span>
                            {item.isRequestedTarget ? (
                              <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-amber-800 dark:text-amber-200">
                                Size khách hỏi
                              </span>
                            ) : null}
                          </span>
                        </td>
                        <td className="px-2.5 py-1.5 text-right font-mono font-bold whitespace-nowrap tabular-nums">
                          {item.availableQty}
                        </td>
                        <td className="px-2.5 py-1.5 text-right whitespace-nowrap">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${
                              item.inStock && item.availableQty > 0
                                ? getTonePillClasses('emerald', darkMode)
                                : getTonePillClasses('rose', darkMode)
                            }`}
                          >
                            {item.inStock && item.availableQty > 0
                              ? 'Còn hàng'
                              : 'Hết hàng'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="shrink-0 overflow-hidden rounded-xl border border-[var(--adm-border)]">
              <PaginationBar
                page={stockPag.page}
                pageSize={stockPag.pageSize}
                totalItems={stockPag.totalItems}
                onPageChange={stockPag.setPage}
                onPageSizeChange={stockPag.setPageSize}
                pageSizeOptions={stockPag.pageSizeOptions}
                itemLabel="biến thể"
                compact
              />
            </div>
          </div>
        ) : null}

        {/* Part B: Suggested Customer Reply Box */}
        {suggestedReply ? (
          <div
            data-testid={`whisper-suggested-reply-box-${message.id}`}
            className={`space-y-2 rounded-xl border p-3 ${
              darkMode
                ? 'border-emerald-400/35 bg-[#17181C] text-[#F4F4F5]'
                : 'border-emerald-600/30 bg-[var(--adm-surface)] text-[var(--adm-text)]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] text-emerald-700 dark:text-emerald-300">
                Gợi ý phản hồi gửi khách
              </span>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="whisper-apply-draft-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUseSuggestedReply(suggestedReply);
                  }}
                  title={
                    canReplyPublicNow
                      ? 'Thoát chế độ nội bộ và điền vào ô trả lời khách hàng'
                      : 'Điền sẵn vào ô trả lời khách (nhấn Tiếp nhận hỗ trợ để gửi)'
                  }
                  className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)] transition-colors hover:opacity-90"
                >
                  ↳ Đưa vào ô trả lời khách
                </button>
                <button
                  type="button"
                  data-testid="whisper-copy-draft-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCopySuggestedReply();
                  }}
                  className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors ${
                    copied
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : darkMode
                        ? 'border-white/20 bg-[#202227] text-[#F4F4F5] hover:border-white/20'
                        : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-border-strong)]'
                  }`}
                >
                  {copied ? '✓ Đã sao chép' : 'Sao chép'}
                </button>
              </div>
            </div>

              <p className="whitespace-pre-line break-words rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-[11.5px] leading-relaxed dark:bg-[#202227]/60">
              {suggestedReply}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
