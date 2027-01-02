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
  sanitizeCallbackPath,
  type AuthGateMode,
  type AuthGateTriggerReason,
  type PendingServiceIntent,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';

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

const RETAIL_INPUT_CLASS =
  'w-full rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#666660]/70 outline-none transition-colors focus:border-[#111111] focus:ring-2 focus:ring-[#111111]/10 disabled:cursor-not-allowed disabled:opacity-60';

const PRIMARY_CTA_CLASS =
  'flex w-full items-center justify-center gap-2 rounded-xl bg-[#111111] py-3 text-xs font-semibold uppercase tracking-[0.16em] text-[#FFFFFF] transition-colors hover:bg-[#27272A] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-55 disabled:active:scale-100';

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
    transform: translateY(12px) scale(0.98);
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
  animation: atelierGateBackdropIn 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-card {
  animation: atelierGateCardIn 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-panel {
  animation: atelierGatePanelIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.atelier-gate-tab-indicator {
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: reduce) {
  .atelier-gate-backdrop,
  .atelier-gate-card,
  .atelier-gate-panel {
    animation: none !important;
  }

  .atelier-gate-tab-indicator {
    transition: none !important;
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
    const fallbackReturnPath = getCurrentReturnPath();
    setReturnToPath(
      pendingIntent?.returnPath
        ? sanitizeCallbackPath(pendingIntent.returnPath, fallbackReturnPath)
        : fallbackReturnPath,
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
        eyebrow: 'TryVibe Fashion Store',
        headline: 'Trải nghiệm trọn vẹn TryVibe Fashion Store',
        description:
          'Vui lòng đăng nhập hoặc tạo tài khoản thành viên TryVibe Fashion Store miễn phí để tiếp tục khám phá bộ sưu tập, phòng thử đồ trực tuyến và đặc quyền cá nhân hóa.',
        badge: 'Đặc quyền thành viên TryVibe Fashion Store',
      };
    }

    const described = describePendingIntentForGate(pendingIntent);
    return {
      eyebrow: 'TryVibe Fashion Store',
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

    if (pendingIntent.type === 'MODEL_STYLING_RENDER_COMBO') {
      const slotCount = Object.keys(pendingIntent.snapshot.slots).length;
      const modelLabel =
        pendingIntent.modelLabel || 'Người mẫu Nam TryVibe';
      return {
        actionLabel: 'Tự động kết xuất AI trên người mẫu',
        title: pendingIntent.productTitle || 'Bộ tự phối theo gu của bạn',
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'outfit',
        meta: `${modelLabel}${slotCount > 0 ? ` · ${slotCount} khe đã chọn` : ''}`,
        note: 'Toàn bộ người mẫu Nam, 6 khe trang phục và kích cỡ bạn vừa chọn được giữ nguyên và kết xuất ngay sau khi đăng nhập.',
      };
    }

    if (pendingIntent.type === 'MODEL_STYLING_ADD_BUNDLE_CART') {
      const checkedSlots = Object.values(pendingIntent.snapshot.slots).filter(
        (slot) => slot?.checkedForCart,
      );
      const count =
        typeof pendingIntent.checkedCount === 'number' &&
        pendingIntent.checkedCount > 0
          ? pendingIntent.checkedCount
          : checkedSlots.length;
      const sizes = checkedSlots
        .map((slot) => slot?.sizeCode)
        .filter((s): s is string => Boolean(s));
      const modelLabel = pendingIntent.modelLabel || 'Mẫu Nam';
      return {
        actionLabel: 'Tự động thêm trọn bộ vào giỏ hàng',
        title:
          pendingIntent.productTitle ||
          `Bộ phối TryVibe (${count || 1} thiết kế)`,
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'bag',
        meta: [
          modelLabel,
          count > 0 ? `${count} món đã chọn` : null,
          sizes.length > 0 ? `Size ${Array.from(new Set(sizes)).join(', ')}` : null,
        ]
          .filter(Boolean)
          .join(' · '),
        note: 'Sau khi đăng nhập, hệ thống sẽ tự động thêm đúng các món và kích cỡ bạn chọn vào giỏ hàng.',
      };
    }

    if (pendingIntent.type === 'MODEL_STYLING_SAVE_OUTFIT') {
      const slotCount = Object.keys(pendingIntent.snapshot.slots).length;
      const modelLabel = pendingIntent.modelLabel || 'Mẫu Nam';
      return {
        actionLabel: 'Tự động lưu vào Tủ đồ cá nhân',
        title:
          pendingIntent.titleVi ||
          pendingIntent.productTitle ||
          'Bộ phối riêng của tôi',
        thumbnailUrl:
          pendingIntent.thumbnailUrl ?? pendingIntent.previewImageUrl ?? null,
        fallbackIcon: 'heart',
        meta: `${modelLabel}${slotCount > 0 ? ` · ${slotCount} thiết kế` : ''}`,
        note: 'Sau khi đăng nhập, bộ tự phối này sẽ được lưu tự động vào Tủ đồ cá nhân của bạn.',
      };
    }

    if (pendingIntent.type === 'MODEL_STYLING_PERSONAL_TRYON') {
      const count =
        typeof pendingIntent.itemCount === 'number' &&
        pendingIntent.itemCount > 0
          ? pendingIntent.itemCount
          : Object.keys(pendingIntent.snapshot.slots).length;
      const modelLabel = pendingIntent.modelLabel || 'Mẫu Nam';
      return {
        actionLabel: 'Tự động mở Phòng Thử Đồ AI cả bộ',
        title:
          pendingIntent.productTitle || 'Ướm thử trọn bộ trên vóc dáng của bạn',
        thumbnailUrl: pendingIntent.thumbnailUrl ?? null,
        fallbackIcon: 'tryon',
        meta: `${modelLabel}${count > 0 ? ` · ${count} món` : ''} · Tự động xóa ảnh sau 15 phút`,
        note: 'Sau khi đăng nhập, Phòng Thử Đồ AI sẽ mở ngay kèm trọn bộ thiết kế bạn đang phối.',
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
      className="atelier-gate-backdrop fixed inset-0 z-[1200] flex items-center justify-center bg-[#111111]/60 px-4 py-5 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget && !hardLocked) {
          onClose?.();
        }
      }}
    >
      <style>{MODAL_KEYFRAMES_CSS}</style>

      <div
        ref={dialogRef}
        className="atelier-gate-card relative max-h-[92vh] w-full max-w-[468px] overflow-hidden rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] shadow-2xl"
      >
        {/* Close button strictly hidden when HARD_LOCK is active */}
        {!hardLocked && onClose ? (
          <button
            type="button"
            data-testid="auth-gate-close-btn"
            aria-label="Đóng hộp thoại đăng nhập"
            onClick={onClose}
            className="absolute right-4 top-4 z-20 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] text-[#666660] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] hover:text-[#111111] active:scale-95"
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

        <div className="relative z-10 max-h-[92vh] overflow-y-auto p-6 sm:px-7 sm:py-7">
          {/* Header */}
          <div className={!hardLocked && onClose ? 'pr-9' : ''}>
            <div className="inline-flex items-center gap-2 rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-[#111111]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#111111]" />
              <span>{contextCopy.badge}</span>
            </div>
            <h2
              id="atelier-auth-gate-title"
              className="mt-3 text-2xl font-bold leading-tight tracking-[-0.02em] text-[#111111]"
            >
              {contextCopy.headline}
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-[#666660]">
              {contextCopy.description}
            </p>
          </div>

          {/* Pending Service Intent Preview Card */}
          {previewCard ? (
            <div
              data-testid="auth-gate-intent-preview"
              className="mt-4 overflow-hidden rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-3.5"
            >
              <div className="flex items-start gap-3">
                {(() => {
                  const thumbSrc = normalizeMediaUrl(previewCard.thumbnailUrl);
                  return thumbSrc ? (
                    <img
                      src={thumbSrc}
                      alt={previewCard.title}
                      className="h-[60px] w-[48px] shrink-0 rounded-lg border border-[#E5E5E3] object-cover"
                    />
                  ) : (
                    <div className="flex h-[52px] w-[48px] shrink-0 items-center justify-center rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]">
                      <IntentFallbackGlyph kind={previewCard.fallbackIcon} />
                    </div>
                  );
                })()}

                <div className="min-w-0 flex-1">
                  <div className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                    <span className="h-1 w-1 rounded-full bg-[#111111]" />
                    <span className="truncate">{previewCard.actionLabel}</span>
                  </div>
                  <p className="mt-0.5 truncate text-[13px] font-semibold text-[#111111]">
                    {previewCard.title}
                  </p>
                  <p className="mt-0.5 text-[11px] font-medium tabular-nums text-[#111111]">
                    {previewCard.meta}
                  </p>
                  <p className="mt-1 text-[11px] leading-snug text-[#666660]">
                    {previewCard.note}
                  </p>
                </div>
              </div>
            </div>
          ) : null}

          {/* 2-Tab Switcher */}
          <div
            role="tablist"
            aria-label="Chế độ xác thực thành viên"
            className="relative mt-5 grid grid-cols-2 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-1"
          >
            <span
              aria-hidden="true"
              className="atelier-gate-tab-indicator pointer-events-none absolute bottom-1 left-1 top-1 w-[calc(50%-4px)] rounded-lg bg-[#111111]"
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
              className={`relative z-10 rounded-lg py-2 text-xs font-semibold uppercase tracking-[0.12em] transition-colors ${
                activeTab === 'login'
                  ? 'text-[#FFFFFF]'
                  : 'text-[#666660] hover:text-[#111111]'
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
              className={`relative z-10 rounded-lg py-2 text-xs font-semibold uppercase tracking-[0.12em] transition-colors ${
                activeTab === 'register'
                  ? 'text-[#FFFFFF]'
                  : 'text-[#666660] hover:text-[#111111]'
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
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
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
                  className={`mt-1.5 ${RETAIL_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="auth-gate-login-password"
                    className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
                  >
                    Mật khẩu
                  </label>
                  <Link
                    href="/quen-mat-khau"
                    className="text-[11.5px] font-medium text-[#666660] underline-offset-4 transition-colors hover:text-[#111111] hover:underline"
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
                    className={`${RETAIL_INPUT_CLASS} pr-11`}
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    aria-label={
                      showLoginPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'
                    }
                    aria-pressed={showLoginPassword}
                    onClick={() => setShowLoginPassword((prev) => !prev)}
                    className="absolute right-2 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-[#666660] transition-colors hover:bg-[#F6F6F5] hover:text-[#111111] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]/30 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PasswordVisibilityIcon visible={showLoginPassword} />
                  </button>
                </div>
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="auth-gate-error-alert"
                  className="rounded-xl border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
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
                {submitting ? <SubmitSpinner /> : null}
                <span>{submitting ? 'Đang xác thực...' : 'ĐĂNG NHẬP'}</span>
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
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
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
                  className={`mt-1 ${RETAIL_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-email"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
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
                  className={`mt-1 ${RETAIL_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-phone"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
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
                  className={`mt-1 ${RETAIL_INPUT_CLASS}`}
                />
              </div>

              <div className="block text-xs">
                <label
                  htmlFor="auth-gate-register-password"
                  className="block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]"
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
                    className={`${RETAIL_INPUT_CLASS} pr-11`}
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    aria-label={
                      showRegisterPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'
                    }
                    aria-pressed={showRegisterPassword}
                    onClick={() => setShowRegisterPassword((prev) => !prev)}
                    className="absolute right-2 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-[#666660] transition-colors hover:bg-[#F6F6F5] hover:text-[#111111] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]/30 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PasswordVisibilityIcon visible={showRegisterPassword} />
                  </button>
                </div>
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  data-testid="auth-gate-error-alert"
                  className="rounded-xl border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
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
                {submitting ? <SubmitSpinner /> : null}
                <span>
                  {submitting ? 'Đang khởi tạo...' : 'TẠO TÀI KHOẢN'}
                </span>
              </button>
            </form>
          )}

          {/* Google / GitHub 1-Click OAuth preserving returnTo & PendingIntent */}
          <SocialOAuthButtons
            mode={activeTab}
            returnTo={sanitizeCallbackPath(returnToPath, '/')}
            disabled={submitting}
            onInlineError={setErrorMessage}
          />

          {/* Optional SOFT_ONCE 60s single-use extension button */}
          {reason === 'DWELL_TIMEOUT' &&
          canSoftExtendOnce &&
          onSoftExtendOnce ? (
            <div className="mt-4 border-t border-[#E5E5E3] pt-3.5 text-center">
              <button
                type="button"
                data-testid="auth-gate-soft-extend-btn"
                onClick={onSoftExtendOnce}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#666660] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:text-[#111111] hover:decoration-[#111111]"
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
