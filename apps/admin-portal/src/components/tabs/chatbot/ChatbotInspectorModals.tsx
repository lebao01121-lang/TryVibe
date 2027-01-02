'use client';

import {
  useEffect,
  useState,
  type FormEvent,
} from 'react';
import {
  ChatCompensationActionType,
  Role,
  formatRoleLabelVi,
} from '@atelier/contracts';

import {
  AdminModalShell,
} from '@/components/AdminModalShell';

import {
  formatVnd,
  type ChatbotPermissions,
} from './chatbot-utils';

export interface ChatbotInlineModerationFormsProps {
  sessionId: string;
  permissions: ChatbotPermissions;
  mfaVerified: boolean;
  isDekShredded: boolean;
  busyAction: string | null;
  inputCls: string;
  mutedText: string;
  flagModalOpen: boolean;
  setFlagModalOpen: (open: boolean) => void;
  unmaskModalOpen: boolean;
  setUnmaskModalOpen: (open: boolean) => void;
  cryptoShredModalOpen: boolean;
  setCryptoShredModalOpen: (open: boolean) => void;
  onFlagAbuse: (reason: string, forceClose: boolean) => Promise<boolean>;
  onUnmaskPii: (reason: string) => Promise<boolean>;
  onCryptoShredSession?: (payload: {
    reason: string;
    purgeReceiptImages: boolean;
  }) => Promise<boolean>;
}

export function ChatbotInlineModerationForms({
  sessionId,
  permissions,
  mfaVerified,
  isDekShredded,
  busyAction,
  inputCls,
  mutedText,
  flagModalOpen,
  setFlagModalOpen,
  unmaskModalOpen,
  setUnmaskModalOpen,
  cryptoShredModalOpen,
  setCryptoShredModalOpen,
  onFlagAbuse,
  onUnmaskPii,
  onCryptoShredSession,
}: ChatbotInlineModerationFormsProps) {
  const [flagReason, setFlagReason] = useState('');
  const [flagForceClose, setFlagForceClose] = useState(true);
  const [unmaskReason, setUnmaskReason] = useState('');
  const [cryptoShredReason, setCryptoShredReason] = useState('');
  const [cryptoShredPurgeImages, setCryptoShredPurgeImages] = useState(false);

  useEffect(() => {
    setFlagReason('');
    setUnmaskReason('');
    setCryptoShredReason('');
    setCryptoShredPurgeImages(false);
  }, [sessionId]);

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

  const handleCryptoShredSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!onCryptoShredSession || cryptoShredReason.trim().length < 5) return;
    const ok = await onCryptoShredSession({
      reason: cryptoShredReason.trim(),
      purgeReceiptImages: cryptoShredPurgeImages,
    });
    if (ok) {
      setCryptoShredModalOpen(false);
      setCryptoShredReason('');
      setCryptoShredPurgeImages(false);
    }
  };

  return (
    <>
        {/* Inline Flag Abuse Confirmation Form (SUPER_ADMIN only) */}
        {flagModalOpen && permissions.canModerate ? (
          <form
            onSubmit={handleFlagAbuseSubmit}
            data-testid="flag-abuse-form"
            className="mt-2.5 space-y-2.5 rounded-xl border border-rose-500/45 bg-rose-500/10 p-3.5 text-xs"
          >
            <p className="font-semibold text-rose-600 dark:text-rose-300">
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
                  className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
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

        {/* Inline 2FA PII Unmask Reason Confirmation Form (SUPER_ADMIN only) */}
        {unmaskModalOpen && permissions.canUnmaskPii ? (
          <form
            onSubmit={handleUnmaskSubmit}
            data-testid="unmask-pii-form"
            className="mt-2.5 space-y-2.5 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                Xác nhận xem thông tin đã che tạm thời (CCCD / SĐT / Thẻ ngân hàng)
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
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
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
                className="rounded-full bg-[var(--adm-text)] px-4 py-1 text-[11px] font-semibold text-[var(--adm-surface)] disabled:opacity-45"
              >
                {busyAction === 'unmask'
                  ? 'Đang giải mã & ghi Audit...'
                  : 'Xác nhận xem thông tin'}
              </button>
            </div>
          </form>
        ) : null}

        {/* Inline 2FA Crypto-Shredding Confirmation Form (SUPER_ADMIN only) */}
        {cryptoShredModalOpen &&
        permissions.canUnmaskPii &&
        !isDekShredded &&
        onCryptoShredSession ? (
          <form
            onSubmit={handleCryptoShredSubmit}
            data-testid="crypto-shred-form"
            className="mt-2.5 space-y-2.5 rounded-xl border border-rose-500/55 bg-rose-500/10 p-3.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-rose-700 dark:text-rose-200">
                Xác nhận xóa vĩnh viễn dữ liệu nhạy cảm (Crypto-Shredding · AES-256-GCM DEK)
              </p>
              <span className="whitespace-nowrap rounded-full bg-rose-600/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-700 dark:text-rose-200">
                KHÔNG THỂ HOÀN TÁC · Ghi CHATBOT_PII_CRYPTO_SHREDDED
              </span>
            </div>
            <p className={`text-[11px] ${mutedText}`}>
              Hành động này sẽ tiêu hủy vĩnh viễn khóa DEK riêng của phiên chat (
              <code>chat_session_deks</code>). Mọi bản mã hóa PII sẽ không bao
              giờ giải mã lại được, trong khi bản lược che (
              <code>contentRedacted</code>) vẫn giữ nguyên phục vụ kiểm toán.
            </p>
            <input
              type="text"
              required
              minLength={5}
              data-testid="crypto-shred-reason-input"
              value={cryptoShredReason}
              onChange={(e) => setCryptoShredReason(e.target.value)}
              placeholder="Nhập lý do xóa vĩnh viễn dữ liệu nhạy cảm (tối thiểu 5 ký tự, vd: Yêu cầu xóa theo NĐ 13/2023)..."
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-[11px]">
                <input
                  type="checkbox"
                  data-testid="crypto-shred-purge-images-checkbox"
                  checked={cryptoShredPurgeImages}
                  onChange={(e) => setCryptoShredPurgeImages(e.target.checked)}
                />
                <span>
                  Xóa luôn ảnh chứng từ gốc (atelier-documents) &amp; ảnh đã che
                  PII (atelier-private-tryon)
                </span>
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCryptoShredModalOpen(false)}
                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  data-testid="crypto-shred-confirm-btn"
                  disabled={
                    !mfaVerified ||
                    cryptoShredReason.trim().length < 5 ||
                    busyAction === 'crypto-shred'
                  }
                  className="shrink-0 whitespace-nowrap rounded-full bg-rose-600 px-4 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-700 disabled:opacity-45"
                >
                  {busyAction === 'crypto-shred'
                    ? 'Đang hủy khóa & ghi Audit...'
                    : 'Xác nhận Crypto-Shred'}
                </button>
              </div>
            </div>
          </form>
        ) : null}
    </>
  );
}

export interface ChatbotCompensationAndFraudModalsProps {
  session: { sessionCode: string };
  darkMode: boolean;
  permissions: ChatbotPermissions;
  busyAction: string | null;
  inputCls: string;
  mutedText: string;
  effectiveOrderCode: string | null;
  effectiveOrderTotalVnd: number | null;
  canTriggerOneTapCompensation: boolean;
  compModalOpen: boolean;
  setCompModalOpen: (open: boolean) => void;
  compActionType: ChatCompensationActionType;
  setCompActionType: (next: ChatCompensationActionType) => void;
  compOrderCode: string;
  setCompOrderCode: (next: string) => void;
  compVoucherAmountVnd: number;
  setCompVoucherAmountVnd: (next: number) => void;
  compMinOrderVnd: number;
  setCompMinOrderVnd: (next: number) => void;
  compNote: string;
  setCompNote: (next: string) => void;
  compIdempotencyKey: string;
  compBlockedByStepUpMfa: boolean;
  compRequiresOrderCode: boolean;
  handleCompensationSubmit: (e: FormEvent) => Promise<void>;
}

export function ChatbotCompensationAndFraudModals({
  session,
  darkMode,
  permissions: _permissions,
  busyAction,
  inputCls,
  mutedText,
  effectiveOrderCode,
  effectiveOrderTotalVnd,
  canTriggerOneTapCompensation,
  compModalOpen,
  setCompModalOpen,
  compActionType,
  setCompActionType,
  compOrderCode,
  setCompOrderCode,
  compVoucherAmountVnd,
  setCompVoucherAmountVnd,
  compMinOrderVnd,
  setCompMinOrderVnd,
  compNote,
  setCompNote,
  compIdempotencyKey,
  compBlockedByStepUpMfa,
  compRequiresOrderCode,
  handleCompensationSubmit,
}: ChatbotCompensationAndFraudModalsProps) {
  return (
    <>
      {/* 1-Step Confirmation Modal: `1-CHẠM: XÁC NHẬN ĐỀN BÙ` */}
      <AdminModalShell
        open={Boolean(compModalOpen && canTriggerOneTapCompensation)}
        darkMode={darkMode}
        ariaLabel="✦ 1-CHẠM: XÁC NHẬN ĐỀN BÙ"
        testId="one-tap-compensation-modal"
        maxWidthClassName="max-w-lg"
        panelClassName="adm-sidebar-scroll space-y-4"
        eyebrow="Xử lý bù đắp nhanh · Chống cấp trùng tự động"
        title="✦ 1-CHẠM: XÁC NHẬN ĐỀN BÙ"
        headerExtra={
          <p className={`mt-0.5 text-[11px] ${mutedText}`}>
            Phiên <strong className="font-mono">{session.sessionCode}</strong>
            {effectiveOrderCode ? (
              <>
                {' '}
                · Đơn{' '}
                <strong className="font-mono">#{effectiveOrderCode}</strong>
              </>
            ) : null}
            {effectiveOrderTotalVnd != null && effectiveOrderTotalVnd > 0 ? (
              <> ({formatVnd(effectiveOrderTotalVnd)})</>
            ) : null}
          </p>
        }
        footerExtra={
          <span
            title={compIdempotencyKey}
            className={`max-w-[210px] truncate font-mono text-[9.5px] ${mutedText}`}
          >
            Key: {compIdempotencyKey}
          </span>
        }
        onClose={() => setCompModalOpen(false)}
        onSubmit={handleCompensationSubmit}
        submitLabel="✦ Xác nhận đền bù ngay"
        submittingLabel="Đang thực thi & cấp Voucher..."
        submitting={busyAction === 'compensation'}
        submitDisabled={
          compBlockedByStepUpMfa ||
          (compRequiresOrderCode && compOrderCode.trim().length < 3)
        }
        submitTestId="comp-confirm-submit-btn"
      >
        {/* Action Selection */}
        <fieldset className="space-y-2">
          <legend className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--adm-text-muted)]">
            1. Phương án xử lý đơn hàng &amp; đền bù
          </legend>
          {(
            [
              {
                value: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
                title: 'Khôi phục đơn (Đã xác nhận) + Cấp Voucher',
                desc: 'Đưa đơn đã thanh toán bị hủy về trạng thái Đã xác nhận và phát hành mã voucher xin lỗi 1 lần dùng.',
              },
              {
                value:
                  ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
                title: 'Hoàn tiền thanh toán trễ + Cấp Voucher',
                desc: 'Khởi tạo hoàn tiền giao dịch thanh toán trễ qua OMS/Payment và phát hành mã voucher.',
              },
              {
                value: ChatCompensationActionType.VOUCHER_ONLY,
                title: 'Chỉ cấp Voucher xin lỗi',
                desc: 'Không thay đổi trạng thái đơn hàng, chỉ cấp mã voucher đền bù trực tiếp vào khung chat.',
              },
            ] as const
          ).map((opt) => {
            const active = compActionType === opt.value;
            return (
              <label
                key={opt.value}
                data-testid={`comp-action-option-${opt.value}`}
                className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 transition-colors ${
                  active
                    ? darkMode
                      ? 'border-white/20 bg-[#202227]'
                      : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)]'
                    : darkMode
                      ? 'border-white/10 bg-[#202227]/60 hover:border-white/20'
                      : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] hover:border-[var(--adm-border-strong)]'
                }`}
              >
                <input
                  type="radio"
                  name="compensationActionType"
                  value={opt.value}
                  checked={active}
                  onChange={() => setCompActionType(opt.value)}
                  className="mt-0.5 accent-[#111111]"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold">{opt.title}</p>
                  <p className={`mt-0.5 text-[10.5px] ${mutedText}`}>
                    {opt.desc}
                  </p>
                </div>
              </label>
            );
          })}
        </fieldset>

        {/* Order Code */}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium">
              Mã đơn hàng{' '}
              {compRequiresOrderCode ? (
                <span className="text-rose-500">*</span>
              ) : (
                '(tùy chọn)'
              )}
            </span>
            <input
              type="text"
              data-testid="comp-order-code-input"
              required={compRequiresOrderCode}
              minLength={compRequiresOrderCode ? 3 : undefined}
              maxLength={64}
              value={compOrderCode}
              onChange={(e) => setCompOrderCode(e.target.value)}
              placeholder="VD: ORD-2026-8821"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium">
              Đơn tối thiểu áp Voucher (₫)
            </span>
            <input
              type="number"
              min={0}
              max={5_000_000}
              step={50_000}
              disabled={compVoucherAmountVnd === 0}
              value={compVoucherAmountVnd === 0 ? 0 : compMinOrderVnd}
              onChange={(e) =>
                setCompMinOrderVnd(Math.max(0, Number(e.target.value) || 0))
              }
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none disabled:opacity-50 ${inputCls}`}
            />
          </label>
        </div>

        {/* Voucher Amount Presets */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--adm-text-muted)]">
              2. Giá trị Voucher xin lỗi (1 lần dùng · HSD 30 ngày)
            </span>
            <span className="font-mono text-xs font-bold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
              {formatVnd(compVoucherAmountVnd)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {[50_000, 100_000, 0].map((preset) => (
              <button
                key={preset}
                type="button"
                data-testid={`comp-voucher-preset-${preset}`}
                onClick={() => {
                  setCompVoucherAmountVnd(preset);
                  if (preset > 0 && compMinOrderVnd === 0) {
                    setCompMinOrderVnd(300_000);
                  }
                }}
                className={`whitespace-nowrap rounded-full border px-3 py-1 font-mono text-[11px] font-semibold tabular-nums transition-colors ${
                  compVoucherAmountVnd === preset
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : darkMode
                      ? 'border-white/20 bg-[#202227] text-[#F4F4F5] hover:border-white/20'
                      : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-border-strong)]'
                }`}
              >
                {preset === 0 ? '0₫ (Không cấp)' : formatVnd(preset)}
              </button>
            ))}
            <input
              type="number"
              aria-label="Mức voucher tùy chỉnh (VND)"
              data-testid="comp-voucher-custom-input"
              min={0}
              max={500_000}
              step={10_000}
              value={compVoucherAmountVnd}
              onChange={(e) =>
                setCompVoucherAmountVnd(
                  Math.min(500_000, Math.max(0, Number(e.target.value) || 0)),
                )
              }
              className={`w-32 rounded-full border px-3 py-1 font-mono text-[11px] tabular-nums outline-none ${inputCls}`}
            />
          </div>

          <p
            className={`rounded-xl border px-3 py-2 text-[10.5px] leading-relaxed ${
              compBlockedByStepUpMfa
                ? darkMode
                  ? 'border-rose-400/60 bg-rose-950/70 text-rose-200'
                  : 'border-rose-500/50 bg-rose-50 text-rose-900'
                : darkMode
                  ? 'border-amber-400/35 bg-amber-950/30 text-amber-200'
                  : 'border-amber-500/35 bg-amber-50/80 text-amber-900'
            }`}
          >
            {compBlockedByStepUpMfa ? (
              <>
                <strong>⚠ Bảo vệ tài chính (Chờ phê duyệt):</strong> Mức voucher
                &gt; 100.000₫ hoặc hoàn tiền đơn &gt; 2.000.000₫ bắt buộc{' '}
                <strong>{formatRoleLabelVi(Role.SUPER_ADMIN)} + xác thực 2 lớp</strong>. Vui lòng
                hạ mức voucher ≤ 100.000₫ hoặc chuyển {formatRoleLabelVi(Role.SUPER_ADMIN)} xác thực
                2 lớp duyệt.
              </>
            ) : (
              <>
                Lưu ý kiểm soát tài chính: Voucher{' '}
                <strong>&gt; 100.000₫</strong> (hoặc hoàn tiền đơn &gt;
                2.000.000₫) yêu cầu <strong>{formatRoleLabelVi(Role.SUPER_ADMIN)} + xác thực 2 lớp</strong> và luôn
                ghi sổ nhật ký đối soát bảo mật.
              </>
            )}
          </p>
        </div>

        {/* Optional Note */}
        <label className="block space-y-1">
          <span className="text-[11px] font-medium">
            Ghi chú xử lý (tùy chọn)
          </span>
          <textarea
            rows={2}
            maxLength={500}
            data-testid="comp-note-input"
            value={compNote}
            onChange={(e) => setCompNote(e.target.value)}
            placeholder="VD: Đã đối chiếu SePay xác nhận nhận đủ tiền, khôi phục đơn và gửi voucher xin lỗi khách..."
            className={`w-full resize-none rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
          />
        </label>
      </AdminModalShell>
    </>
  );
}
