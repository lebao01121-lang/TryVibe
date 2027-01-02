'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type {
  EmergencyRecoveryResetPasswordRequest,
  EmergencyRecoveryResetPasswordResponse,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import { emitPortalToast } from '../PortalToastBanner';

export type AdminForgotPasswordTabKey = 'email-otp' | 'recovery-code';

export interface AdminForgotPasswordModalProps {
  open: boolean;
  initialEmail?: string;
  onClose: () => void;
  onPasswordResetSuccess?: (email: string) => void;
}

export function buildEmailOtpResetPayload(input: {
  email: string;
  otpCode: string;
  newPassword: string;
}): {
  email: string;
  code: string;
  otp: string;
  newPassword: string;
} {
  const cleanCode = input.otpCode.trim();
  return {
    email: input.email.trim().toLowerCase(),
    code: cleanCode,
    otp: cleanCode,
    newPassword: input.newPassword,
  };
}

export function buildEmergencyRecoveryResetPayload(input: {
  email: string;
  recoveryCode: string;
  newPassword: string;
}): EmergencyRecoveryResetPasswordRequest {
  return {
    email: input.email.trim().toLowerCase(),
    recoveryCode: input.recoveryCode.trim().toUpperCase(),
    newPassword: input.newPassword,
  };
}

export function AdminForgotPasswordModal({
  open,
  initialEmail = '',
  onClose,
  onPasswordResetSuccess,
}: AdminForgotPasswordModalProps) {
  const [activeTab, setActiveTab] =
    useState<AdminForgotPasswordTabKey>('email-otp');
  const [email, setEmail] = useState(initialEmail);

  // Tab 1: Email OTP state
  const [otpRequested, setOtpRequested] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [emailNewPassword, setEmailNewPassword] = useState('');
  const [emailConfirmPassword, setEmailConfirmPassword] = useState('');

  // Tab 2: Emergency Recovery Code state
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryNewPassword, setRecoveryNewPassword] = useState('');
  const [recoveryConfirmPassword, setRecoveryConfirmPassword] = useState('');

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    if (initialEmail.trim()) {
      setEmail(initialEmail.trim());
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    setOtpRequested(false);
    setOtpCode('');
    setEmailNewPassword('');
    setEmailConfirmPassword('');
    setRecoveryCode('');
    setRecoveryNewPassword('');
    setRecoveryConfirmPassword('');

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, initialEmail, busy, onClose]);

  if (!open) return null;

  const handleSendEmailOtp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!email.trim()) {
      setErrorMsg('Vui lòng nhập địa chỉ email tài khoản quản trị.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await adminFetch<unknown>('/api/v1/auth/forgot-password', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({ email: email.trim().toLowerCase() }),
    });
    setBusy(false);

    if (!res.ok) {
      setErrorMsg(
        res.error?.message ||
          'Không thể gửi mã OTP qua Email. Nếu đại lý chưa kết nối Email hệ thống, Chủ đại lý hãy chuyển sang tab "Dùng Mã khôi phục khẩn cấp".',
      );
      return;
    }

    setOtpRequested(true);
    setSuccessMsg(
      'Đã gửi yêu cầu nhận mã OTP khôi phục tới hộp thư của bạn. Vui lòng kiểm tra Email và nhập mã bên dưới.',
    );
  };

  const handleResetWithEmailOtp = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (busy) return;
    if (!otpCode.trim()) {
      setErrorMsg('Vui lòng nhập mã xác thực OTP từ Email.');
      return;
    }
    if (emailNewPassword.length < 8) {
      setErrorMsg('Mật khẩu mới phải có tối thiểu 8 ký tự.');
      return;
    }
    if (emailNewPassword !== emailConfirmPassword) {
      setErrorMsg('Mật khẩu xác nhận không khớp.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);

    const payload = buildEmailOtpResetPayload({
      email,
      otpCode,
      newPassword: emailNewPassword,
    });
    const res = await adminFetch<unknown>('/api/v1/auth/reset-password', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify(payload),
    });
    setBusy(false);

    if (!res.ok) {
      setErrorMsg(
        res.error?.message ||
          'Mã OTP không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.',
      );
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    emitPortalToast({
      kind: 'success',
      title: 'ĐẶT LẠI MẬT KHẨU THÀNH CÔNG',
      message: 'Bạn có thể đăng nhập ngay bằng mật khẩu mới.',
    });
    onPasswordResetSuccess?.(cleanEmail);
    onClose();
  };

  const handleResetWithRecoveryCode = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (busy) return;
    if (!email.trim() || !recoveryCode.trim()) {
      setErrorMsg(
        'Vui lòng nhập Email Chủ đại lý và 1 Mã khôi phục khẩn cấp.',
      );
      return;
    }
    if (recoveryNewPassword.length < 8) {
      setErrorMsg('Mật khẩu mới phải có tối thiểu 8 ký tự.');
      return;
    }
    if (recoveryNewPassword !== recoveryConfirmPassword) {
      setErrorMsg('Mật khẩu xác nhận không khớp.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const payload = buildEmergencyRecoveryResetPayload({
      email,
      recoveryCode,
      newPassword: recoveryNewPassword,
    });
    const res = await adminFetch<EmergencyRecoveryResetPasswordResponse>(
      '/api/v1/auth/recovery-reset-password',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify(payload),
      },
    );
    setBusy(false);

    if (!res.ok || !res.data) {
      setErrorMsg(
        res.error?.message ||
          'Mã khôi phục khẩn cấp không đúng hoặc đã được sử dụng trước đó.',
      );
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    emitPortalToast({
      kind: 'success',
      title: 'MỞ KHÓA CHỦ ĐẠI LÝ THÀNH CÔNG',
      message: `Đã đặt lại mật khẩu mới. Số mã khẩn cấp còn lại: ${res.data.remainingRecoveryCodes}/8.`,
    });
    onPasswordResetSuccess?.(cleanEmail);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-forgot-password-title"
      data-testid="admin-forgot-password-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
      className="fixed inset-0 z-[1250] flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
    >
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-[var(--adm-text)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-3.5">
          <div>
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Khôi phục quyền truy cập quản trị
            </p>
            <h3
              id="admin-forgot-password-title"
              className="mt-0.5 text-2xl font-semibold tracking-tight text-[var(--adm-text)]"
            >
              Khôi phục mật khẩu
            </h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Đóng hộp thoại quên mật khẩu"
            className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)]"
          >
            Đóng
          </button>
        </div>

        {/* 2 User-Friendly Tabs */}
        <div
          role="tablist"
          aria-label="Chọn phương thức khôi phục mật khẩu"
          className="mt-4 grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'email-otp'}
            data-testid="forgot-tab-email-otp"
            onClick={() => {
              setActiveTab('email-otp');
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'email-otp'
                ? 'bg-[#111111] text-white shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            ✉ Nhận mã OTP qua Email
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'recovery-code'}
            data-testid="forgot-tab-recovery-code"
            onClick={() => {
              setActiveTab('recovery-code');
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'recovery-code'
                ? 'bg-[#111111] text-white shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            🛡 Dùng Mã khôi phục khẩn cấp
          </button>
        </div>

        {errorMsg ? (
          <p
            role="alert"
            data-testid="forgot-password-error-banner"
            className="mt-3.5 rounded-xl border border-[#C81E1E]/35 bg-red-50 px-4 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
          >
            {errorMsg}
          </p>
        ) : null}

        {successMsg ? (
          <p
            role="status"
            data-testid="forgot-password-success-banner"
            className="mt-3.5 rounded-xl border border-[#15803D]/35 bg-emerald-50 px-4 py-2.5 text-xs leading-relaxed text-[#15803D]"
          >
            {successMsg}
          </p>
        ) : null}

        {activeTab === 'email-otp' ? (
          <div className="mt-4 space-y-4 text-xs">
            <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
              Dành cho Chủ đại lý &amp; Nhân viên khi đại lý đã bật Email hệ
              thống. Nhân viên kho/CSKH quên mật khẩu cũng có thể nhờ Chủ đại lý
              bấm <strong className="text-[var(--adm-text)]">🔑 Cấp lại MK</strong> trong mục Nhân sự.
            </div>

            {!otpRequested ? (
              <form
                onSubmit={(e) => void handleSendEmailOtp(e)}
                className="space-y-3.5"
              >
                <label className="block">
                  <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Email tài khoản nội bộ *
                  </span>
                  <input
                    type="email"
                    required
                    data-testid="forgot-email-input"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="Nhập email đăng nhập của bạn"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                  />
                </label>

                <button
                  type="submit"
                  data-testid="forgot-send-otp-btn"
                  disabled={busy}
                  className="w-full rounded-xl bg-[#111111] py-3 text-xs font-semibold uppercase tracking-[0.14em] text-white transition-colors hover:bg-zinc-800 disabled:opacity-50"
                >
                  {busy ? 'Đang gửi mã OTP...' : 'Gửi mã OTP tới Email'}
                </button>
              </form>
            ) : (
              <form
                onSubmit={(e) => void handleResetWithEmailOtp(e)}
                className="space-y-3.5"
              >
                <label className="block">
                  <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Email tài khoản
                  </span>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-sm text-[var(--adm-text)] outline-none"
                  />
                </label>

                <label className="block">
                  <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    Mã xác thực OTP trong Email *
                  </span>
                  <input
                    type="text"
                    required
                    data-testid="forgot-otp-code-input"
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    placeholder="Nhập mã OTP 6 chữ số"
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 font-mono text-sm tracking-widest text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Mật khẩu mới (≥ 8 ký tự) *
                    </span>
                    <input
                      type="password"
                      required
                      minLength={8}
                      data-testid="forgot-new-password-input"
                      value={emailNewPassword}
                      onChange={(e) => setEmailNewPassword(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                    />
                  </label>

                  <label className="block">
                    <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Nhập lại mật khẩu mới *
                    </span>
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={emailConfirmPassword}
                      onChange={(e) => setEmailConfirmPassword(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                    />
                  </label>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setOtpRequested(false)}
                    className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                  >
                    ← Gửi lại mã khác
                  </button>
                  <button
                    type="submit"
                    data-testid="forgot-confirm-otp-reset-btn"
                    disabled={busy}
                    className="rounded-xl bg-[#111111] px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.12em] text-white transition-colors hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {busy ? 'Đang cập nhật...' : 'Xác nhận mật khẩu mới'}
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : (
          <form
            onSubmit={(e) => void handleResetWithRecoveryCode(e)}
            className="mt-4 space-y-3.5 text-xs"
          >
            <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-[11px] leading-relaxed text-[var(--adm-text-muted)]">
              <strong className="text-[var(--adm-text)]">Mở khóa ngoại tuyến cho Chủ đại lý:</strong> Sử dụng 1
              trong 8 Mã khôi phục khẩn cấp đã lưu lúc kích hoạt máy để đặt lại
              mật khẩu ngay lập tức — hoạt động kể cả khi chưa cài đặt Email!
            </div>

            <label className="block">
              <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Email Chủ đại lý *
              </span>
              <input
                type="email"
                required
                data-testid="recovery-email-input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="owner@tencongty.vn"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />
            </label>

            <label className="block">
              <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Mã khôi phục khẩn cấp (dùng 1 lần) *
              </span>
              <input
                type="text"
                required
                data-testid="recovery-code-input"
                value={recoveryCode}
                onChange={(e) => setRecoveryCode(e.target.value)}
                placeholder="VD: TV-8F4K-92LM"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 font-mono text-sm uppercase tracking-wider text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Mật khẩu mới (≥ 8 ký tự) *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  data-testid="recovery-new-password-input"
                  value={recoveryNewPassword}
                  onChange={(e) => setRecoveryNewPassword(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />
              </label>

              <label className="block">
                <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Nhập lại mật khẩu mới *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={recoveryConfirmPassword}
                  onChange={(e) => setRecoveryConfirmPassword(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
                />
              </label>
            </div>

            <button
              type="submit"
              data-testid="recovery-reset-submit-btn"
              disabled={busy}
              className="w-full rounded-xl bg-[#111111] py-3 text-xs font-semibold uppercase tracking-[0.14em] text-white transition-colors hover:bg-zinc-800 disabled:opacity-50"
            >
              {busy
                ? 'Đang mở khóa tài khoản...'
                : 'Đặt lại mật khẩu bằng Mã khẩn cấp'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
