'use client';

import Link from 'next/link';
import {
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';

const ATELIER_AUTH_STYLES = `
@keyframes atelierAuthFadeUp {
  0% {
    opacity: 0;
    transform: translate3d(0, 12px, 0);
  }
  100% {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}

.atelier-auth-enter {
  animation: atelierAuthFadeUp 0.42s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-auth-stagger-1 {
  animation: atelierAuthFadeUp 0.42s cubic-bezier(0.22, 1, 0.36, 1) 0.05s both;
}

.atelier-auth-stagger-2 {
  animation: atelierAuthFadeUp 0.42s cubic-bezier(0.22, 1, 0.36, 1) 0.1s both;
}

.atelier-auth-stagger-3 {
  animation: atelierAuthFadeUp 0.42s cubic-bezier(0.22, 1, 0.36, 1) 0.15s both;
}

@media (prefers-reduced-motion: reduce) {
  .atelier-auth-enter,
  .atelier-auth-stagger-1,
  .atelier-auth-stagger-2,
  .atelier-auth-stagger-3 {
    animation: none !important;
    transform: none !important;
    opacity: 1 !important;
  }
}
`;

export interface AtelierAuthShellProps {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  activeTab?: 'login' | 'register';
  loginHref?: string;
  registerHref?: string;
  children: ReactNode;
  footer?: ReactNode;
}

function VipTierIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M3 18h18" />
      <path d="M5 15L3 7l5 4 4-6 4 6 5-4-2 8H5z" />
    </svg>
  );
}

function WarrantyShieldIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  );
}

function SparkleMirrorIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 3l1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7L5.5 9.5l4.6-1.8L12 3z" />
      <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
    </svg>
  );
}

const MEMBER_PRIVILEGES = [
  {
    icon: VipTierIcon,
    title: 'VIP Trục Kép · Giảm trọn đời 5%–15% & 6 Hạng thẻ',
    detail: 'Chiết khấu VIP 5%–15% trọn đời (từ 1 triệu) & 6 Hạng thẻ 12 tháng: Member → Diamond',
  },
  {
    icon: WarrantyShieldIcon,
    title: 'Freeship từ 50.000₫ · Bảo hành 365 ngày & Đổi trả 14 ngày',
    detail: '100% Miễn phí ship đơn từ 50.000₫ · Bảo hành đường may, khóa kéo, keo đế theo SĐT',
  },
  {
    icon: SparkleMirrorIcon,
    title: 'Studio Phối Đồ Nam 3D & Giữ hàng 0₫ tại shop',
    detail: 'Đồng bộ số đo Nam (S–XXL, Quần 29–36, Giày 39–45) và giữ mẫu 24h tại cửa hàng gần nhất',
  },
] as const;

export function AtelierAuthShell({
  eyebrow = 'TryVibe Membership',
  title,
  subtitle,
  activeTab,
  loginHref = '/dang-nhap',
  registerHref = '/dang-ky',
  children,
  footer,
}: AtelierAuthShellProps) {
  return (
    <section
      data-testid="atelier-auth-shell"
      className="relative w-full overflow-hidden bg-[#FFFFFF] text-[#111111]"
    >
      <style>{ATELIER_AUTH_STYLES}</style>

      <div className="grid min-h-[calc(100vh-88px)] grid-cols-1 lg:grid-cols-12">
        {/* Desktop Minimalist Monochrome Brand Panel */}
        <aside
          aria-label="Không gian thành viên TryVibe Fashion Store"
          className="relative hidden overflow-hidden border-r border-[#E5E5E3] bg-[#111111] text-[#FFFFFF] lg:col-span-6 lg:flex lg:flex-col lg:justify-between lg:p-10 xl:col-span-7 xl:p-14"
        >
          <div className="pointer-events-none absolute inset-0 opacity-20">
            <div className="absolute inset-6 rounded-2xl border border-white/15" />
          </div>

          <div className="relative z-10 flex items-center justify-between gap-4">
            <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/5 px-3.5 py-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-[#FFFFFF]" />
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.22em] text-[#FFFFFF]">
                TryVibe Fashion Store · Hà Nội &amp; TP.HCM
              </span>
            </div>

            <span className="rounded-full border border-white/15 bg-white/5 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.16em] text-white/80">
              VIP 5%–15% · Freeship 50K
            </span>
          </div>

          <div className="relative z-10 max-w-xl">
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.22em] text-white/65">
              Mặc Bền · Mặc Mềm · Không Lỗi Mốt
            </p>
            <h2 className="mt-3 text-3xl font-semibold leading-tight tracking-[-0.02em] text-[#FFFFFF] xl:text-4xl">
              Một tài khoản cho toàn bộ đơn hàng, hạng VIP &amp; bảo hành 365 ngày.
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-white/70">
              TryVibe Fashion Store — Thời trang thiết yếu &amp; công nghệ mặc hằng ngày,
              tích điểm minh bạch theo SĐT trên cả trực tuyến và cửa hàng.
            </p>

            <div className="my-6 h-px w-16 bg-white/25" />

            <ul className="space-y-2.5">
              {MEMBER_PRIVILEGES.map((item) => {
                const Icon = item.icon;
                return (
                  <li
                    key={item.title}
                    className="flex items-start gap-3 rounded-xl border border-white/12 bg-white/[0.04] px-4 py-3"
                  >
                    <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/20 bg-white/10 text-[#FFFFFF]">
                      <Icon />
                    </span>
                    <div className="min-w-0">
                      <p className="text-[13px] font-semibold leading-snug text-[#FFFFFF]">
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-xs leading-snug text-white/65">
                        {item.detail}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>

        {/* Mobile Compact Brand Banner */}
        <div className="bg-[#111111] px-5 py-7 text-[#FFFFFF] lg:hidden">
          <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/5 px-3 py-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[#FFFFFF]" />
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.2em]">
              TryVibe Fashion Store
            </span>
          </div>
          <p className="mt-3 text-xl font-semibold leading-snug tracking-[-0.01em]">
            Thành viên VIP giảm trọn đời 5%–15% &amp; Freeship từ 50.000₫
          </p>
          <p className="mt-1 text-xs text-white/70">
            Đồng bộ đơn hàng, giữ hàng 0₫ tại shop và Phòng Thử Đồ AI.
          </p>
        </div>

        {/* Right Minimalist Retail Light Auth Panel */}
        <div className="flex items-center justify-center bg-[#F6F6F5] px-4 py-8 sm:px-8 lg:col-span-6 lg:px-10 xl:col-span-5">
          <div className="atelier-auth-enter w-full max-w-[448px] rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-sm sm:p-8">
            <header className="atelier-auth-stagger-1">
              {eyebrow ? (
                <p className="inline-flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#111111]" />
                  <span>{eyebrow}</span>
                </p>
              ) : null}
              <h1 className="mt-2 text-2xl font-bold leading-tight tracking-[-0.02em] text-[#111111] sm:text-3xl">
                {title}
              </h1>
              {subtitle ? (
                <p className="mt-2 text-[13px] leading-relaxed text-[#666660]">
                  {subtitle}
                </p>
              ) : null}
            </header>

            {activeTab ? (
              <nav
                aria-label="Chuyển đổi đăng nhập và đăng ký"
                className="atelier-auth-stagger-2 relative mt-5 grid grid-cols-2 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-1"
              >
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute bottom-1 left-1 top-1 w-[calc(50%-4px)] rounded-lg bg-[#111111] transition-transform duration-200 ease-out motion-reduce:transition-none ${
                    activeTab === 'register'
                      ? 'translate-x-full'
                      : 'translate-x-0'
                  }`}
                />
                <Link
                  href={loginHref}
                  data-testid="auth-shell-tab-login"
                  aria-current={activeTab === 'login' ? 'page' : undefined}
                  className={`relative z-10 flex items-center justify-center rounded-lg py-2 text-xs font-semibold uppercase tracking-[0.12em] transition-colors ${
                    activeTab === 'login'
                      ? 'text-[#FFFFFF]'
                      : 'text-[#666660] hover:text-[#111111]'
                  }`}
                >
                  Đăng nhập
                </Link>
                <Link
                  href={registerHref}
                  data-testid="auth-shell-tab-register"
                  aria-current={activeTab === 'register' ? 'page' : undefined}
                  className={`relative z-10 flex items-center justify-center rounded-lg py-2 text-xs font-semibold uppercase tracking-[0.12em] transition-colors ${
                    activeTab === 'register'
                      ? 'text-[#FFFFFF]'
                      : 'text-[#666660] hover:text-[#111111]'
                  }`}
                >
                  Đăng ký mới
                </Link>
              </nav>
            ) : null}

            <div className="atelier-auth-stagger-3 mt-5">{children}</div>

            {footer ? (
              <footer className="mt-6 border-t border-[#E5E5E3] pt-4 text-center text-xs text-[#666660]">
                {footer}
              </footer>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export interface AtelierPasswordInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  wrapperClassName?: string;
  'data-testid'?: string;
  toggleTestId?: string;
}

function EyeOpenIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={17}
      height={17}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeClosedIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={17}
      height={17}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.2 0-10-7-10-7a18.9 18.9 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c6.2 0 10 8 10 8a18.6 18.6 0 0 1-2.16 3.19" />
      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </svg>
  );
}

export function AtelierPasswordInput({
  id,
  name,
  value,
  onChange,
  placeholder,
  autoComplete,
  required,
  minLength,
  disabled,
  className = '',
  wrapperClassName = 'mt-1.5',
  toggleTestId,
  'data-testid': dataTestId,
  ...rest
}: AtelierPasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <div className={`relative ${wrapperClassName}`.trim()}>
      <input
        {...rest}
        id={id}
        name={name}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        autoComplete={autoComplete}
        required={required}
        minLength={minLength}
        disabled={disabled}
        data-testid={dataTestId}
        className={`w-full rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] py-2.5 pl-3.5 pr-11 text-sm text-[#111111] placeholder:text-[#666660]/70 outline-none transition-colors focus:border-[#111111] focus:ring-2 focus:ring-[#111111]/10 disabled:cursor-not-allowed disabled:opacity-60 ${className}`.trim()}
      />
      <button
        type="button"
        data-testid={toggleTestId}
        disabled={disabled}
        aria-label={visible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
        aria-pressed={visible}
        title={visible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
        onClick={() => setVisible((prev) => !prev)}
        className="absolute right-2 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-[#666660] transition-colors hover:bg-[#F6F6F5] hover:text-[#111111] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]/30 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {visible ? <EyeClosedIcon /> : <EyeOpenIcon />}
      </button>
    </div>
  );
}

export interface AtelierGoldButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  loadingText?: string;
  fullWidth?: boolean;
  'data-testid'?: string;
}

export function AtelierGoldButton({
  type = 'button',
  loading = false,
  loadingText,
  fullWidth = true,
  disabled,
  className = '',
  children,
  'data-testid': dataTestId,
  ...rest
}: AtelierGoldButtonProps) {
  const isDisabled = Boolean(disabled || loading);

  return (
    <button
      {...rest}
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      data-testid={dataTestId}
      className={`inline-flex items-center justify-center gap-2 rounded-xl bg-[#111111] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#27272A] active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-55 ${
        fullWidth ? 'w-full' : ''
      } ${className}`.trim()}
    >
      {loading ? (
        <>
          <span
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-white/30 border-t-[#FFFFFF] motion-reduce:animate-none"
          />
          <span>{loadingText ?? children}</span>
        </>
      ) : (
        <span>{children}</span>
      )}
    </button>
  );
}

const KNOWN_OAUTH_ERROR_MESSAGES_VI: Readonly<Record<string, string>> = {
  OAUTH_LOCAL_ACCOUNT_CONFLICT:
    'Email này đã được đăng ký tài khoản trên website. Không thể đăng nhập nhanh bằng Google/GitHub — vui lòng đăng nhập bằng Email & Mật khẩu.',
  OAUTH_PROVIDER_MISMATCH:
    'Email này đã được liên kết với phương thức đăng nhập nhanh khác. Vui lòng chọn đúng nhà cung cấp đã tạo tài khoản.',
  OAUTH_NOT_CONFIGURED:
    'Phương thức đăng nhập nhanh này chưa được cấu hình khóa OAuth2 trên máy chủ.',
  OAUTH_CANCELLED:
    'Bạn đã hủy quá trình đăng nhập nhanh. Vui lòng thử lại nếu muốn tiếp tục.',
  ACCESS_DENIED:
    'Bạn đã hủy quá trình đăng nhập nhanh. Vui lòng thử lại nếu muốn tiếp tục.',
  OAUTH_STATE_INVALID:
    'Phiên xác thực OAuth2 không hợp lệ hoặc đã hết hạn. Vui lòng bấm đăng nhập lại.',
  OAUTH_EMAIL_UNVERIFIED:
    'Tài khoản Google/GitHub chưa xác minh email nên không thể đăng nhập nhanh.',
  OAUTH_PROVIDER_ERROR:
    'Không thể kết nối tới nhà cung cấp OAuth2. Vui lòng thử lại sau giây lát.',
  OAUTH_TICKET_INVALID:
    'Mã xác thực đăng nhập nhanh đã hết hạn hoặc đã được sử dụng. Vui lòng đăng nhập lại.',
  OAUTH_RAW_IP_ORIGIN_UNSUPPORTED:
    'Google OAuth2 không cho phép đăng nhập trực tiếp trên địa chỉ IP nội bộ trần (192.168.x.x). Vui lòng mở qua http://localhost:3000 (VS Code Port Forwarding), link HTTPS Dev Tunnel (*.devtunnels.ms), hoặc <ip>.nip.io:3000.',
  ADMIN_OAUTH_FORBIDDEN:
    'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.',
};

export function resolveSafeOAuthErrorMessageVi(
  oauthError: string | null | undefined,
  oauthErrorCode: string | null | undefined,
  fallbackMessageVi = 'Đăng nhập nhanh không thành công. Vui lòng thử lại hoặc sử dụng Email & Mật khẩu.',
): string {
  for (const candidate of [oauthErrorCode, oauthError]) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().toUpperCase();
    if (!normalized || normalized.length > 64) continue;
    if (Object.hasOwn(KNOWN_OAUTH_ERROR_MESSAGES_VI, normalized)) {
      return KNOWN_OAUTH_ERROR_MESSAGES_VI[normalized]!;
    }
  }
  return fallbackMessageVi;
}
