'use client';

import Link from 'next/link';
import {
  ChatAttachmentType,
  ChatComplaintCategory,
  ChatFeedbackRating,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  IconAlertTriangle,
  IconBagPlus,
  IconClose,
  IconHeadset,
  IconPaperclip,
  IconSparkle,
  IconThumbDown,
  IconThumbUp,
} from './ChatSvgIcons';
import {
  COMPLAINT_INTAKE_OPTIONS,
  formatMessageTime,
  resolveProductStockInfo,
} from './chat-resolution-guards';
import {
  NEGATIVE_CSAT_REASONS,
  type ChatRecommendedProduct,
  type UiChatMessage,
  type VerifiedGuestOrderScope,
} from './storefront-chat-api';

export interface ChatComplaintHandoverSheetProps {
  open: boolean;
  isEscalated: boolean;
  isHumanHandling: boolean;
  complaintCategory: ChatComplaintCategory;
  complaintOrderCode: string;
  complaintNote: string;
  complaintError: string | null;
  requestingHandover: boolean;
  isAuthenticated: boolean;
  verifiedOrderScope: VerifiedGuestOrderScope | null;
  isUploadDisabled: boolean;
  isHandoverDisabled: boolean;
  onClose: () => void;
  onSelectCategory: (category: ChatComplaintCategory) => void;
  onOrderCodeChange: (value: string) => void;
  onNoteChange: (value: string) => void;
  onOpenGuestOtp: (prefillOrderCode: string) => void;
  onOpenEvidencePicker: (
    defaultType: ChatAttachmentType,
    prefillOrderCode?: string,
  ) => void;
  onSubmitHandover: (opts?: {
    complaintCategory?: ChatComplaintCategory;
    skipOrderCode?: boolean;
  }) => void;
}

export function ChatComplaintHandoverSheet({
  open,
  isEscalated,
  isHumanHandling,
  complaintCategory,
  complaintOrderCode,
  complaintNote,
  complaintError,
  requestingHandover,
  isAuthenticated,
  verifiedOrderScope,
  isUploadDisabled,
  isHandoverDisabled,
  onClose,
  onSelectCategory,
  onOrderCodeChange,
  onNoteChange,
  onOpenGuestOtp,
  onOpenEvidencePicker,
  onSubmitHandover,
}: ChatComplaintHandoverSheetProps) {
  if (!open || isEscalated || isHumanHandling) return null;

  return (
    <div
      data-testid="storefront-chat-complaint-funnel"
      className="sf-chat-panel-reveal mb-2.5 rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-3 shadow-xs"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <p className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[#111111]">
            <IconAlertTriangle className="h-3.5 w-3.5 text-amber-700" />
            <span>Phễu Báo Sự Cố (2 chạm)</span>
          </p>
          <p className="mt-0.5 text-[10px] leading-snug text-[#666660]">
            Chọn đúng loại sự cố để hệ thống đối chiếu đơn hàng tự động &amp; ưu
            tiên chuyên viên CSKH.
          </p>
        </div>
        <button
          type="button"
          aria-label="Đóng phễu báo sự cố"
          onClick={onClose}
          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]"
        >
          <IconClose className="h-3 w-3" />
        </button>
      </div>

      <div className="mb-2 grid grid-cols-2 gap-1.5">
        {COMPLAINT_INTAKE_OPTIONS.map((opt) => {
          const isSelected = complaintCategory === opt.category;
          return (
            <button
              key={opt.category}
              type="button"
              data-testid={`storefront-chat-complaint-chip-${opt.category}`}
              disabled={requestingHandover}
              onClick={() => onSelectCategory(opt.category)}
              className={`flex cursor-pointer flex-col items-start rounded-xl border px-2.5 py-1.5 text-left transition-all disabled:opacity-50 ${
                isSelected
                  ? opt.highlighted
                    ? 'border-[#C81E1E] bg-[#C81E1E] text-[#FFFFFF] shadow-2xs'
                    : 'border-[#111111] bg-[#111111] text-[#FFFFFF] shadow-2xs'
                  : opt.highlighted
                    ? 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E] hover:border-[#C81E1E]'
                    : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
              }`}
            >
              <div className="flex w-full items-center justify-between gap-1">
                <span className="text-[11px] leading-tight font-semibold">
                  {opt.label}
                </span>
                {opt.highlighted ? (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[8.5px] font-bold uppercase whitespace-nowrap ${
                      isSelected
                        ? 'bg-white/20 text-[#FFFFFF]'
                        : 'bg-[#C81E1E]/15 text-[#C81E1E]'
                    }`}
                  >
                    Khẩn
                  </span>
                ) : null}
              </div>
              <span
                className={`mt-0.5 text-[9.5px] leading-tight ${
                  isSelected ? 'text-white/80' : 'text-[#666660]'
                }`}
              >
                {opt.shortHint}
              </span>
            </button>
          );
        })}
      </div>

      <div className="mb-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        <input
          type="text"
          data-testid="storefront-chat-complaint-order-code"
          value={complaintOrderCode}
          onChange={(e) => onOrderCodeChange(e.target.value.toUpperCase())}
          disabled={requestingHandover}
          maxLength={64}
          placeholder={
            complaintCategory === ChatComplaintCategory.GENERAL
              ? 'Mã đơn hàng (không bắt buộc)'
              : 'Mã đơn hàng (VD: ORD-...)'
          }
          className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[11px] text-[#111111] placeholder:font-sans placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
        />
        <input
          type="text"
          data-testid="storefront-chat-complaint-note"
          value={complaintNote}
          onChange={(e) => onNoteChange(e.target.value)}
          disabled={requestingHandover}
          maxLength={300}
          placeholder="Ghi chú ngắn (tùy chọn)"
          className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] text-[#111111] placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
        />
      </div>

      {!isAuthenticated &&
      !verifiedOrderScope &&
      complaintOrderCode.trim().length >= 4 ? (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1.5 text-[10px] text-[#666660]">
          <span className="leading-snug">
            Xác thực OTP giúp đối chiếu đơn{' '}
            <strong className="font-mono text-[#111111]">
              {complaintOrderCode.trim().toUpperCase()}
            </strong>{' '}
            ngay lập tức.
          </span>
          <button
            type="button"
            onClick={() => onOpenGuestOtp(complaintOrderCode.trim())}
            className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#FFFFFF]"
          >
            Xác thực OTP
          </button>
        </div>
      ) : null}

      {complaintError ? (
        <p
          role="alert"
          className="mb-2 rounded-xl border border-[#C81E1E]/25 bg-[#FEF2F2] px-2.5 py-1.5 text-[10.5px] text-[#C81E1E]"
        >
          {complaintError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          data-testid="storefront-chat-complaint-attach-btn"
          disabled={requestingHandover || isUploadDisabled}
          onClick={() => {
            const matchedOpt =
              COMPLAINT_INTAKE_OPTIONS.find(
                (o) => o.category === complaintCategory,
              ) ?? COMPLAINT_INTAKE_OPTIONS[0];
            onOpenEvidencePicker(
              matchedOpt.defaultAttachmentType,
              complaintOrderCode.trim() || undefined,
            );
          }}
          className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[10.5px] font-medium whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] disabled:opacity-50"
        >
          <IconPaperclip className="h-3 w-3 shrink-0 text-[#666660]" />
          <span>Đính kèm biên lai / ảnh</span>
        </button>

        <button
          type="button"
          data-testid="storefront-chat-complaint-submit-btn"
          disabled={isHandoverDisabled}
          onClick={() => onSubmitHandover()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <IconHeadset className="h-3.5 w-3.5 shrink-0" />
          <span>
            {requestingHandover
              ? 'Đang thẩm định...'
              : 'Gửi thẩm định & kết nối chuyên viên'}
          </span>
        </button>
      </div>

      <div className="mt-2 flex items-center justify-between border-t border-[#E5E5E3] pt-1.5">
        <span className="text-[10px] text-[#666660]">
          Không có mã đơn hàng?
        </span>
        <button
          type="button"
          data-testid="storefront-chat-complaint-direct-human-btn"
          disabled={isHandoverDisabled}
          onClick={() =>
            onSubmitHandover({
              complaintCategory: ChatComplaintCategory.GENERAL,
              skipOrderCode: true,
            })
          }
          className="cursor-pointer text-[10.5px] font-semibold whitespace-nowrap text-[#111111] underline decoration-[#111111]/45 underline-offset-2 transition-colors hover:text-[#666660] disabled:opacity-50"
        >
          Kết nối chuyên viên ngay
        </button>
      </div>
    </div>
  );
}

export interface ChatMessageRecommendationsAndCsatProps {
  msg: UiChatMessage;
  hasProducts: boolean;
  catalogBySlug: ReadonlyMap<string, ProductSpuDto>;
  catalogById: ReadonlyMap<string, ProductSpuDto>;
  addingQuickBagSlug: string | null;
  isLastInGroup: boolean;
  showCsatControls: boolean;
  submittingFeedbackMsgId: string | null;
  expandedDislikeMsgId: string | null;
  showConfirmResolvedBtn: boolean;
  confirmingResolved: boolean;
  isResolvedSession: boolean;
  latestHelpfulAiMsgId: string | null;
  onOpenQuickBag: (item: ChatRecommendedProduct) => void;
  onLaunchTryOn: (item: ChatRecommendedProduct) => void;
  onCloseDrawer: () => void;
  onSubmitFeedback: (
    msg: UiChatMessage,
    rating: ChatFeedbackRating,
    reason?: string,
  ) => void;
  onToggleDislikeReasons: (msgId: string) => void;
  onConfirmResolved: () => void;
}

export function ChatMessageRecommendationsAndCsat({
  msg,
  hasProducts,
  catalogBySlug,
  catalogById,
  addingQuickBagSlug,
  isLastInGroup,
  showCsatControls,
  submittingFeedbackMsgId,
  expandedDislikeMsgId,
  showConfirmResolvedBtn,
  confirmingResolved,
  isResolvedSession,
  latestHelpfulAiMsgId,
  onOpenQuickBag,
  onLaunchTryOn,
  onCloseDrawer,
  onSubmitFeedback,
  onToggleDislikeReasons,
  onConfirmResolved,
}: ChatMessageRecommendationsAndCsatProps) {
  return (
    <>
      {hasProducts ? (
        <div className="mt-2 w-full pl-9">
          <div className="sf-chat-scroll flex snap-x gap-2.5 overflow-x-auto pb-1.5 pr-1">
            {msg.recommendedProducts!.map((item) => {
              const matched =
                catalogBySlug.get(item.slug) ??
                catalogById.get(item.productId);
              const stockInfo = resolveProductStockInfo(item, matched);
              const isOutOfStock = stockInfo.state === 'out';
              const isAddingThis = addingQuickBagSlug === item.slug;

              return (
                <div
                  key={`${msg.id}-${item.slug}-${item.productId}`}
                  data-testid="storefront-chat-product-card"
                  className="flex w-[224px] shrink-0 snap-start flex-col overflow-hidden rounded-[16px] border border-[#E5E5E3] bg-[#FFFFFF] shadow-[0_4px_14px_-8px_rgba(17,17,17,0.14)] transition-colors hover:border-[#111111]"
                >
                  <div className="flex gap-2.5 p-2.5 pb-2">
                    <div className="h-[74px] w-[58px] shrink-0 overflow-hidden rounded-lg bg-[#F6F6F5]">
                      {normalizeMediaUrl(item.thumbnailUrl) ? (
                        <img
                          src={normalizeMediaUrl(item.thumbnailUrl)!}
                          alt={item.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-xs font-semibold tracking-wider text-[#666660]">
                          T&amp;V
                        </div>
                      )}
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col justify-between">
                      <p className="line-clamp-2 text-[12px] font-semibold leading-snug text-[#111111]">
                        {item.name}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {typeof item.priceVnd === 'number' &&
                        item.priceVnd > 0 ? (
                          <span className="font-mono text-[11px] font-semibold tabular-nums text-[#111111]">
                            {FORMAT_VND(item.priceVnd)}
                          </span>
                        ) : null}
                        {item.recommendedSize ? (
                          <span className="rounded-full bg-[#111111] px-1.5 py-0.5 font-mono text-[9px] font-medium text-[#FFFFFF]">
                            Size {item.recommendedSize}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="px-2.5 pb-2">
                    <span
                      data-testid="storefront-chat-product-stock"
                      className={`inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        stockInfo.state === 'in'
                          ? 'bg-emerald-50 text-[#15803D]'
                          : stockInfo.state === 'low'
                            ? 'bg-amber-50 text-amber-800'
                            : 'bg-[#FEF2F2] text-[#C81E1E]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          stockInfo.state === 'in'
                            ? 'bg-[#15803D]'
                            : stockInfo.state === 'low'
                              ? 'bg-amber-600'
                              : 'bg-[#C81E1E]'
                        }`}
                      />
                      <span className="truncate">{stockInfo.label}</span>
                    </span>
                  </div>

                  <div className="mt-auto flex items-center gap-1 border-t border-[#E5E5E3] bg-[#F6F6F5] p-2">
                    <button
                      type="button"
                      data-testid="storefront-chat-add-to-bag-btn"
                      disabled={isOutOfStock || isAddingThis}
                      onClick={() => onOpenQuickBag(item)}
                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-full border border-[#D4D4D0] bg-[#FFFFFF] px-2 py-1.5 text-[10.5px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] active:scale-[0.98] disabled:cursor-not-allowed disabled:border-[#E5E5E3] disabled:bg-[#F6F6F5] disabled:text-[#666660]"
                    >
                      <IconBagPlus className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        {isAddingThis ? '...' : '+ Giỏ'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="storefront-chat-tryon-btn"
                      onClick={() => onLaunchTryOn(item)}
                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-full bg-[#111111] px-2 py-1.5 text-[10.5px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#27272A] active:scale-[0.98]"
                    >
                      <IconSparkle className="h-3 w-3 shrink-0" />
                      <span className="truncate">Thử AI</span>
                    </button>
                    <Link
                      href={`/san-pham/${encodeURIComponent(item.slug)}`}
                      onClick={onCloseDrawer}
                      className="rounded-full px-2 py-1.5 text-[10.5px] font-medium text-[#666660] transition-colors hover:bg-[#E5E5E3] hover:text-[#111111]"
                    >
                      Xem
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {isLastInGroup || showCsatControls ? (
        <div className="mt-1 flex flex-wrap items-center gap-2 pl-9">
          {msg.createdAt ? (
            <span className="text-[10px] text-[#666660]">
              {formatMessageTime(msg.createdAt)}
            </span>
          ) : null}

          {showCsatControls ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="storefront-chat-csat-up"
                aria-label="Đánh giá hài lòng"
                title="Hữu ích"
                disabled={submittingFeedbackMsgId === msg.id}
                onClick={() => onSubmitFeedback(msg, ChatFeedbackRating.UP)}
                className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                  msg.feedbackRating === ChatFeedbackRating.UP
                    ? 'bg-emerald-50 text-[#15803D]'
                    : 'text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]'
                }`}
              >
                <IconThumbUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                data-testid="storefront-chat-csat-down"
                aria-label="Đánh giá chưa hài lòng"
                title="Chưa hữu ích"
                disabled={submittingFeedbackMsgId === msg.id}
                onClick={() => onToggleDislikeReasons(msg.id)}
                className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                  msg.feedbackRating === ChatFeedbackRating.DOWN ||
                  expandedDislikeMsgId === msg.id
                    ? 'bg-amber-50 text-amber-700'
                    : 'text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]'
                }`}
              >
                <IconThumbDown className="h-3 w-3" />
              </button>
              {msg.feedbackRating === ChatFeedbackRating.UP ? (
                <span className="text-[10px] text-[#15803D]">Cảm ơn bạn</span>
              ) : msg.feedbackRating === ChatFeedbackRating.DOWN ? (
                <span className="text-[10px] text-amber-700">Đã ghi nhận</span>
              ) : null}

              {showConfirmResolvedBtn ? (
                <button
                  type="button"
                  data-testid="storefront-chat-confirm-resolved-btn"
                  disabled={confirmingResolved}
                  onClick={onConfirmResolved}
                  className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#15803D]/35 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#15803D] transition-colors hover:border-[#15803D] hover:bg-[#15803D] hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span>
                    {confirmingResolved ? 'Đang đóng...' : '✓ Đã giải quyết'}
                  </span>
                </button>
              ) : isResolvedSession && msg.id === latestHelpfulAiMsgId ? (
                <span
                  data-testid="storefront-chat-settled-resolved-badge"
                  className="ml-1 inline-flex items-center gap-1 rounded-full border border-[#15803D]/30 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#15803D]"
                >
                  ✓ Đã giải quyết
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {showCsatControls && expandedDislikeMsgId === msg.id ? (
        <div
          data-testid="storefront-chat-csat-reasons"
          className="sf-chat-panel-reveal mt-1.5 ml-9 max-w-[82%] rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5 shadow-2xs"
        >
          <p className="mb-1.5 text-[10.5px] font-medium text-[#111111]">
            Điều gì chưa đúng ý bạn?
          </p>
          <div className="flex flex-wrap gap-1.5">
            {NEGATIVE_CSAT_REASONS.map((reason) => (
              <button
                key={reason}
                type="button"
                disabled={submittingFeedbackMsgId === msg.id}
                onClick={() =>
                  onSubmitFeedback(msg, ChatFeedbackRating.DOWN, reason)
                }
                className="cursor-pointer rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-1 text-[10.5px] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-50"
              >
                {reason}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}
