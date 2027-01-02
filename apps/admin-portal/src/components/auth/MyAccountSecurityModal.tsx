'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  BRAND_IDENTITY,
  Role,
  formatRoleLabelVi,
  type RegenerateRecoveryCodesResponse,
  type UpdateMyAccountProfileRequest,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  adminFetch,
  setAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';
import { emitPortalToast } from '../PortalToastBanner';
import {
  formatEmergencyRecoveryArchiveTxt,
  triggerTextFileDownload,
} from './FirstRunOwnerSetupCard';

export type MyAccountTabKey = 'profile' | 'password' | 'recovery';

export interface MyAccountSecurityModalProps {
  open: boolean;
  forcedMode?: boolean;
  initialTab?: MyAccountTabKey;
  darkMode?: boolean;
  session: AdminStoredSession;
  onSessionUpdated: (next: AdminStoredSession) => void;
  onClose: () => void;
  onLogout: () => void;
}

interface ChangePasswordApiResult {
  changed?: boolean;
  accessToken?: string;
  csrfToken?: string;
  user?: UserSummaryDto;
  message?: string;
}

export function shouldEnforcePasswordHandover(
  session: AdminStoredSession | null | undefined,
  isTwoFactorSatisfied: boolean,
): boolean {
  if (!session || !isTwoFactorSatisfied) return false;
  return session.user.mustChangePassword === true;
}

export function buildUpdateMyProfilePayload(options: {
  currentEmail: string;
  fullName: string;
  phone: string;
  email: string;
  currentPassword: string;
}): {
  emailChanged: boolean;
  payload: UpdateMyAccountProfileRequest;
} {
  const cleanEmail = options.email.trim().toLowerCase();
  const emailChanged =
    cleanEmail.length > 0 &&
    cleanEmail !== options.currentEmail.trim().toLowerCase();
  const cleanPhone = options.phone.trim();

  const payload: UpdateMyAccountProfileRequest = {
    fullName: options.fullName.trim(),
    phone: cleanPhone.length > 0 ? cleanPhone : null,
    email: cleanEmail,
    ...(emailChanged && options.currentPassword.length > 0
      ? { currentPassword: options.currentPassword }
      : {}),
  };

  return { emailChanged, payload };
}

export function applyPasswordChangedToAdminSession(
  current: AdminStoredSession,
  apiResult?: ChangePasswordApiResult | null,
): AdminStoredSession {
  const nextUser: UserSummaryDto = {
    ...(apiResult?.user ?? current.user),
    mfaVerified: current.mfaVerified,
    mustChangePassword: false,
  };
  return {
    ...current,
    accessToken: apiResult?.accessToken?.trim() || current.accessToken,
    csrfToken: apiResult?.csrfToken?.trim() || current.csrfToken,
    user: nextUser,
  };
}

export function applyProfileUpdatedToAdminSession(
  current: AdminStoredSession,
  updatedUser: UserSummaryDto,
): AdminStoredSession {
  return {
    ...current,
    user: {
      ...current.user,
      ...updatedUser,
      mfaVerified: current.mfaVerified,
    },
  };
}

export function MyAccountSecurityModal({
  open,
  forcedMode = false,
  initialTab = 'profile',
  darkMode = false,
  session,
  onSessionUpdated,
  onClose,
  onLogout,
}: MyAccountSecurityModalProps) {
  const isSuperAdmin = session.user.roles.includes(Role.SUPER_ADMIN);
  const effectiveOpen = open || forcedMode;

  const [activeTab, setActiveTab] = useState<MyAccountTabKey>(
    forcedMode ? 'password' : initialTab,
  );

  // Tab 1: Profile state
  const [fullName, setFullName] = useState(session.user.fullName);
  const [phone, setPhone] = useState(session.user.phone ?? '');
  const [email, setEmail] = useState(session.user.email);
  const [profileCurrentPassword, setProfileCurrentPassword] = useState('');

  // Tab 2: Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  // Tab 3: Regenerate emergency recovery codes state (SUPER_ADMIN)
  const [recoveryCurrentPassword, setRecoveryCurrentPassword] = useState('');
  const [regeneratedCodes, setRegeneratedCodes] = useState<string[] | null>(
    null,
  );
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!effectiveOpen) return undefined;
    setActiveTab(
      forcedMode
        ? 'password'
        : initialTab === 'recovery' && !isSuperAdmin
          ? 'profile'
          : initialTab,
    );
    setFullName(session.user.fullName);
    setPhone(session.user.phone ?? '');
    setEmail(session.user.email);
    setProfileCurrentPassword('');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmNewPassword('');
    setRecoveryCurrentPassword('');
    setRegeneratedCodes(null);
    setErrorMsg(null);
    setSuccessMsg(null);

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !forcedMode && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    effectiveOpen,
    forcedMode,
    initialTab,
    isSuperAdmin,
    session.user.fullName,
    session.user.phone,
    session.user.email,
    busy,
    onClose,
  ]);

  if (!effectiveOpen) return null;

  const emailChanged =
    email.trim().toLowerCase() !== session.user.email.trim().toLowerCase();

  const handleSaveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || forcedMode) return;
    if (!fullName.trim() || !email.trim()) {
      setErrorMsg('Họ tên và Email đăng nhập không được để trống.');
      return;
    }
    if (phone.trim().length > 0 && phone.trim().length < 8) {
      setErrorMsg('Số điện thoại cần tối thiểu 8 chữ số (hoặc để trống).');
      return;
    }
    if (emailChanged && !profileCurrentPassword) {
      setErrorMsg(
        'Vui lòng nhập mật khẩu hiện tại để xác nhận thay đổi địa chỉ Email đăng nhập.',
      );
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const { payload } = buildUpdateMyProfilePayload({
      currentEmail: session.user.email,
      fullName,
      phone,
      email,
      currentPassword: profileCurrentPassword,
    });

    const res = await adminFetch<UserSummaryDto>('/api/v1/auth/me/profile', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    setBusy(false);

    if (!res.ok || !res.data) {
      setErrorMsg(
        res.error?.message || 'Không thể cập nhật thông tin cá nhân lúc này.',
      );
      return;
    }

    const updatedSession = applyProfileUpdatedToAdminSession(session, res.data);
    setAdminSession(updatedSession, 'updated');
    onSessionUpdated(updatedSession);
    setProfileCurrentPassword('');
    setSuccessMsg('Đã lưu thông tin tài khoản cá nhân thành công.');
    emitPortalToast({
      kind: 'success',
      title: 'CẬP NHẬT HỒ SƠ CÁ NHÂN',
      message: `Đã cập nhật thông tin tài khoản ${res.data.email}.`,
    });
  };

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setErrorMsg('Vui lòng nhập mật khẩu hiện tại (hoặc mật khẩu tạm thời).');
      return;
    }
    if (newPassword.length < 8) {
      setErrorMsg('Mật khẩu mới phải có tối thiểu 8 ký tự.');
      return;
    }
    if (newPassword === currentPassword) {
      setErrorMsg('Mật khẩu mới phải khác với mật khẩu hiện tại.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setErrorMsg('Mật khẩu xác nhận không khớp.');
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await adminFetch<ChangePasswordApiResult>(
      '/api/v1/auth/change-password',
      {
        method: 'POST',
        body: JSON.stringify({
          currentPassword,
          newPassword,
        }),
      },
    );
    setBusy(false);

    if (!res.ok) {
      setErrorMsg(
        res.error?.message ||
          'Đổi mật khẩu không thành công. Vui lòng kiểm tra mật khẩu hiện tại.',
      );
      return;
    }

    const updatedSession = applyPasswordChangedToAdminSession(
      session,
      res.data,
    );
    setAdminSession(updatedSession, 'updated');
    onSessionUpdated(updatedSession);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmNewPassword('');
    setSuccessMsg(
      'Đã đổi mật khẩu thành công và làm mới phiên bảo mật của bạn.',
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐỔI MẬT KHẨU THÀNH CÔNG',
      message: forcedMode
        ? 'Đã hoàn tất đặt mật khẩu riêng — chào mừng bạn vào ca điều hành!'
        : 'Mật khẩu mới đã có hiệu lực trên toàn hệ thống.',
    });
  };

  const handleRegenerateRecoveryCodes = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (busy || !isSuperAdmin) return;
    if (!recoveryCurrentPassword) {
      setErrorMsg(
        'Vui lòng nhập mật khẩu Chủ đại lý hiện tại để tạo bộ 8 mã khẩn cấp mới.',
      );
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await adminFetch<RegenerateRecoveryCodesResponse>(
      '/api/v1/auth/me/recovery-codes/regenerate',
      {
        method: 'POST',
        body: JSON.stringify({ currentPassword: recoveryCurrentPassword }),
      },
    );
    setBusy(false);

    if (!res.ok || !res.data) {
      setErrorMsg(
        res.error?.message ||
          'Không thể tạo bộ mã khôi phục mới. Vui lòng kiểm tra mật khẩu hiện tại và xác thực 2FA.',
      );
      return;
    }

    setRegeneratedCodes(res.data.emergencyRecoveryCodes);
    setRecoveryCurrentPassword('');
    setSuccessMsg(
      'Đã tạo mới Bộ 8 Mã Khôi Phục Khẩn Cấp (các mã cũ trước đây đã tự động bị vô hiệu hóa).',
    );
    emitPortalToast({
      kind: 'success',
      title: 'CẤP MỚI 8 MÃ KHẨN CẤP',
      message: 'Vui lòng sao chép hoặc tải tệp .txt lưu trữ bộ mã mới.',
    });
  };

  const handleCopyRegeneratedCodes = async () => {
    if (!regeneratedCodes) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(regeneratedCodes.join('\n'));
      }
      setCopiedRecovery(true);
      window.setTimeout(() => setCopiedRecovery(false), 2200);
    } catch {
      setCopiedRecovery(false);
    }
  };

  const handleDownloadRegeneratedTxt = () => {
    if (!regeneratedCodes) return;
    const content = formatEmergencyRecoveryArchiveTxt({
      agencyDisplayName: BRAND_IDENTITY.fullName,
      ownerEmail: session.user.email,
      codes: regeneratedCodes,
    });
    triggerTextFileDownload('ma-khoi-phuc-khan-cap-chu-dai-ly.txt', content);
  };

  const surfaceCls = darkMode
    ? 'border-white/15 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]';
  const cardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]';
  const inputCls = darkMode
    ? 'border-white/15 bg-[#0F1012] text-[#F4F4F5] focus:border-white'
    : 'border-[#D4D4D0] bg-[#FFFFFF] text-[#111111] focus:border-[#111111]';
  const primaryBtnCls = darkMode
    ? 'bg-[#FFFFFF] text-[#111111] hover:bg-zinc-200'
    : 'bg-[#111111] text-[#FFFFFF] hover:bg-zinc-800';
  const activeTabBtnCls = darkMode
    ? 'bg-[#FFFFFF] text-[#111111]'
    : 'bg-[#111111] text-[#FFFFFF]';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="my-account-security-modal-title"
      data-testid="my-account-security-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !forcedMode && !busy) {
          onClose();
        }
      }}
      className="fixed inset-0 z-[1280] flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
    >
      <div
        className={`max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-2xl border p-6 shadow-2xl ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
          <div>
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              {forcedMode
                ? 'BÀN GIAO TÀI KHOẢN · BẮT BUỘC ĐẶT MẬT KHẨU RIÊNG'
                : 'HỒ SƠ & BẢO MẬT TÀI KHOẢN CÁ NHÂN'}
            </p>
            <h3
              id="my-account-security-modal-title"
              className="mt-0.5 text-xl font-semibold tracking-tight sm:text-2xl"
            >
              {forcedMode
                ? 'Đổi mật khẩu lần đầu nhận bàn giao'
                : 'Tài khoản của tôi'}
            </h3>
            <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
              <span className="font-mono">{session.user.email}</span> ·{' '}
              {session.user.roles.map(formatRoleLabelVi).join(', ')}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {forcedMode ? (
              <button
                type="button"
                data-testid="forced-password-logout-btn"
                disabled={busy}
                onClick={onLogout}
                className="rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--adm-surface-subtle)]"
              >
                Đăng xuất
              </button>
            ) : (
              <button
                type="button"
                data-testid="close-my-account-modal-btn"
                disabled={busy}
                onClick={onClose}
                className="rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--adm-surface-subtle)]"
              >
                Đóng
              </button>
            )}
          </div>
        </div>

        {forcedMode ? (
          <div
            role="status"
            data-testid="forced-password-change-banner"
            className="mt-4 rounded-xl border border-[#B45309]/35 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-[#B45309]"
          >
            <strong>🔒 Bảo vệ tài khoản nhân sự:</strong> Bạn vừa đăng nhập bằng{' '}
            <strong>mật khẩu tạm thời dùng 1 lần</strong>. Vui lòng tự đặt mật
            khẩu riêng của bạn ngay dưới đây để mở khóa không gian làm việc.
          </div>
        ) : (
          <div
            role="tablist"
            aria-label="Các mục tài khoản của tôi"
            className={`mt-4 grid gap-1.5 rounded-xl border p-1 ${
              isSuperAdmin ? 'sm:grid-cols-3' : 'grid-cols-2'
            } ${cardCls}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'profile'}
              data-testid="my-account-tab-profile"
              onClick={() => {
                setActiveTab('profile');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                activeTab === 'profile'
                  ? activeTabBtnCls
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              Thông tin cá nhân
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'password'}
              data-testid="my-account-tab-password"
              onClick={() => {
                setActiveTab('password');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                activeTab === 'password'
                  ? activeTabBtnCls
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              Đổi mật khẩu
            </button>

            {isSuperAdmin ? (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'recovery'}
                data-testid="my-account-tab-recovery"
                onClick={() => {
                  setActiveTab('recovery');
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  activeTab === 'recovery'
                    ? activeTabBtnCls
                    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                }`}
              >
                Mã khôi phục khẩn cấp
              </button>
            ) : null}
          </div>
        )}

        {errorMsg ? (
          <p
            role="alert"
            data-testid="my-account-error-banner"
            className="mt-4 rounded-xl border border-[#C81E1E]/35 bg-red-50 px-4 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
          >
            {errorMsg}
          </p>
        ) : null}

        {successMsg ? (
          <p
            role="status"
            data-testid="my-account-success-banner"
            className="mt-4 rounded-xl border border-[#15803D]/35 bg-emerald-50 px-4 py-2.5 text-xs leading-relaxed text-[#15803D]"
          >
            {successMsg}
          </p>
        ) : null}

        {/* TAB 1: Profile */}
        {!forcedMode && activeTab === 'profile' ? (
          <form
            onSubmit={(e) => void handleSaveProfile(e)}
            className="mt-4 space-y-3.5 text-xs"
          >
            <label className="block">
              <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Họ và tên hiển thị *
              </span>
              <input
                type="text"
                required
                data-testid="my-account-fullname-input"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 text-sm outline-none ${inputCls}`}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Số điện thoại liên hệ
                </span>
                <input
                  type="tel"
                  data-testid="my-account-phone-input"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="0901234567"
                  className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 font-mono text-sm outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Email đăng nhập *
                </span>
                <input
                  type="email"
                  required
                  data-testid="my-account-email-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 font-mono text-sm outline-none ${inputCls}`}
                />
              </label>
            </div>

            {emailChanged ? (
              <label
                data-testid="my-account-email-stepup-box"
                className={`block rounded-xl border p-3.5 ${cardCls}`}
              >
                <span className="font-semibold text-[var(--adm-text)]">
                  🛡 Xác nhận mật khẩu hiện tại để đổi Email đăng nhập *
                </span>
                <input
                  type="password"
                  required
                  data-testid="my-account-email-current-password-input"
                  value={profileCurrentPassword}
                  onChange={(e) => setProfileCurrentPassword(e.target.value)}
                  placeholder="Nhập mật khẩu hiện tại của bạn"
                  className={`mt-1.5 w-full rounded-xl border px-3.5 py-2 text-sm outline-none ${inputCls}`}
                />
              </label>
            ) : null}

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                data-testid="my-account-save-profile-btn"
                disabled={busy}
                className={`rounded-xl px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.12em] transition-colors disabled:opacity-50 ${primaryBtnCls}`}
              >
                {busy ? 'Đang lưu...' : 'Lưu thông tin cá nhân'}
              </button>
            </div>
          </form>
        ) : null}

        {/* TAB 2: Change Password */}
        {forcedMode || activeTab === 'password' ? (
          <form
            onSubmit={(e) => void handleChangePassword(e)}
            className="mt-4 space-y-3.5 text-xs"
          >
            <label className="block">
              <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                {forcedMode
                  ? 'Mật khẩu tạm thời vừa đăng nhập *'
                  : 'Mật khẩu hiện tại *'}
              </span>
              <input
                type="password"
                required
                data-testid="my-account-current-password-input"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Nhập mật khẩu đang dùng"
                className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 text-sm outline-none ${inputCls}`}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Mật khẩu mới (≥ 8 ký tự) *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  data-testid="my-account-new-password-input"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Ít nhất 8 ký tự"
                  className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 text-sm outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Nhập lại mật khẩu mới *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  data-testid="my-account-confirm-password-input"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="Xác nhận mật khẩu mới"
                  className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 text-sm outline-none ${inputCls}`}
                />
              </label>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                data-testid="my-account-change-password-submit-btn"
                disabled={busy}
                className={`rounded-xl px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.12em] transition-colors disabled:opacity-50 ${primaryBtnCls}`}
              >
                {busy
                  ? 'Đang cập nhật mật khẩu...'
                  : forcedMode
                    ? 'Đặt mật khẩu mới & Vào bàn làm việc'
                    : 'Đổi mật khẩu ngay'}
              </button>
            </div>
          </form>
        ) : null}

        {/* TAB 3: Emergency Recovery Codes (SUPER_ADMIN) */}
        {!forcedMode && activeTab === 'recovery' && isSuperAdmin ? (
          <div className="mt-4 space-y-4 text-xs">
            <div className={`rounded-xl border p-3.5 leading-relaxed ${cardCls}`}>
              <strong>🛡 Bộ 8 Mã Khôi Phục Khẩn Cấp (dành riêng Chủ đại lý):</strong>{' '}
              Giúp bạn mở khóa mật khẩu ngay lập tức khi quên mật khẩu mà không
              phụ thuộc vào Email. Khi tạo bộ 8 mã mới, các mã cũ còn lại sẽ tự
              động hủy hiệu lực.
            </div>

            <form
              onSubmit={(e) => void handleRegenerateRecoveryCodes(e)}
              className="space-y-3"
            >
              <label className="block">
                <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Xác nhận mật khẩu Chủ đại lý hiện tại *
                </span>
                <input
                  type="password"
                  required
                  data-testid="my-account-recovery-password-input"
                  value={recoveryCurrentPassword}
                  onChange={(e) => setRecoveryCurrentPassword(e.target.value)}
                  placeholder="Nhập mật khẩu hiện tại để cấp 8 mã mới"
                  className={`mt-1 w-full rounded-xl border px-3.5 py-2.5 text-sm outline-none ${inputCls}`}
                />
              </label>

              <button
                type="submit"
                data-testid="my-account-regenerate-codes-btn"
                disabled={busy}
                className={`rounded-xl px-5 py-2.5 text-xs font-semibold uppercase tracking-[0.12em] transition-colors disabled:opacity-50 ${primaryBtnCls}`}
              >
                {busy
                  ? 'Đang sinh 8 mã mới...'
                  : '🔄 Tạo mới Bộ 8 Mã Khôi Phục Khẩn Cấp'}
              </button>
            </form>

            {regeneratedCodes ? (
              <div
                data-testid="my-account-regenerated-codes-box"
                className={`space-y-3 rounded-xl border p-4 ${cardCls}`}
              >
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {regeneratedCodes.map((code, idx) => (
                    <div
                      key={code}
                      className={`flex items-center justify-between rounded-lg border px-2.5 py-2 font-mono text-xs font-semibold whitespace-nowrap tabular-nums ${inputCls}`}
                    >
                      <span className="text-[10px] text-[var(--adm-text-muted)]">
                        #{idx + 1}
                      </span>
                      <span>{code}</span>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="copy-regenerated-recovery-codes-btn"
                    onClick={() => void handleCopyRegeneratedCodes()}
                    className="rounded-xl border border-[var(--adm-border-strong)] px-4 py-1.5 text-xs font-semibold transition-colors hover:bg-[var(--adm-surface)]"
                  >
                    {copiedRecovery ? '✓ Đã sao chép 8 mã' : '📋 Sao chép 8 mã'}
                  </button>
                  <button
                    type="button"
                    data-testid="download-regenerated-recovery-codes-btn"
                    onClick={handleDownloadRegeneratedTxt}
                    className={`rounded-xl px-4 py-1.5 text-xs font-semibold transition-colors ${primaryBtnCls}`}
                  >
                    ⬇ Tải tệp lưu trữ .txt
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
