'use client';

import { useState, type FormEvent } from 'react';
import {
  BRAND_IDENTITY,
  type FirstRunClaimOwnerRequest,
  type FirstRunClaimOwnerResponse,
  type FirstRunStatusResponse,
  type LoginResponse,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import { emitPortalToast } from '../PortalToastBanner';

export interface FirstRunOwnerFormValues {
  fullName: string;
  agencyDisplayName: string;
  sellerLegalName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
}

export interface FirstRunOwnerSetupCardProps {
  initialAgencyName?: string;
  onOwnerActivated: (session: LoginResponse) => void;
  onAlreadyClaimed?: () => void;
}

export function normalizeFirstRunStatus(
  raw: unknown,
): FirstRunStatusResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.needsOwnerSetup !== 'boolean') return null;
  return {
    needsOwnerSetup: obj.needsOwnerSetup,
    ownerClaimed:
      typeof obj.ownerClaimed === 'boolean'
        ? obj.ownerClaimed
        : !obj.needsOwnerSetup,
    agencyDisplayName:
      typeof obj.agencyDisplayName === 'string' &&
      obj.agencyDisplayName.trim().length > 0
        ? obj.agencyDisplayName.trim()
        : BRAND_IDENTITY.fullName,
  };
}

export function buildFirstRunClaimPayload(
  values: FirstRunOwnerFormValues,
): FirstRunClaimOwnerRequest {
  const cleanDisplay =
    values.agencyDisplayName.trim() || BRAND_IDENTITY.fullName;
  const cleanLegal = values.sellerLegalName.trim() || cleanDisplay;
  const cleanPhone = values.phone.trim();
  return {
    fullName: values.fullName.trim(),
    email: values.email.trim().toLowerCase(),
    ...(cleanPhone.length > 0 ? { phone: cleanPhone } : {}),
    password: values.password,
    agencyDisplayName: cleanDisplay,
    sellerLegalName: cleanLegal,
    agencyLegalName: cleanLegal,
  };
}

export function formatEmergencyRecoveryArchiveTxt(options: {
  agencyDisplayName: string;
  ownerEmail: string;
  codes: readonly string[];
  generatedAtIso?: string;
}): string {
  const ts = options.generatedAtIso
    ? new Date(options.generatedAtIso).toLocaleString('vi-VN')
    : new Date().toLocaleString('vi-VN');
  const codeLines = options.codes
    .map((code, idx) => `  ${String(idx + 1).padStart(2, '0')}. ${code}`)
    .join('\n');

  return [
    '============================================================',
    `BỘ 8 MÃ KHÔI PHỤC KHẨN CẤP CHỦ ĐẠI LÝ — ${options.agencyDisplayName.toUpperCase()}`,
    '============================================================',
    `Tài khoản Chủ đại lý (SUPER_ADMIN): ${options.ownerEmail}`,
    `Thời điểm phát hành: ${ts}`,
    '',
    'LƯU Ý QUAN TRỌNG:',
    '- Mỗi mã chỉ sử dụng được ĐÚNG 1 LẦN để mở khóa mật khẩu Chủ đại lý.',
    '- Hoạt động độc lập ngay cả khi đại lý chưa kết nối Email hệ thống hoặc mất mạng ngoài.',
    '- Vui lòng cất giữ tệp này ở nơi an toàn (két sắt, USB riêng hoặc bản in bảo mật).',
    '',
    'DANH SÁCH 8 MÃ KHẨN CẤP:',
    codeLines,
    '============================================================',
  ].join('\n');
}

export function triggerTextFileDownload(
  filename: string,
  content: string,
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function FirstRunOwnerSetupCard({
  initialAgencyName,
  onOwnerActivated,
  onAlreadyClaimed,
}: FirstRunOwnerSetupCardProps) {
  const [values, setValues] = useState<FirstRunOwnerFormValues>({
    fullName: '',
    agencyDisplayName: initialAgencyName?.trim() || BRAND_IDENTITY.fullName,
    sellerLegalName: '',
    email: '',
    phone: '',
    password: '',
    confirmPassword: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [claimedResult, setClaimedResult] =
    useState<FirstRunClaimOwnerResponse | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [downloadedTxt, setDownloadedTxt] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    if (!values.fullName.trim() || !values.email.trim()) {
      setErrorMsg('Vui lòng nhập đầy đủ Họ tên và Email đăng nhập Chủ đại lý.');
      return;
    }
    if (values.password.length < 8) {
      setErrorMsg('Mật khẩu quản trị gốc phải có ít nhất 8 ký tự.');
      return;
    }
    if (values.password !== values.confirmPassword) {
      setErrorMsg('Mật khẩu xác nhận không khớp. Vui lòng kiểm tra lại.');
      return;
    }
    if (values.phone.trim().length > 0 && values.phone.trim().length < 8) {
      setErrorMsg('Số điện thoại liên hệ cần tối thiểu 8 chữ số.');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    const payload = buildFirstRunClaimPayload(values);
    const res = await adminFetch<FirstRunClaimOwnerResponse>(
      '/api/v1/auth/first-run-claim',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify(payload),
      },
    );
    setSubmitting(false);

    if (!res.ok || !res.data) {
      if (
        res.status === 403 ||
        res.error?.code === 'OWNER_ALREADY_CLAIMED'
      ) {
        emitPortalToast({
          kind: 'info',
          title: 'ĐẠI LÝ ĐÃ KÍCH HOẠT',
          message:
            'Tài khoản Chủ đại lý đã được thiết lập trước đó. Chuyển về màn hình đăng nhập.',
        });
        onAlreadyClaimed?.();
        return;
      }
      setErrorMsg(
        res.error?.message ||
          'Không thể kích hoạt tài khoản Chủ đại lý lúc này. Vui lòng kiểm tra thông tin và thử lại.',
      );
      return;
    }

    setClaimedResult(res.data);
    emitPortalToast({
      kind: 'success',
      title: 'KÍCH HOẠT CHỦ ĐẠI LÝ THÀNH CÔNG',
      message:
        'Vui lòng lưu lại Bộ 8 Mã Khôi Phục Khẩn Cấp trước khi vào bàn điều hành.',
    });
  };

  const handleCopyEightCodes = async () => {
    if (!claimedResult) return;
    try {
      const joined = claimedResult.emergencyRecoveryCodes.join('\n');
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(joined);
      }
      setCopiedAll(true);
      window.setTimeout(() => setCopiedAll(false), 2400);
    } catch {
      setCopiedAll(false);
    }
  };

  const handleDownloadRecoveryTxt = () => {
    if (!claimedResult) return;
    const content = formatEmergencyRecoveryArchiveTxt({
      agencyDisplayName:
        values.agencyDisplayName.trim() || BRAND_IDENTITY.fullName,
      ownerEmail: claimedResult.session.user.email,
      codes: claimedResult.emergencyRecoveryCodes,
    });
    triggerTextFileDownload('ma-khoi-phuc-khan-cap-chu-dai-ly.txt', content);
    setDownloadedTxt(true);
  };

  return (
    <div data-testid="first-run-owner-setup-card" className="space-y-5">
      <div>
        <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
          Thiết lập bàn giao không cần kỹ thuật · Lần đầu mở máy
        </span>
        <h2 className="mt-2.5 text-2xl font-semibold tracking-tight text-[var(--adm-text)] sm:text-3xl">
          Kích Hoạt Tài Khoản Chủ Đại Lý Lần Đầu
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--adm-text-muted)]">
          Hệ thống ghi nhận đây là lần khởi chạy đầu tiên. Hãy tạo tài khoản Chủ
          đại lý cao nhất để quản lý toàn bộ kho hàng, đơn hàng, biên lai và tài
          khoản nhận tiền ngay trên giao diện web.
        </p>
      </div>

      {/* 3-Step Guided Box */}
      <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 text-[11.5px] text-[var(--adm-text-muted)]">
        <p className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text)]">
          3 bước kích hoạt trong 60 giây
        </p>
        <ol className="mt-1.5 space-y-1 leading-relaxed">
          <li>
            <strong className="text-[var(--adm-text)]">1.</strong> Nhập tên thương hiệu &amp; pháp lý đại lý (hiển
            thị trên Biên lai &amp; chân trang cửa hàng).
          </li>
          <li>
            <strong className="text-[var(--adm-text)]">2.</strong> Tạo Email và mật khẩu đăng nhập riêng của Chủ
            đại lý.
          </li>
          <li>
            <strong className="text-[var(--adm-text)]">3.</strong> Lưu giữ <strong className="text-[var(--adm-text)]">Bộ 8 Mã Khôi Phục Khẩn Cấp</strong>{' '}
            để luôn tự mở khóa được ngay cả khi quên mật khẩu.
          </li>
        </ol>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Họ và tên Chủ đại lý *
            </span>
            <input
              type="text"
              required
              data-testid="first-run-fullname-input"
              placeholder="VD: Nguyễn Minh Anh"
              value={values.fullName}
              onChange={(e) =>
                setValues((prev) => ({ ...prev, fullName: e.target.value }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>

          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Số điện thoại Hotline
            </span>
            <input
              type="tel"
              data-testid="first-run-phone-input"
              placeholder="VD: 0901234568"
              value={values.phone}
              onChange={(e) =>
                setValues((prev) => ({ ...prev, phone: e.target.value }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 font-mono text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Tên Cửa hàng / Đại lý hiển thị *
            </span>
            <input
              type="text"
              required
              data-testid="first-run-agency-name-input"
              placeholder="VD: Đại lý Thời trang Minh Anh"
              value={values.agencyDisplayName}
              onChange={(e) =>
                setValues((prev) => ({
                  ...prev,
                  agencyDisplayName: e.target.value,
                }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>

          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Tên pháp lý trên Biên lai / HĐĐT
            </span>
            <input
              type="text"
              data-testid="first-run-legal-name-input"
              placeholder="VD: CÔNG TY TNHH THỜI TRANG MINH ANH"
              value={values.sellerLegalName}
              onChange={(e) =>
                setValues((prev) => ({
                  ...prev,
                  sellerLegalName: e.target.value,
                }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>
        </div>

        <label className="block text-xs">
          <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
            Email đăng nhập Chủ đại lý *
          </span>
          <input
            type="email"
            required
            data-testid="first-run-email-input"
            placeholder="owner@tencongty.vn"
            value={values.email}
            onChange={(e) =>
              setValues((prev) => ({ ...prev, email: e.target.value }))
            }
            className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Mật khẩu quản trị (≥ 8 ký tự) *
            </span>
            <input
              type="password"
              required
              minLength={8}
              data-testid="first-run-password-input"
              placeholder="Tối thiểu 8 ký tự"
              value={values.password}
              onChange={(e) =>
                setValues((prev) => ({ ...prev, password: e.target.value }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>

          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Nhập lại mật khẩu *
            </span>
            <input
              type="password"
              required
              minLength={8}
              data-testid="first-run-confirm-password-input"
              placeholder="Xác nhận mật khẩu"
              value={values.confirmPassword}
              onChange={(e) =>
                setValues((prev) => ({
                  ...prev,
                  confirmPassword: e.target.value,
                }))
              }
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5 text-sm text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)] focus:bg-[var(--adm-surface)]"
            />
          </label>
        </div>

        {errorMsg ? (
          <p
            role="alert"
            data-testid="first-run-error-alert"
            className="rounded-xl border border-[#C81E1E]/35 bg-red-50 px-4 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
          >
            {errorMsg}
          </p>
        ) : null}

        <button
          type="submit"
          data-testid="first-run-submit-btn"
          disabled={submitting}
          className="w-full rounded-xl bg-[#111111] py-3.5 text-xs font-semibold uppercase tracking-[0.14em] text-white shadow-sm transition-colors hover:bg-zinc-800 disabled:opacity-55"
        >
          {submitting
            ? 'Đang khởi tạo tài khoản Chủ đại lý...'
            : 'Kích hoạt Tài khoản Chủ Đại Lý'}
        </button>
      </form>

      {/* One-Time 8 Emergency Recovery Codes Modal */}
      {claimedResult ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="first-run-recovery-modal-title"
          data-testid="first-run-recovery-codes-modal"
          className="fixed inset-0 z-[1300] flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-[var(--adm-text)] shadow-2xl sm:p-7">
            <span className="inline-flex items-center rounded-lg border border-[#15803D]/35 bg-emerald-50 px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[#15803D]">
              ✓ Hiển thị duy nhất 1 lần · Không lưu bản rõ trên máy chủ
            </span>
            <h3
              id="first-run-recovery-modal-title"
              className="mt-2.5 text-2xl font-semibold tracking-tight text-[var(--adm-text)]"
            >
              Bộ 8 Mã Khôi Phục Khẩn Cấp
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--adm-text-muted)]">
              Bộ 8 mã dự phòng dưới đây giúp Chủ đại lý (
              <strong className="font-mono text-[var(--adm-text)]">
                {claimedResult.session.user.email}
              </strong>
              ) đặt lại mật khẩu ngay lập tức trong trường hợp quên mật khẩu, kể
              cả khi chưa nối Email. Mỗi mã chỉ dùng được <strong className="text-[var(--adm-text)]">1 lần</strong>.
            </p>

            <div className="mt-4 grid grid-cols-2 gap-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 sm:grid-cols-4">
              {claimedResult.emergencyRecoveryCodes.map((code, idx) => (
                <div
                  key={code}
                  className="flex items-center justify-between rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2.5 py-2 font-mono text-xs font-semibold whitespace-nowrap tabular-nums text-[var(--adm-text)]"
                >
                  <span className="text-[10px] text-[var(--adm-text-muted)]">
                    #{idx + 1}
                  </span>
                  <span>{code}</span>
                </div>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="copy-first-run-recovery-codes-btn"
                onClick={() => void handleCopyEightCodes()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
              >
                {copiedAll ? '✓ Đã sao chép 8 mã' : '📋 Sao chép 8 mã'}
              </button>

              <button
                type="button"
                data-testid="download-first-run-recovery-codes-btn"
                onClick={handleDownloadRecoveryTxt}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[#111111] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[#111111] hover:text-white"
              >
                {downloadedTxt
                  ? '✓ Đã tải tệp .txt'
                  : '⬇ Tải tệp lưu trữ .txt'}
              </button>
            </div>

            <div className="mt-6 border-t border-[var(--adm-border)] pt-4">
              <button
                type="button"
                data-testid="confirm-saved-recovery-codes-btn"
                onClick={() => onOwnerActivated(claimedResult.session)}
                className="w-full rounded-xl bg-[#111111] py-3.5 text-xs font-semibold uppercase tracking-[0.14em] text-white shadow-sm transition-colors hover:bg-zinc-800"
              >
                Tôi đã lưu bộ mã khẩn cấp &amp; Bắt đầu vận hành
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
