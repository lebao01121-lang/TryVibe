'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import {
  TwoFactorMethod,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  type LoginResponse,
  type Role,
  type TotpSetupResponse,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';

export interface TwoFactorGateProps {
  roles: readonly Role[];
  email: string;
  mfaRequired: boolean;
  mfaVerified: boolean;
  onMfaSuccess: (payload: LoginResponse) => void;
  onSignOut?: () => void;
  children: ReactNode;
}

export function TwoFactorGate({
  roles,
  email,
  mfaRequired,
  mfaVerified,
  onMfaSuccess,
  onSignOut,
  children,
}: TwoFactorGateProps) {
  const [method, setMethod] = useState<TwoFactorMethod>(
    TwoFactorMethod.EMAIL_OTP,
  );
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [totpSetup, setTotpSetup] = useState<TotpSetupResponse | null>(null);

  if (!mfaRequired || mfaVerified) {
    return <>{children}</>;
  }

  const handleSetupTotp = async () => {
    setLoading(true);
    setErrorMessage(null);
    setInfoMessage(null);
    const res = await adminFetch<TotpSetupResponse>(
      '/api/v1/auth/2fa/totp/setup',
      { method: 'POST' },
    );
    if (res.ok && res.data) {
      setTotpSetup(res.data);
      setInfoMessage(
        'Quét mã QR bên dưới bằng ứng dụng Google Authenticator hoặc Authy trên điện thoại, sau đó nhập mã 6 chữ số để hoàn tất.',
      );
    } else {
      setErrorMessage(
        res.error?.message || 'Không thể khởi tạo mã QR ứng dụng xác thực.',
      );
    }
    setLoading(false);
  };

  const handleSendEmailOtp = async () => {
    setLoading(true);
    setErrorMessage(null);
    setInfoMessage(null);
    const res = await adminFetch<{ sent?: boolean; message?: string }>(
      '/api/v1/auth/2fa/email-otp/send',
      {
        method: 'POST',
        body: JSON.stringify({ purpose: 'MFA_LOGIN' }),
      },
    );
    if (res.ok) {
      setInfoMessage(
        `Đã gửi mã OTP 6 chữ số tới hộp thư ${email}. Vui lòng kiểm tra email và nhập mã xác thực bên dưới.`,
      );
    } else {
      setErrorMessage(
        res.error?.message || 'Chưa thể gửi mã OTP qua Email. Vui lòng thử lại.',
      );
    }
    setLoading(false);
  };

  const handleVerifySubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleaned = code.trim();
    if (!cleaned || cleaned.length < 6) {
      setErrorMessage('Vui lòng nhập mã xác thực 6 chữ số (hoặc mã dự phòng).');
      return;
    }

    setLoading(true);
    setErrorMessage(null);

    const endpoint =
      method === TwoFactorMethod.TOTP
        ? '/api/v1/auth/2fa/totp/verify'
        : '/api/v1/auth/2fa/email-otp/verify';

    const res = await adminFetch<LoginResponse>(endpoint, {
      method: 'POST',
      body: JSON.stringify({ method, code: cleaned }),
    });

    if (res.ok && res.data?.accessToken) {
      onMfaSuccess(res.data);
    } else {
      setErrorMessage(
        res.error?.message || 'Mã xác thực không hợp lệ hoặc đã hết hạn.',
      );
    }
    setLoading(false);
  };

  return (
    <section
      data-testid="two-factor-gate-card"
      className="mx-auto my-8 max-w-2xl rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-8 text-[var(--adm-text)] shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="ledger-eyebrow text-[var(--adm-text-muted)]">
          Bảo mật tài khoản quản trị · Xác thực 2 lớp bắt buộc
        </span>
        <span
          title={roles.map((r) => getRoleDescriptionVi(r)).join(' · ')}
          className="rounded-lg bg-[#111214] px-3 py-1 text-[11px] font-medium text-white"
        >
          {roles.map(formatRoleLabelVi).join(', ')}
        </span>
      </div>

      <h2 className="mt-3 text-2xl font-semibold tracking-tight text-[var(--adm-text)] sm:text-3xl">
        Xác thực bảo mật 2 lớp trước khi vào Bàn làm việc Quản trị
      </h2>
      <p className="mt-2 text-xs leading-relaxed text-[var(--adm-text-muted)]">
        Tài khoản <strong className="text-[var(--adm-text)]">{email}</strong>{' '}
        đang giữ vai trò đặc quyền (
        <strong className="text-[var(--adm-text)]">
          {roles.map(formatRoleLabelVi).join(', ')}
        </strong>
        ). Vui lòng xác thực mã OTP 6 chữ số qua Email hoặc Ứng dụng xác thực
        trên điện thoại để mở khóa không gian điều hành.
      </p>

      {/* Method Switcher */}
      <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <button
          type="button"
          data-testid="mfa-method-email-otp"
          onClick={() => {
            setMethod(TwoFactorMethod.EMAIL_OTP);
            setErrorMessage(null);
          }}
          className={`rounded-xl border p-3.5 text-left text-xs transition-colors ${
            method === TwoFactorMethod.EMAIL_OTP
              ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
          }`}
        >
          <p className="font-semibold">Mã OTP 6 số qua Email</p>
          <p className="mt-0.5 text-[11px] opacity-80">
            Nhận mã xác thực một lần gửi về hộp thư đã đăng ký
          </p>
        </button>

        <button
          type="button"
          data-testid="mfa-method-totp"
          onClick={() => {
            setMethod(TwoFactorMethod.TOTP);
            setErrorMessage(null);
          }}
          className={`rounded-xl border p-3.5 text-left text-xs transition-colors ${
            method === TwoFactorMethod.TOTP
              ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
          }`}
        >
          <p className="font-semibold">Ứng dụng xác thực (Mã QR)</p>
          <p className="mt-0.5 text-[11px] opacity-80">
            Dùng mã 6 chữ số tự đổi mỗi 30 giây trên điện thoại
          </p>
        </button>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        {method === TwoFactorMethod.EMAIL_OTP ? (
          <button
            type="button"
            data-testid="mfa-send-email-otp-btn"
            disabled={loading}
            onClick={handleSendEmailOtp}
            className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
          >
            {loading ? 'Đang gửi mã...' : 'Gửi mã OTP qua Email'}
          </button>
        ) : (
          <button
            type="button"
            data-testid="mfa-setup-totp-btn"
            disabled={loading}
            onClick={handleSetupTotp}
            className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
          >
            {loading ? 'Đang khởi tạo...' : 'Thiết lập mã QR ứng dụng mới'}
          </button>
        )}

        {onSignOut ? (
          <button
            type="button"
            data-testid="mfa-signout-btn"
            disabled={loading}
            onClick={onSignOut}
            className="rounded-xl border border-[var(--adm-border)] px-3.5 py-2 text-xs font-medium text-[var(--adm-text-muted)] transition-colors hover:border-[var(--adm-text)] hover:text-[var(--adm-text)] disabled:opacity-50"
          >
            Đăng xuất / Đổi tài khoản khác
          </button>
        ) : null}
      </div>

      {totpSetup && method === TwoFactorMethod.TOTP ? (
        <div className="mt-5 grid gap-4 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 sm:grid-cols-[160px_1fr]">
          <img
            src={totpSetup.qrSvgDataUrl}
            alt="Mã QR ứng dụng xác thực"
            className="h-40 w-40 rounded-xl border border-[var(--adm-border)] bg-white p-2"
          />
          <div className="space-y-2 text-xs">
            <p className="font-semibold text-[var(--adm-text-muted)]">
              Khóa thiết lập thủ công
            </p>
            <p className="break-all rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2.5 py-1.5 font-mono text-[11px]">
              {totpSetup.secret}
            </p>
            <p className="font-semibold text-[var(--adm-text-muted)]">
              Mã dự phòng khẩn cấp ({totpSetup.recoveryCodes.length} mã)
            </p>
            <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
              {totpSetup.recoveryCodes.slice(0, 4).map((rc) => (
                <span
                  key={rc}
                  className="rounded border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2 py-0.5"
                >
                  {rc}
                </span>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {infoMessage ? (
        <p className="mt-4 rounded-xl border border-[#15803D]/30 bg-emerald-50 px-4 py-2.5 text-xs text-[#15803D] dark:bg-emerald-950/40 dark:text-emerald-300">
          {infoMessage}
        </p>
      ) : null}

      {errorMessage ? (
        <p
          role="alert"
          className="mt-4 rounded-xl border border-[#C81E1E]/35 bg-red-50 px-4 py-2.5 text-xs text-[#C81E1E] dark:bg-red-950/40 dark:text-red-300"
        >
          {errorMessage}
        </p>
      ) : null}

      <form onSubmit={handleVerifySubmit} className="mt-5 space-y-4">
        <label className="block text-xs">
          <span className="font-medium text-[var(--adm-text-muted)]">
            {method === TwoFactorMethod.EMAIL_OTP
              ? 'Nhập mã OTP 6 chữ số nhận qua Email'
              : 'Nhập mã 6 chữ số từ Ứng dụng xác thực'}
          </span>
          <input
            type="text"
            inputMode="numeric"
            data-testid="mfa-otp-code-input"
            value={code}
            onChange={(e) => setCode(e.target.value.slice(0, 16))}
            placeholder="000000"
            className="mt-1.5 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-3 font-mono text-lg tracking-[0.35em] text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
          />
        </label>

        <button
          type="submit"
          data-testid="mfa-verify-submit-btn"
          disabled={loading}
          className="w-full rounded-xl border border-[var(--adm-text)] bg-[var(--adm-text)] py-3 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {loading
            ? 'Đang xác minh mã OTP...'
            : 'Xác nhận bảo mật 2 lớp & Mở bàn làm việc'}
        </button>
      </form>
    </section>
  );
}
