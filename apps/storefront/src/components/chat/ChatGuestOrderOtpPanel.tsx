'use client';

import type { RefObject } from 'react';
import type { ChatSessionDto } from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import type { UsePaginationResult } from '@/hooks/usePagination';
import { IconClose, IconShieldCheck, IconTrash } from './ChatSvgIcons';
import {
  formatSessionTimestamp,
  getSessionStatusMeta,
} from './chat-resolution-guards';
import type { VerifiedGuestOrderScope } from './storefront-chat-api';

export interface ChatSessionInboxPanelProps {
  sessionsPanelOpen: boolean;
  creatingSession: boolean;
  loadingSessions: boolean;
  sessions: readonly ChatSessionDto[];
  activeSessionId: string | null;
  confirmDeleteSessionId: string | null;
  deletingSessionId: string | null;
  sessionsPagination: UsePaginationResult<ChatSessionDto>;
  sessionsListRef: RefObject<HTMLUListElement | null>;
  onCreateNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onConfirmDeleteChange: (sessionId: string | null) => void;
}

export function ChatSessionInboxPanel({
  sessionsPanelOpen,
  creatingSession,
  loadingSessions,
  sessions,
  activeSessionId,
  confirmDeleteSessionId,
  deletingSessionId,
  sessionsPagination,
  sessionsListRef,
  onCreateNewSession,
  onSelectSession,
  onDeleteSession,
  onConfirmDeleteChange,
}: ChatSessionInboxPanelProps) {
  if (!sessionsPanelOpen) return null;

  return (
    <section
      aria-label="Lịch sử phiên trò chuyện"
      data-testid="storefront-chat-sessions-panel"
      data-lenis-prevent=""
      className="sf-chat-panel-reveal shrink-0 border-b border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-3 shadow-inner"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold text-[#111111]">
          Hội thoại gần đây
        </p>
        <button
          type="button"
          data-testid="storefront-chat-new-session"
          disabled={creatingSession}
          onClick={onCreateNewSession}
          className="cursor-pointer rounded-full bg-[#111111] px-2.5 py-1 text-[10.5px] font-medium text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {creatingSession ? 'Đang tạo...' : '+ Tin nhắn mới'}
        </button>
      </div>

      {loadingSessions ? (
        <div className="space-y-1.5 py-1">
          <div className="sf-chat-shimmer h-10 rounded-2xl border border-[#E5E5E3]" />
          <div className="sf-chat-shimmer h-10 rounded-2xl border border-[#E5E5E3]" />
        </div>
      ) : sessions.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-[#D4D4D0] bg-[#FFFFFF] px-3 py-2.5 text-center text-[11px] text-[#666660]">
          Chưa có cuộc trò chuyện nào được lưu.
        </p>
      ) : (
        <>
          <ul
            ref={sessionsListRef}
            className="sf-chat-scroll max-h-52 space-y-1.5 overflow-y-auto pr-1"
          >
            {sessionsPagination.pageItems.map((item) => {
              const isActive = item.id === activeSessionId;
              const isConfirmingDelete = confirmDeleteSessionId === item.id;
              const badge = getSessionStatusMeta(item.status);
              const sessionLabel =
                item.title ||
                item.lastMessagePreview ||
                'Cuộc trò chuyện mới';
              return (
                <li
                  key={item.id}
                  data-testid="storefront-chat-session-item"
                  className={`group flex items-center gap-2 rounded-2xl border px-3 py-2 transition-colors ${
                    isActive
                      ? 'border-[#111111] bg-[#FFFFFF] shadow-xs'
                      : 'border-transparent bg-[#FFFFFF]/80 hover:border-[#D4D4D0] hover:bg-[#FFFFFF]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSession(item.id)}
                    className="min-w-0 flex-1 cursor-pointer text-left"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p
                        title={sessionLabel}
                        className="truncate text-[12px] font-medium text-[#111111]"
                      >
                        {sessionLabel}
                      </p>
                      <span className="shrink-0 whitespace-nowrap font-mono text-[9.5px] text-[#666660] tabular-nums">
                        {formatSessionTimestamp(
                          item.lastMessageAt ??
                            item.updatedAt ??
                            item.createdAt,
                        )}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span
                        className={`inline-flex items-center whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9px] font-medium ${badge.badgeClass}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                  </button>

                  {isConfirmingDelete ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        data-testid="storefront-chat-session-delete-confirm"
                        disabled={deletingSessionId === item.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSession(item.id);
                        }}
                        className="cursor-pointer whitespace-nowrap rounded-full bg-[#C81E1E] px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:opacity-45"
                      >
                        {deletingSessionId === item.id ? '...' : 'Xóa'}
                      </button>
                      <button
                        type="button"
                        data-testid="storefront-chat-session-delete-cancel"
                        disabled={deletingSessionId === item.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          onConfirmDeleteChange(null);
                        }}
                        className="cursor-pointer whitespace-nowrap rounded-full border border-[#D4D4D0] bg-[#FFFFFF] px-2 py-1 text-[10px] font-medium text-[#666660] hover:border-[#111111] hover:text-[#111111]"
                      >
                        Hủy
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="storefront-chat-session-delete"
                      aria-label="Xóa phiên trò chuyện"
                      title="Xóa cuộc trò chuyện"
                      disabled={deletingSessionId === item.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        onConfirmDeleteChange(item.id);
                      }}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#666660] transition-colors hover:bg-[#FEF2F2] hover:text-[#C81E1E] disabled:opacity-40"
                    >
                      <IconTrash className="h-3.5 w-3.5" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          <PaginationBar
            page={sessionsPagination.page}
            totalPages={sessionsPagination.totalPages}
            totalItems={sessionsPagination.totalItems}
            pageSize={sessionsPagination.pageSize}
            onPageChange={(nextPage) => {
              sessionsPagination.setPage(nextPage);
              sessionsListRef.current?.scrollTo({
                top: 0,
                behavior: 'smooth',
              });
            }}
            onPageSizeChange={(nextSize) => {
              sessionsPagination.setPageSize(nextSize);
              sessionsListRef.current?.scrollTo({
                top: 0,
                behavior: 'smooth',
              });
            }}
            pageSizeOptions={[10, 20, 50]}
            itemLabel="phiên"
            tone="light"
            compact
            ariaLabel="Phân trang lịch sử hội thoại"
            testId="storefront-chat-sessions-pagination"
          />
        </>
      )}
    </section>
  );
}

export interface ChatGuestOrderOtpPanelProps {
  isAuthenticated: boolean;
  isClosed: boolean;
  verifiedOrderScope: VerifiedGuestOrderScope | null;
  verifiedRemainingMinutes: number;
  otpPanelOpen: boolean;
  otpPromptReason: string | null;
  otpStep: 'request' | 'verify';
  otpOrderCode: string;
  otpContact: string;
  otpSending: boolean;
  otpError: string | null;
  otpResendCooldownSec: number;
  otpInfo: string | null;
  otpMaskedEmail: string | null;
  otpCode: string;
  otpVerifying: boolean;
  onResetVerifiedOrder: () => void;
  onToggleOtpPanel: () => void;
  onCloseOtpPanel: () => void;
  onOrderCodeChange: (value: string) => void;
  onContactChange: (value: string) => void;
  onCodeChange: (value: string) => void;
  onBackToRequestStep: () => void;
  onSendOtp: () => void;
  onVerifyOtp: () => void;
}

export function ChatGuestOrderOtpPanel({
  isAuthenticated,
  isClosed,
  verifiedOrderScope,
  verifiedRemainingMinutes,
  otpPanelOpen,
  otpPromptReason,
  otpStep,
  otpOrderCode,
  otpContact,
  otpSending,
  otpError,
  otpResendCooldownSec,
  otpInfo,
  otpMaskedEmail,
  otpCode,
  otpVerifying,
  onResetVerifiedOrder,
  onToggleOtpPanel,
  onCloseOtpPanel,
  onOrderCodeChange,
  onContactChange,
  onCodeChange,
  onBackToRequestStep,
  onSendOtp,
  onVerifyOtp,
}: ChatGuestOrderOtpPanelProps) {
  if (isAuthenticated || isClosed) return null;

  return (
    <div className="shrink-0 border-b border-[#E5E5E3] bg-[#FFFFFF]">
      <div className="flex items-center justify-between gap-2 px-3.5 py-2">
        {verifiedOrderScope ? (
          <>
            <div
              data-testid="storefront-chat-verified-order-chip"
              className="flex min-w-0 items-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-1 text-[11px] font-medium text-[#111111]"
            >
              <IconShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#15803D]" />
              <span className="truncate whitespace-nowrap tabular-nums">
                Đã xác thực đơn{' '}
                <strong className="font-semibold text-[#111111]">
                  {verifiedOrderScope.orderCode}
                </strong>
                {verifiedRemainingMinutes > 0
                  ? ` · ${verifiedRemainingMinutes}p`
                  : ''}
              </span>
            </div>
            <button
              type="button"
              data-testid="storefront-chat-change-order-btn"
              onClick={onResetVerifiedOrder}
              className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#666660] transition-colors hover:border-[#111111] hover:text-[#111111]"
            >
              Đổi đơn
            </button>
          </>
        ) : (
          <>
            <span className="truncate text-[11px] text-[#666660]">
              Tra cứu đơn hoặc gửi biên lai không cần tài khoản
            </span>
            <button
              type="button"
              data-testid="storefront-chat-verify-order-toggle"
              aria-expanded={otpPanelOpen}
              onClick={onToggleOtpPanel}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10.5px] font-semibold whitespace-nowrap transition-colors ${
                otpPanelOpen
                  ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                  : 'border-[#111111]/25 bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]'
              }`}
            >
              <IconShieldCheck className="h-3 w-3 shrink-0" />
              <span>Xác thực đơn hàng</span>
            </button>
          </>
        )}
      </div>

      {otpPanelOpen && !verifiedOrderScope ? (
        <div
          data-testid="storefront-chat-otp-panel"
          className="sf-chat-panel-reveal border-t border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-3"
        >
          <div className="mb-2 flex items-start justify-between gap-2">
            <div>
              <p className="text-[11.5px] font-semibold text-[#111111]">
                Xác thực đơn hàng bằng OTP 6 số
              </p>
              <p className="mt-0.5 text-[10.5px] leading-snug text-[#666660]">
                {otpPromptReason ||
                  'Nhập mã đơn hàng và email/SĐT đặt hàng để nhận mã xác thực 6 số qua email.'}
              </p>
            </div>
            <button
              type="button"
              aria-label="Đóng bảng xác thực OTP"
              onClick={onCloseOtpPanel}
              className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]"
            >
              <IconClose className="h-3 w-3" />
            </button>
          </div>

          {otpStep === 'request' ? (
            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                <input
                  type="text"
                  data-testid="storefront-chat-otp-order-code"
                  value={otpOrderCode}
                  onChange={(e) => onOrderCodeChange(e.target.value.toUpperCase())}
                  disabled={otpSending}
                  placeholder="Mã đơn (VD: ORD-2026-...)"
                  maxLength={64}
                  className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[11.5px] text-[#111111] placeholder:font-sans placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
                />
                <input
                  type="text"
                  data-testid="storefront-chat-otp-contact"
                  value={otpContact}
                  onChange={(e) => onContactChange(e.target.value)}
                  disabled={otpSending}
                  placeholder="Email hoặc SĐT đặt hàng"
                  maxLength={255}
                  className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11.5px] text-[#111111] placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
                />
              </div>
              {otpError ? (
                <p
                  role="alert"
                  className="rounded-xl border border-[#C81E1E]/25 bg-[#FEF2F2] px-2.5 py-1.5 text-[10.5px] text-[#C81E1E]"
                >
                  {otpError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="storefront-chat-otp-send-btn"
                  disabled={otpSending || otpResendCooldownSec > 0}
                  onClick={onSendOtp}
                  className="inline-flex cursor-pointer items-center justify-center rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {otpSending
                    ? 'Đang gửi OTP...'
                    : otpResendCooldownSec > 0
                      ? `Gửi lại sau ${otpResendCooldownSec}s`
                      : 'Gửi mã OTP 6 số'}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1.5 text-[10.5px] text-[#666660]">
                {otpInfo ||
                  `Mã OTP 6 số đã gửi tới ${otpMaskedEmail || 'email đặt hàng'} cho đơn ${otpOrderCode}.`}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  data-testid="storefront-chat-otp-code-input"
                  value={otpCode}
                  onChange={(e) =>
                    onCodeChange(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  disabled={otpVerifying}
                  maxLength={6}
                  placeholder="Nhập 6 số OTP"
                  className="min-w-0 flex-1 rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-3 py-1.5 text-center font-mono text-[13px] font-semibold tracking-[0.3em] text-[#111111] tabular-nums placeholder:font-sans placeholder:text-[11px] placeholder:font-normal placeholder:tracking-normal placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
                />
                <button
                  type="button"
                  data-testid="storefront-chat-otp-verify-btn"
                  disabled={otpVerifying || otpCode.length !== 6}
                  onClick={onVerifyOtp}
                  className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {otpVerifying ? 'Đang kiểm tra...' : 'Xác nhận OTP'}
                </button>
              </div>
              {otpError ? (
                <p
                  role="alert"
                  className="rounded-xl border border-[#C81E1E]/25 bg-[#FEF2F2] px-2.5 py-1.5 text-[10.5px] text-[#C81E1E]"
                >
                  {otpError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 text-[10.5px]">
                <button
                  type="button"
                  disabled={otpVerifying}
                  onClick={onBackToRequestStep}
                  className="cursor-pointer font-medium text-[#666660] hover:text-[#111111]"
                >
                  ← Đổi thông tin đơn
                </button>
                <button
                  type="button"
                  data-testid="storefront-chat-otp-resend-btn"
                  disabled={otpSending || otpResendCooldownSec > 0}
                  onClick={onSendOtp}
                  className="cursor-pointer font-medium whitespace-nowrap text-[#111111] tabular-nums hover:underline disabled:cursor-not-allowed disabled:text-[#666660]"
                >
                  {otpSending
                    ? 'Đang gửi lại...'
                    : otpResendCooldownSec > 0
                      ? `Gửi lại sau ${otpResendCooldownSec}s`
                      : 'Gửi lại mã OTP'}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
