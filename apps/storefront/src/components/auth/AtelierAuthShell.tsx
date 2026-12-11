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
    transform: translate3d(0, 14px, 0);
  }
  100% {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}

.atelier-auth-enter {
  animation: atelierAuthFadeUp 0.55s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-auth-stagger-1 {
  animation: atelierAuthFadeUp 0.52s cubic-bezier(0.22, 1, 0.36, 1) 0.06s both;
}

.atelier-auth-stagger-2 {
  animation: atelierAuthFadeUp 0.52s cubic-bezier(0.22, 1, 0.36, 1) 0.12s both;
}

.atelier-auth-stagger-3 {
  animation: atelierAuthFadeUp 0.52s cubic-bezier(0.22, 1, 0.36, 1) 0.18s both;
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

function SparkleMirrorIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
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

function TailoringSyncIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M7 9h10" />
      <path d="M7 13h6" />
      <path d="M15 15l2 2 3-3" />
    </svg>
  );
}

function CrownPrivilegeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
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

const MEMBER_PRIVILEGES = [
  {
    icon: SparkleMirrorIcon,
    title: 'Phòng Thử Đồ AI & Gương Thông Minh',
    detail: 'Ướm thử phom dáng trực quan tức thì, tự xóa ảnh bảo mật sau 15 phút',
  },
  {
    icon: TailoringSyncIcon,
    title: 'Đồng bộ số đo & Phối đồ Mix & Match',
    detail: 'Lưu hồ sơ vóc dáng và bộ phối cá nhân xuyên suốt thiết bị',
  },
  {
    icon: CrownPrivilegeIcon,
    title: 'Đặc quyền VIP & Ưu đãi Bộ sưu tập Mùa',
    detail: 'Đặt trước thiết kế giới hạn và hưởng đặc quyền thành viên',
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
      className="relative w-full overflow-hidden bg-[#FBF7EF] text-[#1F1814]"
    >
      <style>{ATELIER_AUTH_STYLES}</style>

      <div className="grid min-h-[calc(100vh-88px)] grid-cols-1 lg:grid-cols-12">
        {/* Desktop Quiet Luxury Architectural Editorial Panel (7 / 12 columns ~58%) */}
        <aside
          aria-label="Không gian thành viên TryVibe Fashion Store"
          className="relative hidden overflow-hidden bg-[#1F1814] lg:col-span-7 lg:flex lg:flex-col lg:justify-between lg:p-10 xl:p-12"
        >
          {/* Quiet Luxury Architectural Gradient & Monogram Stage */}
          <div className="pointer-events-none absolute inset-0">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_72%_28%,rgba(235,207,143,0.22),rgba(176,138,74,0.08)_38%,rgba(31,24,20,0.96)_76%,#18120E_100%)]" />
            <div className="absolute inset-4 rounded-[22px] border border-[#D6B485]/22" />
            <div className="absolute inset-8 rounded-[18px] border border-[#D6B485]/10" />
            <div className="absolute top-1/2 right-12 hidden h-[300px] w-[230px] -translate-y-1/2 flex-col items-center justify-center rounded-t-full border border-[#D6B485]/22 bg-gradient-to-b from-[#FBF7EF]/6 via-[#B08A4A]/5 to-transparent xl:flex">
              <span className="font-editorial text-5xl font-light tracking-[0.22em] text-[#EBCF8F]/65">
                T&amp;V
              </span>
              <span className="mt-2 text-[9px] uppercase tracking-[0.34em] text-[#EBD9B4]/55">
                QUIET LUXURY
              </span>
            </div>
          </div>

          {/* Top Editorial Bar */}
          <div className="relative z-10 flex items-center justify-between gap-4">
            <div className="inline-flex items-center gap-2.5 rounded-full border border-[#D6B485]/35 bg-[#1F1814]/55 px-4 py-1.5 backdrop-blur-md">
              <span className="h-1.5 w-1.5 rounded-full bg-[#D6B485]" />
              <span className="text-[10px] font-medium uppercase tracking-[0.28em] text-[#FBF7EF]">
                TryVibe Store · Hà Nội &amp; TP.HCM
              </span>
            </div>

            <div className="inline-flex items-center gap-2 rounded-full border border-[#D6B485]/30 bg-[#1F1814]/55 px-3.5 py-1.5 text-[10.5px] tracking-[0.14em] text-[#EBD9B4] backdrop-blur-md">
              <span className="font-medium text-[#FBF7EF]">
                Thành viên TryVibe
              </span>
            </div>
          </div>

          {/* Bottom Editorial Quote + 3 Member Privileges */}
          <div className="relative z-10 max-w-xl">
            <p className="text-[10.5px] font-medium uppercase tracking-[0.3em] text-[#D6B485]">
              Thời trang may sẵn đương đại
            </p>
            <blockquote className="font-editorial mt-2.5 text-[28px] font-light italic leading-[1.24] text-[#FBF7EF] xl:text-[33px]">
              “Vẻ đẹp vượt thời gian bắt đầu từ sự vừa vặn hoàn mỹ dành riêng cho
              bạn.”
            </blockquote>
            <p className="mt-2 text-xs tracking-[0.04em] text-[#EBD9B4]/85">
              TryVibe Fashion Store — Tuyển chọn chất liệu tự nhiên &amp; Phòng Thử Đồ AI riêng tư
            </p>

            <div className="my-5 h-px w-16 bg-gradient-to-r from-[#D6B485] via-[#B88B4A]/60 to-transparent" />

            {/* 3 Refined Member Privilege Highlights */}
            <ul className="space-y-2.5">
              {MEMBER_PRIVILEGES.map((item) => {
                const Icon = item.icon;
                return (
                  <li
                    key={item.title}
                    className="flex items-start gap-3 rounded-2xl border border-[#D6B485]/18 bg-[#1F1814]/45 px-3.5 py-2.5 backdrop-blur-md"
                  >
                    <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#D6B485]/40 bg-[#B88B4A]/20 text-[#EBCF8F]">
                      <Icon />
                    </span>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-medium leading-snug text-[#FBF7EF]">
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-snug text-[#EBD9B4]/75">
                        {item.detail}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>

        {/* Mobile Compact Editorial Header Banner */}
        <div className="relative h-44 overflow-hidden bg-[radial-gradient(ellipse_at_75%_20%,rgba(235,207,143,0.22),rgba(31,24,20,0.96)_68%,#18120E_100%)] sm:h-52 lg:hidden">
          <div className="pointer-events-none absolute inset-3 rounded-2xl border border-[#D6B485]/20" />
          <div className="relative z-10 flex h-full flex-col justify-between px-5 pb-10 pt-5">
            <div className="inline-flex w-fit items-center gap-2 rounded-full border border-[#D6B485]/35 bg-[#1F1814]/55 px-3 py-1 backdrop-blur-md">
              <span className="h-1.5 w-1.5 rounded-full bg-[#D6B485]" />
              <span className="text-[9.5px] font-medium uppercase tracking-[0.26em] text-[#FBF7EF]">
                TryVibe Store
              </span>
            </div>
            <div>
              <p className="font-editorial text-xl font-light italic leading-snug text-[#FBF7EF]">
                Không gian thời trang &amp; Phòng thử đồ AI dành riêng cho bạn
              </p>
              <p className="mt-1 text-[11px] text-[#EBD9B4]/80">
                TryVibe Fashion Store · Đặc quyền thành viên
              </p>
            </div>
          </div>
        </div>

        {/* Right Editorial Ivory Auth Panel (5 / 12 columns ~42%) */}
        <div className="relative flex items-center justify-center bg-[radial-gradient(ellipse_80%_55%_at_50%_0%,rgba(214,180,133,0.18),transparent_72%)] px-4 pb-10 pt-0 sm:px-8 lg:col-span-5 lg:px-8 lg:py-8 xl:px-12">
          <div className="atelier-auth-enter relative z-10 -mt-7 w-full max-w-[448px] overflow-hidden rounded-[28px] border border-[#B88B4A]/30 bg-[#FFFDF9]/95 p-6 shadow-[0_28px_72px_-28px_rgba(31,24,20,0.22),0_4px_18px_-6px_rgba(184,139,74,0.12)] backdrop-blur-md sm:p-8 lg:mt-0">
            {/* Subtle Champagne Gold Top Accent Hairline & Ambient Glow */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-[#B88B4A] to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-16 left-1/2 h-32 w-64 -translate-x-1/2 rounded-full bg-[#D6B485]/22 blur-2xl"
            />

            {/* Header */}
            <header className="atelier-auth-stagger-1 relative">
              {eyebrow ? (
                <p className="atelier-eyebrow inline-flex items-center gap-2 text-[#8A672C]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#B88B4A]" />
                  <span>{eyebrow}</span>
                </p>
              ) : null}
              <h1 className="font-editorial mt-2 text-[32px] font-light leading-[1.12] tracking-[-0.01em] text-[#1F1814] sm:text-[36px]">
                {title}
              </h1>
              {subtitle ? (
                <p className="mt-2 text-[12.5px] leading-relaxed text-[#6E5D4F]">
                  {subtitle}
                </p>
              ) : null}
            </header>

            {/* Optional Animated Login / Register Tab Switcher */}
            {activeTab ? (
              <nav
                aria-label="Chuyển đổi đăng nhập và đăng ký"
                className="atelier-auth-stagger-2 relative mt-5 grid grid-cols-2 rounded-full border border-[#B88B4A]/30 bg-[#F4EBDA]/75 p-1"
              >
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute bottom-1 left-1 top-1 w-[calc(50%-4px)] rounded-full bg-[#1F1814] shadow-[0_6px_16px_-6px_rgba(31,24,20,0.6)] transition-transform duration-300 ease-out motion-reduce:transition-none ${
                    activeTab === 'register'
                      ? 'translate-x-full'
                      : 'translate-x-0'
                  }`}
                />
                <Link
                  href={loginHref}
                  data-testid="auth-shell-tab-login"
                  aria-current={activeTab === 'login' ? 'page' : undefined}
                  className={`relative z-10 flex items-center justify-center rounded-full py-2 text-[11px] font-medium uppercase tracking-[0.16em] transition-colors duration-200 ${
                    activeTab === 'login'
                      ? 'text-[#EBCF8F]'
                      : 'text-[#6E5D4F] hover:text-[#1F1814]'
                  }`}
                >
                  Đăng nhập
                </Link>
                <Link
                  href={registerHref}
                  data-testid="auth-shell-tab-register"
                  aria-current={activeTab === 'register' ? 'page' : undefined}
                  className={`relative z-10 flex items-center justify-center rounded-full py-2 text-[11px] font-medium uppercase tracking-[0.16em] transition-colors duration-200 ${
                    activeTab === 'register'
                      ? 'text-[#EBCF8F]'
                      : 'text-[#6E5D4F] hover:text-[#1F1814]'
                  }`}
                >
                  Đăng ký mới
                </Link>
              </nav>
            ) : null}

            {/* Primary Form / Card Content */}
            <div className="atelier-auth-stagger-3 relative mt-5">
              {children}
            </div>

            {/* Optional Footer Slot */}
            {footer ? (
              <footer className="relative mt-6 border-t border-[#B88B4A]/20 pt-4 text-center text-xs text-[#7A6A5B]">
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
        className={`w-full rounded-2xl border border-[#B88B4A]/35 bg-white py-2.5 pl-4 pr-11 text-sm text-[#1F1814] placeholder:text-[#9A8B7C] outline-none transition-all duration-200 focus:border-[#B88B4A] focus:shadow-[0_0_0_4px_rgba(214,180,133,0.18)] focus:ring-1 focus:ring-[#D6B485]/60 disabled:cursor-not-allowed disabled:opacity-60 ${className}`.trim()}
      />
      <button
        type="button"
        data-testid={toggleTestId}
        disabled={disabled}
        aria-label={visible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
        aria-pressed={visible}
        title={visible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
        onClick={() => setVisible((prev) => !prev)}
        className="absolute right-2 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-xl text-[#7A6A5B] transition-colors duration-150 hover:bg-[#F4EBDA]/80 hover:text-[#1F1814] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B88B4A]/60 disabled:cursor-not-allowed disabled:opacity-50"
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
      className={`group relative isolate inline-flex items-center justify-center gap-2.5 overflow-hidden rounded-full border border-[#B88B4A]/45 bg-[#1F1814] px-6 py-3 text-xs font-medium uppercase tracking-[0.2em] text-[#EBCF8F] shadow-[0_12px_28px_-14px_rgba(31,24,20,0.65)] transition-all duration-200 hover:border-[#D6B485]/80 hover:bg-[#2A201A] hover:shadow-[0_16px_34px_-16px_rgba(184,139,74,0.45)] active:scale-[0.985] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-55 ${
        fullWidth ? 'w-full' : ''
      } ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 -left-1/2 z-[1] w-1/2 -skew-x-[22deg] bg-gradient-to-r from-transparent via-[#FFF5D6]/38 to-transparent opacity-0 transition-none group-hover:translate-x-[380%] group-hover:opacity-100 group-hover:transition-transform group-hover:duration-700 group-hover:ease-out group-disabled:hidden motion-reduce:hidden"
      />
      {loading ? (
        <>
          <span
            aria-hidden="true"
            className="relative z-[2] h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[#EBCF8F]/35 border-t-[#EBCF8F] motion-reduce:animate-none"
          />
          <span className="relative z-[2]">{loadingText ?? children}</span>
        </>
      ) : (
        <span className="relative z-[2]">{children}</span>
      )}
    </button>
  );
}
