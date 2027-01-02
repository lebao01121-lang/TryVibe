'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import {
  AtelierAuthShell,
  AtelierGoldButton,
  AtelierPasswordInput,
} from '@/components/auth/AtelierAuthShell';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import { apiFetch, clearStoredSession } from '@/lib/api-client';

type RecoveryStep = 'request' | 'reset' | 'done';

interface ForgotPasswordResponse {
  message?: string;
  sent?: boolean;
}

interface ResetPasswordResponse {
  message?: string;
  reset?: boolean;
}

const INPUT_CLASS =
  'mt-1.5 w-full rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#666660]/70 outline-none transition-colors focus:border-[#111111] focus:ring-2 focus:ring-[#111111]/10 disabled:cursor-not-allowed disabled:opacity-60';

export default function ForgotPasswordPage() {
  const router = useRouter();
  const [step, setStep] = useState<RecoveryStep>('request');
  const [email, setEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const paramEmail = params.get('email')?.trim();
    const paramCode = (params.get('code') || params.get('token'))?.trim();
    if (paramEmail) {
      setEmail(paramEmail);
    }
    if (paramCode) {
      setOtpCode(paramCode);
      setStep('reset');
    }
  }, []);

  const handleRequestOtp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      setErrorMessage('Vui lòng nhập địa chỉ email đã đăng ký tài khoản.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    setInfoMessage(null);

    const res = await apiFetch<ForgotPasswordResponse>(
      '/bff/v1/auth/forgot-password',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({ email: normalizedEmail }),
      },
    );

    setSubmitting(false);

    if (!res.ok) {
      setErrorMessage(
        res.error?.message ||
          'Không thể gửi mã khôi phục lúc này. Vui lòng thử lại sau ít phút.',
      );
      return;
    }

    setEmail(normalizedEmail);
    setInfoMessage(
      'Mã khôi phục 6 chữ số có hiệu lực trong 10 phút đã được gửi tới email của bạn.',
    );
    setStep('reset');
  };

  const handleResetPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    const normalizedEmail = email.trim().toLowerCase();
    const cleanCode = otpCode.trim();

    if (!normalizedEmail) {
      setErrorMessage('Vui lòng nhập địa chỉ email tài khoản.');
      return;
    }
    if (cleanCode.length < 6) {
      setErrorMessage(
        'Vui lòng nhập đầy đủ mã khôi phục 6 chữ số được gửi qua email.',
      );
      return;
    }
    if (newPassword.length < 8) {
      setErrorMessage('Mật khẩu mới cần có tối thiểu 8 ký tự.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('Mật khẩu xác nhận không khớp với mật khẩu mới.');
      return;
    }

    setSubmitting(true);
    const res = await apiFetch<ResetPasswordResponse>(
      '/bff/v1/auth/reset-password',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          email: normalizedEmail,
          code: cleanCode,
          newPassword,
        }),
      },
    );
    setSubmitting(false);

    if (!res.ok) {
      setErrorMessage(
        res.error?.message ||
          'Mã khôi phục không chính xác hoặc đã hết hạn. Vui lòng kiểm tra lại.',
      );
      return;
    }

    clearStoredSession();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('atelier:session-changed'));
    }
    setNewPassword('');
    setConfirmPassword('');
    setOtpCode('');
    setInfoMessage(
      res.data?.message ||
        'Đặt lại mật khẩu thành công. Các phiên đăng nhập cũ đã được thu hồi để bảo vệ tài khoản.',
    );
    setStep('done');
  };

  const subtitle =
    step === 'request'
      ? 'Nhập email thành viên để nhận mã xác thực 6 chữ số có hiệu lực trong 10 phút.'
      : step === 'reset'
        ? 'Nhập mã khôi phục 6 chữ số từ hộp thư của bạn và thiết lập mật khẩu mới.'
        : 'Mật khẩu của bạn đã được cập nhật an toàn bằng chuẩn mã hóa Argon2id.';

  return (
    <InnerPageFrame>
      <AtelierAuthShell
        eyebrow="Bảo mật tài khoản"
        title="Khôi phục mật khẩu"
        subtitle={subtitle}
        footer={
          <>
            Đã nhớ lại mật khẩu?{' '}
            <Link
              href="/dang-nhap"
              className="font-semibold text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:decoration-[#111111]"
            >
              Quay lại đăng nhập
            </Link>
          </>
        }
      >
        {/* Stepper */}
        <div className="grid grid-cols-2 gap-2.5 text-[11px]">
          <div
            className={`rounded-xl border px-3.5 py-2.5 transition-colors ${
              step === 'request'
                ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]'
            }`}
          >
            <span className="font-mono text-[10px] uppercase tracking-[0.16em]">
              Bước 1
            </span>
            <p className="mt-0.5 font-semibold">Nhận mã OTP</p>
          </div>
          <div
            className={`rounded-xl border px-3.5 py-2.5 transition-colors ${
              step === 'reset' || step === 'done'
                ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]'
            }`}
          >
            <span className="font-mono text-[10px] uppercase tracking-[0.16em]">
              Bước 2
            </span>
            <p className="mt-0.5 font-semibold">Đặt mật khẩu mới</p>
          </div>
        </div>

        {infoMessage ? (
          <div
            role="status"
            data-testid="forgot-password-status"
            className="mt-4 rounded-xl border border-[#15803D]/30 bg-[#F0FDF4] px-4 py-3 text-xs leading-relaxed text-[#15803D]"
          >
            {infoMessage}
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-[#C81E1E]/30 bg-[#FEF2F2] px-4 py-3 text-xs leading-relaxed text-[#C81E1E]"
          >
            {errorMessage}
          </div>
        ) : null}

        {step === 'request' ? (
          <form onSubmit={handleRequestOtp} className="mt-5 space-y-4">
            <div className="block text-xs">
              <label
                htmlFor="forgot-email"
                className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
              >
                Email đăng ký
              </label>
              <input
                id="forgot-email"
                name="email"
                type="email"
                required
                autoComplete="email"
                disabled={submitting}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="ten@gmail.com"
                data-testid="forgot-password-email-input"
                className={INPUT_CLASS}
              />
            </div>

            <AtelierGoldButton
              type="submit"
              loading={submitting}
              loadingText="Đang gửi mã khôi phục..."
              data-testid="forgot-password-request-btn"
            >
              Gửi mã khôi phục 6 chữ số
            </AtelierGoldButton>
          </form>
        ) : null}

        {step === 'reset' ? (
          <form onSubmit={handleResetPassword} className="mt-5 space-y-3.5">
            <div className="block text-xs">
              <label
                htmlFor="reset-email"
                className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
              >
                Email tài khoản
              </label>
              <input
                id="reset-email"
                name="email"
                type="email"
                required
                autoComplete="email"
                disabled={submitting}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>

            <div className="block text-xs">
              <label
                htmlFor="reset-otp"
                className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
              >
                Mã khôi phục 6 chữ số (OTP)
              </label>
              <input
                id="reset-otp"
                name="otpCode"
                type="text"
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={64}
                disabled={submitting}
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value)}
                placeholder="Nhập 6 chữ số từ email"
                data-testid="reset-password-otp-input"
                className={`${INPUT_CLASS} font-mono tracking-[0.18em]`}
              />
            </div>

            <div className="block text-xs">
              <label
                htmlFor="reset-new-password"
                className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
              >
                Mật khẩu mới (tối thiểu 8 ký tự)
              </label>
              <AtelierPasswordInput
                id="reset-new-password"
                name="newPassword"
                required
                minLength={8}
                autoComplete="new-password"
                disabled={submitting}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Nhập mật khẩu mới"
                data-testid="reset-password-new-input"
              />
            </div>

            <div className="block text-xs">
              <label
                htmlFor="reset-confirm-password"
                className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
              >
                Xác nhận mật khẩu mới
              </label>
              <AtelierPasswordInput
                id="reset-confirm-password"
                name="confirmPassword"
                required
                minLength={8}
                autoComplete="new-password"
                disabled={submitting}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Nhập lại mật khẩu mới"
                data-testid="reset-password-confirm-input"
              />
            </div>

            <AtelierGoldButton
              type="submit"
              loading={submitting}
              loadingText="Đang đặt lại mật khẩu..."
              data-testid="reset-password-submit-btn"
            >
              Xác nhận đặt lại mật khẩu
            </AtelierGoldButton>

            <div className="flex items-center justify-between pt-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setErrorMessage(null);
                  setStep('request');
                }}
                className="text-[#666660] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:text-[#111111]"
              >
                ← Gửi lại mã khác
              </button>
              <Link
                href="/dang-nhap"
                className="font-semibold text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:decoration-[#111111]"
              >
                Về trang đăng nhập
              </Link>
            </div>
          </form>
        ) : null}

        {step === 'done' ? (
          <div className="mt-5 space-y-2.5">
            <AtelierGoldButton
              type="button"
              data-testid="reset-password-go-account-btn"
              onClick={() => router.push('/tai-khoan')}
            >
              Đăng nhập tại Tài khoản
            </AtelierGoldButton>
            <Link
              href="/dang-nhap"
              className="flex w-full items-center justify-center rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] py-2.5 text-center text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
            >
              Mở trang Đăng nhập ngay
            </Link>
          </div>
        ) : null}
      </AtelierAuthShell>
    </InnerPageFrame>
  );
}
