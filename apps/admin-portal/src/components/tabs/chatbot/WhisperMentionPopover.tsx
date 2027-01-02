'use client';

import { useEffect, useRef } from 'react';
import type {
  CustomerOrderMentionItem,
  WhisperQuickPrompt,
} from '@atelier/contracts';
import { formatVnd } from './chatbot-utils';
import {
  WHISPER_AI_MENTION_HANDLE,
  WHISPER_QUICK_PROMPTS,
  filterMentionableOrders,
  filterWhisperQuickPrompts,
  formatWhisperOrderStatusVi,
  getWhisperReturnEligibilityBadgeMeta,
  matchesAiAssistantOption,
  type WhisperPopoverSelection,
  type WhisperQuickPromptOption,
} from './whisper-mention-helpers';

export type WhisperPopoverFlatItem =
  | {
      key: string;
      section: 'ai';
      selection: Extract<WhisperPopoverSelection, { kind: 'ai' }>;
    }
  | {
      key: string;
      section: 'orders';
      order: CustomerOrderMentionItem;
      selection: Extract<WhisperPopoverSelection, { kind: 'order' }>;
    }
  | {
      key: string;
      section: 'prompts';
      prompt: WhisperQuickPromptOption;
      selection: Extract<WhisperPopoverSelection, { kind: 'quick_prompt' }>;
    };

function formatOrderStatusVi(status: string): string {
  return formatWhisperOrderStatusVi(status);
}

function getOrderStatusPillClasses(status: string, darkMode: boolean): string {
  const upper = status.trim().toUpperCase();
  if (upper === 'DELIVERED' || upper === 'COMPLETED') {
    return darkMode
      ? 'border-emerald-400/45 bg-emerald-950/70 text-emerald-200'
      : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
  }
  if (upper === 'CANCELLED' || upper === 'RETURNED' || upper === 'REFUNDED') {
    return darkMode
      ? 'border-rose-400/45 bg-rose-950/70 text-rose-200'
      : 'border-rose-500/40 bg-rose-50 text-rose-800';
  }
  if (upper === 'SHIPPED' || upper === 'SHIPPING' || upper === 'IN_TRANSIT') {
    return darkMode
      ? 'border-sky-400/45 bg-sky-950/70 text-sky-200'
      : 'border-sky-600/35 bg-sky-50 text-sky-800';
  }
  return darkMode
    ? 'border-amber-400/45 bg-amber-950/70 text-amber-200'
    : 'border-amber-600/35 bg-amber-50 text-amber-900';
}

function getEligibilityPillClasses(
  tone: 'emerald' | 'rose' | 'amber' | 'stone',
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/45 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
    case 'rose':
      return darkMode
        ? 'border-rose-400/50 bg-rose-950/75 text-rose-200'
        : 'border-rose-600/40 bg-rose-50 text-rose-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/50 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/40 bg-amber-50 text-amber-900';
    default:
      return darkMode
        ? 'border-stone-500/40 bg-stone-900 text-stone-300'
        : 'border-stone-300 bg-stone-100 text-stone-700';
  }
}

function mergeQuickPromptOptions(
  apiPrompts?: readonly WhisperQuickPrompt[] | null,
): readonly WhisperQuickPromptOption[] {
  if (!apiPrompts || apiPrompts.length === 0) {
    return WHISPER_QUICK_PROMPTS;
  }
  const byId = new Map(WHISPER_QUICK_PROMPTS.map((item) => [item.id, item]));
  return apiPrompts.slice(0, 6).map((item) => {
    const fallback = byId.get(item.id);
    return {
      id: item.id,
      label: item.labelVi,
      prompt: item.labelVi,
      description:
        fallback?.description ?? 'Tham mưu nội bộ từ dữ liệu đơn hàng thực tế',
    };
  });
}

export function buildWhisperPopoverItems(params: {
  query: string;
  orders: readonly CustomerOrderMentionItem[];
  quickPrompts?: readonly WhisperQuickPrompt[] | null;
  activeOrderCode?: string | null;
}): WhisperPopoverFlatItem[] {
  const { query, orders, quickPrompts, activeOrderCode } = params;
  const items: WhisperPopoverFlatItem[] = [];

  // Section 1: Internal AI Assistant (@TryVibe AI)
  if (matchesAiAssistantOption(query)) {
    items.push({
      key: 'whisper-ai-assistant',
      section: 'ai',
      selection: { kind: 'ai' },
    });
  }

  // Section 2: Recent orders of the chatting customer (active session order first, max 8)
  const filteredOrders = filterMentionableOrders(orders, query)
    .slice()
    .sort((a, b) => Number(b.isSessionActiveOrder) - Number(a.isSessionActiveOrder))
    .slice(0, 8);

  for (const order of filteredOrders) {
    items.push({
      key: `whisper-order-${order.orderCode}`,
      section: 'orders',
      order,
      selection: {
        kind: 'order',
        orderCode: order.orderCode,
      },
    });
  }

  // Section 3: 1-tap inspection commands
  const promptSource = mergeQuickPromptOptions(quickPrompts);
  const filteredPrompts = filterWhisperQuickPrompts(promptSource, query);
  const resolvedActiveOrder =
    activeOrderCode ||
    orders.find((o) => o.isSessionActiveOrder)?.orderCode ||
    orders[0]?.orderCode ||
    null;

  for (const prompt of filteredPrompts) {
    items.push({
      key: `whisper-prompt-${prompt.id}`,
      section: 'prompts',
      prompt,
      selection: {
        kind: 'quick_prompt',
        prompt: prompt.prompt,
        activeOrderCode: resolvedActiveOrder,
      },
    });
  }

  return items;
}

export interface WhisperMentionPopoverProps {
  open: boolean;
  query: string;
  items: readonly WhisperPopoverFlatItem[];
  highlightedIndex: number;
  loadingOrders: boolean;
  darkMode: boolean;
  onHighlightChange: (index: number) => void;
  onSelect: (item: WhisperPopoverFlatItem) => void;
  onClose: () => void;
}

export function WhisperMentionPopover({
  open,
  query,
  items,
  highlightedIndex,
  loadingOrders,
  darkMode,
  onHighlightChange,
  onSelect,
  onClose,
}: WhisperMentionPopoverProps) {
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  if (!open) {
    return null;
  }

  const aiItems = items
    .map((item, index) => ({ item, index }))
    .filter(
      (
        entry,
      ): entry is {
        item: Extract<WhisperPopoverFlatItem, { section: 'ai' }>;
        index: number;
      } => entry.item.section === 'ai',
    );
  const orderItems = items
    .map((item, index) => ({ item, index }))
    .filter(
      (
        entry,
      ): entry is {
        item: Extract<WhisperPopoverFlatItem, { section: 'orders' }>;
        index: number;
      } => entry.item.section === 'orders',
    );
  const promptItems = items
    .map((item, index) => ({ item, index }))
    .filter(
      (
        entry,
      ): entry is {
        item: Extract<WhisperPopoverFlatItem, { section: 'prompts' }>;
        index: number;
      } => entry.item.section === 'prompts',
    );

  const containerCls = darkMode
    ? 'border-amber-400/50 bg-[#17181C] text-[#F4F4F5] shadow-2xl'
    : 'border-amber-500/50 bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-xl';
  const headerCls = darkMode
    ? 'border-amber-400/25 bg-amber-950/50 text-amber-200'
    : 'border-amber-300/60 bg-amber-50/90 text-amber-950';
  const sectionHeaderCls = darkMode
    ? 'text-zinc-200/85'
    : 'text-[var(--adm-text-muted)]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const itemActiveCls = darkMode
    ? 'bg-amber-500/20 ring-1 ring-amber-400/50'
    : 'bg-amber-100/80 ring-1 ring-amber-500/45';
  const itemIdleCls = darkMode
    ? 'hover:bg-[#272930]'
    : 'hover:bg-[var(--adm-surface-subtle)]';

  return (
    <div
      role="listbox"
      aria-label="Gợi ý tham mưu nội bộ TryVibe AI và đơn hàng gần nhất"
      data-testid="whisper-mention-popover"
      className={`absolute right-0 bottom-full left-0 z-50 mb-2 overflow-hidden rounded-2xl border ${containerCls}`}
    >
      {/* Compact Header */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[10.5px] ${headerCls}`}
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <span aria-hidden="true">🔒</span>
          <span>Gợi ý tham mưu nội bộ · {WHISPER_AI_MENTION_HANDLE}</span>
          {query.trim() ? (
            <span className="rounded-full bg-black/10 px-1.5 py-0.5 font-mono text-[9.5px] dark:bg-white/10">
              Lọc: @{query.trim()}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 font-mono text-[9.5px] opacity-80">
          <span className="hidden sm:inline">↑↓ chọn · Enter/Tab chèn · Esc đóng</span>
          <button
            type="button"
            aria-label="Đóng menu gợi ý nội bộ"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
            className="rounded-full px-1.5 py-0.5 text-xs font-bold hover:bg-black/10 dark:hover:bg-white/10"
          >
            ×
          </button>
        </div>
      </div>

      {/* Scrollable 3-Section Body */}
      <div className="adm-sidebar-scroll max-h-72 space-y-2 overflow-y-auto p-2 text-xs">
        {items.length === 0 ? (
          <div className={`px-3 py-4 text-center text-[11px] ${mutedCls}`}>
            Không tìm thấy đơn hàng hoặc lệnh phù hợp với &ldquo;@{query}&rdquo;.
          </div>
        ) : (
          <>
            {/* Section 1: Internal AI Assistant */}
            {aiItems.length > 0 ? (
              <div data-testid="whisper-popover-section-ai" className="space-y-1">
                <p
                  className={`px-2 font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] ${sectionHeaderCls}`}
                >
                  1. Trợ lý nội bộ
                </p>
                {aiItems.map(({ item, index }) => {
                  const active = index === highlightedIndex;
                  return (
                    <button
                      key={item.key}
                      ref={active ? activeOptionRef : null}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid="whisper-popover-option-ai"
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => onHighlightChange(index)}
                      onClick={() => onSelect(item)}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        active ? itemActiveCls : itemIdleCls
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-[11px] text-amber-700 dark:text-amber-300">
                            ✦
                          </span>
                          <span className="font-semibold text-amber-800 dark:text-amber-200">
                            {WHISPER_AI_MENTION_HANDLE}
                          </span>
                        </div>
                        <p className={`mt-0.5 text-[10.5px] ${mutedCls}`}>
                          Hỏi tự do đơn hàng, tóm tắt hội thoại hoặc chính sách — khách hàng không thấy
                        </p>
                      </div>
                      <span className="shrink-0 whitespace-nowrap rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-amber-800 dark:text-amber-200">
                        NỘI BỘ
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Section 2: Recent Customer Orders */}
            <div data-testid="whisper-popover-section-orders" className="space-y-1">
              <div className="flex items-center justify-between gap-2 px-2">
                <p
                  className={`font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] ${sectionHeaderCls}`}
                >
                  2. Đơn hàng gần nhất của khách đang chat
                </p>
                {loadingOrders ? (
                  <span className={`font-mono text-[9.5px] ${mutedCls}`}>
                    Đang tải đơn...
                  </span>
                ) : (
                  <span className={`font-mono text-[9.5px] tabular-nums ${mutedCls}`}>
                    {orderItems.length} đơn
                  </span>
                )}
              </div>

              {loadingOrders && orderItems.length === 0 ? (
                <div className={`px-2.5 py-2 text-[11px] ${mutedCls}`}>
                  Đang tải danh sách đơn gần nhất của khách hàng...
                </div>
              ) : orderItems.length === 0 ? (
                <div className={`px-2.5 py-1.5 text-[11px] ${mutedCls}`}>
                  Chưa có đơn hàng khớp với khách đang chat.
                </div>
              ) : (
                orderItems.map(({ item, index }) => {
                  const active = index === highlightedIndex;
                  const { order } = item;
                  const eligibility = getWhisperReturnEligibilityBadgeMeta(
                    order.returnEligibleHint,
                  );
                  return (
                    <button
                      key={item.key}
                      ref={active ? activeOptionRef : null}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`whisper-popover-order-${order.orderCode}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => onHighlightChange(index)}
                      onClick={() => onSelect(item)}
                      className={`flex w-full flex-col gap-1 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                        active
                          ? `border-amber-500/60 ${itemActiveCls}`
                          : order.isSessionActiveOrder
                            ? darkMode
                              ? 'border-amber-400/35 bg-amber-950/25 hover:bg-amber-950/45'
                              : 'border-amber-400/50 bg-amber-50/55 hover:bg-amber-50'
                            : `border-transparent ${itemIdleCls}`
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="whitespace-nowrap font-mono text-[11px] font-bold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                            #{order.orderCode}
                          </span>
                          {order.isSessionActiveOrder ? (
                            <span className="whitespace-nowrap rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-amber-800 dark:text-amber-200">
                              Đơn phiên này
                            </span>
                          ) : null}
                          <span
                            className={`whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold ${getOrderStatusPillClasses(order.status, darkMode)}`}
                          >
                            {formatOrderStatusVi(order.status)}
                          </span>
                          <span
                            className={`whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold ${getEligibilityPillClasses(eligibility.tone, darkMode)}`}
                          >
                            {eligibility.label}
                          </span>
                        </div>
                        <span className="shrink-0 whitespace-nowrap font-mono text-[11px] font-bold tabular-nums">
                          {formatVnd(order.totalVnd)}
                        </span>
                      </div>

                      <div
                        className={`flex flex-wrap items-center justify-between gap-2 text-[10.5px] ${mutedCls}`}
                      >
                        <span
                          title={order.primaryItemName ?? undefined}
                          className="max-w-[240px] truncate"
                        >
                          {order.primaryItemName || 'Đơn hàng TryVibe Fashion Store'}
                          {order.itemCount > 1
                            ? ` (+${order.itemCount - 1} sp)`
                            : ''}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                          {order.receiptNumber ? (
                              <span className="whitespace-nowrap rounded border border-[var(--adm-border-strong)] px-1.5 py-0.5 text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                              {order.receiptNumber}
                            </span>
                          ) : null}
                          {order.daysSinceDelivery !== null ? (
                            <span className="whitespace-nowrap">
                              Giao {order.daysSinceDelivery} ngày trước
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Section 3: 1-Tap Quick Inspection Commands */}
            {promptItems.length > 0 ? (
              <div data-testid="whisper-popover-section-prompts" className="space-y-1">
                <p
                  className={`px-2 font-mono text-[9.5px] font-bold uppercase tracking-[0.12em] ${sectionHeaderCls}`}
                >
                  3. Câu lệnh kiểm tra 1 chạm
                </p>
                {promptItems.map(({ item, index }) => {
                  const active = index === highlightedIndex;
                  return (
                    <button
                      key={item.key}
                      ref={active ? activeOptionRef : null}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`whisper-popover-prompt-${item.prompt.id}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => onHighlightChange(index)}
                      onClick={() => onSelect(item)}
                      className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                        active ? itemActiveCls : itemIdleCls
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium leading-snug">
                          ⚡ {item.prompt.label}
                        </p>
                        <p
                          title={item.prompt.description}
                          className={`max-w-full truncate text-[10px] ${mutedCls}`}
                        >
                          {item.prompt.description}
                        </p>
                      </div>
                      <span className="shrink-0 whitespace-nowrap font-mono text-[9.5px] text-amber-700 dark:text-amber-300">
                        Chèn ↵
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
