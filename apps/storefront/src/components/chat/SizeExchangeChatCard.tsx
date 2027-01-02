'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  BRAND_IDENTITY,
  ChatSessionStatus,
  ExchangePolicy,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  YAME_EXCHANGE_WINDOW_DAYS,
  resolveYaMeItemPolicy,
  type QuickSizeExchangeSubmitResponse,
  type SizeExchangeAlternativeColor,
  type SizeExchangeAlternativeSize,
  type SizeExchangeCandidateCard,
  type SizeExchangeSelectableItem,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { normalizeMediaUrl } from '@/lib/media-url';
import { getCurrentReturnPath, type PendingServiceIntent } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  sanitizeCustomerFacingCopy,
  submitQuickSizeExchange,
  subscribeBackInStockFromChat,
  type SubmitQuickSizeExchangeInput,
  type SubmitQuickSizeExchangeResult,
  type SubscribeBackInStockFromChatInput,
  type SubscribeBackInStockFromChatResult,
} from './storefront-chat-api';

// ============================================================================
// Pure View-Model & Prompt Helpers (100% deterministic)
// ============================================================================

export interface SelectedExchangeTarget {
  skuId: string;
  skuCode: string | null;
  sizeCode: string;
  colorName: string | null;
  availableQty: number;
  priceDifferenceVnd: number;
  source: 'PRIMARY' | 'ALT_SIZE' | 'ALT_COLOR';
}

export interface SizeExchangeHumanSupportRequest {
  orderCode: string | null;
  productName: string | null;
  currentSize: string | null;
  targetSize: string | null;
  resolutionStatus: SizeExchangeResolutionStatus;
  note: string;
}

export function formatSizeExchangeDeliveryDateVi(
  iso: string | null | undefined,
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(parsed);
}

export function formatRemainingExchangeDaysPillVi(
  remainingReturnDays: number | null | undefined,
  exchangeWindowDays: number = YAME_EXCHANGE_WINDOW_DAYS,
  daysSinceDelivery?: number | null,
  resolutionStatus?: SizeExchangeResolutionStatus | null,
): { label: string; tone: 'ok' | 'urgent' | 'expired' } | null {
  const safeWindowDays =
    typeof exchangeWindowDays === 'number' &&
    Number.isFinite(exchangeWindowDays) &&
    exchangeWindowDays > 0
      ? Math.round(exchangeWindowDays)
      : YAME_EXCHANGE_WINDOW_DAYS;

  if (
    typeof daysSinceDelivery === 'number' &&
    Number.isFinite(daysSinceDelivery) &&
    Math.round(daysSinceDelivery) > safeWindowDays
  ) {
    const overdueDays = Math.round(daysSinceDelivery) - safeWindowDays;
    return {
      label: `Quá hạn ${overdueDays} ngày`,
      tone: 'expired',
    };
  }

  if (
    typeof remainingReturnDays === 'number' &&
    Number.isFinite(remainingReturnDays) &&
    Math.round(remainingReturnDays) < 0
  ) {
    return {
      label: `Quá hạn ${Math.abs(Math.round(remainingReturnDays))} ngày`,
      tone: 'expired',
    };
  }

  if (resolutionStatus === SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW) {
    return {
      label: 'Đã quá hạn đổi size',
      tone: 'expired',
    };
  }

  if (typeof remainingReturnDays === 'number' && Number.isFinite(remainingReturnDays)) {
    const rounded = Math.round(remainingReturnDays);
    if (rounded === 0) {
      return {
        label: 'Hạn cuối hôm nay',
        tone: 'urgent',
      };
    }
    return {
      label: `Còn ${rounded} ngày đổi size`,
      tone: rounded <= 2 ? 'urgent' : 'ok',
    };
  }

  if (typeof daysSinceDelivery === 'number' && Number.isFinite(daysSinceDelivery)) {
    const remaining = safeWindowDays - Math.round(daysSinceDelivery);
    if (remaining === 0) {
      return {
        label: 'Hạn cuối hôm nay',
        tone: 'urgent',
      };
    }
    return {
      label: `Còn ${remaining} ngày đổi size`,
      tone: remaining <= 2 ? 'urgent' : 'ok',
    };
  }

  return null;
}

export function formatSizeExchangePriceDiffVi(
  diffVnd: number | null | undefined,
): string | null {
  if (typeof diffVnd !== 'number' || !Number.isFinite(diffVnd) || diffVnd === 0) {
    return null;
  }
  const abs = Math.abs(Math.round(diffVnd));
  if (diffVnd > 0) {
    return `Chênh lệch +${FORMAT_VND(abs)}`;
  }
  return `Hoàn chênh lệch ${FORMAT_VND(abs)}`;
}

export function resolveSizeExchangeBoundaryLabelVi(
  card: Pick<
    SizeExchangeCandidateCard,
    'isFreeSize' | 'boundaryReached' | 'boundaryDirection' | 'currentSize'
  >,
): string {
  if (card.isFreeSize) {
    return 'Thiết kế Freesize (1 kích cỡ tiêu chuẩn)';
  }
  if (card.boundaryReached && card.boundaryDirection === 'MAX') {
    return card.currentSize
      ? `Size ${card.currentSize} là size lớn nhất`
      : 'Đã ở size lớn nhất';
  }
  if (card.boundaryReached && card.boundaryDirection === 'MIN') {
    return card.currentSize
      ? `Size ${card.currentSize} là size nhỏ nhất`
      : 'Đã ở size nhỏ nhất';
  }
  return 'Không có kích cỡ tiếp theo để đổi tự động';
}

export function buildItemSelectionChatPrompt(
  item: SizeExchangeSelectableItem,
  fitDirection?: SizeExchangeFitDirection | null,
): string {
  const colorPart = item.colorName?.trim() ? ` màu ${item.colorName.trim()}` : '';
  const directionHint =
    fitDirection === SizeExchangeFitDirection.LARGER
      ? ' vì mặc bị chật (muốn đổi lên size lớn hơn)'
      : fitDirection === SizeExchangeFitDirection.SMALLER
        ? ' vì mặc bị rộng (muốn đổi xuống size nhỏ hơn)'
        : '';
  return `Tôi muốn đổi size cho sản phẩm "${item.productName}"${colorPart} (đã mua Size ${item.currentSize}) trong đơn #${item.orderCode}${directionHint}.`;
}

export function buildSizeExchangeAuthPendingIntent(
  card: Pick<SizeExchangeCandidateCard, 'orderCode' | 'productName'>,
  targetSize: string,
  returnPath?: string,
): PendingServiceIntent {
  const orderSegment = card.orderCode ? ` đơn #${card.orderCode}` : '';
  const productSegment = card.productName ? ` "${card.productName}"` : '';
  return {
    type: 'OPEN_STYLIST_CHAT',
    initialPrompt: `Tôi muốn xác nhận đổi size sản phẩm${productSegment}${orderSegment} sang Size ${targetSize}.`,
    returnPath: returnPath?.trim() || getCurrentReturnPath(),
    createdAt: Date.now(),
  };
}

export function buildSizeExchangeHandoverRequest(
  card: SizeExchangeCandidateCard,
  customNote?: string,
): SizeExchangeHumanSupportRequest {
  const parts: string[] = [];
  if (card.productName) {
    parts.push(card.productName);
  }
  if (card.currentSize || card.targetSize) {
    parts.push(
      `Size ${card.currentSize ?? '?'} → ${card.targetSize ?? 'cần tư vấn'}`,
    );
  }
  if (card.resolutionStatus === SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK) {
    parts.push('size mong muốn tạm hết hàng');
  } else if (card.resolutionStatus === SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY) {
    parts.push(card.isFreeSize ? 'sản phẩm Freesize' : 'chạm biên bảng size');
  } else if (card.resolutionStatus === SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW) {
    parts.push('đơn ngoài thời hạn đổi size tiêu chuẩn');
  }

  const note =
    customNote?.trim() ||
    `Cần chuyên viên CSKH hỗ trợ đổi size${parts.length > 0 ? `: ${parts.join(' · ')}` : ''}.`;

  return {
    orderCode: card.orderCode ?? null,
    productName: card.productName ?? null,
    currentSize: card.currentSize ?? null,
    targetSize: card.targetSize ?? null,
    resolutionStatus: card.resolutionStatus,
    note,
  };
}

export type QuickSizeExchangeSubmitResponseWithDispatch =
  QuickSizeExchangeSubmitResponse & {
    autoDispatched?: boolean;
    assignedAgentId?: string | null;
    assignedAgentName?: string | null;
    sessionStatus?: ChatSessionStatus | null;
  };

export function resolveUnifiedRmaProgressStatusVi(params: {
  sessionStatus?: ChatSessionStatus | string | null;
  autoDispatched?: boolean | null;
}): {
  label: string;
  isAssigned: boolean;
} {
  const normalizedStatus =
    typeof params.sessionStatus === 'string'
      ? params.sessionStatus.trim().toUpperCase()
      : '';
  const isAssigned =
    params.autoDispatched === true ||
    normalizedStatus === ChatSessionStatus.AGENT_HANDLING;

  return {
    label: isAssigned
      ? 'Đã phân công chuyên viên CSKH xử lý đổi size'
      : 'Đang kết nối chuyên viên CSKH phụ trách',
    isAssigned,
  };
}

export function resolveInitialExchangeTarget(
  card: SizeExchangeCandidateCard,
): SelectedExchangeTarget | null {
  if (
    card.resolutionStatus === SizeExchangeResolutionStatus.READY_TO_EXCHANGE &&
    card.targetSkuId &&
    card.targetSize &&
    card.availableQty > 0
  ) {
    return {
      skuId: card.targetSkuId,
      skuCode: card.targetSkuCode ?? null,
      sizeCode: card.targetSize,
      colorName: card.colorName ?? null,
      availableQty: card.availableQty,
      priceDifferenceVnd: card.priceDifferenceVnd ?? 0,
      source: 'PRIMARY',
    };
  }
  return null;
}

// ============================================================================
// Crisp 1.5px-stroke Quiet Luxury Hairline SVG Icons
// ============================================================================

function IconExchange({ className = 'h-3.5 w-3.5' }: { className?: string }) {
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
      <path d="M16 3l4 4-4 4" />
      <path d="M20 7H4" />
      <path d="M8 21l-4-4 4-4" />
      <path d="M4 17h16" />
    </svg>
  );
}

function IconCheckCircle({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M8.5 12.2l2.4 2.4 4.8-5.1" />
    </svg>
  );
}

function IconBell({ className = 'h-3.5 w-3.5' }: { className?: string }) {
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
      <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 01-3.46 0" />
    </svg>
  );
}

function IconHeadset({ className = 'h-3.5 w-3.5' }: { className?: string }) {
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
      <path d="M3 14v-2a9 9 0 0118 0v2" />
      <path d="M21 15a2 2 0 01-2 2h-1a2 2 0 01-2-2v-3a2 2 0 012-2h3v5z" />
      <path d="M3 15a2 2 0 002 2h1a2 2 0 002-2v-3a2 2 0 00-2-2H3v5z" />
      <path d="M18 17v1a3 3 0 01-3 3h-2" />
    </svg>
  );
}

function IconArrowRight({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5 12h14" />
      <path d="M13 6l6 6-6 6" />
    </svg>
  );
}

// ============================================================================
// Component
// ============================================================================

export interface SizeExchangeChatCardProps {
  card: SizeExchangeCandidateCard;
  sessionId?: string | null;
  sessionStatus?: ChatSessionStatus | null;
  assignedAgentName?: string | null;
  isAuthenticated: boolean;
  disabled?: boolean;
  requireAuthForService?: <T = void>(
    intent: PendingServiceIntent,
    callbackIfAuthenticated?: () => T,
  ) => T | false;
  onSelectItem?: (
    item: SizeExchangeSelectableItem,
    fitDirection?: SizeExchangeFitDirection | null,
  ) => void;
  onSubmitSuccess?: (
    result: QuickSizeExchangeSubmitResponseWithDispatch,
  ) => void;
  onRequestHumanSupport?: (request: SizeExchangeHumanSupportRequest) => void;
  onCloseDrawer?: () => void;
  submitHandler?: (
    payload: SubmitQuickSizeExchangeInput,
  ) => Promise<SubmitQuickSizeExchangeResult>;
  backInStockHandler?: (
    payload: SubscribeBackInStockFromChatInput,
  ) => Promise<SubscribeBackInStockFromChatResult>;
}

export function SizeExchangeChatCard({
  card,
  sessionId,
  sessionStatus = null,
  isAuthenticated,
  disabled = false,
  requireAuthForService,
  onSelectItem,
  onSubmitSuccess,
  onRequestHumanSupport,
  onCloseDrawer,
  submitHandler = submitQuickSizeExchange,
  backInStockHandler = subscribeBackInStockFromChat,
}: SizeExchangeChatCardProps) {
  const [selectedTarget, setSelectedTarget] =
    useState<SelectedExchangeTarget | null>(() =>
      resolveInitialExchangeTarget(card),
    );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{
    message: string;
    isConflict: boolean;
  } | null>(null);
  const [submittedResult, setSubmittedResult] =
    useState<QuickSizeExchangeSubmitResponseWithDispatch | null>(() => {
      if (card.submittedRmaCode && card.orderCode && card.targetSize) {
        return {
          rmaId: card.submittedRmaCode,
          rmaCode: card.submittedRmaCode,
          rmaType: 'SIZE_EXCHANGE',
          status: card.submittedRmaStatus ?? 'REQUESTED',
          orderCode: card.orderCode,
          fromSize: card.currentSize ?? '',
          targetSize: card.targetSize,
          targetSkuId: card.targetSkuId ?? '',
          createdAt: '',
          detailHref: `/don-hang/${encodeURIComponent(card.orderCode)}`,
          summaryVi: card.policySummaryVi || 'Đã tạo yêu cầu đổi size.',
        };
      }
      return null;
    });

  // Back-in-Stock subscription states (State 3)
  const [bisSubmitting, setBisSubmitting] = useState(false);
  const [bisSubscribedMessage, setBisSubscribedMessage] = useState<string | null>(
    null,
  );
  const [bisError, setBisError] = useState<string | null>(null);
  const [bisGuestEmailOpen, setBisGuestEmailOpen] = useState(false);
  const [bisGuestEmail, setBisGuestEmail] = useState('');

  // Keep selectedTarget synchronized when card prop updates (e.g. session reload)
  useEffect(() => {
    if (card.submittedRmaCode && card.orderCode && card.targetSize) {
      setSubmittedResult((prev) =>
        prev
          ? prev
          : {
              rmaId: card.submittedRmaCode!,
              rmaCode: card.submittedRmaCode!,
              rmaType: 'SIZE_EXCHANGE',
              status: card.submittedRmaStatus ?? 'REQUESTED',
              orderCode: card.orderCode!,
              fromSize: card.currentSize ?? '',
              targetSize: card.targetSize!,
              targetSkuId: card.targetSkuId ?? '',
              createdAt: '',
              detailHref: `/don-hang/${encodeURIComponent(card.orderCode!)}`,
              summaryVi: card.policySummaryVi || 'Đã tạo yêu cầu đổi size.',
            },
      );
    }
  }, [
    card.currentSize,
    card.orderCode,
    card.policySummaryVi,
    card.submittedRmaCode,
    card.submittedRmaStatus,
    card.targetSize,
    card.targetSkuId,
  ]);

  const selectableItems = useMemo(
    () => card.selectableItems ?? [],
    [card.selectableItems],
  );
  const selectableItemsPag = usePagination(selectableItems, {
    initialPageSize: 10,
    resetDeps: [card.orderCode, selectableItems.length],
  });

  const remainingDaysPill = useMemo(
    () =>
      formatRemainingExchangeDaysPillVi(
        card.remainingReturnDays,
        card.exchangeWindowDays,
        card.daysSinceDelivery,
        card.resolutionStatus,
      ),
    [
      card.remainingReturnDays,
      card.exchangeWindowDays,
      card.daysSinceDelivery,
      card.resolutionStatus,
    ],
  );

  // Merge primary target size with alternativeSizesInStock so user can toggle freely
  const availableSizeChoices = useMemo<SizeExchangeAlternativeSize[]>(() => {
    const out: SizeExchangeAlternativeSize[] = [];
    const seen = new Set<string>();
    if (
      card.resolutionStatus === SizeExchangeResolutionStatus.READY_TO_EXCHANGE &&
      card.targetSkuId &&
      card.targetSize &&
      card.availableQty > 0
    ) {
      seen.add(card.targetSkuId);
      out.push({
        skuId: card.targetSkuId,
        skuCode: card.targetSkuCode ?? card.targetSkuId,
        sizeCode: card.targetSize,
        availableQty: card.availableQty,
        priceDifferenceVnd: card.priceDifferenceVnd ?? 0,
        isRecommended: true,
      });
    }
    for (const alt of card.alternativeSizesInStock ?? []) {
      if (!alt.skuId || seen.has(alt.skuId) || alt.availableQty <= 0) continue;
      seen.add(alt.skuId);
      out.push(alt);
    }
    return out;
  }, [
    card.alternativeSizesInStock,
    card.availableQty,
    card.priceDifferenceVnd,
    card.resolutionStatus,
    card.targetSize,
    card.targetSkuCode,
    card.targetSkuId,
  ]);

  const alternativeColors = useMemo(
    () => (card.alternativeColorsInStock ?? []).filter((c) => c.availableQty > 0),
    [card.alternativeColorsInStock],
  );

  const safePolicySummary = sanitizeCustomerFacingCopy(
    card.policySummaryVi,
    '',
  );

  const isHygieneNonExchangeable = useMemo(
    () =>
      resolveYaMeItemPolicy(card.productName ?? '', 0).exchangePolicy ===
      ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
    [card.productName],
  );

  const executeQuickSubmit = async (target: SelectedExchangeTarget) => {
    if (
      !card.orderCode ||
      !card.orderItemId ||
      submitting ||
      disabled ||
      isHygieneNonExchangeable
    ) {
      if (isHygieneNonExchangeable) {
        setSubmitError({
          message:
            'Sản phẩm thuộc nhóm Nước hoa, Đồ lót Boxer hoặc Tất/Vớ — không áp dụng đổi trả vì lý do vệ sinh cá nhân.',
          isConflict: false,
        });
      }
      return;
    }

    const runSubmit = async () => {
      setSubmitting(true);
      setSubmitError(null);
      const res = await submitHandler({
        orderCode: card.orderCode!,
        orderItemId: card.orderItemId!,
        targetSkuId: target.skuId,
        targetSize: target.sizeCode,
        qty: 1,
        ...(card.fitDirection ? { fitDirection: card.fitDirection } : {}),
        ...(target.source === 'ALT_COLOR' && target.colorName
          ? {
              reasonNote: `Đổi sang màu ${target.colorName} · Size ${target.sizeCode}`,
            }
          : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      setSubmitting(false);

      if (res.ok && res.data) {
        setSubmittedResult(res.data);
        setSubmitError(null);
        onSubmitSuccess?.(res.data);
        return;
      }

      if (res.authRequired) {
        const intent = buildSizeExchangeAuthPendingIntent(
          card,
          target.sizeCode,
        );
        requireAuthForService?.(intent);
        setSubmitError({
          message:
            res.friendlyErrorVi ||
            `Vui lòng đăng nhập tài khoản ${BRAND_IDENTITY.fullName} để gửi yêu cầu đổi size.`,
          isConflict: false,
        });
        return;
      }

      setSubmitError({
        message:
          res.friendlyErrorVi ||
          'Chưa thể tạo yêu cầu đổi size lúc này. Quý khách vui lòng thử lại.',
        isConflict: res.conflict,
      });
    };

    if (!isAuthenticated && requireAuthForService) {
      const intent = buildSizeExchangeAuthPendingIntent(card, target.sizeCode);
      const allowed = requireAuthForService(intent, () => {
        void runSubmit();
      });
      if (allowed === false) {
        return;
      }
      return;
    }

    await runSubmit();
  };

  const handleSelectSizeChip = (choice: SizeExchangeAlternativeSize) => {
    setSubmitError(null);
    setSelectedTarget({
      skuId: choice.skuId,
      skuCode: choice.skuCode,
      sizeCode: choice.sizeCode,
      colorName: card.colorName ?? null,
      availableQty: choice.availableQty,
      priceDifferenceVnd: choice.priceDifferenceVnd ?? 0,
      source:
        choice.skuId === card.targetSkuId &&
        card.resolutionStatus === SizeExchangeResolutionStatus.READY_TO_EXCHANGE
          ? 'PRIMARY'
          : 'ALT_SIZE',
    });
  };

  const handleSelectAltColorChip = (alt: SizeExchangeAlternativeColor) => {
    setSubmitError(null);
    setSelectedTarget({
      skuId: alt.skuId,
      skuCode: alt.skuCode,
      sizeCode: alt.sizeCode,
      colorName: alt.colorName,
      availableQty: alt.availableQty,
      priceDifferenceVnd: alt.priceDifferenceVnd ?? 0,
      source: 'ALT_COLOR',
    });
  };

  const handleSubscribeBackInStock = async (explicitEmail?: string) => {
    const skuId = card.targetSkuId || card.currentSkuId;
    if (!skuId || bisSubmitting || disabled) return;

    if (!isAuthenticated && !explicitEmail?.trim()) {
      setBisGuestEmailOpen(true);
      setBisError(null);
      return;
    }

    setBisSubmitting(true);
    setBisError(null);
    const res = await backInStockHandler({
      skuId,
      productId: card.productId,
      skuCode: card.targetSkuCode ?? card.currentSkuCode,
      sizeCode: card.targetSize ?? card.currentSize,
      email: explicitEmail?.trim() || undefined,
      sourceChannel: 'CHATBOT_SIZE_EXCHANGE',
    });
    setBisSubmitting(false);

    if (res.ok) {
      setBisSubscribedMessage(res.friendlyMessageVi);
      setBisGuestEmailOpen(false);
      setBisError(null);
      return;
    }

    if (res.needsEmail) {
      setBisGuestEmailOpen(true);
    }
    setBisError(res.friendlyMessageVi);
  };

  const handleSubmitGuestBisEmail = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = bisGuestEmail.trim();
    if (!cleaned || !cleaned.includes('@')) {
      setBisError(
        'Vui lòng nhập địa chỉ email hợp lệ để nhận thông báo khi về hàng.',
      );
      return;
    }
    await handleSubscribeBackInStock(cleaned);
  };

  const handleRequestSupport = () => {
    if (disabled) return;
    onRequestHumanSupport?.(buildSizeExchangeHandoverRequest(card));
  };

  // ==========================================================================
  // RENDER A: Unified Quiet-Luxury RMA + CSKH Progress Card (State 3 / Active RMA)
  // ==========================================================================
  const unifiedRmaProgress = useMemo(() => {
    if (submittedResult) {
      const cleanOrderCode = submittedResult.orderCode.replace(/^#+/, '').trim();
      const cleanRmaCode = submittedResult.rmaCode.replace(/^#+/, '').trim();
      return {
        rmaCode: cleanRmaCode,
        orderCode: cleanOrderCode,
        fromSize: submittedResult.fromSize || card.currentSize || '',
        targetSize: submittedResult.targetSize || card.targetSize || '',
        detailHref: submittedResult.detailHref?.startsWith('/')
          ? submittedResult.detailHref
          : `/don-hang/${encodeURIComponent(cleanOrderCode)}`,
        autoDispatched: submittedResult.autoDispatched ?? null,
        effectiveSessionStatus:
          submittedResult.sessionStatus ?? sessionStatus ?? null,
      };
    }

    const activeTicketCode = (
      card.submittedRmaCode ??
      (card.resolutionStatus ===
      SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
        ? card.existingRmaCode
        : null) ??
      ''
    )
      .replace(/^#+/, '')
      .trim();
    const cleanOrderCode = (card.orderCode ?? '').replace(/^#+/, '').trim();

    if (activeTicketCode && cleanOrderCode) {
      return {
        rmaCode: activeTicketCode,
        orderCode: cleanOrderCode,
        fromSize: card.currentSize ?? '',
        targetSize: card.targetSize ?? '',
        detailHref: `/don-hang/${encodeURIComponent(cleanOrderCode)}`,
        autoDispatched: null,
        effectiveSessionStatus: sessionStatus ?? null,
      };
    }

    return null;
  }, [
    card.currentSize,
    card.existingRmaCode,
    card.orderCode,
    card.resolutionStatus,
    card.submittedRmaCode,
    card.targetSize,
    sessionStatus,
    submittedResult,
  ]);

  if (unifiedRmaProgress) {
    const dispatchMeta = resolveUnifiedRmaProgressStatusVi({
      sessionStatus: unifiedRmaProgress.effectiveSessionStatus,
      autoDispatched: unifiedRmaProgress.autoDispatched,
    });

    return (
      <div
        data-testid="storefront-chat-unified-rma-progress-card"
        className="w-full max-w-[360px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_6px_20px_-10px_rgba(17,17,17,0.14)]"
      >
        {/* CSKH Auto-Dispatch Status Pill */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span
            data-testid="size-exchange-cskh-dispatch-pill"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap ${
              dispatchMeta.isAssigned
                ? 'border-[#15803D]/30 bg-emerald-50 text-[#15803D]'
                : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]'
            }`}
          >
            {dispatchMeta.isAssigned ? (
              <IconCheckCircle className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <IconHeadset className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{dispatchMeta.label}</span>
          </span>
        </div>

        {/* Ticket & Order Metadata Row */}
        <div className="mt-2.5 flex items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5">
          <div className="h-12 w-10 shrink-0 overflow-hidden rounded-lg bg-[#E5E5E3]">
            {normalizeMediaUrl(card.productImageUrl) ? (
              <img
                src={normalizeMediaUrl(card.productImageUrl)!}
                alt={card.productName ?? 'Sản phẩm đổi size'}
                loading="lazy"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-[11px] font-semibold text-[#666660]">
                T&amp;V
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            {card.productName ? (
              <p
                title={card.productName}
                className="line-clamp-1 text-[12px] font-semibold text-[#111111]"
              >
                {card.productName}
              </p>
            ) : null}
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]">
              <span
                data-testid="size-exchange-submitted-rma-code"
                className="rounded-md border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] font-bold whitespace-nowrap tabular-nums text-[#111111]"
              >
                Mã phiếu: #{unifiedRmaProgress.rmaCode}
              </span>
              <span className="font-mono font-semibold whitespace-nowrap tabular-nums text-[#666660]">
                Đơn #{unifiedRmaProgress.orderCode}
              </span>
              {unifiedRmaProgress.targetSize ? (
                <span className="rounded-full bg-[#111111] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
                  Size {unifiedRmaProgress.fromSize || '—'} → Size{' '}
                  {unifiedRmaProgress.targetSize}
                </span>
              ) : unifiedRmaProgress.fromSize ? (
                <span className="rounded-full bg-[#E5E5E3] px-2 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap tabular-nums text-[#111111]">
                  Size {unifiedRmaProgress.fromSize}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {/* Concise Garment Tags & Care Reminder */}
        <p className="mt-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-2 text-[11px] leading-relaxed text-[#666660]">
          Quý khách vui lòng <strong className="text-[#111111]">giữ nguyên tem mác, chưa qua giặt ủi</strong>{' '}
          và đóng gói cẩn thận để bộ phận giao nhận {BRAND_IDENTITY.fullName}{' '}
          hỗ trợ đổi size nhanh nhất.
        </p>

        {/* Single Clean Subtle Order Detail Link (Zero Duplicate Escalate Button) */}
        <div className="mt-2.5 flex justify-end">
          <Link
            href={unifiedRmaProgress.detailHref}
            data-testid="size-exchange-order-detail-link"
            onClick={() => onCloseDrawer?.()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-[#111111] bg-[#FFFFFF] px-3.5 py-2 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
          >
            <span>Xem tiến độ tại Chi tiết đơn hàng →</span>
          </Link>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // RENDER B: State 1 — NEEDS_ITEM_SELECTION
  // ==========================================================================
  if (card.resolutionStatus === SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION) {
    return (
      <div
        data-testid="size-exchange-card-select-item"
        className="w-full max-w-[360px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_6px_20px_-10px_rgba(17,17,17,0.14)]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold tracking-[0.12em] uppercase text-[#111111]">
            <IconExchange className="h-3.5 w-3.5 shrink-0" />
            <span>Chọn sản phẩm cần đổi size</span>
          </span>
          <span className="rounded-full bg-[#F6F6F5] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#666660]">
            {selectableItems.length} sản phẩm
          </span>
        </div>

        {safePolicySummary ? (
          <p className="mt-1.5 text-[11.5px] leading-snug text-[#666660]">
            {safePolicySummary}
          </p>
        ) : null}

        <div className="mt-2.5 space-y-2">
          {selectableItemsPag.pageItems.map((item) => {
            const deliveredText = formatSizeExchangeDeliveryDateVi(
              item.deliveredAt,
            );
            const itemRemainingPill = formatRemainingExchangeDaysPillVi(
              item.remainingReturnDays,
              card.exchangeWindowDays,
              item.daysSinceDelivery,
            );

            return (
              <button
                key={`${item.orderCode}-${item.orderItemId}`}
                type="button"
                data-testid={`size-exchange-selectable-item-${item.orderItemId}`}
                disabled={disabled}
                onClick={() => onSelectItem?.(item, card.fitDirection)}
                className="group flex w-full cursor-pointer items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5 text-left transition-all hover:border-[#111111] hover:bg-[#F6F6F5] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
              >
                <div className="h-14 w-11 shrink-0 overflow-hidden rounded-lg bg-[#F6F6F5]">
                  {normalizeMediaUrl(item.productImageUrl) ? (
                    <img
                      src={normalizeMediaUrl(item.productImageUrl)!}
                      alt={item.productName}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[11px] font-semibold text-[#666660]">
                      T&amp;V
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <p
                    title={item.productName}
                    className="line-clamp-1 text-[12px] font-semibold text-[#111111]"
                  >
                    {item.productName}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px]">
                    {item.colorName ? (
                      <span
                        title={item.colorName}
                        className="max-w-[110px] truncate rounded-full bg-[#F6F6F5] px-2 py-0.5 text-[#666660]"
                      >
                        {item.colorName}
                      </span>
                    ) : null}
                    <span className="rounded-full bg-[#111111] px-2 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap tabular-nums text-[#FFFFFF]">
                      Đã mua: Size {item.currentSize}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[#666660]">
                    <span className="font-mono font-semibold whitespace-nowrap tabular-nums">
                      #{item.orderCode}
                    </span>
                    {deliveredText ? (
                      <span className="whitespace-nowrap tabular-nums">
                        Giao {deliveredText}
                      </span>
                    ) : null}
                    {itemRemainingPill ? (
                      <span
                        className={`whitespace-nowrap font-medium tabular-nums ${
                          itemRemainingPill.tone === 'expired'
                            ? 'text-[#C81E1E]'
                            : itemRemainingPill.tone === 'urgent'
                              ? 'text-amber-700'
                              : 'text-[#15803D]'
                        }`}
                      >
                        · {itemRemainingPill.label}
                      </span>
                    ) : null}
                  </div>
                </div>

                <span
                  aria-hidden="true"
                  className="shrink-0 text-[#666660] transition-transform group-hover:translate-x-0.5 group-hover:text-[#111111]"
                >
                  <IconArrowRight className="h-3.5 w-3.5" />
                </span>
              </button>
            );
          })}
        </div>

        {selectableItemsPag.totalItems > selectableItemsPag.pageSize ? (
          <div className="mt-2.5 overflow-hidden rounded-xl border border-[#E5E5E3] bg-[#FFFFFF]">
            <PaginationBar
              page={selectableItemsPag.page}
              totalPages={selectableItemsPag.totalPages}
              pageSize={selectableItemsPag.pageSize}
              totalItems={selectableItemsPag.totalItems}
              onPageChange={selectableItemsPag.setPage}
              onPageSizeChange={selectableItemsPag.setPageSize}
              pageSizeOptions={[5, 10, 20]}
              itemLabel="sản phẩm"
              compact
            />
          </div>
        ) : null}
      </div>
    );
  }

  // ==========================================================================
  // RENDER C: Read-Only Status Cards (OUT_OF_EXCHANGE_WINDOW, ALREADY_HAS_ACTIVE_RMA,
  //           ORDER_NOT_DELIVERED, NO_DELIVERED_ORDERS)
  // ==========================================================================
  if (
    card.resolutionStatus === SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW ||
    card.resolutionStatus === SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA ||
    card.resolutionStatus === SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED ||
    card.resolutionStatus === SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS
  ) {
    const statusMeta =
      card.resolutionStatus === SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
        ? {
            badge: 'Đã có yêu cầu đổi/trả đang xử lý',
            badgeCls: 'bg-[#F6F6F5] text-[#111111] border-[#E5E5E3]',
            defaultSummary:
              'Sản phẩm trong đơn hàng này đã có yêu cầu đổi/trả trước đó. Quý khách có thể theo dõi trực tiếp tại mục Chi tiết đơn hàng.',
          }
        : card.resolutionStatus === SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW
          ? {
              badge: 'Đã quá thời hạn đổi size',
              badgeCls: 'bg-[#FEF2F2] text-[#C81E1E] border-[#C81E1E]/30',
              defaultSummary: `Đơn hàng đã vượt quá thời hạn đổi size tiêu chuẩn ${card.exchangeWindowDays} ngày kể từ khi nhận hàng.`,
            }
          : card.resolutionStatus === SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED
            ? {
                badge: 'Đơn hàng chưa giao hoàn tất',
                badgeCls: 'bg-amber-50 text-amber-800 border-amber-300',
                defaultSummary:
                  'Yêu cầu đổi size chỉ áp dụng sau khi đơn hàng được giao thành công. Quý khách có thể theo dõi trạng thái vận chuyển tại Chi tiết đơn hàng.',
              }
            : {
                badge: 'Chưa có đơn hàng đã giao',
                badgeCls: 'bg-[#F6F6F5] text-[#666660] border-[#E5E5E3]',
                defaultSummary:
                  'Hiện chưa ghi nhận đơn hàng đã giao thành công nào thuộc tài khoản để thực hiện đổi size tự động.',
              };

    const orderDetailHref = card.orderCode
      ? `/don-hang/${encodeURIComponent(card.orderCode)}`
      : null;

    return (
      <div
        data-testid={`size-exchange-card-${card.resolutionStatus.toLowerCase()}`}
        className="w-full max-w-[360px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_6px_20px_-10px_rgba(17,17,17,0.12)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap ${statusMeta.badgeCls}`}
          >
            {statusMeta.badge}
          </span>
          {card.orderCode ? (
            <span className="font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums text-[#666660]">
              #{card.orderCode}
            </span>
          ) : null}
        </div>

        {card.productName || card.existingRmaCode ? (
          <div className="mt-2.5 flex items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5">
            {card.productName ? (
              <div className="h-12 w-10 shrink-0 overflow-hidden rounded-lg bg-[#E5E5E3]">
                {normalizeMediaUrl(card.productImageUrl) ? (
                  <img
                    src={normalizeMediaUrl(card.productImageUrl)!}
                    alt={card.productName}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center text-[11px] font-semibold text-[#666660]">
                    T&amp;V
                  </div>
                )}
              </div>
            ) : null}
            <div className="min-w-0 flex-1">
              {card.productName ? (
                <p
                  title={card.productName}
                  className="line-clamp-1 text-[12px] font-semibold text-[#111111]"
                >
                  {card.productName}
                </p>
              ) : null}
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                {card.currentSize ? (
                  <span className="rounded-full bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap tabular-nums text-[#111111]">
                    Size {card.currentSize}
                  </span>
                ) : null}
                {card.existingRmaCode ? (
                  <span
                    data-testid="size-exchange-existing-rma-code"
                    className="rounded-md border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] font-bold whitespace-nowrap tabular-nums text-[#111111]"
                  >
                    {card.existingRmaCode}
                  </span>
                ) : null}
                {card.daysSinceDelivery != null &&
                card.resolutionStatus ===
                  SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW ? (
                  <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-[#C81E1E]">
                    Đã giao {card.daysSinceDelivery} / {card.exchangeWindowDays}{' '}
                    ngày
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        <p className="mt-2 text-[11.5px] leading-relaxed text-[#666660]">
          {safePolicySummary || statusMeta.defaultSummary}
        </p>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {orderDetailHref ? (
            <Link
              href={orderDetailHref}
              data-testid="size-exchange-readonly-order-link"
              onClick={() => onCloseDrawer?.()}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[#111111] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
            >
              <span>Xem tiến độ tại Chi tiết đơn hàng</span>
              <IconArrowRight className="h-3.5 w-3.5 shrink-0" />
            </Link>
          ) : null}
          {card.resolutionStatus ===
            SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW &&
          onRequestHumanSupport ? (
            <button
              type="button"
              data-testid="size-exchange-handover-btn"
              disabled={disabled}
              onClick={handleRequestSupport}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
            >
              <IconHeadset className="h-3.5 w-3.5 shrink-0" />
              <span>Nhờ chuyên viên CSKH hỗ trợ</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // ==========================================================================
  // RENDER D: State 2 (READY_TO_EXCHANGE) & State 3 (TARGET_SIZE_OUT_OF_STOCK / FREESIZE_OR_BOUNDARY)
  // ==========================================================================
  const isReadyState =
    card.resolutionStatus === SizeExchangeResolutionStatus.READY_TO_EXCHANGE;
  const isOutOfStockState =
    card.resolutionStatus ===
    SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK;
  const isFreesizeOrBoundary =
    card.resolutionStatus === SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY;

  const activeTarget = selectedTarget;
  const priceDiffText = formatSizeExchangePriceDiffVi(
    activeTarget?.priceDifferenceVnd ?? card.priceDifferenceVnd,
  );
  const canSubmitActiveTarget = Boolean(
    activeTarget &&
      activeTarget.skuId &&
      activeTarget.availableQty > 0 &&
      card.orderCode &&
      card.orderItemId,
  );

  const submitButtonLabel = activeTarget
    ? activeTarget.source === 'ALT_COLOR' && activeTarget.colorName
      ? `⇄ Gửi yêu cầu đổi sang ${activeTarget.colorName} · Size ${activeTarget.sizeCode}`
      : `⇄ Gửi yêu cầu đổi sang Size ${activeTarget.sizeCode}`
    : '⇄ Gửi yêu cầu đổi size';

  const canSubscribeBackInStock = Boolean(
    isOutOfStockState && (card.targetSkuId || card.currentSkuId),
  );

  return (
    <div
      data-testid={
        isReadyState
          ? 'size-exchange-card-ready'
          : isOutOfStockState
            ? 'size-exchange-card-oos'
            : 'size-exchange-card-boundary'
      }
      className="w-full max-w-[360px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_6px_20px_-10px_rgba(17,17,17,0.14)]"
    >
      {/* Top Status + Remaining Days Pill */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {isReadyState ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-[#15803D]">
            <IconExchange className="h-3 w-3 shrink-0" />
            <span>Sẵn sàng đổi size</span>
          </span>
        ) : isOutOfStockState ? (
          <span
            data-testid="size-exchange-oos-badge"
            className="inline-flex items-center rounded-full border border-[#C81E1E]/30 bg-[#FEF2F2] px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-[#C81E1E]"
          >
            Tạm hết hàng{card.targetSize ? ` Size ${card.targetSize}` : ''}
          </span>
        ) : (
          <span
            data-testid="size-exchange-boundary-badge"
            className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-amber-800"
          >
            {resolveSizeExchangeBoundaryLabelVi(card)}
          </span>
        )}

        {remainingDaysPill ? (
          <span
            data-testid="size-exchange-remaining-days-pill"
            className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums ${
              remainingDaysPill.tone === 'expired'
                ? 'bg-[#FEF2F2] text-[#C81E1E]'
                : remainingDaysPill.tone === 'urgent'
                  ? 'bg-amber-50 text-amber-800'
                  : 'bg-[#F6F6F5] text-[#666660]'
            }`}
          >
            {remainingDaysPill.label}
          </span>
        ) : null}
      </div>

      {/* Product Summary Block */}
      <div className="mt-2.5 flex items-start gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5">
        <div className="h-14 w-11 shrink-0 overflow-hidden rounded-lg bg-[#E5E5E3]">
          {normalizeMediaUrl(card.productImageUrl) ? (
            <img
              src={normalizeMediaUrl(card.productImageUrl)!}
              alt={card.productName ?? 'Sản phẩm đổi size'}
              loading="lazy"
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[11px] font-semibold text-[#666660]">
              T&amp;V
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          {card.productName ? (
            <p
              title={card.productName}
              className="line-clamp-2 text-[12px] font-semibold leading-snug text-[#111111]"
            >
              {card.productName}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#666660]">
            {card.orderCode ? (
              <span className="font-mono font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                #{card.orderCode}
              </span>
            ) : null}
            {card.colorName ? (
              <span
                title={card.colorName}
                className="max-w-[130px] truncate rounded-full bg-[#FFFFFF] px-2 py-0.5 text-[10px] text-[#666660]"
              >
                Màu {card.colorName}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {/* Visual Size Transition Badge */}
      <div className="mt-2.5">
        {isReadyState && activeTarget ? (
          <div
            data-testid="size-exchange-transition-badge"
            className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[#15803D]/25 bg-emerald-50 px-2.5 py-2 text-[11px] text-[#15803D]"
          >
            <span className="font-semibold whitespace-nowrap tabular-nums">
              Size hiện tại: {card.currentSize ?? '—'} → Size đề xuất:{' '}
              {activeTarget.sizeCode} (Còn hàng)
            </span>
            <span className="rounded-full bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#15803D]">
              Còn {activeTarget.availableQty} sp
            </span>
          </div>
        ) : (
          <div className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-2 text-[11px] text-[#111111]">
            <div className="flex flex-wrap items-center gap-1.5 font-medium">
              <span className="whitespace-nowrap tabular-nums">
                Size hiện tại: <strong>{card.currentSize ?? '—'}</strong>
              </span>
              {card.targetSize ? (
                <>
                  <span>→</span>
                  <span className="whitespace-nowrap tabular-nums text-[#C81E1E]">
                    Size {card.targetSize} (Tạm hết hàng)
                  </span>
                </>
              ) : null}
            </div>
            {safePolicySummary ? (
              <p className="mt-1 text-[11px] leading-snug text-[#666660]">
                {safePolicySummary}
              </p>
            ) : null}
          </div>
        )}
        {priceDiffText ? (
          <p className="mt-1 text-[10.5px] font-medium whitespace-nowrap tabular-nums text-[#111111]">
            {priceDiffText}
          </p>
        ) : null}
      </div>

      {/* Optional Size Chips (allow customer to pick +2 sizes or another in-stock size) */}
      {availableSizeChoices.length > 1 ||
      (!isReadyState && availableSizeChoices.length > 0) ? (
        <div className="mt-2.5">
          <p className="text-[10px] font-semibold tracking-[0.06em] uppercase text-[#666660]">
            {isReadyState
              ? 'Chọn size khác còn hàng (nếu muốn tăng/giảm thêm):'
              : 'Size khác cùng màu đang còn hàng:'}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {availableSizeChoices.map((choice) => {
              const isSelected = activeTarget?.skuId === choice.skuId;
              return (
                <button
                  key={choice.skuId}
                  type="button"
                  data-testid={`size-exchange-size-chip-${choice.sizeCode}`}
                  disabled={disabled || submitting}
                  onClick={() => handleSelectSizeChip(choice)}
                  className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap tabular-nums transition-colors disabled:opacity-50 ${
                    isSelected
                      ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                      : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#F6F6F5]'
                  }`}
                >
                  <span>Size {choice.sizeCode}</span>
                  <span className="text-[10px] opacity-80">
                    ({choice.availableQty})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* State 3: Alternative In-Stock Colors */}
      {alternativeColors.length > 0 ? (
        <div className="mt-2.5">
          <p className="text-[10px] font-semibold tracking-[0.06em] uppercase text-[#666660]">
            Màu khác còn hàng để đổi ngay:
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {alternativeColors.map((alt) => {
              const isSelected = activeTarget?.skuId === alt.skuId;
              return (
                <button
                  key={alt.skuId}
                  type="button"
                  data-testid={`size-exchange-alt-color-${alt.skuId}`}
                  disabled={disabled || submitting}
                  onClick={() => handleSelectAltColorChip(alt)}
                  className={`inline-flex max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap tabular-nums transition-colors disabled:opacity-50 ${
                    isSelected
                      ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                      : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#F6F6F5]'
                  }`}
                >
                  {alt.colorHex ? (
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/20"
                      style={{ backgroundColor: alt.colorHex }}
                    />
                  ) : null}
                  <span className="max-w-[160px] truncate">
                    Đổi sang Màu {alt.colorName} · Size {alt.sizeCode}
                  </span>
                  <span className="text-[10px] opacity-80">
                    ({alt.availableQty})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Inline Submit Error (including 409 Conflict graceful message) */}
      {submitError ? (
        <div
          data-testid="size-exchange-submit-error"
          className={`mt-2.5 rounded-xl border px-2.5 py-2 text-[11px] leading-snug ${
            submitError.isConflict
              ? 'border-amber-400 bg-amber-50 text-amber-900'
              : 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]'
          }`}
        >
          <p>{submitError.message}</p>
          {submitError.isConflict && card.orderCode ? (
            <Link
              href={`/don-hang/${encodeURIComponent(card.orderCode)}`}
              onClick={() => onCloseDrawer?.()}
              className="mt-1.5 inline-flex items-center gap-1 font-semibold text-[#111111] underline underline-offset-2"
            >
              <span>Kiểm tra tại Chi tiết đơn hàng</span>
              <IconArrowRight className="h-3 w-3 shrink-0" />
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* Primary 1-Click Submit CTA (State 2, or State 3 once user picks an in-stock alt color/size) */}
      {canSubmitActiveTarget && activeTarget ? (
        <div className="mt-3">
          <button
            type="button"
            data-testid="size-exchange-submit-btn"
            disabled={disabled || submitting}
            onClick={() => void executeQuickSubmit(activeTarget)}
            className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#111111] px-3.5 py-2.5 text-[11.5px] font-semibold whitespace-nowrap text-[#FFFFFF] shadow-xs transition-all hover:bg-[#27272A] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-55"
          >
            <span className="truncate">
              {submitting ? 'Đang gửi yêu cầu đổi size...' : submitButtonLabel}
            </span>
          </button>
        </div>
      ) : null}

      {/* State 3 Secondary Actions: Back-in-Stock Subscription & Human CSKH Handover */}
      {isOutOfStockState || isFreesizeOrBoundary ? (
        <div className="mt-2.5 space-y-2 border-t border-[#E5E5E3] pt-2.5">
          {bisSubscribedMessage ? (
            <div
              data-testid="size-exchange-bis-success"
              className="flex items-start gap-1.5 rounded-xl border border-[#15803D]/25 bg-emerald-50 px-2.5 py-2 text-[11px] font-medium text-[#15803D]"
            >
              <IconCheckCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{bisSubscribedMessage}</span>
            </div>
          ) : null}

          {bisError ? (
            <p
              data-testid="size-exchange-bis-error"
              className="text-[11px] text-[#C81E1E]"
            >
              {bisError}
            </p>
          ) : null}

          {bisGuestEmailOpen && !bisSubscribedMessage ? (
            <form
              onSubmit={(e) => void handleSubmitGuestBisEmail(e)}
              className="flex items-center gap-1.5"
            >
              <input
                type="email"
                required
                value={bisGuestEmail}
                onChange={(e) => setBisGuestEmail(e.target.value)}
                placeholder="Nhập email nhận thông báo về hàng..."
                className="min-w-0 flex-1 rounded-full border border-[#D4D4D0] bg-[#FFFFFF] px-3 py-1.5 text-[11px] text-[#111111] placeholder:text-[#666660] focus:border-[#111111] focus:outline-none"
              />
              <button
                type="submit"
                disabled={bisSubmitting}
                className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] hover:bg-[#27272A] disabled:opacity-50"
              >
                {bisSubmitting ? 'Đang lưu...' : 'Đăng ký'}
              </button>
            </form>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            {canSubscribeBackInStock && !bisSubscribedMessage ? (
              <button
                type="button"
                data-testid="size-exchange-back-in-stock-btn"
                disabled={disabled || bisSubmitting}
                onClick={() => void handleSubscribeBackInStock()}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#111111] bg-[#FFFFFF] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:bg-[#F6F6F5] disabled:opacity-50"
              >
                <IconBell className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {bisSubmitting
                    ? 'Đang đăng ký...'
                    : 'Báo cho tôi khi về hàng'}
                </span>
              </button>
            ) : null}

            {onRequestHumanSupport ? (
              <button
                type="button"
                data-testid="size-exchange-handover-btn"
                disabled={disabled}
                onClick={handleRequestSupport}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
              >
                <IconHeadset className="h-3.5 w-3.5 shrink-0" />
                <span>Nhờ chuyên viên CSKH hỗ trợ</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
