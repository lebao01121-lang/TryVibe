'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import type { LoginResponse, UserSummaryDto } from '@atelier/contracts';
import { SocialOAuthButtons } from '@/components/SocialOAuthButtons';
import {
  AtelierAuthShell,
  AtelierGoldButton,
  AtelierPasswordInput,
  resolveSafeOAuthErrorMessageVi,
} from '@/components/auth/AtelierAuthShell';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  apiFetch,
  getStoredSession,
  logoutCustomer,
  setStoredSession,
  subscribeSession,
  type StoredSession,
} from '@/lib/api-client';
import {
  clearGuestDwellState,
  isSafeRelativeStorefrontPath,
  sanitizeCallbackPath,
} from '@/lib/auth-gate';

const INPUT_CLASS =
  'mt-1.5 w-full rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#666660]/70 outline-none transition-colors focus:border-[#111111] focus:ring-2 focus:ring-[#111111]/10 disabled:cursor-not-allowed disabled:opacity-60';

function resolveExploreHref(callbackUrl: string): string {
  const safeCallbackUrl = sanitizeCallbackPath(callbackUrl, '/');
  if (
    !safeCallbackUrl ||
    safeCallbackUrl === '/tai-khoan' ||
    safeCallbackUrl.startsWith('/dang-nhap') ||
    safeCallbackUrl.startsWith('/dang-ky') ||
    safeCallbackUrl.startsWith('/quen-mat-khau')
  ) {
    return '/';
  }
  return safeCallbackUrl;
}

function buildAuthHref(
  basePath: '/dang-nhap' | '/dang-ky',
  preservedSearch: string,
): string {
  return preservedSearch ? `${basePath}?${preservedSearch}` : basePath;
}

function extractPreservedAuthQuery(params: URLSearchParams): string {
  const next = new URLSearchParams();
  const rawCallbackUrl = params.get('callbackUrl')?.trim();
  const rawReturnTo = params.get('returnTo')?.trim();
  const rawReason = params.get('reason')?.trim();

  if (rawCallbackUrl && isSafeRelativeStorefrontPath(rawCallbackUrl)) {
    next.set('callbackUrl', sanitizeCallbackPath(rawCallbackUrl, '/tai-khoan'));
  }
  if (rawReturnTo && isSafeRelativeStorefrontPath(rawReturnTo)) {
    next.set('returnTo', sanitizeCallbackPath(rawReturnTo, '/tai-khoan'));
  }
  if (rawReason) {
    next.set('reason', rawReason);
  }
  return next.toString();
}

function formatRoleLabel(user: UserSummaryDto): string {
  const roles = user.roles ?? [];
  if (roles.includes('SUPER_ADMIN')) return 'Quản trị viên TryVibe Fashion Store';
  if (roles.includes('WAREHOUSE_MANAGER')) return 'Quản lý Kho';
  if (roles.includes('SUPPLIER')) return 'Đối tác TryVibe Fashion Store';
  return 'Thành viên TryVibe Fashion Store';
}

function formatTierLabel(tier?: string): string | null {
  switch (tier) {
    case 'DIAMOND':
      return 'Hạng Diamond';
    case 'PLATINUM':
      return 'Hạng Platinum';
    case 'GOLD':
      return 'Hạng Gold';
    case 'SILVER':
      return 'Hạng Silver';
    case 'BRONZE':
    case 'MEMBER':
      return 'Hạng Member';
    default:
      return null;
  }
}

function getInitials(fullName?: string, email?: string): string {
  const source = (fullName || email || 'TV').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export default function CustomerRegisterPage() {
  const router = useRouter();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState<string>('/tai-khoan');
  const [preservedQuery, setPreservedQuery] = useState<string>('');
  const [authRequiredReason, setAuthRequiredReason] = useState(false);
  const [activeSession, setActiveSession] = useState<StoredSession | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const params = new URLSearchParams(window.location.search);
    setCallbackUrl(
      sanitizeCallbackPath(
        params.get('callbackUrl') ?? params.get('returnTo'),
        '/tai-khoan',
      ),
    );
    setPreservedQuery(extractPreservedAuthQuery(params));
    setAuthRequiredReason(params.get('reason') === 'auth_required');

    const oauthError = params.get('oauthError');
    const oauthErrorCode = params.get('oauthErrorCode');
    if (oauthError || oauthErrorCode) {
      setErrorMessage(
        resolveSafeOAuthErrorMessageVi(
          oauthError,
          oauthErrorCode,
          'Đăng nhập nhanh không thành công. Vui lòng thử lại hoặc đăng ký bằng Email & Mật khẩu.',
        ),
      );
      params.delete('oauthError');
      params.delete('oauthErrorCode');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }

    const syncSession = () => {
      const stored = getStoredSession();
      setActiveSession(stored?.accessToken && stored.user ? stored : null);
    };

    const hasPendingOAuthTicket = Boolean(
      (params.get('oauthTicket') ?? params.get('oauth_ticket') ?? '').trim(),
    );
    if (!hasPendingOAuthTicket) {
      syncSession();
    }

    const unsubscribe = subscribeSession(syncSession);
    return () => {
      unsubscribe();
    };
  }, []);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setErrorMessage(null);

    const res = await apiFetch<LoginResponse>('/bff/v1/auth/register', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone.trim() || undefined,
        password,
      }),
    });

    if (res.ok && res.data?.accessToken) {
      clearGuestDwellState();
      setStoredSession({
        accessToken: res.data.accessToken,
        csrfToken: res.data.csrfToken,
        user: res.data.user,
      });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('atelier:session-changed'));
      }
      router.push(callbackUrl);
      return;
    }

    const errorCode = String(res.error?.code ?? '');
    if (errorCode === 'EMAIL_BOUND_TO_OAUTH' || res.status === 409) {
      setErrorMessage(
        res.error?.message ||
          'Email này đã được tạo qua đăng nhập nhanh bằng Google/GitHub nên không thể đăng ký tài khoản mới. Vui lòng tiếp tục đăng nhập bằng Google/GitHub.',
      );
    } else {
      setErrorMessage(
        res.error?.message ||
          'Đăng ký không thành công. Kiểm tra email và mật khẩu (tối thiểu 8 ký tự).',
      );
    }
    setLoading(false);
  };

  const handleSwitchAccountLogout = async () => {
    setLoggingOut(true);
    setErrorMessage(null);
    await logoutCustomer();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('atelier:session-changed'));
    }
    setActiveSession(null);
    setLoggingOut(false);
  };

  const loginHref = buildAuthHref('/dang-nhap', preservedQuery);
  const registerHref = buildAuthHref('/dang-ky', preservedQuery);
  const exploreHref = resolveExploreHref(callbackUrl);
  const activeUser = activeSession?.user ?? null;
  const tierLabel = activeUser ? formatTierLabel(activeUser.loyaltyTier) : null;

  return (
    <InnerPageFrame>
      <AtelierAuthShell
        eyebrow={activeUser ? 'Phiên đăng nhập hiện tại' : 'Thành viên TryVibe Fashion Store'}
        title={activeUser ? 'Chào mừng trở lại' : 'Tạo tài khoản mới'}
        subtitle={
          activeUser
            ? 'Bạn đang đăng nhập tài khoản TryVibe Fashion Store. Tiếp tục hành trình mua sắm hoặc đăng xuất để tạo tài khoản khác.'
            : 'Lưu hồ sơ số đo chuẩn xác, đồng bộ giỏ đồ phối sẵn và nhận hạn mức phòng thử đồ AI miễn phí mỗi ngày.'
        }
        activeTab={activeUser ? undefined : 'register'}
        loginHref={loginHref}
        registerHref={registerHref}
        footer={
          activeUser ? (
            <span>
              Bảo mật phiên bởi <strong className="font-semibold text-[#111111]">TryVibe Fashion Store</strong>
            </span>
          ) : (
            <>
              Đã có tài khoản?{' '}
              <Link
                href={loginHref}
                className="font-semibold text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:decoration-[#111111]"
              >
                Đăng nhập ngay
              </Link>
            </>
          )
        }
      >
        {activeUser ? (
          <div data-testid="already-logged-in-card" className="space-y-5">
            <div className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-4">
              <div className="flex items-center gap-3.5">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#111111] text-base font-semibold tracking-wide text-[#FFFFFF]">
                  {getInitials(activeUser.fullName, activeUser.email)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-[#111111]">
                    {activeUser.fullName}
                  </p>
                  <p className="truncate text-xs text-[#666660]">
                    {activeUser.email}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#111111]">
                      {formatRoleLabel(activeUser)}
                    </span>
                    {tierLabel ? (
                      <span className="inline-flex items-center rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-medium tracking-[0.06em] text-[#FFFFFF]">
                        {tierLabel}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-2.5">
              <AtelierGoldButton
                type="button"
                data-testid="welcome-back-account-btn"
                onClick={() => router.push('/tai-khoan')}
              >
                Vào Tài khoản của tôi
              </AtelierGoldButton>

              <Link
                href={exploreHref}
                data-testid="welcome-back-explore-btn"
                className="flex w-full items-center justify-center rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
              >
                Tiếp tục khám phá
              </Link>

              <button
                type="button"
                disabled={loggingOut}
                data-testid="welcome-back-logout-btn"
                onClick={() => void handleSwitchAccountLogout()}
                className="flex w-full items-center justify-center rounded-xl px-4 py-2 text-xs font-medium text-[#666660] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:text-[#C81E1E] disabled:opacity-50"
              >
                {loggingOut
                  ? 'Đang đăng xuất...'
                  : 'Đăng xuất để đổi tài khoản'}
              </button>
            </div>
          </div>
        ) : (
          <>
            {authRequiredReason ? (
              <div
                role="status"
                data-testid="auth-required-banner"
                className="mb-4 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-3 text-xs leading-relaxed text-[#111111]"
              >
                Vui lòng đăng nhập hoặc đăng ký tài khoản thành viên TryVibe để
                tiếp tục sử dụng dịch vụ bạn vừa chọn.
              </div>
            ) : null}

            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="block text-xs">
                <label
                  htmlFor="register-fullname"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
                >
                  Họ và tên
                </label>
                <input
                  id="register-fullname"
                  name="fullName"
                  type="text"
                  autoComplete="name"
                  required
                  disabled={loading}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Nguyễn Minh Anh"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="register-email"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
                >
                  Email
                </label>
                <input
                  id="register-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  disabled={loading}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="ten@gmail.com"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="register-phone"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
                >
                  Số điện thoại (tùy chọn)
                </label>
                <input
                  id="register-phone"
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  disabled={loading}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="0901234567"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="register-password"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
                >
                  Mật khẩu (tối thiểu 8 ký tự)
                </label>
                <AtelierPasswordInput
                  id="register-password"
                  name="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  disabled={loading}
                  placeholder="Tối thiểu 8 ký tự"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="register-error-alert"
                  className="rounded-xl border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
                >
                  {errorMessage}
                </p>
              ) : null}

              <AtelierGoldButton
                type="submit"
                loading={loading}
                loadingText="Đang khởi tạo..."
              >
                Đăng ký thành viên
              </AtelierGoldButton>
            </form>

            <SocialOAuthButtons
              mode="register"
              returnTo={callbackUrl}
              disabled={loading}
              onInlineError={setErrorMessage}
            />
          </>
        )}
      </AtelierAuthShell>
    </InnerPageFrame>
  );
}
