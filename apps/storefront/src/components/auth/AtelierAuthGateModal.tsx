'use client';

import Link from 'next/link';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { LoginResponse } from '@atelier/contracts';
import { SocialOAuthButtons } from '@/components/SocialOAuthButtons';
import { apiFetch, setStoredSession } from '@/lib/api-client';
import {
  describePendingIntentForGate,
  getCurrentReturnPath,
  type AuthGateMode,
  type AuthGateTriggerReason,
  type PendingServiceIntent,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';

export interface AtelierAuthGateModalProps {
  open: boolean;
  reason: AuthGateTriggerReason;
  mode: AuthGateMode;
  hardLocked: boolean;
  canSoftExtendOnce: boolean;
  pendingIntent: PendingServiceIntent | null;
  elapsedSec: number;
  limitSec: number;
  onClose?: () => void;
  onSoftExtendOnce?: () => void;
  onAuthSuccess?: (response: LoginResponse) => void;
}

type PreviewFallbackIcon = 'bag' | 'heart' | 'tryon' | 'outfit' | 'stylist';

interface GatePreviewCardData {
  actionLabel: string;
  title: string;
  thumbnailUrl: string | null;
  fallbackIcon: PreviewFallbackIcon;
  meta: string;
  note: string;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LUXURY_INPUT_CLASS =
  'w-full rounded-2xl border border-[#B08A4A]/35 bg-white px-4 py-2.5 text-sm text-[#1C1410] placeholder:text-[#9C8B7B] shadow-[inset_0_1px_2px_rgba(28,20,16,0.03)] outline-none transition-all duration-200 focus:border-[#B08A4A] focus:bg-[#FFFDFB] focus:shadow-[0_0_0_3px_rgba(214,180,133,0.28)] disabled:cursor-not-allowed disabled:opacity-60';

const PRIMARY_CTA_CLASS =
  'group relative flex w-full items-center justify-center gap-2 overflow-hidden rounded-full border border-[#D6B485]/35 bg-[#1C1410] py-3.5 text-xs font-medium uppercase tracking-[0.22em] text-[#EBCF8F] shadow-[0_14px_30px_-14px_rgba(28,20,16,0.75)] transition-all duration-300 hover:border-[#EBCF8F]/65 hover:bg-[#241A15] hover:shadow-[0_18px_36px_-14px_rgba(176,138,74,0.45)] active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-55 disabled:active:scale-100';

const MODAL_KEYFRAMES_CSS = `
@keyframes atelierGateBackdropIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes atelierGateCardIn {
  from {
    opacity: 0;
    transform: translateY(14px) scale(0.975);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes atelierGatePanelIn {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.atelier-gate-backdrop {
  animation: atelierGateBackdropIn 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-card {
  animation: atelierGateCardIn 340ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-panel {
  animation: atelierGatePanelIn 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-tab-indicator {
  transition: transform 320ms cubic-bezier(0.22, 1, 0.36, 1);
}

.atelier-gate-cta-shimmer {
  transform: translateX(-135%) skewX(-18deg);
  transition: transform 720ms cubic-bezier(0.22, 1, 0.36, 1);
}

.group:hover:not(:disabled) .atelier-gate-cta-shimmer {
  transform: translateX(135%) skewX(-18deg);
}

@media (prefers-reduced-motion: reduce) {
  .atelier-gate-backdrop,
  .atelier-gate-card,
  .atelier-gate-panel {
    animation: none !important;
  }

  .atelier-gate-tab-indicator,
  .atelier-gate-cta-shimmer {
    transition: none !important;
  }

  .atelier-gate-cta-shimmer {
    display: none !important;
  }
}
`;

function PasswordVisibilityIcon({ visible }: { visible: boolean }) {
  if (visible) {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
        <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
        <line x1="2" y1="2" x2="22" y2="22" />
        <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      </svg>
    );
  }

  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function IntentFallbackGlyph({ kind }: { kind: PreviewFallbackIcon }) {
  switch (kind) {
    case 'heart':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
        </svg>
      );
    case 'tryon':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
        </svg>
      );
    case 'outfit':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4a2 2 0 1 1 2 2c0 .7-.4 1.3-1 1.7V9l7 4.2a1.5 1.5 0 0 1-.8 2.8H4.8a1.5 1.5 0 0 1-.8-2.8L11 9V7.7" />
        </svg>
      );
    case 'stylist':
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      );
    case 'bag':
    default:
      return (
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z" />
          <path d="M3 6h18" />
          <path d="M16 10a4 4 0 0 1-8 0" />
        </svg>
      );
  }
}

function SubmitSpinner() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="animate-spin motion-reduce:animate-none"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.28"
        strokeWidth="2.4"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function AtelierAuthGateModal({
  open,
  reason,
  hardLocked,
  canSoftExtendOnce,
  pendingIntent,
  onClose,
  onSoftExtendOnce,
  onAuthSuccess,
}: AtelierAuthGateModalProps) {
  const [activeTab, setActiveTab] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [returnToPath, setReturnToPath] = useState<string>('/');

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousActiveElementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setShowLoginPassword(false);
    setShowRegisterPassword(false);
    setReturnToPath(
      pendingIntent?.returnPath && pendingIntent.returnPath.startsWith('/')
        ? pendingIntent.returnPath
        : getCurrentReturnPath(),
    );
  }, [open, pendingIntent]);

  // Body scroll lock + focus trap + Escape guard
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;

    previousActiveElementRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const prevBodyOverflow = document.body.style.overflow;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    // Focus first focusable element inside dialog
    const focusTimer = window.setTimeout(() => {
      const container = dialogRef.current;
      if (!container) return;
      const focusables =
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const firstInput =
        container.querySelector<HTMLElement>('input:not([disabled])') ??
        focusables[0];
      firstInput?.focus();
    }, 30);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (hardLocked) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        onClose?.();
        return;
      }

      if (event.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = prevBodyOverflow;
      document.documentElement.style.overflow = prevHtmlOverflow;
      if (previousActiveElementRef.current?.isConnected) {
        previousActiveElementRef.current.focus();
      }
    };
  }, [open, hardLocked, onClose]);

  const contextCopy = useMemo(() => {
    if (reason === 'DWELL_TIMEOUT') {
      return {
        eyebrow: 'TryVibe Membership',
        headline: 'Trải nghiệm trọn vẹn Không gian Thời trang TryVibe',
        description:
          'Vui lòng đăng nhập hoặc tạo tài khoản thành viên miễn phí để tiếp tục khám phá bộ sưu tập, Phòng Thử Đồ AI và đặc quyền cá nhân hóa.',
        badge: 'Đặc quyền thành viên miễn phí',
      };
    }

    const described = describePendingIntentForGate(pendingIntent);
    return {
      eyebrow: 'TryVibe Membership',
      headline: described.headline,
      description: described.description,
      badge: described.actionBadge,
    };
  }, [reason, pendingIntent]);

  const previewCard = useMemo<GatePreviewCardData | null>(() => {
    if (reason !== 'SERVICE_ACTION' || !pendingIntent) return null;

    if (
      pendingIntent.type === 'ADD_TO_CART' ||
      pendingIntent.type === 'BUY_NOW'
    ) {
      return {
        actionLabel:
          pendingIntent.type === 'BUY_NOW'
            ? 'Tự động thêm & chuyển thanh toán'
            : 'Tự động thêm vào giỏ hàng',
        title: pendingIntent.productTitle || 'Thiết kế TryVibe',
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'bag',
        meta: [
          pendingIntent.colorName ? `Màu ${pendingIntent.colorName}` : null,
          pendingIntent.sizeCode ? `Size ${pendingIntent.sizeCode}` : null,
          `SL ${pendingIntent.quantity}`,
          typeof pendingIntent.unitPriceVnd === 'number' &&
          pendingIntent.unitPriceVnd > 0
            ? FORMAT_VND(pendingIntent.unitPriceVnd)
            : null,
        ]
          .filter(Boolean)
          .join(' · '),
        note:
          pendingIntent.type === 'BUY_NOW'
            ? 'Sau khi đăng nhập, hệ thống sẽ tự động thêm sản phẩm và chuyển đến trang thanh toán.'
            : 'Sau khi đăng nhập, thiết kế này sẽ được thêm tự động vào giỏ hàng của bạn.',
      };
    }

    if (pendingIntent.type === 'ADD_OUTFIT_BUNDLE') {
      return {
        actionLabel: 'Tự động thêm bộ phối vào giỏ',
        title:
          pendingIntent.productTitle ||
          `Bộ phối TryVibe (${pendingIntent.items.length} thiết kế)`,
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'outfit',
        meta: `${pendingIntent.items.length} thiết kế đồng bộ · Ưu đãi Combo Set`,
        note: 'Sau khi đăng nhập, trọn bộ phối sẽ được thêm tự động vào giỏ hàng của bạn.',
      };
    }

    if (pendingIntent.type === 'TOGGLE_WISHLIST') {
      return {
        actionLabel: 'Tự động lưu vào Yêu thích',
        title: pendingIntent.productTitle || 'Thiết kế yêu thích TryVibe',
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'heart',
        meta:
          typeof pendingIntent.priceVnd === 'number' &&
          pendingIntent.priceVnd > 0
            ? FORMAT_VND(pendingIntent.priceVnd)
            : 'Danh sách Yêu thích cá nhân',
        note: 'Sau khi đăng nhập, hệ thống sẽ tự động lưu sản phẩm vào danh sách Yêu thích.',
      };
    }

    if (pendingIntent.type === 'OPEN_TRYON') {
      const lineName = pendingIntent.productLineName?.trim();
      if (lineName) {
        const lineCount = pendingIntent.lineProductIds?.length ?? 0;
        return {
          actionLabel: 'Phòng Thử Đồ AI · Trọn dòng',
          title: lineName,
          thumbnailUrl: pendingIntent.garmentImageUrl ?? null,
          fallbackIcon: 'tryon',
          meta:
            lineCount > 0
              ? `Trọn bộ ${lineCount} thiết kế · Tự động xóa ảnh sau 15 phút`
              : 'Trọn dòng sản phẩm · Tự động xóa ảnh sau 15 phút',
          note: `Đăng nhập thành viên TryVibe để mở Phòng Thử Đồ AI với trọn bộ thiết kế ${lineName}`,
        };
      }
      return {
        actionLabel: 'Tự động mở Phòng Thử Đồ AI',
        title: pendingIntent.productTitle || 'Phòng Thử Đồ AI TryVibe',
        thumbnailUrl: pendingIntent.garmentImageUrl ?? null,
        fallbackIcon: 'tryon',
        meta: 'Bảo mật riêng tư · Tự động xóa ảnh sau 15 phút',
        note: 'Sau khi đăng nhập, Phòng Thử Đồ AI sẽ tự động mở với thiết kế bạn đã chọn.',
      };
    }

    if (pendingIntent.type === 'OPEN_OUTFIT_BUILDER') {
      return {
        actionLabel: 'Tự động mở Phòng Phối Đồ',
        title: 'Phòng Phối Đồ Mix & Match',
        thumbnailUrl: null,
        fallbackIcon: 'outfit',
        meta: 'Đồng bộ tủ đồ · Ưu đãi Combo Set',
        note: 'Sau khi đăng nhập, hệ thống sẽ chuyển bạn ngay tới không gian phối đồ cá nhân.',
      };
    }

    if (pendingIntent.type === 'OPEN_STYLIST_CHAT') {
      return {
        actionLabel: 'Tự động kết nối AI Stylist',
        title: 'Chuyên viên & AI Stylist TryVibe',
        thumbnailUrl: null,
        fallbackIcon: 'stylist',
        meta: 'Tư vấn phom dáng · Chọn size chuẩn xác',
        note: 'Sau khi đăng nhập, khung trò chuyện cùng AI Stylist sẽ tự động mở lại ngay.',
      };
    }

    if (pendingIntent.type === 'OPEN_CART_DRAWER') {
      return {
        actionLabel: 'Tự động mở Giỏ hàng cá nhân',
        title: 'Giỏ hàng đồng bộ TryVibe',
        thumbnailUrl: null,
        fallbackIcon: 'bag',
        meta: 'Lưu giữ an toàn trên mọi thiết bị',
        note: 'Sau khi đăng nhập, giỏ hàng cá nhân của bạn sẽ được mở và đồng bộ tự động.',
      };
    }

    return null;
  }, [reason, pendingIntent]);

  if (!open) {
    return null;
  }

  const handleSwitchTab = (nextTab: 'login' | 'register') => {
    setActiveTab(nextTab);
    setErrorMessage(null);
    setShowLoginPassword(false);
    setShowRegisterPassword(false);
  };

  const handleLoginSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);

    const res = await apiFetch<LoginResponse>('/bff/v1/auth/login', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({
        email: email.trim(),
        password,
      }),
    });

    if (res.ok && res.data?.accessToken) {
      setStoredSession({
        accessToken: res.data.accessToken,
        csrfToken: res.data.csrfToken,
        user: res.data.user,
      });
      setSubmitting(false);
      onAuthSuccess?.(res.data);
      return;
    }

    setErrorMessage(
      res.error?.message ||
        'Đăng nhập chưa thành công. Vui lòng kiểm tra lại email và mật khẩu.',
    );
    setSubmitting(false);
  };

  const handleRegisterSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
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
      setStoredSession({
        accessToken: res.data.accessToken,
        csrfToken: res.data.csrfToken,
        user: res.data.user,
      });
      setSubmitting(false);
      onAuthSuccess?.(res.data);
      return;
    }

    const code = String(res.error?.code ?? '');
    if (code === 'EMAIL_BOUND_TO_OAUTH' || res.status === 409) {
      setErrorMessage(
        res.error?.message ||
          'Email này đã tồn tại trên hệ thống. Vui lòng chuyển sang tab Đăng nhập hoặc dùng Google/GitHub.',
      );
    } else {
      setErrorMessage(
        res.error?.message ||
          'Đăng ký chưa thành công. Vui lòng kiểm tra thông tin và mật khẩu (tối thiểu 8 ký tự).',
      );
    }
    setSubmitting(false);
  };

  return (
    <div
      data-testid="atelier-auth-gate-modal"
      data-gate-reason={reason}
      data-hard-locked={hardLocked ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-labelledby="atelier-auth-gate-title"
      className="atelier-gate-backdrop fixed inset-0 z-[1200] flex items-center justify-center bg-[#120D0A]/78 px-4 py-5 backdrop-blur-md"
      style={{
        backgroundImage:
          'radial-gradient(ellipse 56% 46% at 50% 42%, rgba(214, 180, 133, 0.14), transparent 72%)',
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !hardLocked) {
          onClose?.();
        }
      }}
    >
      <style>{MODAL_KEYFRAMES_CSS}</style>

      <div
        ref={dialogRef}
        className="atelier-gate-card relative max-h-[92vh] w-full max-w-[480px] overflow-hidden rounded-[28px] border border-[#B08A4A]/40 bg-[#FFFDF9] text-[#1C1410] shadow-[0_38px_100px_-24px_rgba(12,8,5,0.72),0_0_0_1px_rgba(235,207,143,0.18)]"
      >
        {/* Champagne Gold Top Accent Hairline */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] bg-gradient-to-r from-transparent via-[#D6B485] to-transparent"
        />

        {/* Soft Ambient Top Champagne Glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-0 h-36 bg-[radial-gradient(ellipse_78%_80%_at_50%_-15%,rgba(214,180,133,0.22),transparent_72%)]"
        />

        {/* Close button strictly hidden when HARD_LOCK is active */}
        {!hardLocked && onClose ? (
          <button
            type="button"
            data-testid="auth-gate-close-btn"
            aria-label="Đóng hộp thoại đăng nhập"
            onClick={onClose}
            className="absolute right-5 top-5 z-20 inline-flex h-8 w-8 items-center justify-center rounded-full border border-[#B08A4A]/32 bg-[#FFFDF9]/90 text-[#5C4630] shadow-[0_6px_16px_-10px_rgba(28,20,16,0.45)] transition-all duration-200 hover:border-[#8A672C] hover:bg-[#F4EBDA] hover:text-[#1C1410] active:scale-95"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        ) : null}

        <div className="relative z-10 max-h-[92vh] overflow-y-auto p-6 sm:px-8 sm:py-7">
          {/* Editorial Header */}
          <div className={!hardLocked && onClose ? 'pr-9' : ''}>
            <div className="inline-flex items-center gap-2 rounded-full border border-[#B08A4A]/35 bg-[#F4EBDA]/80 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#B08A4A] shadow-[0_0_8px_rgba(176,138,74,0.75)]" />
              <span>{contextCopy.badge}</span>
            </div>
            <h2
              id="atelier-auth-gate-title"
              className="font-editorial mt-3 text-[27px] font-light leading-[1.16] tracking-[-0.01em] text-[#1C1410] sm:text-[30px]"
            >
              {contextCopy.headline}
            </h2>
            <p className="mt-2 text-[12.5px] leading-relaxed text-[#6E5C4E]">
              {contextCopy.description}
            </p>
          </div>

          {/* Refined Pending Service Intent Preview Card */}
          {previewCard ? (
            <div
              data-testid="auth-gate-intent-preview"
              className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/32 bg-gradient-to-br from-white via-[#FFFDF8] to-[#F7EFE0]/75 p-3.5 shadow-[0_12px_28px_-20px_rgba(28,20,16,0.35)]"
            >
              <div className="flex items-start gap-3.5">
                {previewCard.thumbnailUrl ? (
                  <img
                    src={previewCard.thumbnailUrl}
                    alt={previewCard.title}
                    className="h-[62px] w-[50px] shrink-0 rounded-xl border border-[#B08A4A]/25 object-cover shadow-xs"
                  />
                ) : (
                  <div className="flex h-[54px] w-[50px] shrink-0 items-center justify-center rounded-xl border border-[#B08A4A]/30 bg-gradient-to-br from-[#F4EBDA] to-[#EBD9B4]/65 text-[#8A672C]">
                    <IntentFallbackGlyph kind={previewCard.fallbackIcon} />
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.16em] text-[#8A672C]">
                    <span className="h-1 w-1 rounded-full bg-[#B08A4A]" />
                    <span className="truncate">{previewCard.actionLabel}</span>
                  </div>
                  <p className="mt-0.5 truncate text-[13px] font-medium text-[#1C1410]">
                    {previewCard.title}
                  </p>
                  <p className="mt-0.5 text-[11px] font-medium text-[#8A672C]">
                    {previewCard.meta}
                  </p>
                  <p className="mt-1 text-[11px] leading-snug text-[#6E5C4E]">
                    {previewCard.note}
                  </p>
                </div>
              </div>
            </div>
          ) : null}

          {/* Animated 2-Tab Switcher with Smooth Sliding Indicator */}
          <div
            role="tablist"
            aria-label="Chế độ xác thực thành viên"
            className="relative mt-5 grid grid-cols-2 rounded-full border border-[#B08A4A]/32 bg-[#F3EAD8]/75 p-1 shadow-[inset_0_1px_2px_rgba(28,20,16,0.06)]"
          >
            <span
              aria-hidden="true"
              className="atelier-gate-tab-indicator pointer-events-none absolute bottom-1 left-1 top-1 w-[calc(50%-4px)] rounded-full border border-[#D6B485]/35 bg-[#1C1410] shadow-[0_8px_18px_-8px_rgba(28,20,16,0.6)]"
              style={{
                transform:
                  activeTab === 'login' ? 'translateX(0%)' : 'translateX(100%)',
              }}
            />
            <button
              type="button"
              role="tab"
              data-testid="auth-gate-tab-login"
              aria-selected={activeTab === 'login'}
              onClick={() => handleSwitchTab('login')}
              className={`relative z-10 rounded-full py-2 text-[11px] font-medium uppercase tracking-[0.18em] transition-colors duration-200 ${
                activeTab === 'login'
                  ? 'text-[#EBCF8F]'
                  : 'text-[#6E5C4E] hover:text-[#1C1410]'
              }`}
            >
              Đăng nhập
            </button>
            <button
              type="button"
              role="tab"
              data-testid="auth-gate-tab-register"
              aria-selected={activeTab === 'register'}
              onClick={() => handleSwitchTab('register')}
              className={`relative z-10 rounded-full py-2 text-[11px] font-medium uppercase tracking-[0.18em] transition-colors duration-200 ${
                activeTab === 'register'
                  ? 'text-[#EBCF8F]'
                  : 'text-[#6E5C4E] hover:text-[#1C1410]'
              }`}
            >
              Đăng ký mới
            </button>
          </div>

          {/* Forms */}
          {activeTab === 'login' ? (
            <form
              key="login-panel"
              onSubmit={handleLoginSubmit}
              data-testid="auth-gate-login-form"
              className="atelier-gate-panel mt-5 space-y-3.5"
            >
              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-login-email"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Email
                </label>
                <input
                  id="auth-gate-login-email"
                  type="email"
                  required
                  autoComplete="email"
                  data-testid="auth-gate-email-input"
                  placeholder="ten@gmail.com"
                  disabled={submitting}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={`mt-1.5 ${LUXURY_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="auth-gate-login-password"
                    className="text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                  >
                    Mật khẩu
                  </label>
                  <Link
                    href="/quen-mat-khau"
                    className="text-[11.5px] font-medium text-[#8A672C] underline-offset-4 transition-colors hover:text-[#1C1410] hover:underline"
                  >
                    Quên mật khẩu?
                  </Link>
                </div>
                <div className="relative mt-1.5">
                  <input
                    id="auth-gate-login-password"
                    type={showLoginPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    data-testid="auth-gate-password-input"
                    placeholder="Nhập mật khẩu của bạn"
                    disabled={submitting}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={`${LUXURY_INPUT_CLASS} pr-11`}
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    aria-label={
                      showLoginPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'
                    }
                    aria-pressed={showLoginPassword}
                    onClick={() => setShowLoginPassword((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-xl text-[#8A672C] transition-colors hover:bg-[#F4EBDA]/80 hover:text-[#1C1410] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B08A4A]/50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PasswordVisibilityIcon visible={showLoginPassword} />
                  </button>
                </div>
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="auth-gate-error-alert"
                  className="rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-3.5 py-2.5 text-xs leading-relaxed text-[#8B2E2E]"
                >
                  {errorMessage}
                </p>
              ) : null}

              <button
                type="submit"
                data-testid="auth-gate-submit-login"
                disabled={submitting}
                className={PRIMARY_CTA_CLASS}
              >
                <span
                  aria-hidden="true"
                  className="atelier-gate-cta-shimmer pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-[#EBCF8F]/35 to-transparent"
                />
                <span className="relative z-10 inline-flex items-center gap-2">
                  {submitting ? <SubmitSpinner /> : null}
                  <span>{submitting ? 'Đang xác thực...' : 'ĐĂNG NHẬP'}</span>
                </span>
              </button>
            </form>
          ) : (
            <form
              key="register-panel"
              onSubmit={handleRegisterSubmit}
              data-testid="auth-gate-register-form"
              className="atelier-gate-panel mt-5 space-y-3"
            >
              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-fullname"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Họ và tên
                </label>
                <input
                  id="auth-gate-register-fullname"
                  type="text"
                  required
                  autoComplete="name"
                  data-testid="auth-gate-fullname-input"
                  placeholder="Nguyễn Minh Anh"
                  disabled={submitting}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className={`mt-1 ${LUXURY_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-email"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Email
                </label>
                <input
                  id="auth-gate-register-email"
                  type="email"
                  required
                  autoComplete="email"
                  data-testid="auth-gate-register-email-input"
                  placeholder="ten@gmail.com"
                  disabled={submitting}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={`mt-1 ${LUXURY_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-phone"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Số điện thoại (tùy chọn)
                </label>
                <input
                  id="auth-gate-register-phone"
                  type="tel"
                  autoComplete="tel"
                  data-testid="auth-gate-phone-input"
                  placeholder="0901234567"
                  disabled={submitting}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className={`mt-1 ${LUXURY_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-password"
                  className="block text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]"
                >
                  Mật khẩu (tối thiểu 8 ký tự)
                </label>
                <div className="relative mt-1">
                  <input
                    id="auth-gate-register-password"
                    type={showRegisterPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    data-testid="auth-gate-register-password-input"
                    placeholder="Tối thiểu 8 ký tự"
                    disabled={submitting}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={`${LUXURY_INPUT_CLASS} pr-11`}
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    aria-label={
                      showRegisterPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'
                    }
                    aria-pressed={showRegisterPassword}
                    onClick={() => setShowRegisterPassword((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-xl text-[#8A672C] transition-colors hover:bg-[#F4EBDA]/80 hover:text-[#1C1410] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#B08A4A]/50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PasswordVisibilityIcon visible={showRegisterPassword} />
                  </button>
                </div>
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="auth-gate-error-alert"
                  className="rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-3.5 py-2.5 text-xs leading-relaxed text-[#8B2E2E]"
                >
                  {errorMessage}
                </p>
              ) : null}

              <button
                type="submit"
                data-testid="auth-gate-submit-register"
                disabled={submitting}
                className={PRIMARY_CTA_CLASS}
              >
                <span
                  aria-hidden="true"
                  className="atelier-gate-cta-shimmer pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-[#EBCF8F]/35 to-transparent"
                />
                <span className="relative z-10 inline-flex items-center gap-2">
                  {submitting ? <SubmitSpinner /> : null}
                  <span>
                    {submitting ? 'Đang khởi tạo...' : 'TẠO TÀI KHOẢN'}
                  </span>
                </span>
              </button>
            </form>
          )}

          {/* Google / GitHub 1-Click OAuth preserving returnTo & PendingIntent */}
          <SocialOAuthButtons
            mode={activeTab}
            returnTo={returnToPath}
            disabled={submitting}
            onInlineError={setErrorMessage}
          />

          {/* Optional SOFT_ONCE 60s single-use extension button */}
          {reason === 'DWELL_TIMEOUT' &&
          canSoftExtendOnce &&
          onSoftExtendOnce ? (
            <div className="mt-4 border-t border-[#B08A4A]/20 pt-3.5 text-center">
              <button
                type="button"
                data-testid="auth-gate-soft-extend-btn"
                onClick={onSoftExtendOnce}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#8A672C] underline decoration-[#B08A4A]/50 underline-offset-4 transition-colors hover:text-[#1C1410] hover:decoration-[#1C1410]"
              >
                Xem thêm 60 giây
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
