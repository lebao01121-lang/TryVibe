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
} from '@/components/auth/AtelierAuthShell';
import { InnerPageFrame } from '@/components/layout/InnerPageFrame';
import {
  apiFetch,
  clearStoredSession,
  getStoredSession,
  setStoredSession,
  subscribeSession,
  type ApiFetchResult,
  type StoredSession,
} from '@/lib/api-client';
import { clearGuestDwellState } from '@/lib/auth-gate';

const inFlightTicketExchanges = new Map<
  string,
  Promise<ApiFetchResult<LoginResponse>>
>();

const INPUT_CLASS =
  'mt-1.5 w-full rounded-2xl border border-[#B88B4A]/35 bg-white px-4 py-2.5 text-sm text-[#1F1814] placeholder:text-[#9A8B7C] outline-none transition-all duration-200 focus:border-[#B88B4A] focus:shadow-[0_0_0_4px_rgba(214,180,133,0.18)] focus:ring-1 focus:ring-[#D6B485]/60 disabled:cursor-not-allowed disabled:opacity-60';

function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return '/tai-khoan';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/tai-khoan';
  }
  return trimmed;
}

function resolveExploreHref(callbackUrl: string): string {
  if (
    !callbackUrl ||
    callbackUrl === '/tai-khoan' ||
    callbackUrl.startsWith('/dang-nhap') ||
    callbackUrl.startsWith('/dang-ky') ||
    callbackUrl.startsWith('/quen-mat-khau')
  ) {
    return '/';
  }
  return callbackUrl;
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

  if (rawCallbackUrl && rawCallbackUrl.startsWith('/') && !rawCallbackUrl.startsWith('//')) {
    next.set('callbackUrl', rawCallbackUrl);
  }
  if (rawReturnTo && rawReturnTo.startsWith('/') && !rawReturnTo.startsWith('//')) {
    next.set('returnTo', rawReturnTo);
  }
  if (rawReason) {
    next.set('reason', rawReason);
  }
  return next.toString();
}

function formatRoleLabel(user: UserSummaryDto): string {
  const roles = user.roles ?? [];
  if (roles.includes('SUPER_ADMIN')) return 'Quản trị viên Atelier';
  if (roles.includes('WAREHOUSE_MANAGER')) return 'Quản lý Kho';
  if (roles.includes('SUPPLIER')) return 'Đối tác Atelier';
  return 'Thành viên Atelier';
}

function formatTierLabel(tier?: string): string | null {
  switch (tier) {
    case 'DIAMOND':
      return 'Hạng Kim Cương';
    case 'GOLD':
      return 'Hạng Vàng';
    case 'SILVER':
      return 'Hạng Bạc';
    case 'BRONZE':
      return 'Hạng Đồng';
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

function resolveOAuthErrorMessage(
  oauthError: string | null,
  oauthErrorCode: string | null,
): string {
  if (oauthError && oauthError.trim().length > 0) {
    return oauthError.trim();
  }
  switch (oauthErrorCode) {
    case 'OAUTH_LOCAL_ACCOUNT_CONFLICT':
      return 'Email này đã được đăng ký tài khoản trên website. Không thể đăng nhập nhanh bằng Google/GitHub — vui lòng đăng nhập bằng Email & Mật khẩu.';
    case 'OAUTH_PROVIDER_MISMATCH':
      return 'Email này đã được liên kết với phương thức đăng nhập nhanh khác. Vui lòng chọn đúng nhà cung cấp đã tạo tài khoản.';
    case 'OAUTH_NOT_CONFIGURED':
      return 'Phương thức đăng nhập nhanh này chưa được cấu hình khóa OAuth2 trên máy chủ.';
    case 'OAUTH_CANCELLED':
      return 'Bạn đã hủy quá trình đăng nhập nhanh. Vui lòng thử lại nếu muốn tiếp tục.';
    case 'OAUTH_STATE_INVALID':
      return 'Phiên xác thực OAuth2 không hợp lệ hoặc đã hết hạn. Vui lòng bấm đăng nhập lại.';
    case 'OAUTH_EMAIL_UNVERIFIED':
      return 'Tài khoản Google/GitHub chưa xác minh email nên không thể đăng nhập nhanh.';
    case 'OAUTH_PROVIDER_ERROR':
      return 'Không thể kết nối tới nhà cung cấp OAuth2. Vui lòng thử lại sau giây lát.';
    case 'OAUTH_TICKET_INVALID':
      return 'Mã xác thực đăng nhập nhanh đã hết hạn hoặc đã được sử dụng. Vui lòng đăng nhập lại.';
    case 'ADMIN_OAUTH_FORBIDDEN':
      return 'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.';
    default:
      return 'Đăng nhập nhanh không thành công. Vui lòng thử lại hoặc sử dụng Email & Mật khẩu.';
  }
}

function cleanOAuthQueryParams(): void {
  if (typeof window === 'undefined') return;
  const current = new URL(window.location.href);
  let changed = false;
  for (const key of [
    'oauthTicket',
    'oauth_ticket',
    'oauthError',
    'oauthErrorCode',
    'returnTo',
  ]) {
    if (current.searchParams.has(key)) {
      current.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    const nextSearch = current.searchParams.toString();
    const nextUrl = `${current.pathname}${nextSearch ? `?${nextSearch}` : ''}${current.hash}`;
    window.history.replaceState({}, '', nextUrl);
  }
}

export default function CustomerLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [oauthExchanging, setOauthExchanging] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState<string>('/tai-khoan');
  const [preservedQuery, setPreservedQuery] = useState<string>('');
  const [authRequiredReason, setAuthRequiredReason] = useState(false);
  const [activeSession, setActiveSession] = useState<StoredSession | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const params = new URLSearchParams(window.location.search);
    const oauthTicket = (
      params.get('oauthTicket') ??
      params.get('oauth_ticket') ??
      ''
    ).trim();
    const oauthError = params.get('oauthError');
    const oauthErrorCode = params.get('oauthErrorCode');
    const returnTo = sanitizeReturnTo(
      params.get('callbackUrl') ?? params.get('returnTo'),
    );

    setCallbackUrl(returnTo);
    setPreservedQuery(extractPreservedAuthQuery(params));
    setAuthRequiredReason(params.get('reason') === 'auth_required');

    const syncSession = () => {
      const stored = getStoredSession();
      setActiveSession(stored?.accessToken && stored.user ? stored : null);
    };

    const unsubscribe = subscribeSession(syncSession);

    if (oauthError || oauthErrorCode) {
      setErrorMessage(resolveOAuthErrorMessage(oauthError, oauthErrorCode));
      cleanOAuthQueryParams();
      syncSession();
      return () => {
        unsubscribe();
      };
    }

    if (!oauthTicket) {
      syncSession();
      return () => {
        unsubscribe();
      };
    }

    let active = true;
    setOauthExchanging(true);
    setErrorMessage(null);

    let exchangePromise = inFlightTicketExchanges.get(oauthTicket);
    if (!exchangePromise) {
      exchangePromise = apiFetch<LoginResponse>('/bff/v1/auth/oauth/exchange', {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({ ticket: oauthTicket }),
      });
      inFlightTicketExchanges.set(oauthTicket, exchangePromise);
    }

    void exchangePromise.then(async (res) => {
      if (!active) return;
      inFlightTicketExchanges.delete(oauthTicket);
      cleanOAuthQueryParams();

      if (res.ok && res.data?.accessToken) {
        clearGuestDwellState();
        setStoredSession({
          accessToken: res.data.accessToken,
          csrfToken: res.data.csrfToken,
          user: res.data.user,
        });
        window.dispatchEvent(new Event('atelier:session-changed'));
        router.push(returnTo);
        return;
      }

      setErrorMessage(
        res.error?.message ||
          'Không thể hoàn tất đăng nhập nhanh. Mã xác thực đã hết hạn hoặc không hợp lệ.',
      );
      setOauthExchanging(false);
      syncSession();
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [router]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setErrorMessage(null);

    const res = await apiFetch<LoginResponse>('/bff/v1/auth/login', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({ email: email.trim(), password }),
    });

    if (res.ok && res.data) {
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

    setErrorMessage(
      res.error?.message || 'Đăng nhập thất bại. Vui lòng kiểm tra thông tin.',
    );
    setLoading(false);
  };

  const handleSwitchAccountLogout = async () => {
    setLoggingOut(true);
    setErrorMessage(null);
    try {
      await apiFetch('/bff/v1/auth/logout', {
        method: 'POST',
        skipAuthRefresh: true,
      });
    } catch {
      // Best-effort server logout; always clear local session state below
    }
    clearStoredSession();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('atelier:session-changed'));
    }
    setActiveSession(null);
    setLoggingOut(false);
  };

  const loginHref = buildAuthHref('/dang-nhap', preservedQuery);
  const registerHref = buildAuthHref('/dang-ky', preservedQuery);
  const exploreHref = resolveExploreHref(callbackUrl);
  const activeUser = !oauthExchanging ? activeSession?.user ?? null : null;
  const tierLabel = activeUser ? formatTierLabel(activeUser.loyaltyTier) : null;

  return (
    <InnerPageFrame>
      <AtelierAuthShell
        eyebrow={activeUser ? 'Phiên đăng nhập hiện tại' : 'Tài khoản thành viên'}
        title={activeUser ? 'Chào mừng trở lại' : 'Đăng nhập Atelier'}
        subtitle={
          activeUser
            ? 'Tài khoản TryVibe Atelier của bạn đã sẵn sàng đồng bộ hồ sơ số đo, giỏ đồ và phòng thử đồ AI.'
            : 'Đồng bộ hồ sơ số đo cá nhân, giỏ đồ phối sẵn, sổ địa chỉ và hạn mức phòng thử đồ AI hằng ngày.'
        }
        activeTab={activeUser ? undefined : 'login'}
        loginHref={loginHref}
        registerHref={registerHref}
        footer={
          activeUser ? (
            <span>
              Bảo mật phiên bởi <strong className="font-medium text-[#5C4630]">TryVibe Atelier</strong>
            </span>
          ) : (
            <>
              Chưa có tài khoản?{' '}
              <Link
                href={registerHref}
                className="font-medium text-[#8A672C] underline decoration-[#B88B4A]/50 underline-offset-4 transition-colors hover:text-[#1F1814]"
              >
                Đăng ký thành viên mới
              </Link>
            </>
          )
        }
      >
        {activeUser ? (
          <div data-testid="already-logged-in-card" className="space-y-5">
            <div className="rounded-2xl border border-[#B88B4A]/35 bg-[#FBF7EF]/90 p-4">
              <div className="flex items-center gap-3.5">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#B88B4A]/50 bg-[#1F1814] font-editorial text-lg font-medium tracking-wide text-[#EBCF8F]">
                  {getInitials(activeUser.fullName, activeUser.email)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-[#1F1814]">
                    {activeUser.fullName}
                  </p>
                  <p className="truncate text-xs text-[#6E5D4F]">
                    {activeUser.email}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded-full border border-[#B88B4A]/40 bg-[#F4EBDA] px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#6B4E1E]">
                      {formatRoleLabel(activeUser)}
                    </span>
                    {tierLabel ? (
                      <span className="inline-flex items-center rounded-full border border-[#1F1814]/15 bg-white px-2.5 py-0.5 text-[10px] font-medium tracking-[0.06em] text-[#5C4630]">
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
                className="flex w-full items-center justify-center rounded-full border border-[#B88B4A]/45 bg-white px-5 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-[#5C4630] transition-colors duration-200 hover:border-[#8A672C] hover:bg-[#F4EBDA]/70 hover:text-[#1F1814]"
              >
                Tiếp tục khám phá
              </Link>

              <button
                type="button"
                disabled={loggingOut}
                data-testid="welcome-back-logout-btn"
                onClick={() => void handleSwitchAccountLogout()}
                className="flex w-full items-center justify-center rounded-full px-4 py-2 text-xs font-medium text-[#7A6A5B] underline decoration-[#B88B4A]/45 underline-offset-4 transition-colors hover:text-[#8B2E2E] disabled:opacity-50"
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
                className="mb-4 rounded-2xl border border-[#B88B4A]/45 bg-[#F4EBDA]/80 px-4 py-3 text-xs leading-relaxed text-[#5C4630]"
              >
                Vui lòng đăng nhập hoặc đăng ký tài khoản thành viên TryVibe để
                tiếp tục sử dụng dịch vụ bạn vừa chọn.
              </div>
            ) : null}

            {oauthExchanging ? (
              <div
                role="status"
                data-testid="oauth-exchanging-banner"
                className="mb-4 flex items-center gap-3 rounded-2xl border border-[#B88B4A]/40 bg-[#F4EBDA]/80 px-4 py-3 text-xs text-[#5C4630]"
              >
                <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[#B88B4A] border-t-transparent" />
                <span>Đang hoàn tất xác thực nhanh...</span>
              </div>
            ) : null}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="block text-xs">
                <label
                  htmlFor="login-email"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Email
                </label>
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  placeholder="ten@gmail.com"
                  disabled={loading || oauthExchanging}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="block text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="login-password"
                    className="text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                  >
                    Mật khẩu
                  </label>
                  <Link
                    href="/quen-mat-khau"
                    data-testid="login-forgot-password-link"
                    className="text-[11px] font-medium text-[#8A672C] underline decoration-[#B88B4A]/45 underline-offset-4 transition-colors hover:text-[#1F1814]"
                  >
                    Quên mật khẩu?
                  </Link>
                </div>
                <AtelierPasswordInput
                  id="login-password"
                  name="password"
                  autoComplete="current-password"
                  required
                  placeholder="Nhập mật khẩu của bạn"
                  disabled={loading || oauthExchanging}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="auth-error-alert"
                  className="rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-3.5 py-2.5 text-xs leading-relaxed text-[#8B2E2E]"
                >
                  {errorMessage}
                </p>
              ) : null}

              <AtelierGoldButton
                type="submit"
                loading={loading || oauthExchanging}
                loadingText={
                  loading
                    ? 'Đang xác thực...'
                    : 'Đang hoàn tất xác thực nhanh...'
                }
              >
                Đăng nhập
              </AtelierGoldButton>
            </form>

            <SocialOAuthButtons
              mode="login"
              returnTo={callbackUrl}
              disabled={loading || oauthExchanging}
              onInlineError={setErrorMessage}
            />
          </>
        )}
      </AtelierAuthShell>
    </InnerPageFrame>
  );
}
