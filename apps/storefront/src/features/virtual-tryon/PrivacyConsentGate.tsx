'use client';

import type { TryOnCapabilitiesDTO } from '@atelier/contracts';

export const TRYON_PRIVACY_GUARANTEE_TEXT =
  'Ảnh chụp chỉ lưu tạm trong không gian riêng tư, tự động xóa thông tin vị trí và hủy hoàn toàn sau 15 phút. Camera sẽ tự tắt ngay sau đếm ngược 3–2–1.';

export interface PrivacyConsentGateProps {
  accepted: boolean;
  onAccept?: () => void;
  onChange?: (checked: boolean) => void;
  onSwitchToUpload?: () => void;
  compact?: boolean;
  retentionSeconds?: number;
  fullBodyRequired?: boolean;
  capabilities?: TryOnCapabilitiesDTO | null;
}

/**
 * Quiet Luxury 15-minute Privacy Consent Gate for Zero-Trust Generative VTON.
 * Requires an explicit checkbox opt-in (`privacyConsent = true`) before enabling
 * live webcam capture or sending any frame to Generative AI synthesis.
 */
export function PrivacyConsentGate({
  accepted,
  onAccept,
  onChange,
  onSwitchToUpload,
  compact = true,
  retentionSeconds = 900,
  fullBodyRequired = false,
  capabilities,
}: PrivacyConsentGateProps) {
  const retentionMinutes = Math.max(1, Math.round(retentionSeconds / 60));
  void capabilities;

  if (compact) {
    return (
      <div
        data-testid="tryon-privacy-consent-compact"
        className="rounded-xl border border-[#27272A] bg-[#18181B]/90 px-3.5 py-2.5 text-[11px] leading-relaxed text-[#E5E5E3]/85 backdrop-blur-md"
      >
        <p className="flex items-center gap-1.5 text-[10px] font-medium tracking-[0.18em] uppercase text-[#FFFFFF]">
          <span aria-hidden="true">🔒</span>
          <span>TỰ ĐỘNG XÓA ẢNH SAU {retentionMinutes} PHÚT</span>
        </p>
        <p className="mt-1 text-[#E5E5E3]/75">{TRYON_PRIVACY_GUARANTEE_TEXT}</p>
      </div>
    );
  }

  const handleConfirm = () => {
    if (!accepted) return;
    onAccept?.();
  };

  return (
    <div
      data-testid="tryon-privacy-consent-gate"
      className="mx-auto flex w-full max-w-[372px] flex-col items-center rounded-2xl border border-[#27272A] bg-[#18181B]/95 px-5 py-5 text-center text-[#FFFFFF] shadow-[0_24px_64px_-20px_rgba(0,0,0,0.85)] backdrop-blur-xl"
    >
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E5E3]/25 bg-[#27272A] px-3 py-1 text-[10px] font-medium tracking-[0.14em] uppercase text-[#FFFFFF]">
        <span aria-hidden="true">🔒</span>
        <span>
          BẢO MẬT RIÊNG TƯ · TỰ XÓA ẢNH SAU {retentionMinutes} PHÚT
        </span>
      </span>

      <h3 className="mt-3 font-editorial text-[23px] leading-tight font-medium text-[#FFFFFF]">
        Gương Căn Dáng Thử Đồ AI
      </h3>

      <p className="mt-1.5 text-xs leading-relaxed text-[#E5E5E3]/75">
        {fullBodyRequired
          ? 'Thiết kế Set phối / Quần dài Nam cần khung hình toàn thân — đứng cách camera 1.5m–2m để lấy trọn dáng từ đầu đến mắt cá trước khi thử đồ AI.'
          : 'Gương hiển thị hình ảnh thật sắc nét. Đứng cách camera 80cm–1m để căn chuẩn hai vai và chụp 1 khung hình.'}
      </p>

      {fullBodyRequired ? (
        <div
          data-testid="tryon-fullbody-framing-reminder"
          role="note"
          className="mt-2.5 w-full rounded-xl border border-[#E5E5E3]/25 bg-[#27272A]/85 px-3 py-2 text-left text-[11px] leading-snug text-[#E5E5E3]"
        >
          <strong className="font-semibold text-[#FFFFFF]">
            Nhắc căn khung toàn thân:
          </strong>{' '}
          Mẫu đang chọn thuộc nhóm Set phối / Quần Nam — vui lòng lùi 1.5m–2m để lộ
          rõ vai, eo và hông cho AI mô phỏng đúng phom dáng.
        </div>
      ) : null}

      <ul className="mt-3 w-full space-y-1.5 rounded-xl border border-[#27272A] bg-[#111214]/85 px-3.5 py-2.5 text-left text-[11px] leading-relaxed text-[#E5E5E3]/82">
        <li className="flex items-start gap-2">
          <span className="mt-0.5 text-[#FFFFFF]" aria-hidden="true">
            ✦
          </span>
          <span>
            <strong className="font-medium text-[#FFFFFF]">
              Camera sạch tuyệt đối &amp; tắt đèn tức thì
            </strong>{' '}
            ngay khi kết thúc đếm ngược{' '}
            <span className="font-mono text-[#FFFFFF]">3–2–1</span> hoặc đóng phòng thử.
          </span>
        </li>
        <li className="flex items-start gap-2">
          <span className="mt-0.5 text-[#FFFFFF]" aria-hidden="true">
            ✦
          </span>
          <span>
            <strong className="font-medium text-[#FFFFFF]">
              Xóa sạch dữ liệu vị trí &amp; thông tin ảnh
            </strong>{' '}
            và tự động xóa hoàn toàn sau{' '}
            <strong className="text-[#FFFFFF]">{retentionMinutes} phút</strong>.
          </span>
        </li>
      </ul>

      {/* Mandatory Explicit 15-Minute Privacy Consent Checkbox */}
      <label
        data-testid="tryon-privacy-consent-label"
        className={`mt-3.5 flex w-full cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-left text-[11px] leading-snug transition-colors ${
          accepted
            ? 'border-[#FFFFFF]/65 bg-[#27272A] text-[#FFFFFF]'
            : 'border-[#27272A] bg-[#111214]/90 text-[#E5E5E3]/85 hover:border-[#E5E5E3]/45'
        }`}
      >
        <input
          type="checkbox"
          data-testid="tryon-privacy-consent-checkbox"
          checked={accepted}
          onChange={(event) => onChange?.(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[#FFFFFF]"
        />
        <span>
          Tôi đồng ý sử dụng ảnh này cho{' '}
          <strong className="text-[#FFFFFF]">
            Phòng Thử Đồ AI TryVibe
          </strong>{' '}
          và xác nhận ảnh được bảo mật riêng tư, tự động xóa sau{' '}
          <strong className="text-[#FFFFFF]">{retentionMinutes} phút</strong>.
        </span>
      </label>

      <button
        type="button"
        data-testid="tryon-privacy-accept-btn"
        disabled={!accepted}
        onClick={handleConfirm}
        className="mt-3.5 w-full cursor-pointer rounded-full bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold tracking-[0.14em] uppercase text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none"
      >
        {accepted
          ? 'Đồng ý & Bật Gương Camera'
          : 'Tích đồng ý bảo mật 15 phút để mở Camera'}
      </button>

      {onSwitchToUpload ? (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-[11px] text-[#E5E5E3]/80">
          <button
            type="button"
            data-testid="tryon-consent-fallback-upload"
            onClick={onSwitchToUpload}
            className="cursor-pointer underline decoration-[#E5E5E3]/55 underline-offset-4 transition-colors hover:text-[#FFFFFF]"
          >
            Tải Ảnh Của Bạn
          </button>
        </div>
      ) : null}
    </div>
  );
}
